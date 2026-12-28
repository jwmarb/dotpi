/**
 * E2E: the environment axis over real tunnels (plan 2026-12-13, step 12).
 *
 * The pins, verbatim from the plan:
 *   - with no environment switch, the session is LOCAL and `bash` runs
 *     `uname -n` on THIS machine (not a container);
 *   - `set_environment {environment:"dev"}` reports `/srv/e2e-dev`;
 *   - `write` lands a file in the dev container (`docker exec` proves it);
 *   - a `cd` then a switch back to `local` and a `bash` `pwd` proves the local
 *     cwd was never moved;
 *   - `/remote-env` (the human path) switches too;
 *   - the merged states file's dev row carries `here` while the environment is
 *     dev (schema v3 — decision 3).
 *
 * The premise: run.sh exports PI_REMOTE_ENV for the sibling suites' remote
 * premise — every test here starts from the LOCAL-first slate (the var deleted,
 * the slot reset) and switches explicitly, and afterEach restores the var so
 * the suites that run after this file keep their premise.
 *
 * Self-skips without `PI_REMOTE_E2E=1`; run through the harness:
 *     bash agent/extensions/pi-remote/e2e/run.sh
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, execSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

import { opsFor, remoteConfig, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../../lib/remote-tunnel.js";
import { currentEnv, initEnv, publishEnvVar, resetEnvForTesting } from "../../lib/remote-env.js";
import { readMergedTunnelStates, tunnelStatesDir } from "../../lib/tunnel-states.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;
const DEV = "dev";
const TEST_TIMEOUT_MS = 90_000;
const e2eTest = (name: string, fn: () => Promise<void>): void => {
	test(name, fn, TEST_TIMEOUT_MS);
};

/** run.sh's premise value, saved at import: every test restores it after itself. */
const SAVED_ENV = process.env.PI_REMOTE_ENV;

