/**
 * E2E: the dynamic cwd against a real remote (plan Task 11 — the
 * dynamic-cwd revision's behaviour as live assertions).
 *
 *   1. `opsFor(host).cwd()` after connect IS the agent's launch dir — the
 *      mirror and the agent's own pwd agree (the exec pwd, mapped from ".",
 *      is the same directory).
 *   2. A cd moves it: the extension's chain (trackCwd over the command text →
 *      setCwd, one round trip) moves the agent, and a path op maps into the
 *      NEW base — the dynamic base is the map root now (T10). A command's own
 *      cd never moves the agent (the finding: exec spawns with
 *      `.current_dir(mapped)`), which the pwd proves.
 *   3. The reconnect replay: kill the master — the fresh agent comes back at
 *      the MIRROR's cwd, not the launch dir. The cwd dies with the agent; the
 *      mirror is the only memory of a moved one (the lifetime rule).
 *   4. The subagent inherit: `PI_REMOTE_CWD` seeds a descendant's tunnel —
 *      the connect REPLAYS the inherited cwd instead of adopting (decision 3).
 *
 * Self-skips without `PI_REMOTE_E2E=1`; run through the harness:
 *     bash agent/extensions/pi-remote/e2e/run.sh
 *
 * Environment: see serve.test.ts's header (the same vars run.sh sets).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, execSync, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { controlPathFor, trackCwd } from "../../lib/remote-config.js";
import { opsFor, remoteConfig, remoteHomeOf, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../../lib/remote-tunnel.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

const PRIMARY = "rg";
const DEV = "dev";
const PROD = "prod";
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

/** Run a remote command and require exit 0; returns its merged output. */
async function execCollect(host: string | undefined, command: string, cwd = "."): Promise<string> {
	let out = "";
	const result = await opsFor(host).exec({ command, cwd, onData: (b) => void (out += b.toString("utf8")) });
	if (result.exitCode !== 0) {
		throw new Error(`exec "${command}" exited ${result.exitCode} (signal ${result.signal ?? "none"}):\n${out}`);
	}
	return out;
}

/** The ControlPath socket for a host name — the ssh target is the identity (W5). */
function sockFor(host: string): string {
	return controlPathFor(remoteConfig()!.hosts[host]!);
}

/** Kill a host's ssh ControlMaster so its tunnel goes down. */
function killMaster(host: string): void {
	execSync(`pkill -f "[C]ontrolPath=${sockFor(host)}" || true`);
}

/** Poll until a host's tunnel is ready (the backoff reconnect). */
async function waitForReady(host: string, deadlineMs = 25_000): Promise<boolean> {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline) {
		if (tunnelStates().find((s) => s.name === host)?.state === "ready") return true;
		await new Promise((r) => setTimeout(r, 250));
	}
	return false;
}

