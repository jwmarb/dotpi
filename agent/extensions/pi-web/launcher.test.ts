/**
 * Tests for the pi-web launcher (`agent/extensions/pi-web/index.ts`) — the
 * gates that decide whether pi's startup spawns a daemon at all (design D11).
 *
 * The five arms are the plan's step 19 verification:
 *
 *   (a) gate — `PI_SUBAGENT_RUN_ID` / `PI_SUBAGENT_LINEAGE` set ⇒ nothing
 *       registers, nothing spawns; and no TTY (RPC / `-p` / `--offline`) ⇒
 *       nothing spawns;
 *   (b) a live lock ⇒ no spawn;
 *   (c) no lock ⇒ exactly ONE spawn with the measured argv
 *       (`[<bun>, "<repo>\\scripts\\pi-web\\daemon.ts"]` — the resolved bun:
 *       `process.execPath` when pi is bun-hosted or compiled, the PATH-resolved
 *       `bun` when pi runs under node; no bun ⇒ no spawn, logged) — never a
 *       `pi` program, never node.exe;
 *   (d) a spawn that throws is swallowed — startup continues;
 *   (e) the IMPORT ALLOWLIST — the file's import specifiers are `node:*` +
 *   (e) the IMPORT ALLOWLIST — the file's import specifiers are `node:*` +
 *       `../lib/layout.js` + `../lib/runtime.js` (+ the pi package as a
 *       type-only import, erased at runtime), so no daemon module can be
 *       imported when pi starts.
 *
 * `spawn` is injected, so no test spawns anything and none touches the wall
 * clock. Run from the repo root: `bun test agent/extensions/pi-web/`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import launcher, { DAEMON_ENTRY, HEARTBEAT_STALE_MS, daemonLaunch, maybeStartDaemon, spawnOptions } from "./index.js";
import type { LauncherEffects } from "./index.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface SpawnRecord {
	program: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
}

/** A launcher's worth of fakes: every effect injected, every spawn recorded. The
 *  default shape is pi under NODE on win32 (the host pi actually runs on):
 *  `execPath` node.exe, `bunHosted` false, `findBun()` ⇒ a bun.exe. */
function fixture(over: Partial<LauncherEffects> & { spawnThrows?: boolean } = {}) {
	const spawns: SpawnRecord[] = [];
	const logs: string[] = [];
	const effects: LauncherEffects = {
		env: {},
		isTTY: true,
		nowMs: 1_000_000,
		compiled: false,
		bunHosted: false,
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		entry: "C:\\Program Files\\pi\\cli.js",
		platform: "win32",
		cwd: "C:\\repo",
		lockPaths: () => ({ pid: "C:\\repo\\agent\\pi-web\\daemon.pid", heartbeat: "C:\\repo\\agent\\pi-web\\daemon.heartbeat" }),
		isDaemonLive: () => false,
		findBun: () => "C:\\Users\\x\\.bun\\bin\\bun.exe",
		launch: daemonLaunch,
		spawn: (program, args, env, cwd) => {
			if (over.spawnThrows) throw new Error("spawn EACCES");
			spawns.push({ program, args: [...args], env, cwd });
		},
		log: (message) => logs.push(message),
		...over,
	};
	return { effects, spawns, logs };
}

interface Registered {
	tools: string[];
	commands: string[];
	events: string[];
	handlers: Record<string, (...args: unknown[]) => unknown>;
}

/** A stub API that records what the factory registers, and nothing else (kanban/gate.test.ts's shape). */
function stubApi(): { api: ExtensionAPI; seen: Registered } {
	const seen: Registered = { tools: [], commands: [], events: [], handlers: {} };
	const api = {
		registerTool: (tool: { name: string }) => seen.tools.push(tool.name),
		registerCommand: (name: string) => seen.commands.push(name),
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			seen.events.push(event);
			seen.handlers[event] = handler;
		},
	} as unknown as ExtensionAPI;
	return { api, seen };
}

// ---------------------------------------------------------------------------
// (a) the gates
// ---------------------------------------------------------------------------

