/**
 * The per-process tunnel states file: one grammar, two processes.
 *
 * Every pi process with `remoteAgent` configured publishes its whole tunnel
 * registry to `<statesDir>/<pid>.json` on every state change, so a board in one
 * session can show the hosts OTHER live sessions have tunneled. The file is the
 * whole protocol: this module owns its path, its name grammar, its atomic
 * write, and the merge that turns N files into one row per host.
 *
 * The writer is `lib/remote-tunnel.ts`'s `notify` funnel (the one funnel every
 * transition passes through); the reader is the kanban extension's
 * `refreshHosts`. `board.ts` stays read-only — the rows travel in the
 * projection, not through a second file reader.
 *
 * Path rule (plan decision 2): `$XDG_RUNTIME_DIR/pi-remote/tunnels`, else
 * `<agentDir>/cache/pi-remote/tunnels` — never a world-writable shared `/tmp`,
 * which `lib/runtime.ts:68-71` rejects for the same reason (another user could
 * pre-create the directory and choose what lands in it).
 *
 * Liveness rule (plan decision 4): a file is trusted while its pid is alive,
 * not by timestamp — the same rule `sweepDeadRuntimeDirs` uses. `writtenAt`
 * breaks ties between two files reporting the SAME rank.
 *
 * @module extensions/lib/tunnel-states
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { LOCAL_ENV } from "./remote-env.js";
import { agentDir } from "./layout.js";

/** The states a host's tunnel can be in, in registry order (not rank order). */
export const TUNNEL_STATE_NAMES = ["idle", "building", "installing", "connecting", "ready", "down", "refused"] as const;
export type TunnelStateName = (typeof TUNNEL_STATE_NAMES)[number];

/**
 * Bump when the FILE's shape changes; a reader rejects any other version.
 * v3 (the environment axis): the file-level `env` (the writer's current
 * environment at publish time) feeds the merged `here` mark — a HARD gate: an
 * older live session's hosts vanish from a newer session's board until it
 * restarts. Accepted: the states dir is ephemeral per-pid and every writer is
 * in this repo.
 */
export const TUNNEL_STATES_SCHEMA_VERSION = 3 as const;

/** `pi.events` channel: pi-remote → kanban, payload none (the file is the payload). */
export const TUNNEL_STATE_EVENT = "tunnel-state:update";

/** A bound on the files one read opens: a leaked dir cannot cost a directory walk. */
export const MAX_STATES_FILES = 64;
/** A bound on one file's size: a runaway detail cannot read a megabyte per pid. */
export const MAX_STATES_FILE_BYTES = 65_536;

/** One host's row in a states file. */
export interface TunnelHostState {
	name: string;
	remote: string;
	/** The live cwd — a DISPLAY mirror (the master is the tunnel's t.cwd). */
	cwd?: string;
	state: TunnelStateName;
	/** The failure or the version line, when the state carries one. */
	detail?: string;
	version?: string;
}

/** One process's snapshot: who wrote it, when, and every configured host's state. */
export interface StatesFile {
	schemaVersion: typeof TUNNEL_STATES_SCHEMA_VERSION;
	pid: number;
	writtenAt: string;
	/** The writer's current environment at publish time (schema v3): `local` or a host name. */
	env: string;
	states: TunnelHostState[];
}

/** One row of the merged board: the best state any live session reports. */
export interface MergedHost {
	name: string;
	remote: string;
	/** The live cwd — a DISPLAY mirror. */
	cwd?: string;
	state: TunnelStateName;
	detail?: string;
	version?: string;
	/** How many live sessions list this host (one file each). */
	liveSessions: number;
	/** Decision 3: at least one live session's environment names this host — the board's (here). */
	here: boolean;
}

/** Higher wins the merge. Plan decision 5: ready > connecting > installing > building > refused > down > idle. */
const RANK: Record<TunnelStateName, number> = {
	idle: 0,
	down: 1,
	refused: 2,
	building: 3,
	installing: 4,
	connecting: 5,
	ready: 6,
};

