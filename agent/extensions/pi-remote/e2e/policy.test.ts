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
 *      target path, `localCwd`, `remoteCwd` and both allowed roots — and the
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

import { agentDir } from "../../lib/layout.js";
import { remoteConfig, opsFor, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../../lib/remote-tunnel.js";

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
		const nIdx = args.indexOf("-n");
		if (nIdx !== -1) {
			args = [...args.slice(0, nIdx), ...args.slice(nIdx + 2)];
		}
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

function remoteCwdOf(host: string): string {
	const h = remoteConfig()?.hosts[host];
	if (!h) throw new Error(`host "${host}" is not configured`);
	return h.remoteCwd;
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
		const remoteCopy = await execCollect(PRIMARY, `cat ${remoteCwdOf(PRIMARY)}/policy-agent-marker.txt`);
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
		const verdict = await execCollect(PRIMARY, `test -e ${remoteCwdOf(PRIMARY)}/policy-agent-out.txt && echo FOUND || echo MISSING`);
		expect(verdict.trim()).toBe("MISSING");
	});

	e2eTest("out-of-root read/write/grep/find all reject with the loud message; the remote sees no syscall for them (asserted via a marker file the agent writes on every op)", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		const cfg = remoteConfig();
		expect(cfg).toBeDefined();
		const host = cfg!.hosts[PRIMARY]!;
		// The marker is written through the tunnel — a real agent op — and
		// anchors the remote listing: every rejected call below must leave it
		// (and every other file) byte-for-byte and mtime-for-mtime untouched,
		// which is the observable proof the remote saw no syscall for them.
		await ops.writeFile("policy-canary.txt", "canary");
		const snapshot = async (): Promise<string> =>
			execCollect(PRIMARY, `find ${host.remoteCwd} -type f -printf '%p|%s|%T@\\n' | sort`);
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
				expect(err.message).toContain(host.remoteCwd);
				expect(err.message).toContain(cfg!.agentDir);
				expect(err.message).toContain(cfg!.projectPiDir);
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
		const verdict = await execCollect(PRIMARY, `test -e ${remoteCwdOf(PRIMARY)}/policy-local.txt && echo FOUND || echo MISSING`);
		expect(verdict.trim()).toBe("MISSING");
	});

	// Last on purpose: it rewrites the project settings (adding the ghost
	// host) and resets the tunnel registry around it — the finally restores
	// both, and the suites' afterAll resets finish the job.
	e2eTest("a host whose remoteCwd does not exist errors loudly, naming the host and path", async () => {
		await ensureReady();
		const settingsFile = path.join(projectDir, ".pi", "settings.json");
		const original = readFileSync(settingsFile, "utf8");
		const missingCwd = "/srv/e2e-no-such-dir";
		try {
			const parsed = JSON.parse(original) as { remoteAgent: { hosts: Record<string, unknown> } };
			parsed.remoteAgent.hosts["ghost"] = { remote: "agent@e2e-rg", remoteCwd: missingCwd };
			writeFileSync(settingsFile, JSON.stringify(parsed, null, 2) + "\n");
			// Reset the config cache (the new host must be parsed) and bring
			// the set up: install never touches remoteCwd (probe + push + ping
			// all live outside it), so the ghost comes up ready — and every
			// call aimed at it fails loudly instead of resolving anywhere.
			setTunnelDepsForTesting({ cwd: projectDir, spawn: e2eSpawn });
			await startAll(() => {});
			expect(tunnelStates().find((s) => s.name === "ghost")?.state).toBe("ready");

			// A relative call maps into the missing remoteCwd: the remote
			// answers not_found naming the full remote path — loud, and never
			// the local file's bytes (no silent local fallback).
			writeFileSync(path.join(projectDir, "ghost-marker.txt"), "LOCAL ghost bytes");
			const opErr = await rejection(opsFor("ghost").readFile("ghost-marker.txt"));
			expect(opErr.message).toContain(missingCwd);
			expect(opErr.message).not.toContain("LOCAL ghost bytes");

			// A path outside the roots through the gate: the loud error names
			// the host and the path (the Review Focus 2 grammar).
			const gateErr = await rejection(
				opsFor("ghost").exec({ command: "pwd", cwd: missingCwd, onData: () => {} }),
			);
			expect(gateErr.message).toContain(`remote host "ghost"`);
			expect(gateErr.message).toContain(missingCwd);
		} finally {
			writeFileSync(settingsFile, original);
			await stopAll();
			setTunnelDepsForTesting(undefined);
		}
	});
});