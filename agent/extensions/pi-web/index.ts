/**
 * pi-web launcher — starts the pi-web daemon, and costs pi nothing (design D11).
 *
 * pi enters this directory at every startup, so this file is auto-loaded in
 * every session including the 350+ subagent runs. Auto-load in, cost out:
 *
 *   - it registers **no tools, no commands, no UI, no keybindings**;
 *   - its imports are **`node:fs`, `node:os`, `node:path`, `node:child_process`,
 *     `../lib/layout.js`, `../lib/runtime.js`** and nothing else — the allowlist
 *     covering exactly that is a test (`launcher.test.ts`), so no daemon
 *     module (which binds a port) can be imported at pi startup. The daemon
 *     lives outside this scope, under `scripts/pi-web/`: pi never loads it and
 *     check.sh's load gate never imports it;
 *   - the spawn is **fire-and-forget**: one lock-file read, one `spawn`, no
 *     await, no network, no herdr call. Nothing here can block startup;
 *   - no work at module top level. `check.sh` IMPORTS this file, and a top
 *     level side effect would be startup-fatal (agent/extensions/AGENTS.md ›
 *     ANTI-PATTERNS).
 *
 * GATES — a spawn needs all three:
 *   1. not a subagent child. `PI_SUBAGENT_RUN_ID` (kanban's bail, widened) plus
 *      `PI_SUBAGENT_LINEAGE` (`lib/agents.ts` `LINEAGE_ENV`): D3 says a child
 *      pane never starts, keeps alive, nor terminates the daemon, and a
 *      grandchild carries the lineage;
 *   2. an interactive TUI. `process.stdin.isTTY` — pi's RPC mode, `pi -p`, and
 *      the `--offline` probe all run without one, and a probe that spawned a
 *      daemon would leak a process per invocation;
 *   3. the `session_start` reason `startup` (the `git-hooks.ts` gate shape).
 *      `/new`, `/resume` and `/fork` must not re-spawn what startup already
 *      started.
 *
 * SINGLE INSTANCE is the daemon's own decision, not this file's: one live
 * parent session spawns one detached process, and that process exits silently
 * when it finds a live daemon (`scripts/pi-web/lifecycle.ts`). This file reads
 * the pid/heartbeat lock once and stays quiet when it is live — the cheap
 * pre-check, not a claim of exclusivity, because the lock read is a file and
 * two parents can race it. Crash recovery is exactly this gate: kill -9 the
 * daemon and the next parent session start respawns it, since the daemon
 * writes nothing that needs repairing.
 *
 * SPAWN argv: `[<bun>, "<repo>\\scripts\\pi-web\\daemon.ts"]` — the program is
 * always BUN, never a `pi` program (`pi.exe` as a JS runner swallows the script
 * as its own argv and hangs, ETIMEDOUT — measured, `docs/pi-web-spikes.md`
 * §Step 5b), and never node either: the daemon needs Bun's `serve` API, and
 * node's type-stripping does not remap its `.js` specifiers to `.ts`, so
 * `node daemon.ts` dies at once (ERR_MODULE_NOT_FOUND) — silently, under
 * `stdio: "ignore"`. Where bun comes from: a compiled Pi-Bolt runs it through
 * its embedded bun with `BE_BUN_ENV` (`execPath` IS pi, as kanban's board
 * process does); a bun-hosted pi (`process.versions.bun` set) uses
 * `process.execPath`; a node-hosted pi resolves `bun` from PATH — then
 * `~/.bun/bin` (kanban's `findBun()` precedent, copied: the allowlist forbids
 * importing kanban's) — and with no bun found there is NO spawn, one logged
 * line, startup unaffected. The launch shape mirrors `lib/runtime.ts`
 * `piLaunch()` — win32 puts the script on argv (CreateProcess cannot exec a
 * `.ts` by its shebang); on POSIX a bun-hosted pi runs the script and its
 * `#!/usr/bin/env bun` shebang owns it, a node-hosted pi spawns the resolved
 * bun explicitly (the shebang's PATH lookup would miss a `~/.bun/bin`-only
 * install).
 *
 * Every failure is swallowed: this extension must never be the reason pi will
 * not start.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { agentDir, repoRoot } from "../lib/layout.js";
import { BE_BUN_ENV, piExecutable, runningCompiled } from "../lib/runtime.js";

/** The daemon's entrypoint, relative to the repo root — `scripts/pi-web/daemon.ts`. */
export const DAEMON_ENTRY = join("scripts", "pi-web", "daemon.ts");

