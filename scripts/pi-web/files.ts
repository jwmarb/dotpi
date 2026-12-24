/**
 * files — the local read-only file adapter.
 *
 * Root is the Pi pane's `cwd`. Every operation is read-only: `list` shows
 * immediate children only (sorted by name), `read` returns text capped at
 * `MAX_SINGLE_FRAME_BYTES` (`truncated: true` past the cap). Containment is
 * enforced on the canonical target: `path.resolve` first, then `realpath`,
 * and every later filesystem touch operates on the verified real path with
 * bigint device/inode identity — fail closed when `ino` is 0 or when the
 * identity differs. `read` re-proves canonical containment and identity
 * after opening and again after reading, through the descriptor. `list`
 * enumerates through `opendirSync`/`Dir.readSync` and then re-proves
 * canonical containment and bigint identity after enumeration; a persistent
 * swap refuses the result.
 *
 * Residual risk (documented, not hidden): `node:fs` cannot guarantee full
 * Windows ABA race freedom. A same-user writer that swaps and restores a
 * path between a check and the post-enumeration recheck can still leave a
 * `Dir` handle (which has no public `fd`/`fstat` in Node/Bun, so its
 * identity cannot be proved from the handle) enumerating the restored
 * directory, and `Dirent` flags are point-in-time observations of the
 * enumeration, not race-free proofs. Entry flags therefore never follow
 * symlinks during `list`: symlink and unknown-type entries are reported
 * as `isDirectory: false`, and actual traversal is left to the contained
 * `list`/`read` calls. A Windows FFI or native helper is required only
 * for an untrusted local writer threat model.
 *
 * A non-Pi pane (`kind !== "pi"`) is refused before the filesystem is touched.
 *
 * @module scripts/pi-web/files
 */
import { closeSync, fstatSync, opendirSync, openSync, readSync, realpathSync, statSync, type BigIntStats, type Dir, type Dirent } from "node:fs";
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

/**
 * The synchronous fs surface the adapter uses. Production uses node:fs;
 * tests inject a wrapper to swap a canonical target *between* the
 * adapter's own calls within a single operation (the calls are
 * synchronous, so an external actor cannot interleave).
 */
export interface LocalFs {
	realpathSync: typeof realpathSync;
	statSync: typeof statSync;
	openSync: typeof openSync;
	fstatSync: typeof fstatSync;
	closeSync: typeof closeSync;
	readSync: typeof readSync;
	opendirSync: typeof opendirSync;
}

const nodeFs: LocalFs = { realpathSync, statSync, openSync, fstatSync, closeSync, readSync, opendirSync };

/** A structured refusal carried as an Error with a machine-readable `code`. */
export function fileError(code: string, message: string): Error & { code: string } {
	const err = new Error(`${code}: ${message}`) as Error & { code: string };
	err.code = code;
	return err;
}

/**
 * Normalize a raw fs error (`ENOENT`, `EACCES`, …) into a structured
 * fileError. Directory and permission errors are normalized consistently
 * whether they arrive as a code or as an uncoded message: `EISDIR` /
 * "is a directory" → `is-a-directory`, `ENOTDIR` / "not a directory" →
 * `not-a-directory`, `EACCES`/`EPERM` / permission / "operation not
 * permitted" → `permission-denied`, `ENOENT` / "no such file" →
 * `not-found`. Other unexpected failures become `files-failed`.
 */
export function fsError(err: unknown, fallback: string): Error & { code: string } {
	const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
	const message = err instanceof Error ? err.message : fallback;
	if (code === "EISDIR" || code === "is_a_directory" || /is a directory/i.test(message)) return fileError("is-a-directory", fallback);
	if (code === "ENOTDIR" || code === "not_a_directory" || /not a directory/i.test(message)) return fileError("not-a-directory", fallback);
	if (code === "EACCES" || code === "EPERM" || code === "permission" || /permission denied|access denied|operation not permitted|EACCES|EPERM/i.test(message)) return fileError("permission-denied", fallback);
	if (code === "ENOENT" || code === "not_found" || /no such file/i.test(message)) return fileError("not-found", fallback);
	return fileError("files-failed", message);
}
/** Only a `..` *segment* is an escape — `..data` is a valid in-root name. */
function isWithin(root: string, target: string): boolean {
	const rel = relative(root, target);
	if (rel === "") return true;
	if (isAbsolute(rel)) return false;
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !rel.startsWith("..\\");
}
/** Bigint device/inode identity: fail closed when `ino` is 0 or differs. */
function assertUsableIdentity(st: BigIntStats, label: string): void {
	if (st.ino === 0n) throw fileError("path-outside-root", `${label} has inode 0 — identity cannot be verified`);
}
function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
	return a.ino !== 0n && b.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}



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
	/** Lexical root (`resolve(pane.cwd)`), for canonical rechecks. */
	root: string;
	/** Lexical target (`resolve(root, relative)`), for canonical rechecks. */
	target: string;
	/** Canonical root (realpath of the pane cwd). */
	realRoot: string;
	/** Canonical target (realpath of the resolved lexical path). */
	realTarget: string;
	/** Stat of the canonical target, captured at verification time. */
	stat: BigIntStats;
}

