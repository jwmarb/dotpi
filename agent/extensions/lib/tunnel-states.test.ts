/**
 * The per-process tunnel states file: its path, its grammar, and the merge.
 *
 * Every pi process with `remoteAgent` configured publishes its whole tunnel
 * registry to `<statesDir>/<pid>.json` on every state change, so the kanban
 * board can show the hosts OTHER sessions have tunneled. The grammar is a
 * shared contract (a writer and a reader in different processes), so the rules
 * that make it safe are pinned here: which path wins, which names are ours,
 * atomicity and file mode, and the merge's rank order.
 *
 * The merge is the risky part — it decides what the user sees. Two rules in
 * particular: a host present in no LIVE file is omitted (not shown as down),
 * and the best state across live sessions wins, ties broken by `writtenAt`.
 *
 * Run from the repo root: `bun test agent/extensions/lib/tunnel-states.test.ts`
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ENV_AGENT_DIR } from "./layout.js";
import {
	MAX_STATES_FILE_BYTES,
	MAX_STATES_FILES,
	TUNNEL_STATES_SCHEMA_VERSION,
	readMergedTunnelStates,
	staleStatesOwner,
	statesFileName,
	tunnelStatesDir,
	writeStatesFile,
	type MergedHost,
	type StatesFile,
	type TunnelHostState,
} from "./tunnel-states.js";

/**
 * `fs.rename` as Windows implements it for `fs.rename`: the target must not
 * exist, so a second write over one fails EPERM — the measurement
 * `kanban/publish.test.ts` documents, and the reason `writeStatesFile` retries
 * after an unlink. Installed for this whole file (mock.module is process-wide
 * and retroactive), so every write over an existing target walks the retry path
 * (a first write to a fresh target lands directly); a write that cannot land
 * would leave this file's expectations stale rather than red.
 */
