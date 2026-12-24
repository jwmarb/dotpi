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
 * `list` enumerates through a verified `opendirSync`/`Dir` handle and then
 * re-proves canonical containment and descriptor identity *after*
 * enumeration before returning; entry `isDirectory` flags are race-safe too
 * (non-symlink entries read the `Dirent` from the verified handle, symlink
 * entries are opened and re-checked). A non-Pi pane (`kind !== "pi"`) is
 * refused before the filesystem is touched.
 *
 * @module scripts/pi-web/files
 */
import { closeSync, fstatSync, opendirSync, openSync, readSync, realpathSync, statSync, type Dir, type Dirent, type Stats } from "node:fs";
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
	stat: Stats;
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
	let stat: Stats;
	try {
		stat = fs.statSync(realTarget);
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(relativePath ?? "")}`);
	}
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
		const st = fs.fstatSync(fd);
		if (st.dev !== resolved.stat.dev || st.ino !== resolved.stat.ino) {
			fs.closeSync(fd);
			throw fileError("path-outside-root", `${JSON.stringify(resolved.realTarget)} changed after containment verification`);
		}
		return fd;
	} catch (err) {
		if ((err as { code?: unknown }).code === "path-outside-root") throw err;
		try { fs.closeSync(fd); } catch { /* already closed */ }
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
	let fresh: Stats;
	try {
		fresh = fs.statSync(realTarget);
	} catch (err) {
		throw fsError(err, `no such path: ${JSON.stringify(resolved.target)}`);
	}
	const st = fs.fstatSync(fd);
	if (st.dev !== fresh.dev || st.ino !== fresh.ino) {
		throw fileError("path-outside-root", `${JSON.stringify(resolved.realTarget)} changed after containment verification`);
	}
}

/**
 * Race-safe `isDirectory` for a symlink entry: resolve it, open the
 * canonical target, then re-prove the entry still canonicalizes to
 * that path (identity-checked against the descriptor). A target
 * replaced between the first `realpath` and the open/`stat` refuses
 * the whole listing rather than reporting the replacement's type.
 * Escaping symlinks are reported as files, never followed.
 */
function symlinkEntryIsDirectory(resolved: ResolvedTarget, entryPath: string, fs: LocalFs): boolean {
	let realEntry: string;
	try {
		realEntry = fs.realpathSync(entryPath);
	} catch {
		return false;
	}
	if (!isWithin(resolved.realRoot, realEntry)) return false;
	let fd: number;
	try {
		fd = fs.openSync(realEntry, "r");
	} catch {
		return false;
	}
	try {
		let realEntry2: string;
		try {
			realEntry2 = fs.realpathSync(entryPath);
		} catch (err) {
			throw fsError(err, `no such path: ${JSON.stringify(entryPath)}`);
		}
		if (!isWithin(resolved.realRoot, realEntry2) || realEntry2 !== realEntry) {
			throw fileError("path-outside-root", `${JSON.stringify(entryPath)} changed after containment verification`);
		}
		let fresh: Stats;
		try {
			fresh = fs.statSync(realEntry2);
		} catch (err) {
			throw fsError(err, `no such path: ${JSON.stringify(entryPath)}`);
		}
		const st = fs.fstatSync(fd);
		if (st.dev !== fresh.dev || st.ino !== fresh.ino) {
			throw fileError("path-outside-root", `${JSON.stringify(realEntry)} changed after containment verification`);
		}
		return st.isDirectory();
	} finally {
		try { fs.closeSync(fd); } catch { /* already closed */ }
	}
}

export function createLocalFileAdapter(fs: LocalFs = nodeFs): FileAdapter {
	return {
		async list(pane, relativePath) {
			const resolved = resolveTarget(pane, relativePath, fs);
			if (!resolved.stat.isDirectory()) throw fileError("not-a-directory", `${JSON.stringify(relativePath ?? "")} is not a directory`);
			// Enumerate through a verified directory handle, then re-prove
			// canonical containment + descriptor identity after enumeration:
			// a directory swapped between the verified open and the
			// enumeration refuses the result.
			const fd = openVerified(resolved, fs);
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
						const entry = dir.readSync();
						if (entry === null) break;
						dirents.push(entry);
					}
				} finally {
					try { dir.closeSync(); } catch { /* already closed */ }
				}
				recheckAfterOpen(resolved, fd, fs);
			} finally {
				fs.closeSync(fd);
			}
			const entries: FileEntry[] = [];
			for (const dirent of dirents) {
				const entryPath = relativePath ? join(relativePath, dirent.name) : dirent.name;
				let isDirectory: boolean;
				if (dirent.isSymbolicLink()) {
					isDirectory = symlinkEntryIsDirectory(resolved, join(resolved.realTarget, dirent.name), fs);
				} else if (dirent.isDirectory() || dirent.isFile()) {
					// The Dirent comes from the verified handle: no path
					// lookup, so no TOCTOU between enumeration and flag.
					isDirectory = dirent.isDirectory();
				} else {
					// Unknown d_type: fall back to the race-safe open/recheck.
					isDirectory = symlinkEntryIsDirectory(resolved, join(resolved.realTarget, dirent.name), fs);
				}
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
				const st = fs.fstatSync(fd);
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
