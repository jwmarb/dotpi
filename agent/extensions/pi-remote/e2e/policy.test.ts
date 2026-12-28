/**
 * E2E: the path policy against a real remote (plan Task 13, Review Focus 1 + 2).
 *
 * `lib/remote-config.test.ts` pins `mapPath` as a pure function; these tests
 * pin the same policy through the live tunnel — the single gate `opsFor`:
 *
 *   1. A path under `localCwd` is served from the REMOTE mapped path, proved
 *      by a file that differs locally and remotely (no silent local reads).
 *   2. The agent dir and the project `.pi` dir stay LOCAL — `read` serves
 *      local bytes, `write` lands locally, and the remote never sees them.
 *   3. Any other out-of-root path is a loud error naming the host, the
 *      target path, `localCwd`, the target's LIVE cwd, the `cd` remedy and both
 *      allowed roots — and the
 *      remote sees no syscall for it (asserted via a marker file written
 *      through the agent and a before/after remote listing).
 *
 * Self-skips without `PI_REMOTE_E2E=1`; run through the harness:
 *
 *     bash agent/extensions/pi-remote/e2e/run.sh
 *
 * Environment: see serve.test.ts's header (the same three vars run.sh sets).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { agentDir } from "../../lib/layout.js";
import { remoteConfig, opsFor, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../../lib/remote-tunnel.js";
import { resolveLsPath } from "../../lib/remote-config.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

const PRIMARY = "rg";
const TEST_TIMEOUT_MS = 60_000;
const e2eTest = (name: string, fn: () => Promise<void>): void => {
	test(name, fn, TEST_TIMEOUT_MS);
};

/** The ssh wrapper — identical to serve.test.ts's (see its header for why). */
function e2eSpawn(command: string, args: string[], options: SpawnOptions): ChildProcess {
	if (command === "ssh") {
		const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
		if (!config) {
			throw new Error("PI_REMOTE_E2E_SSH_CONFIG is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
		}
		// Same defensive `-n <file>` strip as serve.test.ts — the lib fix
		// landed (83c5f76); the strip stays until the lib is the only writer.
		return nodeSpawn("ssh", ["-F", config, ...args], options);
	}
	return nodeSpawn(command, args, options);
}

let projectDir = "";
let started: Promise<void> | undefined;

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
			setTunnelDepsForTesting({ cwd: project, spawn: e2eSpawn });
			await startAll(() => {});
			const bad = tunnelStates().filter((s) => s.state !== "ready");
			if (bad.length > 0) {
				throw new Error(`tunnels not ready: ${bad.map((s) => `${s.name}: ${s.state}${s.detail ? ` — ${s.detail}` : ""}`).join("; ")}`);
			}
		})();
		started.catch(() => {
			started = undefined;
		});
	}
	return started;
}

afterAll(async () => {
	await stopAll();
	setTunnelDepsForTesting(undefined);
});

/** The host's LIVE cwd (the dynamic base, T10): the tunnel's mirror — the
 *  agent's own answer — not a configured remoteCwd (the list shape has none). */
async function liveCwd(host: string): Promise<string> {
	return opsFor(host).cwd();
}

async function execCollect(host: string | undefined, command: string, cwd = "."): Promise<string> {
	let out = "";
	const result = await opsFor(host).exec({ command, cwd, onData: (b) => void (out += b.toString("utf8")) });
	if (result.exitCode !== 0) {
		throw new Error(`exec "${command}" exited ${result.exitCode} (signal ${result.signal ?? "none"}):\n${out}`);
	}
	return out;
}