/** A daemon whose heartbeat is older than this is dead, however live its pid (a recycled pid must not masquerade). */
export const HEARTBEAT_STALE_MS = 60_000;

/**
 * The lock pair, `<agentDir>/pi-web/daemon.pid` + `daemon.heartbeat` — the
 * names `scripts/pi-web/paths.ts` owns. This file does NOT import that module
 * (it would put a daemon module on pi's startup path and break the allowlist),
 * so the two names are spelled here; `paths.test.ts` pins them as the daemon's.
 */
function lockPaths(): { pid: string; heartbeat: string } {
	const dir = join(agentDir(), "pi-web");
	return { pid: join(dir, "daemon.pid"), heartbeat: join(dir, "daemon.heartbeat") };
}

/** `pidAlive` in kanban's shape: EPERM means the pid exists and is not ours. */
function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Is the pid/heartbeat lock a live daemon? Both halves are required: a pid
 * alone is stale the moment the process dies (Windows recycles pids), and a
 * heartbeat alone proves nothing about a process.
 */
function isDaemonLive(pidFile: string, heartbeatFile: string, nowMs: number): boolean {
	let pid: number;
	try {
		pid = Number(readFileSync(pidFile, "utf8").trim());
	} catch {
		return false; // no lock: no daemon
	}
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (!pidAlive(pid)) return false;
	try {
		return statSync(heartbeatFile).mtimeMs > nowMs - HEARTBEAT_STALE_MS;
	} catch {
		return false; // a live pid with no heartbeat is a half-written lock, not a daemon
	}
}

/**
 * Locate an executable on a PATH string. Pure: the filesystem check is
 * injected, so the search order is testable without a filesystem. kanban's
 * `lib.ts` `findOnPath` in the same shape — the launcher's import allowlist
 * forbids importing it, so this is the launcher's own copy.
 */
function findOnPath(
	name: string,
	pathEnv: string | undefined,
	isExecutable: (path: string) => boolean,
	extra: readonly string[] = [],
	platform: NodeJS.Platform = process.platform,
	pathExt: string | undefined = process.env.PATHEXT,
): string | undefined {
	const win = platform === "win32";
	// Windows: PATH is ';'-separated (':' would split drive letters), and
	// executables carry a PATHEXT suffix such as .exe.
	const dirs = (pathEnv ?? "").split(win ? ";" : ":").filter((d) => d.length > 0);
	const exts = win
		? ["", ...(pathExt ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => e.length > 0).map((e) => e.toLowerCase())]
		: [""];
	const bases = [
		...dirs.map((d) => (win ? `${d.replace(/[\\/]+$/, "")}\\${name}` : `${d.replace(/\/+$/, "")}/${name}`)),
		...extra,
	];
	for (const base of bases) {
		for (const ext of exts) {
			if (isExecutable(base + ext)) return base + ext;
		}
	}
	return undefined;
}

/**
 * `bun` for the daemon, when pi itself runs under node. kanban's `findBun()`
 * precedent: its compiled and bun-hosted arms are this file's `compiled` /
 * `bunHosted` effects (handled in `daemonLaunch`), so only the PATH search is
 * left — with the `~/.bun/bin` fallback, the usual install dir a fresh PATH
 * can miss.
 */