live("the dynamic cwd against a real remote", () => {
	e2eTest("opsFor(host).cwd() after connect is the launch dir — the mirror and the agent's pwd agree", async () => {
		await ensureReady();
		// The list shape configures no cwd: every host's agent spawns at its
		// ssh login dir, the tunnel adopts it (a get), and the exec pwd —
		// mapped from "." into the live cwd — prints the same directory.
		for (const host of [PRIMARY, DEV, PROD]) {
			const pwd = (await execCollect(host, "pwd")).trim();
			expect(await opsFor(host).cwd(), `${host}: the mirror IS the agent's cwd`).toBe(pwd);
		}
	});

	e2eTest("a cd moves the cwd: trackCwd → setCwd, and a path op maps into the new base", async () => {
		await ensureReady();
		const before = await opsFor(DEV).cwd();
		const prodBefore = await opsFor(PROD).cwd();
		// A command's own cd never moves the agent (the finding): the exec's
		// pwd is the MAPPED cwd, whatever the command's text says.
		const pwdAfterCd = (await execCollect(DEV, "cd /srv && pwd")).trim();
		// The CHILD moved — its own pwd says so — but the AGENT's cwd did not
		// (the finding): the mirror is unchanged by the command's text alone.
		expect(pwdAfterCd).toBe("/srv");
		expect(await opsFor(DEV).cwd()).toBe(before);
		// The extension decides the cwd from the command text (decision 2):
		// trackCwd → setCwd, one round trip — the answer is the new cwd.
		const tracked = trackCwd("cd /srv/e2e-dev && pwd", before, (await remoteHomeOf(DEV)) ?? "");
		if (tracked === null || tracked.kind !== "move") {
			throw new Error(`expected a move, got ${JSON.stringify(tracked)}`);
		}
		expect(await opsFor(DEV).setCwd(tracked.cwd)).toBe("/srv/e2e-dev");
		expect(await opsFor(DEV).cwd()).toBe("/srv/e2e-dev");
		// The dynamic base is the map root now: a relative write lands under
		// it, and the absolute path finds it.
		await opsFor(DEV).writeFile("cwd-marker.txt", "moved-base bytes");
		const located = await execCollect(DEV, "cat /srv/e2e-dev/cwd-marker.txt");
		expect(located.trim()).toBe("moved-base bytes");
		// Per-host process memory: prod's cwd never moved.
		expect(await opsFor(PROD).cwd()).toBe(prodBefore);
	});

	// The shipped guideline: "a bare cd or ~ returns to the agent's home". The
	// ping's answer is the ONLY writer of the tunnel's home, and `remoteHomeOf`
	// is the funnel's only reader of it — if the cache is never written, the
	// funnel's `?? config.localCwd` fallback sends the LOCAL project dir to the
	// remote `cwd set`, which is a path on the other machine.
	e2eTest("the ping's home is the `~` base: remoteHomeOf names the AGENT's home", async () => {
		await ensureReady();
		const realHome = (await execCollect(DEV, "echo $HOME")).trim();
		const home = remoteHomeOf(DEV);
		expect(home, "the ping cached the agent's home").toBeTruthy();
		expect(home).toBe(realHome);
		const current = await opsFor(DEV).cwd();
		const tracked = trackCwd("cd ~", current, home ?? "");
		if (tracked === null || tracked.kind !== "move") {
			throw new Error(`expected a move, got ${JSON.stringify(tracked)}`);
		}
		expect(tracked.cwd).toBe(realHome);
		expect(await opsFor(DEV).setCwd(tracked.cwd)).toBe(realHome);
		expect((await execCollect(DEV, "pwd")).trim()).toBe(realHome);
	});

	e2eTest("the reconnect replay: kill the master — the fresh agent comes back at the mirror's cwd", async () => {
		await ensureReady();
		await opsFor(DEV).setCwd("/srv/e2e-dev");
		expect(await opsFor(DEV).cwd()).toBe("/srv/e2e-dev");
		// Kill dev's ControlMaster: the serve channel dies, the tunnel goes
		// down, the backoff reconnects — and the replay (a set with the
		// pre-drop value) moves the FRESH agent to the mirror's cwd. The cwd
		// died with the old agent; the mirror is the only memory of it.
		killMaster(DEV);
		// The master's death takes the serve channel's ssh with it (exit 255):
		// wait for the state to leave ready before polling for ready — an
		// immediate poll sees the stale ready and races the exit.
		await new Promise((r) => setTimeout(r, 500));
		expect(await waitForReady(DEV)).toBe(true);
		expect(await opsFor(DEV).cwd()).toBe("/srv/e2e-dev");
		const pwd = (await execCollect(DEV, "pwd")).trim();
		expect(pwd).toBe("/srv/e2e-dev");
	});

	// Last on purpose: it seeds PI_REMOTE_CWD and resets the tunnel registry
	// around it — the finally restores the env and drops the memo (a reset
	// registry must not be answered by a stale ready).
	e2eTest("a descendant seeds its tunnel from PI_REMOTE_CWD: the connect replays instead of adopting", async () => {
		await ensureReady();
		const saved = process.env.PI_REMOTE_CWD;
		process.env.PI_REMOTE_CWD = JSON.stringify({ [DEV]: "/srv/e2e-dev" });
		try {
			// The seed is read at tunnel creation: a fresh registry means the
			// connect REPLAYS the inherited cwd — the agent is moved to it,
			// not adopted at the launch dir.
			setTunnelDepsForTesting({ cwd: projectDir, spawn: e2eSpawn });
			await startAll(() => {});
			expect(await opsFor(DEV).cwd()).toBe("/srv/e2e-dev");
			const pwd = (await execCollect(DEV, "pwd")).trim();
			expect(pwd).toBe("/srv/e2e-dev");
			// The others adopted normally — the seed names one host only.
			expect(await opsFor(PRIMARY).cwd()).toBe((await execCollect(PRIMARY, "pwd")).trim());
		} finally {
			if (saved === undefined) delete process.env.PI_REMOTE_CWD;
			else process.env.PI_REMOTE_CWD = saved;
			await stopAll();
			setTunnelDepsForTesting(undefined);
			started = undefined;
		}
	});
});