describe("gate (a): who may spawn", () => {
	test("a subagent run never spawns", () => {
		const f = fixture({ env: { PI_SUBAGENT_RUN_ID: "sub-a3f1" } });
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.spawns).toEqual([]);
	});

	test("a lineage-only child (no run id) never spawns — the kanban bail, widened (D3)", () => {
		const f = fixture({ env: { PI_SUBAGENT_LINEAGE: "sub-a3f1,sub-b2c4" } });
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.spawns).toEqual([]);
	});

	test("no TTY never spawns: RPC mode, pi -p and the --offline probe", () => {
		const f = fixture({ isTTY: false });
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.spawns).toEqual([]);
	});

	test("an orchestrator TUI with no lock spawns", () => {
		const f = fixture();
		expect(maybeStartDaemon(f.effects)).toBe(true);
		expect(f.spawns).toHaveLength(1);
	});

	test("the factory registers NO tools and NO commands", () => {
		const { api, seen } = stubApi();
		launcher(api);
		expect(seen.tools).toEqual([]);
		expect(seen.commands).toEqual([]);
	});

	test("only `session_start` is subscribed, and a non-startup reason never acts (the git-hooks shape)", async () => {
		const { api, seen } = stubApi();
		launcher(api);
		expect(seen.events).toEqual(["session_start"]);

		// The handler builds its own default effects from the real process, so
		// gate 1 (a child env) is the observable that keeps this inert: with a
		// run id set, no reason can spawn — and a non-startup reason returns
		// before the gate is even reached.
		const restore = process.env.PI_SUBAGENT_RUN_ID;
		process.env.PI_SUBAGENT_RUN_ID = "sub-a3f1";
		try {
			const handler = seen.handlers.session_start!;
			await handler({ reason: "resume" }, {});
			await handler({ reason: "new" }, {});
			await handler({ reason: "fork" }, {});
			await handler({ reason: "startup" }, {});
		} finally {
			if (restore === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = restore;
		}
	});
});

// ---------------------------------------------------------------------------
// (b) the lock
// ---------------------------------------------------------------------------