function resolveTarget(pane: WorkspacePane, relativePath: string, fs: LocalFs): ResolvedTarget {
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
		realRoot = fs.realpathSync(root);
		realTarget = fs.realpathSync(target);
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(relativePath ?? "")}`);
	}
	if (!isWithin(realRoot, realTarget)) {
		throw fileError("path-outside-root", `${JSON.stringify(relativePath ?? "")} resolves (via symlink) outside the session cwd`);
	}
	let stat: BigIntStats;
	try {
		stat = fs.statSync(realTarget, { bigint: true });
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(relativePath ?? "")}`);
	}
	assertUsableIdentity(stat, JSON.stringify(realTarget));
	return { root, target, realRoot, realTarget, stat };
}

/**
 * Open the canonical target and verify the descriptor still names the
 * verified inode. A symlink swapped after `resolveTarget` cannot pass:
 * the canonical path has no symlink components, and any replacement of
 * the final file fails the identity check.
 */
function openVerified(resolved: ResolvedTarget, fs: LocalFs): number {
	let fd: number;
	try {
		fd = fs.openSync(resolved.realTarget, "r");
	} catch (err) {
		throw fsError(err, `cannot open: ${JSON.stringify(resolved.realTarget)}`);
	}
	try {
		const st = fs.fstatSync(fd, { bigint: true });
		assertUsableIdentity(st, JSON.stringify(resolved.realTarget));
		if (!sameIdentity(st, resolved.stat)) {
			fs.closeSync(fd);
			throw fileError("path-outside-root", `${JSON.stringify(resolved.realTarget)} changed after containment verification`);
		}
		return fd;
	} catch (err) {
		try { fs.closeSync(fd); } catch { /* already closed */ }
		if ((err as { code?: unknown }).code === "path-outside-root") throw err;
		throw fsError(err, `cannot open: ${JSON.stringify(resolved.realTarget)}`);
	}
}

/**
 * Re-prove, after an open/enumeration, that the lexical target still
 * canonicalizes to the verified real path inside the verified real root,
 * and that the open descriptor still names the fresh stat of that path.
 * A canonical target replaced between the first `realpath`/`stat` and
 * the open (so `stat` and `open` both saw the replacement) is caught
 * here: the second `realpath` sees the replacement's canonical path.
 */
function recheckAfterOpen(resolved: ResolvedTarget, fd: number, fs: LocalFs): void {
	let realRoot: string;
	let realTarget: string;
	try {
		realRoot = fs.realpathSync(resolved.root);
		realTarget = fs.realpathSync(resolved.target);
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(resolved.target)}`);
	}
	if (!isWithin(realRoot, realTarget)) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.target)} resolves (via symlink) outside the session cwd after verification`);
	}
	if (realRoot !== resolved.realRoot || realTarget !== resolved.realTarget) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.target)} changed after containment verification`);
	}
	let fresh: BigIntStats;
	try {
		fresh = fs.statSync(realTarget, { bigint: true });
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(resolved.target)}`);
	}
	assertUsableIdentity(fresh, JSON.stringify(realTarget));
	if (!sameIdentity(fresh, resolved.stat)) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.target)} changed after containment verification`);
	}
	let st: BigIntStats;
	try {
		st = fs.fstatSync(fd, { bigint: true });
	} catch (err) {
		throw fsError(err, `cannot open: ${JSON.stringify(resolved.realTarget)}`);
	}
	assertUsableIdentity(st, JSON.stringify(resolved.realTarget));
	if (!sameIdentity(st, fresh)) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.realTarget)} changed after containment verification`);
	}
}

/**
 * Re-prove canonical containment and bigint identity after enumeration.
 * `Dir` has no public `fd`/`fstat`, so the directory stream's identity
 * cannot be proved from the handle; this path-based recheck refuses a
 * persistent swap (the fresh stat differs from the verified stat or the
 * canonical path moved). A swap-and-restore before this recheck is the
 * documented residual ABA risk.
 */
