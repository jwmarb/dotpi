/**
 * remote-files — the remote read-only file adapter.
 *
 * Containment is enforced twice, independently: first against the pane's
 * session cwd (`pane.cwd`) in this module, because the `opsFor` gate
 * (`mapPath`) resolves against `cfg.localCwd`, not `pane.cwd` — a `../`
 * that stays inside `localCwd` must still be refused here. Then every
 * operation goes through the injected `opsFor` (the one `mapPath` gate);
 * this module has no local filesystem access and no second path mapper.
 * `list` uses exactly one gated path: the candidate as `exec`'s `cwd`,
 * with a relative `find . -maxdepth 1 -mindepth 1 -print0` command —
 * never `ops.cwd()` joined with a second, un-gated remote path. Output is
 * NUL-delimited so names with whitespace or newlines survive intact.
 * Reads are capped at `MAX_SINGLE_FRAME_BYTES` by a bounded gated
 * `exec` (`head -c cap+1` from the candidate directory, relative
 * basename only) — never `ops.readFile`, which materializes the whole
 * file in the tunnel. Remote wire codes (`not_found`, `permission`, …)
 * and uncoded gate/permission errors are normalized to structured
 * `fileError` codes.
 *
 * @module scripts/pi-web/remote-files
 */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { MAX_SINGLE_FRAME_BYTES, type RemoteOps } from "../../agent/extensions/lib/remote-protocol.js";
import { decodeUtf8Capped, fileError, type FileAdapter, type FileEntry } from "./files.js";
import type { WorkspacePane } from "./workspace.js";