const REAL_FS = await import("node:fs");
// Captured before the mock: `mock.module` rewrites the namespace object itself,
// so `REAL_FS.renameSync` would be the mock (and recurse).
const realRenameSync = REAL_FS.renameSync;
const winRenameSync = (from: string, to: string): void => {
	if (REAL_FS.existsSync(to)) {
		const err = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`) as NodeJS.ErrnoException;
		err.code = "EPERM";
		throw err;
	}
	realRenameSync(from, to);
};
mock.module("node:fs", () => ({ ...REAL_FS, renameSync: winRenameSync }));

const eaccesRenameSync = (from: string, to: string): void => {
	if (REAL_FS.existsSync(to)) {
		const err = new Error(`EACCES: permission denied, rename '${from}' -> '${to}'`) as NodeJS.ErrnoException;
		err.code = "EACCES";
		throw err;
	}
	realRenameSync(from, to);
};

/**
 * NTFS has no POSIX mode bits: `statSync(f).mode & 0o777` reads 0o666
 * whatever the umask, so the 0600 assertion is only checked off Windows.
 */
const MODES_ENFORCED = process.platform !== "win32";

const envBefore = process.env[ENV_AGENT_DIR];
const made: string[] = [];

const tempDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "tunnel-states-"));
	made.push(dir);
	return dir;
};

afterEach(() => {
	for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
	if (envBefore === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = envBefore;
});

/** One host's state row, as a states file carries it. */
const host = (name: string, state: TunnelHostState["state"], extra: Partial<TunnelHostState> = {}): TunnelHostState => ({
	name,
	remote: `agent@${name}`,
	cwd: `/srv/${name}`,
	state,
	...extra,
});

/** One process's snapshot: a schema version, a pid, a timestamp, the writer's environment, and rows. */
const snapshot = (pid: number, writtenAt: string, states: TunnelHostState[], env = "local"): StatesFile => ({
	schemaVersion: TUNNEL_STATES_SCHEMA_VERSION,
	pid,
	writtenAt,
	env,
	states,
});

/** Write every snapshot into one dir and merge it, all pids alive. */
function merge(files: StatesFile[]): MergedHost[] {
	const dir = tempDir();
	for (const f of files) writeStatesFile(dir, f);
	return readMergedTunnelStates(dir, { alive: () => true });
}

describe("tunnelStatesDir: where a process publishes", () => {
	test("XDG_RUNTIME_DIR when set, the agent-dir cache otherwise — never /tmp", () => {
		expect(tunnelStatesDir({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(join("/run/user/1000", "pi-remote", "tunnels"));
		const agent = mkdtempSync(join(tmpdir(), "tunnel-states-agent-"));
		try {
			process.env[ENV_AGENT_DIR] = agent;
			expect(tunnelStatesDir({})).toBe(join(agent, "cache", "pi-remote", "tunnels"));
		} finally {
			rmSync(agent, { recursive: true, force: true });
		}
	});
});

describe("staleStatesOwner: which names are ours", () => {
	test("accepts `<pid>.json` and nothing else", () => {
		expect(staleStatesOwner("123.json")).toBe(123);
		// pid 0 is the process group, not a process: it would never be swept.
		expect(staleStatesOwner("0.json")).toBeUndefined();
		expect(staleStatesOwner("notes.json")).toBeUndefined();
		expect(staleStatesOwner("123.txt")).toBeUndefined();
		expect(staleStatesOwner("12.json.bak")).toBeUndefined();
		expect(staleStatesOwner("-1.json")).toBeUndefined();
		expect(staleStatesOwner("")).toBeUndefined();
	});
});

describe("writeStatesFile: the file's shape on disk", () => {
	test("round-trips, leaves no temp file behind, and is 0600", () => {
		const dir = tempDir();
		const states = [host("dev", "ready", { detail: "up", version: "1.0.0" })];
		writeStatesFile(dir, snapshot(4242, "2026-12-13T00:00:00.000Z", states));
		const name = statesFileName(4242);
		expect(readdirSync(dir)).toEqual([name]);
		expect(JSON.parse(readFileSync(join(dir, name), "utf8"))).toEqual(snapshot(4242, "2026-12-13T00:00:00.000Z", states));
		// NTFS: `mode & 0o777` is 0o666 regardless of the write's mode bits.
		if (MODES_ENFORCED) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
	});

	test("a second write over an existing target lands: EPERM, unlink, retry", () => {
		const dir = tempDir();
		writeStatesFile(dir, snapshot(4242, "2026-12-13T00:00:00.000Z", [host("dev", "ready")]));
		// The target exists now, so the mock's rename throws EPERM: the retry
		// (unlink, rename) is the only way this second snapshot lands.
		writeStatesFile(dir, snapshot(4242, "2026-12-13T00:01:00.000Z", [host("dev", "connecting")]));
		const written = JSON.parse(readFileSync(join(dir, statesFileName(4242)), "utf8")) as StatesFile;
		expect(written.writtenAt).toBe("2026-12-13T00:01:00.000Z");
		expect(written.states.map((s) => s.state)).toEqual(["connecting"]);
		// And the retry leaves no temp file behind.
		expect(readdirSync(dir)).toEqual([statesFileName(4242)]);
	});

	test("a non-EPERM rename failure is not retried: the old file stays", () => {
		const dir = tempDir();
		writeStatesFile(dir, snapshot(4242, "2026-12-13T00:00:00.000Z", [host("dev", "ready")]));
		const before = readFileSync(join(dir, statesFileName(4242)), "utf8");
		// Swap the rename for EACCES: the failure the retry cannot fix.
		mock.module("node:fs", () => ({ ...REAL_FS, renameSync: eaccesRenameSync }));
		try {
			writeStatesFile(dir, snapshot(4242, "2026-12-13T00:01:00.000Z", [host("dev", "connecting")]));
		} finally {
			mock.module("node:fs", () => ({ ...REAL_FS, renameSync: winRenameSync }));
		}
		// The old file stands, and the tmp is left — not retried, not cleaned.
		expect(readFileSync(join(dir, statesFileName(4242)), "utf8")).toBe(before);
		expect(readdirSync(dir).some((n) => n.endsWith(".tmp"))).toBe(true);
	});
});

describe("readMergedTunnelStates: the merge", () => {
	test("a host is ready when ANY live session has it ready, and counts the sessions", () => {
		const merged = merge([
			snapshot(101, "2026-12-13T00:00:00.000Z", [host("rg", "ready", { version: "1.0.0" })]),
			snapshot(102, "2026-12-13T00:00:01.000Z", [host("rg", "idle")]),
		]);
		expect(merged).toEqual([{ name: "rg", remote: "agent@rg", cwd: "/srv/rg", state: "ready", version: "1.0.0", liveSessions: 2, here: false }]);
	});

	test("the best state wins: refused over idle, ready over connecting", () => {
		const merged = merge([
			snapshot(101, "2026-12-13T00:00:00.000Z", [host("a", "refused", { detail: "lost" }), host("b", "connecting")]),
			snapshot(102, "2026-12-13T00:00:01.000Z", [host("a", "idle"), host("b", "ready")]),
		]);
		const byName = new Map(merged.map((m) => [m.name, m.state]));
		expect(byName.get("a")).toBe("refused");
		expect(byName.get("b")).toBe("ready");
		expect(merged.every((m) => m.liveSessions === 2)).toBe(true);
	});

	test("an equal rank is broken by the newer writtenAt", () => {
		const merged = merge([
			snapshot(101, "2026-12-13T00:00:00.000Z", [host("rg", "idle", { detail: "from-old" })]),
			snapshot(102, "2026-12-13T00:00:09.000Z", [host("rg", "idle", { detail: "from-new" })]),
		]);
		expect(merged).toEqual([{ name: "rg", remote: "agent@rg", cwd: "/srv/rg", state: "idle", detail: "from-new", liveSessions: 2, here: false }]);
	});

	test("a dead pid's file is swept, and its host omitted rather than shown down", () => {
		const dir = tempDir();
		writeStatesFile(dir, snapshot(101, "2026-12-13T00:00:00.000Z", [host("rg", "ready"), host("dead", "idle")]));
		writeStatesFile(dir, snapshot(102, "2026-12-13T00:00:01.000Z", [host("rg", "ready")]));
		const merged = readMergedTunnelStates(dir, { alive: (pid) => pid !== 101 });
		expect(merged).toEqual([{ name: "rg", remote: "agent@rg", cwd: "/srv/rg", state: "ready", liveSessions: 1, here: false }]);
		expect(readdirSync(dir)).toEqual([statesFileName(102)]);
	});

	test("a v1-shaped file is rejected by the version check, not the pid check (W7)", () => {
		const dir = tempDir();
		// The pid MATCHES the name: only the schema version can reject it. A v1
		// file — no cwd mirror; its row's cwd would be a FIXED config base, not a
		// live one — must not reach the board as a live cwd.
		writeFileSync(
			join(dir, "204.json"),
			JSON.stringify({ schemaVersion: 1, pid: 204, writtenAt: "2026-12-13T00:00:00.000Z", states: [{ name: "rg", remote: "agent@rg", cwd: "/srv/seed", state: "ready" }] }),
		);
		expect(readMergedTunnelStates(dir, { alive: () => true })).toEqual([]);
	});

	test("a dead pid's askpass directory is swept with its states file (W10)", () => {
		const dir = tempDir();
		writeStatesFile(dir, snapshot(101, "2026-12-13T00:00:00.000Z", [host("rg", "ready")]));
		// The per-pid askpass family (W10): the plaintext password file that only
		// stopAll used to reclaim — a session that died without it leaked it.
		mkdirSync(join(dir, "101"), { recursive: true });
		writeFileSync(join(dir, "101", ".pass-dev"), "hunter2\n");
		const merged = readMergedTunnelStates(dir, { alive: (pid) => pid !== 101 });
		expect(merged).toEqual([]);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a file whose content claims another pid is ignored — the name is the liveness key", () => {
		const dir = tempDir();
		writeStatesFile(dir, snapshot(101, "2026-12-13T00:00:00.000Z", [host("rg", "ready")]));
		writeFileSync(join(dir, "102.json"), JSON.stringify(snapshot(103, "2026-12-13T00:00:01.000Z", [host("ghost", "ready")])));
		expect(readMergedTunnelStates(dir, { alive: () => true })).toEqual([
			{ name: "rg", remote: "agent@rg", cwd: "/srv/rg", state: "ready", liveSessions: 1, here: false },
		]);
	});

	test("foreign, unparseable, wrong-schema and oversize files are ignored", () => {
		const dir = tempDir();
		const good = snapshot(200, "2026-12-13T00:00:00.000Z", [host("rg", "ready")]);
		writeStatesFile(dir, good);
		writeFileSync(join(dir, "notes.txt"), "not ours\n");
		writeFileSync(join(dir, "12.json.bak"), "{}\n");
		writeFileSync(join(dir, "201.json"), "{ not json\n");
		// The wrong-schema case (W7): the pid MATCHES the name, so only the version
		// check can reject it — `schemaVersion: 2` (the constant) made the old case
		// vacuous: the file was schema-valid and dropped by the pid check instead.
		writeFileSync(join(dir, "202.json"), JSON.stringify({ ...good, pid: 202, schemaVersion: TUNNEL_STATES_SCHEMA_VERSION + 1 }));
		// Bigger than the cap the reader enforces: one oversized detail is enough.
		writeFileSync(join(dir, "203.json"), JSON.stringify({ ...good, pid: 203, states: [host("huge", "idle", { detail: "x".repeat(MAX_STATES_FILE_BYTES) })] }));
		expect(readMergedTunnelStates(dir, { alive: () => true })).toEqual([
			{ name: "rg", remote: "agent@rg", cwd: "/srv/rg", state: "ready", liveSessions: 1, here: false },
		]);
	});

	test("a state it does not know drops that row, and the host with it", () => {
		const dir = tempDir();
		writeStatesFile(dir, snapshot(301, "2026-12-13T00:00:00.000Z", [
			{ ...host("rg", "idle"), state: "exploded" as unknown as TunnelHostState["state"] },
			{ name: "noremote", remote: "agent@n", cwd: "/srv/n", state: "ready" },
		]));
		expect(readMergedTunnelStates(dir, { alive: () => true })).toEqual([
			{ name: "noremote", remote: "agent@n", cwd: "/srv/n", state: "ready", liveSessions: 1, here: false },
		]);
	});

	test("reads at most MAX_STATES_FILES files", () => {
		const dir = tempDir();
		for (let i = 1; i <= MAX_STATES_FILES + 1; i++) {
			writeFileSync(join(dir, `${String(i).padStart(6, "0")}.json`), JSON.stringify(snapshot(i, "2026-12-13T00:00:00.000Z", [host(`h${i}`, "ready")])));
		}
		const merged = readMergedTunnelStates(dir, { alive: () => true });
		expect(merged.length).toBe(MAX_STATES_FILES);
		// The 65th (lexicographically last) is the one never read.
		expect(merged.some((m) => m.name === `h${MAX_STATES_FILES + 1}`)).toBe(false);
	});

	test("merges sort by host name", () => {
		const merged = merge([
			snapshot(101, "2026-12-13T00:00:00.000Z", [host("prod", "ready"), host("dev", "ready"), host("mid", "ready")]),
		]);
		expect(merged.map((m) => m.name)).toEqual(["dev", "mid", "prod"]);
	});
});

describe("the here mark (schema v3): the board's (here)", () => {
	test("a live file's env names its host's merged row here: true", () => {
		const merged = merge([
			snapshot(101, "2026-12-13T00:00:00.000Z", [host("dev", "ready"), host("prod", "idle")], "dev"),
			snapshot(102, "2026-12-13T00:00:01.000Z", [host("dev", "ready")], "local"),
		]);
		const byName = new Map(merged.map((m) => [m.name, m]));
		expect(byName.get("dev")?.here).toBe(true);
		expect(byName.get("prod")?.here).toBe(false);
	});

	test("a local-env file marks nothing: every row is here: false", () => {
		const merged = merge([snapshot(101, "2026-12-13T00:00:00.000Z", [host("dev", "ready")], "local")]);
		expect(merged.length).toBe(1);
		expect(merged.every((m) => m.here === false)).toBe(true);
	});

	test("the mark survives a row replacement: it is applied after every file is read", () => {
		// The older file names dev; the newer file REPLACES dev's row (a newer
		// writtenAt at an equal rank) — the mark rides the env, not the row object.
		const merged = merge([
			snapshot(101, "2026-12-13T00:00:00.000Z", [host("dev", "idle", { detail: "old" })], "dev"),
			snapshot(102, "2026-12-13T00:00:09.000Z", [host("dev", "idle", { detail: "new" })], "local"),
		]);
		expect(merged[0]?.detail).toBe("new");
		expect(merged[0]?.here).toBe(true);
	});

	test("a v2 file is rejected by the version gate — the bump is hard", () => {
		const dir = tempDir();
		// The pid matches and every field is valid except the version: only the
		// gate can reject it. An older live session's hosts vanish from a newer
		// session's board until it restarts — accepted: the states dir is ephemeral
		// per-pid and every writer is in this repo.
		writeFileSync(
			join(dir, "205.json"),
			JSON.stringify({ schemaVersion: 2, pid: 205, writtenAt: "2026-12-13T00:00:00.000Z", states: [{ name: "rg", remote: "agent@rg", cwd: "/srv/rg", state: "ready" }] }),
		);
		expect(readMergedTunnelStates(dir, { alive: () => true })).toEqual([]);
	});

	test("a v3 file without env is rejected: the grammar requires it", () => {
		const dir = tempDir();
		writeFileSync(
			join(dir, "206.json"),
			JSON.stringify({ schemaVersion: 3, pid: 206, writtenAt: "2026-12-13T00:00:00.000Z", states: [{ name: "rg", remote: "agent@rg", cwd: "/srv/rg", state: "ready" }] }),
		);
		expect(readMergedTunnelStates(dir, { alive: () => true })).toEqual([]);
	});
});
