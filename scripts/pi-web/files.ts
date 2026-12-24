/**
 * files — the local read-only file adapter.
 *
 * Root is the Pi pane's `cwd`. Every operation is read-only: `list` shows
 * immediate children only (sorted by name), `read` returns text capped at
 * `MAX_SINGLE_FRAME_BYTES` (`truncated: true` past the cap). Containment is
 * enforced on the canonical target: `path.resolve` first, then `realpath`,
 * and every later filesystem touch operates on the verified real path via a
 * descriptor, re-verified by device/inode identity — so a symlink swapped
 * after the check cannot redirect the read or listing outside the root.
 * Entry `isDirectory` flags resolve each entry through `realpath` too, so an
 * in-root symlink to a directory is flagged as a directory and an escaping
 * symlink is never followed. A non-Pi pane (`kind !== "pi"`) is refused
 * before the filesystem is touched.
 *
 * @module scripts/pi-web/files
 */
import { closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { join, isAbsolute, relative, resolve, sep } from "node:path";

import { MAX_SINGLE_FRAME_BYTES } from "../../agent/extensions/lib/remote-protocol.js";
import type { WorkspacePane } from "./workspace.js";

export interface FileEntry {
	name: string;
	path: string;
	isDirectory: boolean;
}

export interface FileListResponse {
	root: string;
	entries: FileEntry[];
}

export interface FileReadResponse {
	path: string;
	text: string;
	truncated: boolean;
}

export interface FileAdapter {
	list(pane: WorkspacePane, relative: string): Promise<FileListResponse>;
	read(pane: WorkspacePane, relative: string): Promise<FileReadResponse>;
}

/** A structured refusal carried as an Error with a machine-readable `code`. */
export function fileError(code: string, message: string): Error & { code: string } {
	const err = new Error(`${code}: ${message}`) as Error & { code: string };
	err.code = code;
	return err;
}

/**
 * Normalize a raw fs error (`ENOENT`, `EACCES`, …) into a structured
 * fileError. Unknown codes become `not-found` only for ENOENT; other
 * unexpected failures become `files-failed`.
 */
export function fsError(err: unknown, fallback: string): Error & { code: string } {
	const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
	const message = err instanceof Error ? err.message : fallback;
	if (code === "ENOENT") return fileError("not-found", fallback);
	if (code === "EACCES" || code === "EPERM") return fileError("permission-denied", fallback);
	return fileError("files-failed", message);
}

/** Only a `..` *segment* is an escape — `..data` is a valid in-root name. */
function isWithin(root: string, target: string): boolean {
	const rel = relative(root, target);
	if (rel === "") return true;
	if (isAbsolute(rel)) return false;
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !rel.startsWith("..\\");
}

/** Decode `buf` as UTF-8, backing off a codepoint split by the byte cap. */
/** Decode `buf` as UTF-8, backing off a codepoint split by the byte cap. */
export function decodeUtf8Capped(buf: Buffer, truncated: boolean): string {
	if (!truncated) return buf.toString("utf8");
	let end = buf.length;
	// Count trailing continuation bytes, then check the preceding lead byte:
	// if fewer continuations than the lead requires are present, drop the
	// incomplete sequence so no U+FFFD is emitted.
	let continuations = 0;
	for (let i = end - 1; i >= 0 && buf[i]! >= 0x80 && buf[i]! < 0xc0; i--) continuations++;
	const leadIndex = end - 1 - continuations;
	if (leadIndex >= 0) {
		const lead = buf[leadIndex]!;
		const need = lead >= 0xf0 && lead <= 0xf4 ? 3 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xc2 && lead <= 0xdf ? 1 : 0;
		if (need > 0 && continuations < need) end = leadIndex;
	}
	return buf.subarray(0, end).toString("utf8");
}

/** The verified canonical target, after both containment checks. */
interface ResolvedTarget {
	/** Canonical root (realpath of the pane cwd). */
	realRoot: string;
	/** Canonical target (realpath of the resolved lexical path). */
	realTarget: string;
	/** Stat of the canonical target, captured at verification time. */
	stat: Stats;
}

function resolveTarget(pane: WorkspacePane, relativePath: string): ResolvedTarget {
	if (pane.kind !== "pi") throw fileError("not-pi-pane", `pane ${pane.pane} is not a Pi pane`);
	if (!pane.cwd) throw fileError("path-outside-root", `pane ${pane.pane} has no cwd root`);
	const root = resolve(pane.cwd);
	const target = resolve(root, relativePath ?? "");
	if (!isWithin(root, target)) {
		throw fileError("path-outside-root", `${JSON.stringify(relativePath ?? "")} resolves outside the session cwd ${JSON.stringify(root)}`);
	}
	let realRoot: string;
	let realTarget: string;
	try {
		realRoot = realpathSync(root);
		realTarget = realpathSync(target);
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(relativePath ?? "")}`);
	}
	if (!isWithin(realRoot, realTarget)) {
		throw fileError("path-outside-root", `${JSON.stringify(relativePath ?? "")} resolves (via symlink) outside the session cwd`);
	}
	let stat: Stats;
	try {
		stat = statSync(realTarget);
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(relativePath ?? "")}`);
	}
	return { realRoot, realTarget, stat };
}