/** Quote one basename for a remote `bash -c` (single-quote style, same as remote-tunnel's shellQuote). */
function shellQuote(p: string): string {
	return `'${p.replace(/'/g, `'\\''`)}'`;
}

/** Only a `..` *segment* is an escape — `..data` is a valid in-root name. */
function isWithin(root: string, target: string): boolean {
	const rel = relative(root, target);
	if (rel === "") return true;
	if (isAbsolute(rel)) return false;
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !rel.startsWith("..\\");
}

/** The pane-cwd containment gate, checked before every remote operation. */
function candidateFor(pane: WorkspacePane, relativePath: string): string {
	if (pane.kind !== "pi") throw fileError("not-pi-pane", `pane ${pane.pane} is not a Pi pane`);
	if (!pane.cwd) throw fileError("path-outside-root", `pane ${pane.pane} has no cwd root`);
	const candidate = resolve(pane.cwd, relativePath ?? "");
	if (!isWithin(resolve(pane.cwd), candidate)) {
		throw fileError("path-outside-root", `${JSON.stringify(relativePath ?? "")} resolves outside the session cwd ${JSON.stringify(pane.cwd)}`);
	}
	return candidate;
}

/** Normalize ops errors (wire codes, raw gate messages) to fileError codes. */
function normalizeOpsError(err: unknown, fallback: string): Error & { code: string } {
	const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
	const message = err instanceof Error ? err.message : fallback;
	if (code === "path-outside-root") return fileError("path-outside-root", message);
	if (code === "not-pi-pane") return fileError("not-pi-pane", message);
	if (code === "listing-too-large") return fileError("listing-too-large", message);
	if (code === "permission" || code === "EACCES" || code === "EPERM" || code === "permission-denied") return fileError("permission-denied", fallback);
	if (code === "not_a_directory" || code === "ENOTDIR" || code === "not-a-directory") return fileError("not-a-directory", fallback);
	if (code === "is_a_directory" || code === "EISDIR" || code === "is-a-directory") return fileError("is-a-directory", fallback);
	if (code === "not_found" || code === "ENOENT" || code === "not-found") return fileError("not-found", fallback);
	if (/outside the roots/.test(message)) return fileError("path-outside-root", message);
	if (/permission denied|access denied|operation not permitted|EACCES|EPERM/i.test(message)) return fileError("permission-denied", fallback);
	if (/not a directory/i.test(message)) return fileError("not-a-directory", fallback);
	if (/is a directory/i.test(message)) return fileError("is-a-directory", fallback);
	if (/no such file/i.test(message) || /^not found/i.test(message) || message.includes("not found")) return fileError("not-found", fallback);
	return fileError("remote-failed", message);
}

/** Collect exec output, bounding both stdout and stderr at cap+1 bytes. */
function boundedCollector(cap: number): { chunks: Buffer[]; stderr: Buffer[]; pushStdout: (b: Buffer) => void; pushStderr: (b: Buffer) => void; stdoutOverflow: () => boolean } {
	const chunks: Buffer[] = [];
	const stderr: Buffer[] = [];
	let stdoutBytes = 0;
	let stderrBytes = 0;
	let overflow = false;
	const pushStdout = (b: Buffer): void => {
		if (stdoutBytes + b.length > cap) overflow = true;
		const room = cap + 1 - stdoutBytes;
		if (room <= 0) return;
		const slice = b.subarray(0, Math.min(b.length, room));
		stdoutBytes += slice.length;
		chunks.push(slice);
	};
	const pushStderr = (b: Buffer): void => {
		const room = cap + 1 - stderrBytes;
		if (room <= 0) return;
		const slice = b.subarray(0, Math.min(b.length, room));
		stderrBytes += slice.length;
		stderr.push(slice);
	};
	return { chunks, stderr, pushStdout, pushStderr, stdoutOverflow: () => overflow };
}

function capped(buf: Buffer, path: string): { path: string; text: string; truncated: boolean } {
	if (buf.length > MAX_SINGLE_FRAME_BYTES) {
		return { path, text: decodeUtf8Capped(buf.subarray(0, MAX_SINGLE_FRAME_BYTES), true), truncated: true };
	}
	return { path, text: decodeUtf8Capped(buf, false), truncated: false };
}

export function createRemoteFileAdapter(host: string, opsForHost: (host: string) => RemoteOps): FileAdapter {
	return {
		async list(pane, relativePath) {
			const candidate = candidateFor(pane, relativePath);
			const ops = opsForHost(host);
			try {
				if (!(await ops.isDirectory(candidate))) {
					throw fileError("not-a-directory", `${JSON.stringify(relativePath ?? "")} is not a directory`);
				}
				const collector = boundedCollector(MAX_SINGLE_FRAME_BYTES);
				const result = await ops.exec({
					command: "find . -maxdepth 1 -mindepth 1 -print0",
					cwd: candidate,
					timeoutSec: 20,
					onData: (b) => collector.pushStdout(b),
					onStderr: (b) => collector.pushStderr(b),
				});
				if (result.exitCode !== 0) {
					const detail = Buffer.concat(collector.stderr).toString("utf8").trim();
					throw new Error(detail || `find failed with exit code ${result.exitCode}`);
				}
				if (collector.stdoutOverflow()) {
					throw fileError("listing-too-large", `directory listing for ${JSON.stringify(relativePath ?? "")} exceeds ${MAX_SINGLE_FRAME_BYTES} bytes`);
				}
				const raw = Buffer.concat(collector.chunks).toString("utf8");
				if (raw.length > 0 && !raw.endsWith("\0")) {
					throw fileError("remote-failed", `truncated find output for ${JSON.stringify(relativePath ?? "")}`);
				}
				const entries: FileEntry[] = [];
				for (const segment of raw.split("\0")) {
					if (!segment) continue;
					const name = segment.startsWith("./") ? segment.slice(2) : segment;
					// `find . -maxdepth 1` yields only `./<name>`; anything else
					// is unsupported and refused rather than misparsed.
					if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
						throw fileError("remote-failed", `unsupported find entry: ${JSON.stringify(segment)}`);
					}
					const entryPath = relativePath ? join(relativePath, name) : name;
					const entryCandidate = resolve(pane.cwd!, entryPath);
					if (!isWithin(resolve(pane.cwd!), entryCandidate)) {
						throw fileError("path-outside-root", `${JSON.stringify(entryPath)} resolves outside the session cwd`);
					}
					entries.push({ name, path: entryPath, isDirectory: await ops.isDirectory(entryCandidate) });
				}
				entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
				return { root: candidate, entries };
			} catch (err) {
				if ((err as { code?: unknown })?.code === "not-pi-pane" || (err as { code?: unknown })?.code === "path-outside-root" || (err as { code?: unknown })?.code === "not-a-directory" || (err as { code?: unknown })?.code === "listing-too-large") throw err;
				throw normalizeOpsError(err, `cannot list: ${JSON.stringify(relativePath ?? "")}`);
			}
		},
		async read(pane, relativePath) {
			const candidate = candidateFor(pane, relativePath);
			const ops = opsForHost(host);
			try {
				if (await ops.isDirectory(candidate)) {
					throw fileError("is-a-directory", `${JSON.stringify(relativePath ?? "")} is a directory`);
				}
				const dir = dirname(candidate);
				const base = basename(candidate);
				if (base === "" || base === "." || base === "..") {
					throw fileError("path-outside-root", `${JSON.stringify(relativePath ?? "")} resolves outside the session cwd`);
				}
				// Bounded gated read: the candidate directory is the exec
				// cwd (the one mapPath gate), and only the relative basename
				// is named, so at most cap+1 bytes ever cross the tunnel.
				const collector = boundedCollector(MAX_SINGLE_FRAME_BYTES);
				const result = await ops.exec({
					command: `head -c ${MAX_SINGLE_FRAME_BYTES + 1} -- ${shellQuote(base)}`,
					cwd: dir,
					timeoutSec: 20,
					onData: (b) => collector.pushStdout(b),
					onStderr: (b) => collector.pushStderr(b),
				});
				if (result.exitCode !== 0) {
					const detail = Buffer.concat(collector.stderr).toString("utf8").trim();
					throw new Error(detail || `head failed with exit code ${result.exitCode}`);
				}
				return capped(Buffer.concat(collector.chunks), candidate);
			} catch (err) {
				if ((err as { code?: unknown })?.code === "not-pi-pane" || (err as { code?: unknown })?.code === "path-outside-root" || (err as { code?: unknown })?.code === "is-a-directory") throw err;
				throw normalizeOpsError(err, `cannot read: ${JSON.stringify(relativePath ?? "")}`);
			}
		},
	};
}