function findBun(): string | undefined {
	const executable = (p: string): boolean => {
		try {
			accessSync(p, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	return findOnPath("bun", process.env.PATH, executable, [join(homedir(), ".bun", "bin", "bun")]);
}

/**
 * The daemon's program and argv: the resolved BUN executable + the script
 * under `repoRoot()`. The program is bun in every shape — the daemon needs
 * Bun's `serve` API and node cannot even load its `.js`-specifier imports, so a
 * node-hosted pi's `execPath` (node.exe) is never the program.
 *
 * @param compiled - Pi-Bolt: `execPath` IS pi; its embedded bun runs the
 *        script, and only under BE_BUN_ENV (kanban's board process needs the
 *        same pair, for the same reason).
 * @param bunHosted - `process.versions.bun` is set: `execPath` IS bun.
 * @param bunPath - the `bun` resolved from PATH for a node-hosted pi. The
 *        caller resolves it and bails before launch when absent; reaching this
 *        branch without one is a caller bug — thrown, and the caller's catch
 *        swallows it (every failure here is one logged line).
 * @param cwd - Where `scripts/pi-web/daemon.ts` is found; the repo root by
 *        default, a parameter so the argv is pinnable from a fixture rather
 *        than only from the checkout this test process happens to live in.
 */
export function daemonLaunch(
	compiled: boolean,
	execPath: string,
	entry: string | undefined,
	bunHosted: boolean,
	bunPath: string | undefined,
	platform: NodeJS.Platform = process.platform,
	cwd: string = repoRoot(),
): { program: string; args: string[] } {
	const script = join(cwd, DAEMON_ENTRY);
	// Compiled (Pi-Bolt): `piExecutable()` returns `execPath`, which under it IS
	// pi — its embedded bun runs the script, and only with BE_BUN_ENV (kanban's
	// board process needs the same pair, for the same reason).
	if (compiled) return { program: piExecutable(entry, execPath), args: [script] };
	// pi under node: `execPath` is node.exe, which cannot run the daemon at all
	// (ERR_MODULE_NOT_FOUND — node's type-stripping does not remap `.js`
	// specifiers to `.ts` — and the daemon needs Bun's `serve` API). Spawn the
	// resolved bun explicitly on every platform: the POSIX shebang's `env bun`
	// PATH lookup would miss a `~/.bun/bin`-only install.
	if (!bunHosted) {
		if (bunPath === undefined) throw new Error("no bun resolved for a node-hosted pi");
		return { program: bunPath, args: [script] };
	}
	if (platform === "win32") return { program: execPath, args: [script] };
	// POSIX: the script itself, shebang included (piLaunch's measured split —
	// herdr's process-name contract keys on the child's name).
	return { program: script, args: [] };
}

/**
 * Env for the spawn: the runtime floor the daemon needs, never the parent
 * session's identity or keys. `scripts/pi-web/env-scrub.ts` owns the policy and
 * is the daemon's FIRST startup step (D8); importing it here would break the
 * allowlist, so this is a name-list allow-copy rather than a live filter — a
 * narrower list than the scrub's KEEP set, and the scrub is the authority.
 */
const SPAWN_ENV_KEYS = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
	"TMPDIR",
	"SystemRoot",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"SHELL",
	"USER",
	"USERNAME",
	"LOGNAME",
	"LANG",
	"LC_ALL",
	"TZ",
	"DISPLAY",
	"XDG_RUNTIME_DIR",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	// The endpoint, not identity: the one HERDR_* var that survives the scrub (D8).
	"HERDR_SOCKET_PATH",
	// The agent dir is a LOCATOR, not a secret — and the launcher's own lock check
	// resolves through it (`lib/layout.ts` `agentDir()`). Dropping it here made the
	// spawned daemon resolve the DEFAULT dir and write its pid/token/config
	// somewhere the launcher never looks (W14).
	"PI_CODING_AGENT_DIR",
] as const;

function spawnEnv(compiled: boolean): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of SPAWN_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	if (compiled) Object.assign(env, BE_BUN_ENV);
	return env;
}

/**
 * The detached spawn options (D11: a daemon nobody sees and nobody owns).
 *
 * Exported as a pure function because these five keys are a measured contract,
 * not a style choice: `stdio: "ignore"` + `detached` is how the daemon outlives
 * this pi session, and `windowsHide` is what keeps a detached child from
 * flashing a console window on win32 at every parent startup — the one property
 * a fake `spawn` effect cannot observe, so the suite pins this object directly.
 */
export function spawnOptions(cwd: string, env: Record<string, string>): { cwd: string; env: Record<string, string>; stdio: "ignore"; detached: true; windowsHide: true } {
	return {
		cwd,
		env,
		stdio: "ignore",
		// Detached on every platform: the daemon must outlive this pi session.
		// (win32 has no process-group kill, so nothing here kills it later —
		// `lib/win32-kill.ts` is the shutdown path's business.)
		detached: true,
		windowsHide: true,
	};
}

/** `defaultSpawn`'s detached shape (`lib/harness-loop-replay.ts`), minus its pipes: stdio ignored, group killed nowhere, `unref()`'d. */
export const defaultSpawn: (program: string, args: readonly string[], env: Record<string, string>, cwd: string) => void = (program, args, env, cwd) => {
	const child = spawn(program, [...args], spawnOptions(cwd, env));
	child.unref();
};

/** Injectable effects: every effect the spawn path touches, so the suite pins the gates with fakes. */
export interface LauncherEffects {
	env: Record<string, string | undefined>;
	isTTY: boolean;
	nowMs: number;
	compiled: boolean;
	/** `process.versions.bun` is set — `execPath` IS bun (a node-hosted pi has node.exe). */
	bunHosted: boolean;
	execPath: string;
	entry: string | undefined;
	platform: NodeJS.Platform;
	cwd: string;
	lockPaths: () => { pid: string; heartbeat: string };
	isDaemonLive: (pidFile: string, heartbeatFile: string, nowMs: number) => boolean;
	/** Locate `bun` for a node-hosted pi (PATH, then `~/.bun/bin`); undefined ⇒ no spawn. */
	findBun: () => string | undefined;
	launch: (compiled: boolean, execPath: string, entry: string | undefined, bunHosted: boolean, bunPath: string | undefined, platform: NodeJS.Platform, cwd: string) => { program: string; args: string[] };
	spawn: typeof defaultSpawn;
	log?: (message: string) => void;
}

function defaultEffects(): LauncherEffects {
	return {
		env: process.env,
		isTTY: process.stdin?.isTTY === true,
		nowMs: Date.now(),
		compiled: runningCompiled(),
		bunHosted: process.versions.bun !== undefined,
		execPath: process.execPath,
		entry: process.argv[1],
		platform: process.platform,
		cwd: repoRoot(),
		lockPaths,
		isDaemonLive,
		findBun,
		launch: daemonLaunch,
		spawn: defaultSpawn,
		log: (message) => console.error(`[pi-web] ${message}`),
	};
}

/**
 * The three gates, the lock pre-check, the bun resolution for a node-hosted
 * pi, then one detached spawn.
 *
 * @returns true when a spawn was attempted. Never throws: a bad lock file, a
 * locked state dir, or an unwritable spawn costs this startup's daemon and
 * nothing else — the next parent startup tries again.
 */
export function maybeStartDaemon(effects: LauncherEffects): boolean {
	try {
		// Gate 1 — a subagent child never spawns. Both env vars are checked: the
		// run id is this child's own, the lineage is its ancestry, and D3 wants
		// neither to reach the daemon.
		if (effects.env.PI_SUBAGENT_RUN_ID || effects.env.PI_SUBAGENT_LINEAGE) return false;
		// Gate 2 — interactive TUI only (RPC / `-p` / `--offline` spawn nothing).
		if (!effects.isTTY) return false;

		const { pid, heartbeat } = effects.lockPaths();
		// A live daemon: no-op. Advisory — the daemon's own single-instance claim
		// is the authority for the race this read cannot arbitrate.
		if (effects.isDaemonLive(pid, heartbeat, effects.nowMs)) return false;

		// pi under node: the daemon needs bun, and `execPath` (node.exe) cannot
		// run it. Resolve bun once here — after the cheap gates, so a live
		// daemon never pays for a PATH walk — and skip the spawn entirely when
		// there is none: a silent `node daemon.ts` crash is the failure this
		// replaces.
		let bunPath: string | undefined;
		if (!effects.compiled && !effects.bunHosted) {
			bunPath = effects.findBun();
			if (bunPath === undefined) {
				effects.log?.("daemon launch skipped: no bun found on PATH — pi runs under node and the daemon needs bun");
				return false;
			}
		}

		const { program, args } = effects.launch(effects.compiled, effects.execPath, effects.entry, effects.bunHosted, bunPath, effects.platform, effects.cwd);
		effects.spawn(program, args, spawnEnv(effects.compiled), effects.cwd);
		return true;
	} catch (err) {
		effects.log?.(`daemon launch skipped: ${err instanceof Error ? err.message : String(err)}`);
		return false;
	}
}

export default function piWebLauncher(pi: ExtensionAPI) {
	// Gate 3 — the event's own reason; gates 1–2 are checked inside, for free.
	pi.on("session_start", (event, _ctx) => {
		if (event.reason !== "startup") return;
		maybeStartDaemon(defaultEffects());
	});
}