live("the environment axis over real tunnels", () => {
	let projectDir = "";
	let started: Promise<void> | undefined;
	let importCounter = 0;

	/** The harness's spawn seam: every ssh rides the temp ssh config via -F. */
	function e2eSpawn(command: string, args: string[], options: Record<string, unknown>): ChildProcess {
		if (command === "ssh") {
			const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
			if (!config) {
				throw new Error("PI_REMOTE_E2E_SSH_CONFIG is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
			}
			return nodeSpawn("ssh", ["-F", config, ...args], options as never);
		}
		return nodeSpawn(command, args, options as never);
	}

	function ensureReady(): Promise<void> {
		if (!started) {
			started = (async () => {
				const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
				const project = process.env.PI_REMOTE_E2E_PROJECT;
				if (!config || !project) {
					throw new Error("PI_REMOTE_E2E_SSH_CONFIG / PI_REMOTE_E2E_PROJECT are unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
				}
				if (!process.env.PI_CODING_AGENT_DIR) {
					process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "pi-remote-e2e-agent-"));
				}
				projectDir = project;
				setTunnelDepsForTesting({ cwd: project, spawn: e2eSpawn as never });
				await startAll(() => {});
				const bad = tunnelStates().filter((s) => s.state !== "ready");
				if (bad.length > 0) {
					throw new Error(`tunnels not ready: ${bad.map((s) => s.name).join(", ")}`);
				}
			})();
		}
		return started;
	}

	afterAll(async () => {
		await stopAll();
		setTunnelDepsForTesting(undefined);
	});

	// The local-first slate EVERY test starts from: the inherited premise value
	// deleted, the slot reset — decision 1's default, measured.
	function localSlate(): void {
		delete process.env.PI_REMOTE_ENV;
		resetEnvForTesting();
	}

	// The sibling suites keep their premise: the var is back after every test.
	afterEach(() => {
		resetEnvForTesting();
		if (SAVED_ENV === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = SAVED_ENV;
	});

	interface Harness {
		tools: Record<string, unknown>[];
		commands: Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }>;
		active: { list: string[] };
	}

	/**
	 * Load the extension through a stub API (the better-edit harness's shape,
	 * plus command capture and a stateful active set). The module-level cfg
	 * reads through the live registry; a query-busted import re-evaluates it.
	 */
	async function bringUp(): Promise<Harness> {
		await ensureReady();
		const tools: Record<string, unknown>[] = [];
		const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
		const active = { list: ["bash", "read", "edit", "todo", "grep", "find", "ffgrep", "fffind", "ls"] };
		const api = new Proxy({} as Record<string, unknown>, {
			get(_target, prop: string) {
				if (prop === "registerTool") {
					return (tool: Record<string, unknown>): void => void tools.push(tool);
				}
				if (prop === "registerCommand") {
					return (name: string, def: { description: string; handler: (args: string, ctx: unknown) => Promise<void> }): void => void commands.set(name, def);
				}
				if (prop === "on") return () => {};
				if (prop === "getActiveTools") return () => [...active.list];
				if (prop === "setActiveTools") return (next: string[]): void => void (active.list = [...next]);
				if (prop === "getAllTools") return () => [];
				if (prop === "events") return { emit: () => {}, on: () => () => {} };
				return (): undefined => undefined;
			},
		});
		const mod = (await import(`../index.js?e2e-env=${importCounter++}`)) as { default: (pi: unknown) => void };
		mod.default(api);
		// What session_start does for the environment (minus the tunnel
		// re-startAll — ensureReady already brought them up): the slot seeded
		// from the config and published for the descendants.
		initEnv(remoteConfig());
		publishEnvVar();
		return { tools, commands, active };
	}

	/** The tool-call ctx the built-ins need (resolveSpawnContext reads sessionManager).
	 *  `cwd` overrides the session cwd (projectDir by default) — the `ls` pins
	 *  pass a remote cwd to prove `ctx.cwd` selects the remote base. */
	function toolCtx(cwd?: string): Record<string, unknown> {
		return {
			cwd: cwd ?? projectDir,
			sessionManager: { getSessionId: () => "e2e-env", getSessionFile: () => undefined },
			ui: { notify: () => {}, setStatus: () => {} },
		};
	}

	function textOf(result: unknown): string {
		const content = (result as { content?: { type: string; text?: string }[] }).content;
		return (content ?? []).map((c) => c.text ?? "").join("\n");
	}

	/** The full tool result (content + details) — the `ls` pins read `details`
	 *  (entryLimitReached / truncation), which the text wrapper drops. */
	async function callToolResult(h: Harness, name: string, params: Record<string, unknown>, cwd?: string): Promise<unknown> {
		const tool = h.tools.find((t) => t.name === name);
		if (!tool) throw new Error(`tool "${name}" not registered (captured: ${h.tools.map((t) => String(t.name)).join(", ")})`);
		return (tool.execute as (...args: unknown[]) => Promise<unknown>)("call-1", params, undefined, undefined, toolCtx(cwd));
	}

	async function callTool(h: Harness, name: string, params: Record<string, unknown>, cwd?: string): Promise<string> {
		return textOf(await callToolResult(h, name, params, cwd));
	}

	e2eTest("(i) no switch: the session is local; bash runs uname -n on THIS machine", async () => {
		localSlate();
		const h = await bringUp();
		expect(currentEnv()).toBe("local");
		const out = await callTool(h, "bash", { command: "uname -n" });
		// The FIRST line is the command's output: this machine's hostname, never
		// a container's.
		expect(out.split("\n")[0]?.trim()).toBe(hostname().trim());
		expect(out).toContain("[env local");
	});

	e2eTest("(ii) set_environment {environment:\"dev\"} reports /srv/e2e-dev", async () => {
		localSlate();
		const h = await bringUp();
		// The dev tunnel's cwd is process memory and the sibling suites move it:
		// establish it deterministically before the switch reads it.
		await opsFor(DEV).setCwd("/srv/e2e-dev");
		const out = await callTool(h, "set_environment", { environment: DEV });
		expect(currentEnv()).toBe(DEV);
		expect(out).toContain("/srv/e2e-dev");
	});

	e2eTest("(iii) write lands a file in the dev container (docker exec proves it)", async () => {
		localSlate();
		const h = await bringUp();
		await opsFor(DEV).setCwd("/srv/e2e-dev");
		await callTool(h, "set_environment", { environment: DEV });
		const rel = "e2e-env-write.txt";
		const marker = `env-axis ${Date.now()}`;
		const out = await callTool(h, "write", { path: rel, content: `${marker}\n` });
		expect(out).toContain("Successfully wrote");
		expect(out).toContain(`[env ${DEV}`);
		// The bytes landed in the CONTAINER, at the mapped path (localCwd-relative
		// → the dev tunnel's live cwd).
		const proof = execSync(`docker exec pi-remote-e2e-dev cat /srv/e2e-dev/${rel}`).toString();
		expect(proof).toContain(marker);
	});

	e2eTest("(iv) a cd on dev never moves the local cwd: switch back and pwd", async () => {
		localSlate();
		const h = await bringUp();
		await opsFor(DEV).setCwd("/srv/e2e-dev");
		await callTool(h, "set_environment", { environment: DEV });
		// A cd in a remote bash call moves the DEV tunnel's cwd (trackCwd → setCwd).
		const moved = await callTool(h, "bash", { command: "cd /srv/e2e-prod && pwd" });
		expect(moved).toContain("/srv/e2e-prod");
		await callTool(h, "set_environment", { environment: "local" });
		// Back local: the pwd is pi's own session cwd — the local cwd was never moved.
		const pwd = await callTool(h, "bash", { command: "pwd" });
		expect(pwd.split("\n")[0]?.trim()).toBe(projectDir);
		expect(pwd).toContain("[env local");
	});

	e2eTest("(v) /remote-env — the human path — switches too", async () => {
		localSlate();
		const h = await bringUp();
		await opsFor(DEV).setCwd("/srv/e2e-dev");
		const notes: string[] = [];
		const ctx = { ui: { notify: (m: string) => notes.push(m), setStatus: () => {} } };
		const command = h.commands.get("remote-env");
		expect(command).toBeDefined();
		await command?.handler(`agent@${DEV} /srv/e2e-dev`, ctx);
		expect(currentEnv()).toBe(DEV);
		expect(await opsFor(DEV).cwd()).toBe("/srv/e2e-dev");
		expect(notes.join("\n")).toContain(DEV);
	});

	e2eTest("(vi) the merged states file's dev row carries `here` while the environment is dev", async () => {
		localSlate();
		const h = await bringUp();
		// The switch itself republishes (W2): the readiness gate's cwd refresh
		// published before the slot moved, and switchEnvironment's republishStates
		// writes the snapshot under the NEW environment — no cwd op needed, so the
		// test proves the switch, not the cwd op.
		await callTool(h, "set_environment", { environment: DEV });
		const dir = tunnelStatesDir();
		const merged = readMergedTunnelStates(dir, { alive: (pid) => pid === process.pid });
		expect(merged.find((r) => r.name === DEV)?.here).toBe(true);
		// And back to local: the republish names no host — the mark is gone.
		await callTool(h, "set_environment", { environment: "local" });
		const after = readMergedTunnelStates(dir, { alive: (pid) => pid === process.pid });
		expect(after.find((r) => r.name === DEV)?.here).toBe(false);
	});
	const LS_REMOTE_DIR = "/srv/e2e-dev/ls-fixture";

	/** Run a remote command on dev, requiring exit 0; returns its output. */
	async function execDev(command: string): Promise<string> {
		let out = "";
		const result = await opsFor(DEV).exec({ command, cwd: ".", onData: (b) => void (out += b.toString("utf8")) });
		if (result.exitCode !== 0) throw new Error(`dev exec "${command}" exited ${result.exitCode}:\n${out}`);
		return out;
	}

	/**
	 * A remote fixture with entries no local file shares, plus local-only
	 * counterparts at localCwd: a listing that leaked locally (or mapped
	 * through the local `.pi` exception) would show the local names instead.
	 * The dev tunnel's cwd is left at the fixture dir.
	 */
	async function setupLsFixture(): Promise<void> {
		await execDev(
			`mkdir -p ${LS_REMOTE_DIR}/RemoteDir ${LS_REMOTE_DIR}/empty && printf 'remote\\n' > ${LS_REMOTE_DIR}/remote-only.txt && printf 'remote\\n' > ${LS_REMOTE_DIR}/.remote-hidden && printf 'remote\\n' > ${LS_REMOTE_DIR}/zeta.txt`,
		);
		mkdirSync(path.join(projectDir, "LocalDir"), { recursive: true });
		writeFileSync(path.join(projectDir, "local-only.txt"), "local\n");
		writeFileSync(path.join(projectDir, ".local-hidden"), "local\n");
		await opsFor(DEV).setCwd(LS_REMOTE_DIR);
	}

	type LsDetails = { entryLimitReached?: number; truncation?: { truncated?: boolean } };
	function detailsOf(result: unknown): LsDetails | undefined {
		return (result as { details?: LsDetails }).details;
	}

	/** The fixture's sorted remote listing, stamped, with no local leakage. */
	function expectRemoteLs(result: unknown): void {
		const text = textOf(result);
		expect(text.startsWith(".remote-hidden\nempty/\nremote-only.txt\nRemoteDir/\nzeta.txt")).toBe(true);
		expect(text).toContain(`[env ${DEV}`);
		expect(text).not.toContain("local-only");
		expect(text).not.toContain("LocalDir");
		expect(text).not.toContain(".local-hidden");
		expect(detailsOf(result)).toBeUndefined();
	}

	e2eTest("(vii) ls over a real tunnel: remote-absolute, local-display and ctx.cwd list the same remote-only entries", async () => {
		localSlate();
		const h = await bringUp();
		await setupLsFixture();
		// Remote-absolute: sent unchanged through the classified readdir.
		expectRemoteLs(await callToolResult(h, "ls", { host: DEV, path: LS_REMOTE_DIR }));
		// Local-display: projectDir (localCwd) maps into the live remote cwd.
		expectRemoteLs(await callToolResult(h, "ls", { host: DEV, path: projectDir }));
		// No path: the relative base is ctx.cwd, a remote absolute path.
		expectRemoteLs(await callToolResult(h, "ls", { host: DEV }, LS_REMOTE_DIR));
	});

	e2eTest("(viii) ls over a real tunnel: empty directory, missing and file errors", async () => {
		localSlate();
		const h = await bringUp();
		await setupLsFixture();
		const empty = await callToolResult(h, "ls", { host: DEV, path: `${LS_REMOTE_DIR}/empty` });
		expect(textOf(empty)).toContain("(empty directory)");
		expect(textOf(empty)).toContain(`[env ${DEV}`);
		expect(detailsOf(empty)).toBeUndefined();
		await expect(callToolResult(h, "ls", { host: DEV, path: `${LS_REMOTE_DIR}/missing` })).rejects.toThrow(`Path not found: ${LS_REMOTE_DIR}/missing`);
		await expect(callToolResult(h, "ls", { host: DEV, path: `${LS_REMOTE_DIR}/remote-only.txt` })).rejects.toThrow(`Not a directory: ${LS_REMOTE_DIR}/remote-only.txt`);
	});

	e2eTest("(ix) ls over a real tunnel: limit and byte-truncation details through the full tool result", async () => {
		localSlate();
		const h = await bringUp();
		await setupLsFixture();
		const limited = await callToolResult(h, "ls", { host: DEV, path: LS_REMOTE_DIR, limit: 2 });
		expect(textOf(limited)).toContain(".remote-hidden\nempty/\n\n[2 entries limit reached. Use limit=4 for more]");
		expect(textOf(limited)).toContain(`[env ${DEV}`);
		expect(detailsOf(limited)?.entryLimitReached).toBe(2);
		expect(detailsOf(limited)?.truncation).toBeUndefined();
		const zero = await callToolResult(h, "ls", { host: DEV, path: LS_REMOTE_DIR, limit: 0 });
		expect(textOf(zero)).toContain(".remote-hidden\n\n[1 entries limit reached. Use limit=2 for more]");
		expect(detailsOf(zero)?.entryLimitReached).toBe(1);
		const fractional = await callToolResult(h, "ls", { host: DEV, path: LS_REMOTE_DIR, limit: 2.9 });
		expect(textOf(fractional)).toContain(".remote-hidden\nempty/\n\n[2 entries limit reached. Use limit=4 for more]");
		expect(detailsOf(fractional)?.entryLimitReached).toBe(2);
		// Truncation: 2000 long-named entries exceed DEFAULT_MAX_BYTES
		// (50.0KB) only when the entry limit does not cap them first —
		// pass a limit above the entry count.
		await execDev(
			`mkdir -p ${LS_REMOTE_DIR}/trunc && i=1; while [ "$i" -le 2000 ]; do touch "${LS_REMOTE_DIR}/trunc/entry-$i-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; i=$((i+1)); done`,
		);
		const truncated = await callToolResult(h, "ls", { host: DEV, path: `${LS_REMOTE_DIR}/trunc`, limit: 5000 });
		expect(textOf(truncated)).toContain("[50.0KB limit reached]");
		expect(detailsOf(truncated)?.truncation?.truncated).toBe(true);
		expect(detailsOf(truncated)?.entryLimitReached).toBeUndefined();
	});

});