function recheckAfterEnumeration(resolved: ResolvedTarget, fs: LocalFs): void {
	let realRoot: string;
	let realTarget: string;
	try {
		realRoot = fs.realpathSync(resolved.root);
		realTarget = fs.realpathSync(resolved.target);
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(resolved.target)}`);
	}
	if (!isWithin(realRoot, realTarget)) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.target)} resolves (via symlink) outside the session cwd after enumeration`);
	}
	if (realRoot !== resolved.realRoot || realTarget !== resolved.realTarget) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.target)} changed after containment verification`);
	}
	let fresh: BigIntStats;
	try {
		fresh = fs.statSync(realTarget, { bigint: true });
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(resolved.target)}`);
	}
	assertUsableIdentity(fresh, JSON.stringify(realTarget));
	if (!sameIdentity(fresh, resolved.stat)) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.target)} changed after containment verification`);
	}
}


export function createLocalFileAdapter(fs: LocalFs = nodeFs): FileAdapter {
	return {
		async list(pane, relativePath) {
			const resolved = resolveTarget(pane, relativePath, fs);
			if (!resolved.stat.isDirectory()) throw fileError("not-a-directory", `${JSON.stringify(relativePath ?? "")} is not a directory`);
			// Enumerate through `opendirSync`/`Dir.readSync`, then re-prove
			// canonical containment + bigint identity after enumeration. No
			// separate fd is opened: `Dir` has no public `fd`/`fstat`, so an
			// fd would not prove the directory stream's identity.
			let dirents: Dirent[];
			try {
				let dir: Dir;
				try {
					dir = fs.opendirSync(resolved.realTarget);
				} catch (err) {
					throw fsError(err, `cannot list: ${JSON.stringify(relativePath ?? "")}`);
				}
				try {
					dirents = [];
					for (;;) {
						let entry: Dirent | null;
						try {
							entry = dir.readSync();
						} catch (err) {
							throw fsError(err, `cannot list: ${JSON.stringify(relativePath ?? "")}`);
						}
						if (entry === null) break;
						dirents.push(entry);
					}
				} finally {
					try { dir.closeSync(); } catch { /* already closed */ }
				}
				recheckAfterEnumeration(resolved, fs);
			} catch (err) {
				// fsError results and structured refusals pass through;
				// anything else is a raw enumeration failure.
				if ((err as { code?: unknown }).code === "path-outside-root" || (err as { code?: unknown }).code === "is-a-directory" || (err as { code?: unknown }).code === "not-a-directory" || (err as { code?: unknown }).code === "permission-denied" || (err as { code?: unknown }).code === "not-found" || (err as { code?: unknown }).code === "files-failed") throw err;
				throw fsError(err, `cannot list: ${JSON.stringify(relativePath ?? "")}`);
			}
			const entries: FileEntry[] = [];
			for (const dirent of dirents) {
				const entryPath = relativePath ? join(relativePath, dirent.name) : dirent.name;
				// Point-in-time `Dirent` flags: never follow symlink or
				// unknown-type entries; report them as non-directories and
				// leave traversal to the contained list/read calls.
				const isDirectory = !dirent.isSymbolicLink() && dirent.isDirectory();
				entries.push({ name: dirent.name, path: entryPath, isDirectory });
			}
			entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			return { root: resolved.realTarget, entries };
		},
		async read(pane, relativePath) {
			const resolved = resolveTarget(pane, relativePath, fs);
			if (resolved.stat.isDirectory()) throw fileError("is-a-directory", `${JSON.stringify(relativePath ?? "")} is a directory`);
			const fd = openVerified(resolved, fs);
			try {
				// Re-prove containment + identity after the open, before
				// reading through the descriptor: a swap between the first
				// realpath/stat and the open is caught here.
				recheckAfterOpen(resolved, fd, fs);
				let st: BigIntStats;
				try {
					st = fs.fstatSync(fd, { bigint: true });
				} catch (err) {
					throw fsError(err, `cannot open: ${JSON.stringify(resolved.realTarget)}`);
				}
				assertUsableIdentity(st, JSON.stringify(resolved.realTarget));
				if (st.isDirectory()) throw fileError("is-a-directory", `${JSON.stringify(relativePath ?? "")} is a directory`);
				// Bounded read: fetch at most cap + 1 bytes so truncation is
				// detected without materializing the whole file.
				const chunks: Buffer[] = [];
				let total = 0;
				const chunk = Buffer.alloc(Math.min(65536, MAX_SINGLE_FRAME_BYTES + 1));
				while (total <= MAX_SINGLE_FRAME_BYTES) {
					const want = Math.min(chunk.length, MAX_SINGLE_FRAME_BYTES + 1 - total);
					const n = fs.readSync(fd, chunk, 0, want, null);
					if (n === 0) break;
					chunks.push(Buffer.from(chunk.subarray(0, n)));
					total += n;
					if (total > MAX_SINGLE_FRAME_BYTES) break;
				}
				// Re-prove containment + identity after reading, through the
				// descriptor: a swap during the read loop refuses the result.
				recheckAfterOpen(resolved, fd, fs);
				const buf = Buffer.concat(chunks);
				if (buf.length > MAX_SINGLE_FRAME_BYTES) {
					return { path: resolved.realTarget, text: decodeUtf8Capped(buf.subarray(0, MAX_SINGLE_FRAME_BYTES), true), truncated: true };
				}
				return { path: resolved.realTarget, text: decodeUtf8Capped(buf, false), truncated: false };
			} finally {
				fs.closeSync(fd);
			}
		},
	};
}