/** Capture a rejection's message; a resolution fails the test loudly. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
	const err = await promise.then(
		(value) => {
			throw new Error(`expected a rejection, got: ${String(value)}`);
		},
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(Error);
	return err as Error;
}

live("path policy against a real remote", () => {
	e2eTest("read under localCwd is served from the REMOTE mapped path, proven by a file that differs locally and remotely", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		// One relative path, two worlds: a LOCAL file under localCwd and a
		// REMOTE file at the mapped remoteCwd path, with different content.
		writeFileSync(path.join(projectDir, "policy-marker.txt"), "LOCAL policy bytes");
		await ops.writeFile("policy-marker.txt", "REMOTE policy bytes");
		// Relative: resolves against localCwd, maps into remoteCwd — the bytes
		// served are the REMOTE file's, not the local one's.
		expect((await ops.readFile("policy-marker.txt")).toString()).toBe("REMOTE policy bytes");
		// An absolute path under localCwd maps the same way.
		expect((await ops.readFile(path.join(projectDir, "policy-marker.txt"))).toString()).toBe("REMOTE policy bytes");
		// The local file was neither served nor clobbered.
		expect(readFileSync(path.join(projectDir, "policy-marker.txt"), "utf8")).toBe("LOCAL policy bytes");
	});

	e2eTest("read of an agent-dir path is served from the LOCAL agent dir, and the remote copy is untouched", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		const localAgentFile = path.join(agentDir(), "policy-agent-marker.txt");
		writeFileSync(localAgentFile, "LOCAL AGENT POLICY");
		// A same-named file exists on the remote too — it must never be the
		// source for the agent-dir path (Review Focus 1: pi reads its config
		// on this machine; the remote never will).
		await ops.writeFile("policy-agent-marker.txt", "REMOTE AGENT POLICY COPY");
		expect((await ops.readFile(localAgentFile)).toString()).toBe("LOCAL AGENT POLICY");
		// The remote copy is untouched: still its own content, never served.
		const remoteCopy = await execCollect(PRIMARY, `cat ${await liveCwd(PRIMARY)}/policy-agent-marker.txt`);
		expect(remoteCopy.trim()).toBe("REMOTE AGENT POLICY COPY");
	});

	e2eTest("write of an agent-dir path lands locally; the remote has no such file", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		const localOut = path.join(agentDir(), "policy-agent-out.txt");
		await ops.writeFile(localOut, "landed locally");
		expect(readFileSync(localOut, "utf8")).toBe("landed locally");
		// Had the policy leaked, the write would have landed at the remote's
		// mapped location instead — there is no such file there.
		const verdict = await execCollect(PRIMARY, `test -e ${await liveCwd(PRIMARY)}/policy-agent-out.txt && echo FOUND || echo MISSING`);
		expect(verdict.trim()).toBe("MISSING");
	});

	e2eTest("out-of-root read/write/grep/find all reject with the loud message; the remote sees no syscall for them (asserted via a marker file the agent writes on every op)", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		const cfg = remoteConfig();
		expect(cfg).toBeDefined();
		// The live cwd (the dynamic base) — the listing root and the pin's subject.
		const live = await liveCwd(PRIMARY);
		// The marker is written through the tunnel — a real agent op — and
		// anchors the remote listing: every rejected call below must leave it
		// (and every other file) byte-for-byte and mtime-for-mtime untouched,
		// which is the observable proof the remote saw no syscall for them.
		await ops.writeFile("policy-canary.txt", "canary");
		const snapshot = async (): Promise<string> =>
			execCollect(PRIMARY, `find ${live} -type f -printf '%p|%s|%T@\\n' | sort`);
		const before = await snapshot();

		const outOfRoot = [
			"/etc/hosts",
			// A sibling of localCwd: the separator boundary, not a prefix match.
			path.join(projectDir, "..", "pi-remote-e2e-sibling.txt"),
			// A remote-absolute path is not auto-mapped: outside the roots here.
			"/home/agent/.ssh/authorized_keys",
		];
		for (const p of outOfRoot) {
			const resolved = path.resolve(projectDir, p);
			for (const call of [
				() => ops.readFile(p),
				() => ops.writeFile(p, "leak"),
				() => ops.grep({ pattern: "needle", path: p, ignoreCase: false, literal: false, context: 0, limit: 10 }),
				() => ops.find({ pattern: "*", path: p, limit: 10 }),
			]) {
				const err = await rejection(call());
				// The loud message (Review Focus 2): names the host, the
				// resolved path, both cwds and both allowed roots — and states
				// that nothing was resolved on any host.
				expect(err.message).toContain(`remote host "${PRIMARY}"`);
				expect(err.message).toContain(resolved);
				expect(err.message).toContain(cfg!.localCwd);
				expect(err.message).toContain(live); // the LIVE cwd, not a configured base (T10)
				expect(err.message).toContain(cfg!.agentDir);
				expect(err.message).toContain(cfg!.projectPiDir);
				expect(err.message).toContain("cd"); // the remedy: cd on the target, or work under localCwd
				expect(err.message).toContain("Nothing was resolved on any host");
			}
		}
		// The remote sees nothing: the listing is identical before/after.
		expect(await snapshot()).toBe(before);
	});

	e2eTest("project .pi dir stays local for reads", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		// The settings file that configures remote mode itself lives under
		// <localCwd>/.pi — it must be served from the LOCAL tree.
		const settingsPath = path.join(projectDir, ".pi", "settings.json");
		const local = readFileSync(settingsPath, "utf8");
		expect((await ops.readFile(settingsPath)).toString()).toBe(local);
		writeFileSync(path.join(projectDir, ".pi", "policy-local.txt"), "project-local bytes");
		expect((await ops.readFile(path.join(projectDir, ".pi", "policy-local.txt"))).toString()).toBe("project-local bytes");
		// And the exception does not leak the other way: no such file on the
		// remote's mapped root.
		const verdict = await execCollect(PRIMARY, `test -e ${await liveCwd(PRIMARY)}/policy-local.txt && echo FOUND || echo MISSING`);
		expect(verdict.trim()).toBe("MISSING");
	});

	/** Load the real pi-remote extension through a stub API and capture the
	 *  registered `ls` tool definition (never a hand-built `LsPath`). */
	async function loadRegisteredLs(): Promise<Record<string, unknown>> {
		const tools: Record<string, unknown>[] = [];
		const api = new Proxy({} as Record<string, unknown>, {
			get(_target, prop: string) {
				if (prop === "registerTool") return (tool: Record<string, unknown>): void => void tools.push(tool);
				if (prop === "registerCommand" || prop === "on") return (): void => {};
				if (prop === "getActiveTools") return (): string[] => [];
				if (prop === "setActiveTools") return (): void => {};
				if (prop === "getAllTools") return (): unknown[] => [];
				if (prop === "events") return { emit: (): void => {}, on: (): (() => void) => (): void => {} };
				return (): undefined => undefined;
			},
		});
		const mod = (await import(`../index.js?policy-ls=${Date.now()}-${Math.random()}`)) as { default: (a: unknown) => void };
		mod.default(api);
		const ls = tools.find((t) => t.name === "ls");
		if (!ls) throw new Error(`ls tool was not registered (captured: ${tools.map((t) => String(t.name)).join(", ")})`);
		return ls;
	}

	async function callRegisteredLs(ls: Record<string, unknown>, params: Record<string, unknown>, ctxCwd: string): Promise<unknown> {
		return (ls.execute as (...args: unknown[]) => Promise<unknown>)("call-ls", params, undefined, undefined, {
			cwd: ctxCwd,
			sessionManager: { getSessionId: () => "e2e-policy", getSessionFile: () => undefined },
		});
	}

	function registeredText(result: unknown): string {
		const content = (result as { content?: { type: string; text?: string }[] }).content;
		return (content ?? []).map((c) => c.text ?? "").join("\n");
	}

	e2eTest("remote .pi/agent listings do not read local config; explicit local project .pi still does", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		const cfg = remoteConfig();
		expect(cfg).toBeDefined();
		const host = cfg!.hosts[PRIMARY];
		expect(host).toBeDefined();
		// A dedicated remote base, so its .pi/agent are fresh: no other
		// suite writes there.
		await execCollect(PRIMARY, "mkdir -p /srv/e2e/policy-ls/.pi /srv/e2e/policy-ls/agent");
		const live = await ops.setCwd("/srv/e2e/policy-ls");
		expect(live).toBe("/srv/e2e/policy-ls");
		const home = (await execCollect(PRIMARY, "printf '%s' \"$HOME\"")).trim();
		// Remote-only entries in the remote .pi/agent, local-only entries
		// in the local config roots — the two worlds must never mix.
		await execCollect(PRIMARY, `printf 'remote\\n' > /srv/e2e/policy-ls/.pi/remote-pi-only.txt && printf 'remote\\n' > /srv/e2e/policy-ls/agent/remote-agent-only.txt`);
		writeFileSync(path.join(projectDir, ".pi", "local-pi-only.txt"), "local pi bytes");
		writeFileSync(path.join(agentDir(), "local-agent-only.txt"), "local agent bytes");
		// Step-4 classification against the LIVE config and LIVE cwd, incl.
		// the ctx.cwd cases: absolute, remote ctx.cwd, absent ctx.cwd,
		// local-display ctx.cwd, and relative ctx.cwd all stay remote;
		// only an explicit local config root resolves local.
		const classify = (raw: string | undefined, ctxCwd: string | undefined) => resolveLsPath(cfg!, host!, raw, ctxCwd, live, home);
		expect(classify("/srv/e2e/policy-ls/.pi", undefined)).toEqual({ kind: "remote", path: "/srv/e2e/policy-ls/.pi" });
		expect(classify("/srv/e2e/policy-ls/agent", undefined)).toEqual({ kind: "remote", path: "/srv/e2e/policy-ls/agent" });
		expect(classify(".pi", live)).toEqual({ kind: "remote", path: "/srv/e2e/policy-ls/.pi" });
		expect(classify("agent", live)).toEqual({ kind: "remote", path: "/srv/e2e/policy-ls/agent" });
		expect(classify(".pi", undefined)).toEqual({ kind: "remote", path: "/srv/e2e/policy-ls/.pi" });
		expect(classify(".pi", projectDir)).toEqual({ kind: "remote", path: "/srv/e2e/policy-ls/.pi" });
		expect(classify(".pi", "sub")).toEqual({ kind: "remote", path: "/srv/e2e/policy-ls/sub/.pi" });
		expect(classify(path.join(projectDir, ".pi"), undefined)).toEqual({ kind: "local", path: path.join(projectDir, ".pi") });
		expect(classify(path.join(agentDir(), "local-agent-only.txt"), undefined)).toEqual({ kind: "local", path: path.join(agentDir(), "local-agent-only.txt") });
		expect(classify("..", live).kind).toBe("error"); // .. escapes the live remote cwd
		expect(classify(".pi", "/etc").kind).toBe("error"); // unrelated ctx.cwd
		// Wire-level: the classified remote readdir returns remote-only
		// entry names — never the local config roots' files.
		const remotePi = await ops.readdir({ kind: "remote", path: "/srv/e2e/policy-ls/.pi" });
		expect(remotePi).toEqual([{ name: "remote-pi-only.txt", isDir: false }]);
		const remoteAgent = await ops.readdir({ kind: "remote", path: "/srv/e2e/policy-ls/agent" });
		expect(remoteAgent).toEqual([{ name: "remote-agent-only.txt", isDir: false }]);
		// Explicit local project .pi still reads local config.
		const localPi = await ops.readdir({ kind: "local", path: path.join(projectDir, ".pi") });
		const localNames = localPi.map((e) => e.name);
		expect(localNames).toContain("local-pi-only.txt");
		expect(localNames).toContain("settings.json");
		expect(localNames).not.toContain("remote-pi-only.txt");
		// Registered-tool coverage: plant local-A / remote-B markers AFTER the
		// direct readdir assertions above, then drive every namespace
		// through the actual registered `ls` tool.
		await execCollect(PRIMARY, `printf 'remote\\n' > /srv/e2e/policy-ls/.pi/remote-B.txt && printf 'remote\\n' > /srv/e2e/policy-ls/agent/remote-B.txt`);
		writeFileSync(path.join(projectDir, ".pi", "local-A.txt"), "local A");
		writeFileSync(path.join(agentDir(), "local-A.txt"), "local A");
		const ls = await loadRegisteredLs();
		const regRemotePi = registeredText(await callRegisteredLs(ls, { host: PRIMARY, path: "/srv/e2e/policy-ls/.pi" }, live));
		expect(regRemotePi).toContain("remote-B.txt");
		expect(regRemotePi).not.toContain("local-A.txt");
		const relativePi = registeredText(await callRegisteredLs(ls, { host: PRIMARY, path: ".pi" }, live));
		expect(relativePi).toContain("remote-B.txt");
		expect(relativePi).not.toContain("local-A.txt");
		const remotePiUrl = registeredText(await callRegisteredLs(ls, { host: PRIMARY, path: pathToFileURL("/srv/e2e/policy-ls/.pi").href }, live));
		expect(remotePiUrl).toContain("remote-B.txt");
		expect(remotePiUrl).not.toContain("local-A.txt");
		const regRemoteAgent = registeredText(await callRegisteredLs(ls, { host: PRIMARY, path: "/srv/e2e/policy-ls/agent" }, live));
		expect(regRemoteAgent).toContain("remote-B.txt");
		expect(regRemoteAgent).not.toContain("local-A.txt");
		const regLocalPi = registeredText(await callRegisteredLs(ls, { host: PRIMARY, path: path.join(projectDir, ".pi") }, live));
		expect(regLocalPi).toContain("local-A.txt");
		expect(regLocalPi).not.toContain("remote-B.txt");
		const localPiUrl = registeredText(await callRegisteredLs(ls, { host: PRIMARY, path: pathToFileURL(path.join(projectDir, ".pi")).href }, live));
		expect(localPiUrl).toContain("local-A.txt");
		expect(localPiUrl).not.toContain("remote-B.txt");
		const localAgent = registeredText(await callRegisteredLs(ls, { host: PRIMARY, path: agentDir() }, live));
		expect(localAgent).toContain("local-A.txt");
		expect(localAgent).not.toContain("remote-B.txt");
		await expect(callRegisteredLs(ls, { host: PRIMARY, path: ".." }, live)).rejects.toThrow(/escapes/);
		await expect(callRegisteredLs(ls, { host: PRIMARY, path: ".pi" }, "/etc")).rejects.toThrow(/outside the roots/);
		const registeredRemotePi = await ops.readdir({ kind: "remote", path: "/srv/e2e/policy-ls/.pi" });
		expect(registeredRemotePi.map((e) => e.name)).toContain("remote-B.txt");
		expect(registeredRemotePi.map((e) => e.name)).not.toContain("local-A.txt");
	});

	// Last on purpose: it rewrites the project settings (a ghost whose seed cwd
	// does not exist) and resets the tunnel registry around it — the finally
	// restores both, and the suites' afterAll resets finish the job.
	e2eTest("a host whose seed cwd does not exist comes up READY at the agent's real cwd, the refusal surfaced — never down, never local (W3)", async () => {
		await ensureReady();
		const settingsFile = path.join(projectDir, ".pi", "settings.json");
		const original = readFileSync(settingsFile, "utf8");
		const missingCwd = "/srv/e2e-no-such-dir";
		try {
			// The legacy map still migrates (decision 1): remoteCwd is the seed
			// cwd. The connect replays it ({op:"cwd",set:seed}) and the agent
			// answers not_found for a directory that does not exist. W3: that
			// refusal must NOT down-host the tunnel — opFrame rejecting used to
			// throw openServeChannel into failTunnel, and every reconnect replayed
			// the same refusal forever while mapPath's "run a command, its first cd
			// moves the agent" remedy stayed unreachable (opsFor throws for a down
			// tunnel). The replay is best-effort now: fall back to a get, adopt the
			// agent's real cwd, and carry the refusal as the state's detail.
			writeFileSync(
				settingsFile,
				JSON.stringify({ remoteAgent: { hosts: { ghost: { remote: "agent@rg", remoteCwd: missingCwd } } } }, null, 2) + "\n",
			);
			// Reset the config cache (the new host must be parsed) and bring the
			// set up: the ghost's replay is refused and its cwd adopted.
			setTunnelDepsForTesting({ cwd: projectDir, spawn: e2eSpawn });
			await startAll(() => {});
			const ghost = tunnelStates().find((s) => s.name === "ghost");
			// READY, not down: the remedy path is reachable again.
			expect(ghost?.state).toBe("ready");
			// The refusal is surfaced loudly in the state's detail — the status
			// line, the board and the prompt section all read it.
			expect(ghost?.detail).toContain("cwd replay refused");
			expect(ghost?.detail).toContain(missingCwd);
			// The mirror adopted the agent's REAL cwd — never the missing seed —
			// and a call aimed at the ghost runs THERE, not locally: the
			// never-a-silent-local-fallback invariant this test has always held.
			const ghostCwd = await opsFor("ghost").cwd();
			expect(ghostCwd).not.toBe(missingCwd);
			let out = "";
			const result = await opsFor("ghost").exec({ command: "pwd", cwd: ".", onData: (b) => void (out += b.toString("utf8")) });
			expect(result.exitCode).toBe(0);
			expect(out.trim()).toBe(ghostCwd);
			expect(out.trim()).not.toBe(process.cwd());
		} finally {
			writeFileSync(settingsFile, original);
			await stopAll();
			setTunnelDepsForTesting(undefined);
		}
	});
});
