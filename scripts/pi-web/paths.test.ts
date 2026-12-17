/**
 * Tests for scripts/pi-web/paths.ts — the daemon's state paths.
 *
 * Two claims, both cheap and both load-bearing:
 *
 *   1. every path is under `agentDir()`, resolved through `lib/layout.ts` and
 *      nothing else, so the launcher's process and the daemon's process agree on
 *      where the state lives (design D11's single-instance lock depends on there
 *      being exactly one answer);
 *   2. the state dir is gitignored while its tracked template is not — the
 *      `agent/pi-blackhole/` shape, where the negation only works because the
 *      rule ignores the directory's *contents*, not the directory (git never
 *      descends into an excluded directory, so a negation under one is dead).
 *
 * `PI_CODING_AGENT_DIR` is the seam `lib/layout.ts` itself exposes, and the same
 * one `lib/analytics.test.ts` already uses — no injection, no fs mocking.
 *
 * Run from the repo root: `bun test scripts/pi-web/paths.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import {
	CONFIG_EXAMPLE_NAME,
	STATE_DIR_NAME,
	configExampleFile,
	configFile,
	enrollCodesFile,
	heartbeatFile,
	logFile,
	pidFile,
	stateDir,
	tokenFile,
} from "./paths.js";
import { agentDir } from "../../agent/extensions/lib/layout.js";

/** Every accessor in the module — a new path must join this list, not skip it. */
const accessors: Array<[string, () => string]> = [
	["stateDir", stateDir],
	["pidFile", pidFile],
	["heartbeatFile", heartbeatFile],
	["tokenFile", tokenFile],
	["enrollCodesFile", enrollCodesFile],
	["configFile", configFile],
	["configExampleFile", configExampleFile],
	["logFile", logFile],
];

/** Repo root, from this file's own location — never from the cwd we were run in. */
const REPO = resolve(import.meta.dir, "..", "..");

/** Normalised for comparison: Windows mixes `/` and `\` across the two sides. */
const key = (p: string): string => p.split(sep).join("/").toLowerCase();

describe("paths", () => {
	test("every path is under agentDir(), and moves with it", () => {
		const saved = process.env.PI_CODING_AGENT_DIR;
		const probe = join(tmpdir(), `pi-web-paths-${Date.now()}-${Math.random().toString(36).slice(2)}`, "agent");
		process.env.PI_CODING_AGENT_DIR = probe;
		try {
			const root = agentDir();
			expect(key(root)).toBe(key(probe));
			for (const [name, get] of accessors) {
				const path = get();
				// `key`-prefixed: the comparison is about location, not spelling.
				expect(path.startsWith(root), `${name} -> ${path} is not under ${root}`).toBe(true);
			}
			// The state dir is the agent dir plus one segment — not a nested path
			// a rename of the agent dir would strand.
			expect(key(stateDir())).toBe(`${key(root)}/${STATE_DIR_NAME}`);
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		}
	});

	test("the state paths are distinct files in one directory — no two collide", () => {
		const files = [pidFile, heartbeatFile, tokenFile, enrollCodesFile, configFile, configExampleFile, logFile].map((get) => get());
		expect(new Set(files.map(key)).size).toBe(files.length);
		for (const file of files) expect(dirname(file)).toBe(stateDir());
	});

	test("the tracked template is the module's only tracked name", () => {
		expect(configExampleFile()).toBe(join(stateDir(), CONFIG_EXAMPLE_NAME));
	});

	test("paths.ts resolves to a node:plus-layout module graph (no fs, no pi)", async () => {
		// The launcher's import allowlist admits `node:*` plus lib/layout; a path
		// module that grew a `node:fs` import would put filesystem work on pi's
		// startup path. The source text is the cheapest place to pin that.
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(join(import.meta.dir, "paths.ts"), "utf8");
		const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
		expect(specifiers).toEqual(["node:path", "../../agent/extensions/lib/layout.js"]);
	});
});

describe("git ignores the daemon's state, not the tracked template", () => {
	/** `git check-ignore -v <path>`: exit 0 = ignored (the matching rule on stdout). */
	const checkIgnore = (relPath: string): { ignored: boolean; out: string } => {
		const run = spawnSync("git", ["check-ignore", "-v", relPath], { cwd: REPO, encoding: "utf8" });
		return { ignored: run.status === 0, out: (run.stdout ?? "").trim() };
	};

	/**
	 * `check-ignore` reports the *tree's* state, and a tracked file is never
	 * ignored — so a file that is tracked proves the negation reached it, and the
	 * rule is tested against an untracked sibling too.
	 */
	const statePath = (name: string): string => `agent/${STATE_DIR_NAME}/${name}`;

	test("the state files are ignored, each by a named rule that is not a loose sweep", () => {
		// Every one of these must be ignored, and for the reason we think: a rule that
		// names this directory. A `*.log` sweep would hide a missing rule for the log.
		for (const name of ["daemon.pid", "daemon.heartbeat", "token", "enroll-codes.json", "config.json", "pi-web.log"]) {
			const { ignored, out } = checkIgnore(statePath(name));
			if (!ignored) throw new Error(`${name} is not ignored: ${out}`);
			if (!out.includes(`agent/${STATE_DIR_NAME}`)) {
				throw new Error(`${name} is not matched by a rule that names the state dir: ${out}`);
			}
		}
		// …and the token is ignored for pi-web's own rule, not by accident of a
		// looser pattern — this is the root-equivalent file (design D2).
		const token = checkIgnore(statePath("token"));
		if (!token.out.includes(`agent/${STATE_DIR_NAME}/*`)) throw new Error(`token is not matched by the state-dir rule: ${token.out}`);
	});

	test("a state file is never re-ignored by the template's negation", () => {
		// The negation is a single file name. If it ever widened to the directory's
		// contents, the token would become tracked — so pin that only the template
		// survives it.
		for (const name of ["config.json", "daemon.pid", "enroll-codes.json"]) {
			if (checkIgnore(statePath(name)).ignored === false) throw new Error(`${name} must be ignored`);
		}
	});

	test("config.example.json is NOT ignored and is tracked", () => {
		const rel = `agent/${STATE_DIR_NAME}/${CONFIG_EXAMPLE_NAME}`;
		expect(checkIgnore(rel).ignored).toBe(false);
		const tracked = spawnSync("git", ["ls-files", "--error-unmatch", rel], { cwd: REPO, encoding: "utf8" });
		expect(tracked.status, `${rel} must be tracked: ${tracked.stderr ?? ""}`).toBe(0);
	});

	test("the state dir the module names is the dir git ignores", () => {
		// The two claims above are about a path; this one ties them to the code, so
		// renaming the dir without moving the rule fails here rather than shipping a
		// live token into git. The repo's own agent dir is the one git sees.
		const saved = process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		try {
			const rel = relative(REPO, agentDir());
			// Only meaningful when the agent dir is this checkout (the normal case).
			if (rel.startsWith("..") || !rel) return;
			const stateRel = `${rel.split(/[\\/]/).join("/")}/${STATE_DIR_NAME}`;
			const { ignored, out } = checkIgnore(`${stateRel}/daemon.pid`);
			if (!ignored) throw new Error(`${stateRel}/daemon.pid is not ignored: ${out}`);
			// And it is the module's own state dir, not merely a same-named one.
			expect(key(stateDir())).toBe(`${key(resolve(REPO, stateRel))}`);
		} finally {
			if (saved !== undefined) process.env.PI_CODING_AGENT_DIR = saved;
		}
	});
});