describe("gate (b): a live lock is a no-op", () => {
	test("a live daemon ⇒ exactly zero spawns", () => {
		const f = fixture({ isDaemonLive: () => true });
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.spawns).toEqual([]);
	});

	test("the lock pair is the daemon's own pid/heartbeat under agentDir/pi-web", () => {
		const f = fixture();
		const { pid, heartbeat } = f.effects.lockPaths();
		expect(pid.endsWith(join("pi-web", "daemon.pid"))).toBe(true);
		expect(heartbeat.endsWith(join("pi-web", "daemon.heartbeat"))).toBe(true);
	});

	test("a stale heartbeat is not a daemon even with a live pid", () => {
		// The real reader: a pid file naming a live process whose heartbeat is
		// older than the window. A pid alone would say "live" — Windows recycles
		// pids — so both halves are required.
		const f = fixture({
			isDaemonLive: (pidFile, heartbeatFile, nowMs) => {
				expect(pidFile).toContain("daemon.pid");
				expect(heartbeatFile).toContain("daemon.heartbeat");
				expect(HEARTBEAT_STALE_MS).toBe(60_000);
				expect(nowMs).toBe(1_000_000);
				return false;
			},
		});
		expect(maybeStartDaemon(f.effects)).toBe(true);
		expect(f.spawns).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// (c) the spawn argv
// ---------------------------------------------------------------------------

describe("gate (c): the pinned spawn argv (spikes §Step 5b)", () => {
	test("win32, node-hosted pi: the program is the bun findBun() resolved — NOT node.exe — one spawn", () => {
		const f = fixture(); // bunHosted false, execPath node.exe, findBun ⇒ bun.exe
		expect(maybeStartDaemon(f.effects)).toBe(true);
		expect(f.spawns).toHaveLength(1);
		const [only] = f.spawns;
		expect(only!.program).toBe("C:\\Users\\x\\.bun\\bin\\bun.exe");
		// The measured bug: spawning `execPath` (node.exe) on a node-hosted pi
		// dies instantly (ERR_MODULE_NOT_FOUND) and, under stdio "ignore", silently.
		expect(only!.program).not.toBe(f.effects.execPath);
		expect(only!.program).not.toContain("node.exe");
		expect(only!.args).toEqual([join("C:\\repo", DAEMON_ENTRY)]);
		expect(only!.cwd).toBe("C:\\repo");
		// Never `pi …`: pi.exe as a JS runner swallows the script and hangs.
		expect(only!.program).not.toContain("pi.exe");
	});

	test("node-hosted pi with no bun anywhere: NO spawn, and the log names bun", () => {
		const f = fixture({ findBun: () => undefined });
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.spawns).toEqual([]);
		expect(f.logs.join("\n")).toContain("bun");
	});

	test("bun-hosted pi: the program IS execPath — findBun is never consulted", () => {
		const f = fixture({
			bunHosted: true,
			execPath: "C:\\Users\\x\\.bun\\bin\\bun.exe",
			findBun: () => {
				throw new Error("findBun must not run for a bun-hosted pi");
			},
		});
		expect(maybeStartDaemon(f.effects)).toBe(true);
		expect(f.spawns).toHaveLength(1);
		expect(f.spawns[0]!.program).toBe("C:\\Users\\x\\.bun\\bin\\bun.exe");
	});

	test("the spawn options are windowless and detached (D11) — a fake spawn cannot observe these", () => {
		// `windowsHide` is why this is pinned as a pure object: a detached child on
		// win32 with no windowHide flashes a console window at EVERY parent startup,
		// and no fake `spawn` effect in this suite would ever notice.
		expect(spawnOptions("C:\\repo", { PATH: "x" })).toEqual({
			cwd: "C:\\repo",
			env: { PATH: "x" },
			stdio: "ignore",
			detached: true,
			windowsHide: true,
		});
	});

	test("the entrypoint constant is the measured relative path", () => {
		expect(DAEMON_ENTRY).toBe(join("scripts", "pi-web", "daemon.ts"));
	});

	test("the daemon program is never a pi executable on win32", () => {
		const launch = daemonLaunch(false, "C:\\bun.exe", "C:\\pi\\cli.js", true, undefined, "win32");
		expect(launch.program).toBe("C:\\bun.exe");
		expect(launch.args[0]).toContain(join("scripts", "pi-web", "daemon.ts"));
	});

	test("node-hosted pi: daemonLaunch spawns the resolved bun, never execPath", () => {
		const launch = daemonLaunch(false, "C:\\node.exe", "C:\\pi\\cli.js", false, "C:\\found\\bun.exe", "win32");
		expect(launch.program).toBe("C:\\found\\bun.exe");
		expect(launch.args[0]).toContain(join("scripts", "pi-web", "daemon.ts"));
	});

	test("compiled Pi-Bolt unchanged: program === execPath, and BUN_BE_BUN=1 in the env", () => {
		const launch = daemonLaunch(true, "C:\\pi-bolt.exe", "/$bunfs/root/pi", true, undefined, "win32");
		expect(launch.program).toBe("C:\\pi-bolt.exe");
		const f = fixture({ compiled: true, bunHosted: true, execPath: "C:\\pi-bolt.exe", entry: "/$bunfs/root/pi" });
		expect(maybeStartDaemon(f.effects)).toBe(true);
		expect(f.spawns[0]!.program).toBe("C:\\pi-bolt.exe");
		expect(f.spawns[0]!.env.BUN_BE_BUN).toBe("1");
	});

	test("POSIX, bun-hosted pi spawns the script itself (the shebang owns it)", () => {
		const launch = daemonLaunch(false, "/usr/bin/bun", "/repo/cli.js", true, undefined, "linux");
		expect(launch.program).toContain(join("scripts", "pi-web", "daemon.ts"));
		expect(launch.args).toEqual([]);
	});

	test("POSIX, node-hosted pi spawns the resolved bun explicitly", () => {
		const launch = daemonLaunch(false, "/usr/bin/node", "/repo/cli.js", false, "/usr/local/bin/bun", "linux");
		expect(launch.program).toBe("/usr/local/bin/bun");
		expect(launch.args[0]).toContain(join("scripts", "pi-web", "daemon.ts"));
	});

	test("the spawn env carries no provider key and no pane identity", () => {
		const saved = { ...process.env };
		process.env.PI_SUBAGENT_TEST_KEY = "no";
		process.env.LITELLM_API_KEY = "sk-leak";
		process.env.HERDR_PANE_ID = "w5:p65";
		process.env.ANTHROPIC_API_KEY = "sk-leak";
		try {
			const f = fixture();
			maybeStartDaemon(f.effects);
			const env = f.spawns[0]!.env;
			expect(env.LITELLM_API_KEY).toBeUndefined();
			expect(env.ANTHROPIC_API_KEY).toBeUndefined();
			expect(env.HERDR_PANE_ID).toBeUndefined();
			expect(env.PI_SUBAGENT_TEST_KEY).toBeUndefined();
			expect(env.HERDR_SOCKET_PATH).toBe(process.env.HERDR_SOCKET_PATH);
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
			for (const [key, value] of Object.entries(saved)) process.env[key] = value;
		}
	});

	test("W14: the agent-dir locator rides the spawn — the daemon must resolve the SAME state dir the launcher locks on", () => {
		const saved = { ...process.env };
		process.env.PI_CODING_AGENT_DIR = "C:\\custom\\agent";
		try {
			const f = fixture();
			maybeStartDaemon(f.effects);
			// A locator, not a secret: `PI_`-prefixed, but stripping it made the
			// daemon write its pid/token/config to the DEFAULT dir while the
			// launcher checked the override — two state dirs, one invisible daemon.
			expect(f.spawns[0]!.env.PI_CODING_AGENT_DIR).toBe("C:\\custom\\agent");
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
			for (const [key, value] of Object.entries(saved)) process.env[key] = value;
		}
	});
});

// ---------------------------------------------------------------------------
// (d) failure is swallowed
// ---------------------------------------------------------------------------

describe("gate (d): a failed spawn never blocks startup", () => {
	test("a throwing spawn is swallowed and logged", () => {
		const f = fixture({ spawnThrows: true });
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.spawns).toEqual([]);
		expect(f.logs.join("\n")).toContain("EACCES");
	});

	test("a throwing lock check is swallowed too", () => {
		const f = fixture({
			isDaemonLive: () => {
				throw new Error("EPERM");
			},
		});
		expect(() => maybeStartDaemon(f.effects)).not.toThrow();
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.logs.join("\n")).toContain("EPERM");
	});

	test("a throwing lockPaths is swallowed", () => {
		const f = fixture({
			lockPaths: () => {
				throw new Error("ENOENT");
			},
		});
		expect(maybeStartDaemon(f.effects)).toBe(false);
		expect(f.spawns).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// (e) the import allowlist
// ---------------------------------------------------------------------------

/** Every import specifier the launcher names, from the file's own text (a runtime specifier list, not a resolver walk). */
function importSpecifiers(source: string): string[] {
	const found: string[] = [];
	for (const match of source.matchAll(/(?:^|\n)\s*import\s+(?:type\s+)?[^;]*?from\s*["']([^"']+)["']/g)) found.push(match[1]!);
	// Side-effect-only imports (`import "x"`) too.
	for (const match of source.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) found.push(match[1]!);
	return [...new Set(found)].sort();
}

describe("gate (e): the import allowlist", () => {
	const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");

	test("the launcher imports no daemon module", () => {
		const specifiers = importSpecifiers(source);
		const allowed = new Set(["node:child_process", "node:fs", "node:os", "node:path", "../lib/layout.js", "../lib/runtime.js"]);
		for (const specifier of specifiers) {
			if (allowed.has(specifier)) continue;
			// The pi package is the one non-`node:`/`lib/` specifier, and only
			// ever as a type-only import: bun/jiti erase it, so nothing from it
			// is loaded at pi startup.
			expect(specifier).toBe("@earendil-works/pi-coding-agent");
		}
		expect(specifiers).toContain("../lib/layout.js");
		expect(specifiers).toContain("../lib/runtime.js");
	});

	test("no specifier reaches scripts/pi-web (the daemon's own modules)", () => {
		const specifiers = importSpecifiers(source);
		for (const specifier of specifiers) {
			expect(specifier).not.toContain("scripts/");
			expect(specifier).not.toContain("pi-web/");
			expect(specifier).not.toMatch(/herdr|server|endpoint|env-scrub|lifecycle/i);
		}
		expect(source).not.toContain("Bun.serve");
		expect(source).not.toContain("node:net");
	});

	test("the one non-allowlisted specifier is a type-only import", () => {
		expect(source).toMatch(/import type \{ ExtensionAPI \} from "@earendil-works\/pi-coding-agent"/);
	});
});