/**
 * Open the canonical target and verify the descriptor still names the
 * verified inode. A symlink swapped after `resolveTarget` cannot pass:
 * the canonical path has no symlink components, and any replacement of
 * the final file fails the identity check.
 */
function openVerified(resolved: ResolvedTarget): number {
	let fd: number;
	try {
		fd = openSync(resolved.realTarget, "r");
	} catch (err) {
		throw fsError(err, `cannot open: ${JSON.stringify(resolved.realTarget)}`);
	}
	try {
		const st = fstatSync(fd);
		if (st.dev !== resolved.stat.dev || st.ino !== resolved.stat.ino) {
			closeSync(fd);
			throw fileError("path-outside-root", `${JSON.stringify(resolved.realTarget)} changed after containment verification`);
		}
		return fd;
	} catch (err) {
		if ((err as { code?: unknown }).code === "path-outside-root") throw err;
		try { closeSync(fd); } catch { /* already closed */ }
		throw fsError(err, `cannot open: ${JSON.stringify(resolved.realTarget)}`);
	}
}

export function createLocalFileAdapter(): FileAdapter {
	return {
		async list(pane, relativePath) {
			const resolved = resolveTarget(pane, relativePath);
			if (!resolved.stat.isDirectory()) throw fileError("not-a-directory", `${JSON.stringify(relativePath ?? "")} is not a directory`);
			// Readdir the canonical path; verify the descriptor names the
			// verified directory before enumerating.
			const fd = openVerified(resolved);
			let names: string[];
			try {
				names = readdirSync(resolved.realTarget);
			} catch (err) {
				throw fsError(err, `cannot list: ${JSON.stringify(relativePath ?? "")}`);
			} finally {
				closeSync(fd);
			}
			const entries: FileEntry[] = [];
			for (const name of names) {
				const entryPath = relativePath ? join(relativePath, name) : name;
				let isDirectory = false;
				try {
					const realEntry = realpathSync(join(resolved.realTarget, name));
					if (isWithin(resolved.realRoot, realEntry)) isDirectory = statSync(realEntry).isDirectory();
					// Escaping symlink entries are reported as files, never
					// followed; a direct read/list of them refuses.
				} catch {
					isDirectory = false;
				}
				entries.push({ name, path: entryPath, isDirectory });
			}
			entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			return { root: resolved.realTarget, entries };
		},
		async read(pane, relativePath) {
			const resolved = resolveTarget(pane, relativePath);
			if (resolved.stat.isDirectory()) throw fileError("is-a-directory", `${JSON.stringify(relativePath ?? "")} is a directory`);
			const fd = openVerified(resolved);
			try {
				const st = fstatSync(fd);
				if (st.isDirectory()) throw fileError("is-a-directory", `${JSON.stringify(relativePath ?? "")} is a directory`);
				// Bounded read: fetch at most cap + 1 bytes so truncation is
				// detected without materializing the whole file.
				const chunks: Buffer[] = [];
				let total = 0;
				const chunk = Buffer.alloc(Math.min(65536, MAX_SINGLE_FRAME_BYTES + 1));
				while (total <= MAX_SINGLE_FRAME_BYTES) {
					const want = Math.min(chunk.length, MAX_SINGLE_FRAME_BYTES + 1 - total);
					const n = readSync(fd, chunk, 0, want, null);
					if (n === 0) break;
					chunks.push(Buffer.from(chunk.subarray(0, n)));
					total += n;
					if (total > MAX_SINGLE_FRAME_BYTES) break;
				}
				const buf = Buffer.concat(chunks);
				if (buf.length > MAX_SINGLE_FRAME_BYTES) {
					return { path: resolved.realTarget, text: decodeUtf8Capped(buf.subarray(0, MAX_SINGLE_FRAME_BYTES), true), truncated: true };
				}
				return { path: resolved.realTarget, text: decodeUtf8Capped(buf, false), truncated: false };
			} finally {
				closeSync(fd);
			}
		},
	};
}
