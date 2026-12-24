/**
 * files — the local read-only file adapter.
 *
 * Root is the Pi pane's `cwd`. Every operation is read-only: `list` shows
 * immediate children only (sorted by name), `read` returns text capped at
 * `MAX_SINGLE_FRAME_BYTES` (`truncated: true` past the cap). Containment is
 * enforced twice — `path.resolve` first, then `realpath` — so a symlink
 * escaping the root is refused exactly like a `../` escape, before any
 * file is read. A non-Pi pane (`kind !== "pi"`) is refused before the
 * filesystem is touched.
 *
 * @module scripts/pi-web/files
 */
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, isAbsolute, relative, resolve } from "node:path";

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

function isWithin(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The resolved target, after both containment checks. */
function resolveTarget(pane: WorkspacePane, relativePath: string): string {
	if (pane.kind !== "pi") throw fileError("not-pi-pane", `pane ${pane.pane} is not a Pi pane`);
	if (!pane.cwd) throw fileError("path-outside-root", `pane ${pane.pane} has no cwd root`);
	const root = resolve(pane.cwd);
	const target = resolve(root, relativePath ?? "");
	if (!isWithin(root, target)) {
		throw fileError("path-outside-root", `${JSON.stringify(relativePath ?? "")} resolves outside the session cwd ${JSON.stringify(root)}`);
	}
	// Realpath containment: a symlink (or symlinked parent) escaping the
	// root fails here, before any read. A missing target is not-found,
	// not an escape — the lexical check above already bounded it.
	let realRoot: string;
	let realTarget: string;
	try {
		realRoot = realpathSync(root);
		realTarget = realpathSync(target);
	} catch {
		throw fileError("not-found", `no such path: ${JSON.stringify(relativePath ?? "")}`);
	}
	if (!isWithin(realRoot, realTarget)) {
		throw fileError("path-outside-root", `${JSON.stringify(relativePath ?? "")} resolves (via symlink) outside the session cwd`);
	}
	return target;
}

export function createLocalFileAdapter(): FileAdapter {
	return {
		async list(pane, relativePath) {
			const target = resolveTarget(pane, relativePath);
			let stat;
			try {
				stat = statSync(target);
			} catch {
				throw fileError("not-found", `no such directory: ${JSON.stringify(relativePath ?? "")}`);
			}
			if (!stat.isDirectory()) throw fileError("not-a-directory", `${JSON.stringify(relativePath ?? "")} is not a directory`);
			const entries: FileEntry[] = readdirSync(target, { withFileTypes: true })
				.map((entry) => ({
					name: entry.name,
					path: relativePath ? join(relativePath, entry.name) : entry.name,
					isDirectory: entry.isDirectory(),
				}))
				.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			return { root: target, entries };
		},
		async read(pane, relativePath) {
			const target = resolveTarget(pane, relativePath);
			let stat;
			try {
				stat = statSync(target);
			} catch {
				throw fileError("not-found", `no such file: ${JSON.stringify(relativePath ?? "")}`);
			}
			if (stat.isDirectory()) throw fileError("is-a-directory", `${JSON.stringify(relativePath ?? "")} is a directory`);
			const buf = readFileSync(target);
			if (buf.length > MAX_SINGLE_FRAME_BYTES) {
				return { path: target, text: buf.subarray(0, MAX_SINGLE_FRAME_BYTES).toString("utf8"), truncated: true };
			}
			return { path: target, text: buf.toString("utf8"), truncated: false };
		},
	};
}