const STATES_NAME = /^(\d+)\.json$/;
const STATE_NAME_SET: ReadonlySet<string> = new Set<string>(TUNNEL_STATE_NAMES);

/** `$XDG_RUNTIME_DIR/pi-remote/tunnels`, else the agent dir's cache. `env` is the test seam. */
export function tunnelStatesDir(env: Record<string, string | undefined> = process.env): string {
	const xdg = env.XDG_RUNTIME_DIR;
	if (xdg) return join(xdg, "pi-remote", "tunnels");
	return join(agentDir(), "cache", "pi-remote", "tunnels");
}

export const statesFileName = (pid: number): string => `${pid}.json`;

/** The pid a file name belongs to, or undefined for any name that is not `<pid>.json`. */
export function staleStatesOwner(name: string): number | undefined {
	const m = STATES_NAME.exec(name);
	if (!m) return undefined;
	const pid = Number(m[1]);
	// pid 0 is the process group, not a process: `pidAlive(0)` is always true, so a
	// `0.json` file would never be swept — reject it with the rest of the grammar.
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Is `v` a state this grammar knows? */
export function isStateName(v: unknown): v is TunnelStateName {
	return typeof v === "string" && STATE_NAME_SET.has(v);
}

/** Alive? EPERM means it exists and belongs to someone else — alive. */
function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Write one snapshot as `<pid>.json`, atomically: the directory 0700, the temp
 * file 0600, then a rename over the target (a reader never sees a half file).
 *
 * The rename carries the Windows retry `kanban/index.ts`'s `replaceSync`
 * documents: `fs.rename` fails EPERM while the target exists, so catch, unlink
 * the target, retry — without it every publish after the first is swallowed and
 * the board freezes on the first state. Race-free here too: one per-pid name,
 * one synchronous writer, the board the only reader.
 *
 * Failures are swallowed by design — a publish that cannot land must not fail a
 * tunnel: the board shows the last file it could read, and the next transition
 * tries again.
 */
export function writeStatesFile(dir: string, snapshot: StatesFile): void {
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const target = join(dir, statesFileName(snapshot.pid));
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 });
		try {
			renameSync(tmp, target);
		} catch (err) {
			// The retry fixes only EPERM (target exists, Windows): another failure
			// (EACCES, ENOENT, EXDEV) is not an unlink away, so rethrow it and
			// leave the old file in place.
			if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
			try {
				unlinkSync(target);
			} catch {
				// target already gone: the retry below installs tmp
			}
			renameSync(tmp, target);
		}
	} catch {
		// best effort, like `appendLog`
	}
}

function isStatesFile(v: unknown): v is StatesFile {
	if (typeof v !== "object" || v === null) return false;
	const f = v as Record<string, unknown>;
	return (
		f.schemaVersion === TUNNEL_STATES_SCHEMA_VERSION &&
		Number.isSafeInteger(f.pid) &&
		(f.pid as number) > 0 &&
		typeof f.writtenAt === "string" &&
		typeof f.env === "string" &&
		Array.isArray(f.states)
	);
}

function readHostRow(row: unknown): TunnelHostState | undefined {
	if (typeof row !== "object" || row === null) return undefined;
	const r = row as Record<string, unknown>;
	if (typeof r.name !== "string" || r.name === "") return undefined;
	if (typeof r.remote !== "string") return undefined;
	if (!isStateName(r.state)) return undefined;
	const out: TunnelHostState = { name: r.name, remote: r.remote, cwd: typeof r.cwd === "string" ? r.cwd : undefined, state: r.state };
	if (typeof r.detail === "string") out.detail = r.detail;
	if (typeof r.version === "string") out.version = r.version;
	return out;
}

