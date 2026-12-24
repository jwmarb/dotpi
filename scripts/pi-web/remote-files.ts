/**
 * remote-files — the remote read-only file adapter.
 *
 * Every path goes through the injected `opsFor` (the one `mapPath` gate);
 * this module has no local filesystem access and no second path mapper, so
 * an out-of-root path fails loudly at the gate and never falls back to a
 * local read. Immediate children come from the spike-measured operation
 * (fixtures/remote-files-spike.json): `exec`
 * `find <dir> -maxdepth 1 -mindepth 1 | sort` — `glob`/`find` return
 * files only, recursively, and depth-1 filtering misses subdirectories.
 * Reads are capped at `MAX_SINGLE_FRAME_BYTES`, like the local adapter.
 *
 * @module scripts/pi-web/remote-files
 */
import { join, resolve } from "node:path";

import { MAX_SINGLE_FRAME_BYTES, type RemoteOps } from "../../agent/extensions/lib/remote-protocol.js";
import { fileError, type FileAdapter, type FileEntry } from "./files.js";
import type { WorkspacePane } from "./workspace.js";

function shellQuote(p: string): string {
	return `'${p.replace(/'/g, `'\\''`)}'`;
}

function capped(buf: Buffer, path: string): { path: string; text: string; truncated: boolean } {
	if (buf.length > MAX_SINGLE_FRAME_BYTES) {
		return { path, text: buf.subarray(0, MAX_SINGLE_FRAME_BYTES).toString("utf8"), truncated: true };
	}
	return { path, text: buf.toString("utf8"), truncated: false };
}

export function createRemoteFileAdapter(host: string, opsForHost: (host: string) => RemoteOps): FileAdapter {
	return {
		async list(pane, relativePath) {
			if (pane.kind !== "pi") throw fileError("not-pi-pane", `pane ${pane.pane} is not a Pi pane`);
			if (!pane.cwd) throw fileError("path-outside-root", `pane ${pane.pane} has no cwd root`);
			const candidate = resolve(pane.cwd, relativePath ?? "");
			const ops = opsForHost(host);
			// The gate (`mapPath`, inside ops) refuses out-of-root paths here;
			// propagate its error rather than falling back to a local read.
			if (!(await ops.isDirectory(candidate))) {
				throw fileError("not-a-directory", `${JSON.stringify(relativePath ?? "")} is not a directory`);
			}
			const liveCwd = await ops.cwd();
			const remoteDir = relativePath ? liveCwd.replace(/\/+$/, "") + "/" + relativePath.split(/[\\/]/).filter(Boolean).join("/") : liveCwd;
			const chunks: Buffer[] = [];
			const result = await ops.exec({
				command: `find ${shellQuote(remoteDir)} -maxdepth 1 -mindepth 1 | sort`,
				cwd: pane.cwd,
				timeoutSec: 20,
				onData: (b) => chunks.push(b),
			});
			if (result.exitCode !== 0) throw fileError("remote-list-failed", `find failed with exit code ${result.exitCode}`);
			const lines = Buffer.concat(chunks).toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
			const entries: FileEntry[] = [];
			for (const line of lines) {
				const name = line.split("/").filter(Boolean).at(-1) ?? line;
				const entryPath = relativePath ? join(relativePath, name) : name;
				entries.push({ name, path: entryPath, isDirectory: await ops.isDirectory(resolve(pane.cwd, entryPath)) });
			}
			entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			return { root: candidate, entries };
		},
		async read(pane, relativePath) {
			if (pane.kind !== "pi") throw fileError("not-pi-pane", `pane ${pane.pane} is not a Pi pane`);
			if (!pane.cwd) throw fileError("path-outside-root", `pane ${pane.pane} has no cwd root`);
			const candidate = resolve(pane.cwd, relativePath ?? "");
			const ops = opsForHost(host);
			return capped(await ops.readFile(candidate), candidate);
		},
	};
}