/**
 * Every live session's hosts, merged into one row per host.
 *
 * A file is read only while its pid is alive (a dead pid's file — and its
 * per-pid askpass directory, W10 — is removed, so a long-lived dir does not
 * grow forever); a foreign, unparseable, wrong-schema
 * or oversize file is ignored. Per host the highest-ranked state wins, and an
 * equal rank is broken by the newer `writtenAt` — the plan's decision 4.
 * `liveSessions` counts the live files that list the host, so "one session
 * ready" and "three sessions ready" read differently without changing the row's
 * state. A host in no live file is omitted, never shown as down.
 */
export function readMergedTunnelStates(dir: string, opts: { alive?: (pid: number) => boolean } = {}): MergedHost[] {
	const alive = opts.alive ?? pidAlive;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	// W10: the askpass family lives in a per-pid subdirectory of this dir; a dead
	// pid's directory goes with the same liveness rule that sweeps its states
	// file — otherwise a session that died without stopAll leaks its plaintext
	// password file indefinitely (the `^(\d+)\.json$` grammar never sees it).
	for (const name of entries) {
		const m = /^(\d+)$/.exec(name);
		if (!m) continue;
		const pid = Number(m[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0) continue;
		if (!alive(pid)) {
			try {
				rmSync(join(dir, name), { recursive: true, force: true });
			} catch {
				// best effort: the directory costs bytes in tmpfs until the next sweep
			}
		}
	}
	const names = entries
		.filter((name) => staleStatesOwner(name) !== undefined)
		.sort()
		.slice(0, MAX_STATES_FILES);
	const winners = new Map<string, { host: MergedHost; rank: number; writtenAt: string }>();
	/** The live files' non-local environments: the (here) marks' source (applied after every file is read). */
	const envNames = new Set<string>();
	for (const name of names) {
		const pid = staleStatesOwner(name);
		if (pid === undefined) continue;
		if (!alive(pid)) {
			try {
				rmSync(join(dir, name), { force: true });
			} catch {
				// best effort: the file costs bytes in tmpfs until the next sweep
			}
			continue;
		}
		let file: StatesFile;
		try {
			if (statSync(join(dir, name)).size > MAX_STATES_FILE_BYTES) continue;
			file = JSON.parse(readFileSync(join(dir, name), "utf8")) as StatesFile;
		} catch {
			continue; // unparseable: the reader's answer for that file is "no rows"
		}
		if (!isStatesFile(file)) continue;
		// The NAME says whose file this is (the liveness key); a file whose content
		// claims another pid is a copy or a restore, not a writer.
		if (file.pid !== pid) continue;
		// The writer's environment (schema v3): a non-local env names its host's
		// row for the (here) mark. A local-env file names no host — it contributes
		// its rows but no mark.
		if (file.env !== "" && file.env !== LOCAL_ENV) envNames.add(file.env);
		for (const raw of file.states) {
			const row = readHostRow(raw);
			if (!row) continue;
			const rank = RANK[row.state];
			const existing = winners.get(row.name);
			if (!existing) {
				const host: MergedHost = { name: row.name, remote: row.remote, cwd: row.cwd, state: row.state, liveSessions: 1, here: false };
				if (row.detail !== undefined) host.detail = row.detail;
				if (row.version !== undefined) host.version = row.version;
				winners.set(row.name, { host, rank, writtenAt: file.writtenAt });
				continue;
			}
			existing.host.liveSessions += 1;
			const newer = rank > existing.rank || (rank === existing.rank && file.writtenAt > existing.writtenAt);
			if (newer) {
				const host: MergedHost = { name: row.name, remote: row.remote, cwd: row.cwd, state: row.state, liveSessions: existing.host.liveSessions, here: existing.host.here };
				if (row.detail !== undefined) host.detail = row.detail;
				if (row.version !== undefined) host.version = row.version;
				existing.host = host;
				existing.rank = rank;
				existing.writtenAt = file.writtenAt;
			}
		}
	}
	// The (here) marks ride the envs, not the row objects: applied after every
	// file is read, so a row replacement (a newer equal-rank row) keeps its mark.
	for (const name of envNames) {
		const w = winners.get(name);
		if (w) w.host.here = true;
	}

	return [...winners.values()]
		.map((w) => w.host)
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
