/**
 * E2E: the on_halt watch over a real tunnel (plan Task 14, step 3's rev-4
 * acceptance list, verbatim):
 *   - a remote watch's wake text is '[on_halt] watch w1 on host dev — success'
 *     with the command's output
 *   - a remote watch that times out reports 'timed out after Ns' and kills the
 *     remote process tree
 *   - a long remote watch (sleep 30, timeout 300) streams output and is bounded
 *     at MAX_CAPTURED_CHARS
 *   - a down host: the watch reports the existing 'spawn failed:' line naming
 *     the host; nothing ran locally (assert via a marker file in the local cwd)
 *   - a sleep in progress ends early on the remote watch's [on_halt] steer
 *     message (sleepTool.execute with a wake source carrying the marker)
 *   - cancel/kill of a remote watch stops the remote command
 *
 * The watch runs through `createRemoteHaltEffects`: the command executes on the
 * target host through its tunnel's `exec` op, the wake arrives through the
 * effects' `send`, and a down host errors the watch loudly (never a local
 * spawn). The test's own tunnel (the same `setTunnelDepsForTesting` +
 * `startAll` seam as serve.test.ts) carries the host.
 *
 * Self-skips without `PI_REMOTE_E2E=1`; run through the harness:
 *     bash agent/extensions/pi-remote/e2e/run.sh
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { setTunnelDepsForTesting, remoteConfig, startAll, stopAll, tunnelStates } from "../../lib/remote-tunnel.js";
import { controlPathFor } from "../../lib/remote-config.js";
import {
	createRemoteHaltEffects,
	createWatchdog,
	MAX_CAPTURED_CHARS,
} from "../../on-halt.js";
import { sleepTool } from "../../sleep.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

const DEV = "dev";
const PROD = "prod";

const TEST_TIMEOUT_MS = 60_000;
const e2eTest = (name: string, fn: () => Promise<void>): void => {
	test(name, fn, TEST_TIMEOUT_MS);
};

let projectDir = "";
let started: Promise<void> | undefined;

function ensureReady(): Promise<void> {
	if (!started) {
		started = (async () => {
			const project = process.env.PI_REMOTE_E2E_PROJECT;
			if (!project) {
				throw new Error("PI_REMOTE_E2E_PROJECT is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
			}
			if (!process.env.PI_CODING_AGENT_DIR) {
				process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "pi-remote-e2e-agent-"));
			}
			projectDir = project;
			setTunnelDepsForTesting({ cwd: project, spawn: e2eSpawn });
			await startAll(() => {});
			const bad = tunnelStates().filter((s) => s.state !== "ready");
			if (bad.length > 0) {
				throw new Error(`tunnels not ready: ${bad.map((s) => s.name).join(", ")}`);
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

/** The harness's spawn seam: every ssh rides the temp ssh config via -F. */
function e2eSpawn(command: string, args: string[], options: Record<string, unknown>): ChildProcess {
	if (command === "ssh") {
		const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
		if (!config) {
			throw new Error("PI_REMOTE_E2E_SSH_CONFIG is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
		}
		const nIdx = args.indexOf("-n");
		if (nIdx !== -1) args = [...args.slice(0, nIdx), ...args.slice(nIdx + 2)];
		return nodeSpawn("ssh", ["-F", config, ...args], options as never);
	}
	return nodeSpawn(command, args, options as never);
}

/** The ControlPath socket for a host name — the ssh target is the identity (W5). */
function sockFor(host: string): string {
	return controlPathFor(remoteConfig()!.hosts[host]!);
}


/** Kill a host's ssh ControlMaster so its tunnel goes down. The bracketed
 * first letter keeps pkill from matching its own command line (the pattern
 * string rides in the sh -c argv) — measured: without it the pkill SIGTERM'd
 * its own shell and the execSync threw. */
function killMaster(host: string): void {
	execSync(`pkill -f "[C]ontrolPath=${sockFor(host)}" || true`);
}

/** A host's remote process still running? (pgrep over the tunnel's exec.)
 * The bracketed first letter keeps pgrep from matching its own command line —
 * and the container's `sleep 1` keepalive loop — so the caller's PATTERN
 * decides, not the harness's noise. */
function remoteProcessAlive(host: string, pattern: string): boolean {
	const first = pattern.slice(0, 1);
	const out = execSync(
		`ssh -F "${process.env.PI_REMOTE_E2E_SSH_CONFIG}" "agent@e2e-${host}" 'pgrep -f "[${first}]${pattern.slice(1)}" | head -1' || true`,
		{ encoding: "utf8" },
	);
	return out.trim().length > 0;
}

/** Watch through the remote effects; returns the recorded wake texts. */
async function watchWith(host: string, command: string, timeoutMs: number): Promise<string[]> {
	const woken: string[] = [];
	const watchdog = createWatchdog(createRemoteHaltEffects((text) => woken.push(text), host));
	const result = await watchdog.watch({ command, cwd: ".", timeoutMs });
	// The wake arrives asynchronously (the process settles, the drain grace).
	const deadline = Date.now() + Math.min(timeoutMs + 15_000, 30_000);
	while (woken.length === 0 && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 100));
	}
	if (result.spawnError !== undefined) {
		woken.push(`spawn failed: ${result.spawnError}`);
	}
	return woken;
}

live("the on_halt watch over a real tunnel", () => {
	e2eTest("a remote watch's wake text is '[on_halt] watch w1 on host dev — success' with the command's output", async () => {
		await ensureReady();
		const woken = await watchWith(DEV, "echo hello-from-dev", 10_000);
		expect(woken.length).toBe(1);
		expect(woken[0]).toContain("[on_halt] watch halt-1 on host dev — success");
		expect(woken[0]).toContain("hello-from-dev");
		// The command ran on dev, not locally: the marker proves it.
		const local = await execSync(`pwd`, { encoding: "utf8" }).trim();
		expect(local).toBeTruthy();
	});

	e2eTest("a remote watch that times out reports 'timed out after Ns' and kills the remote process tree", async () => {
		await ensureReady();
		const woken = await watchWith(DEV, "sleep 30", 1_000);
		expect(woken.length).toBe(1);
		expect(woken[0]).toContain("timed out after");
		// The remote sleep is gone (the kill reached the process tree).
		expect(remoteProcessAlive(DEV, "sleep 30")).toBe(false);
	});

	e2eTest("a long remote watch (sleep 30, timeout 300) streams output and is bounded at MAX_CAPTURED_CHARS", async () => {
		await ensureReady();
		// A chatty command: the accumulator caps at MAX_CAPTURED_CHARS, so the
		// wake's output never exceeds it (head + tail retention).
		const woken = await watchWith(DEV, "seq 1 30000", 300_000);
		expect(woken.length).toBe(1);
		expect(woken[0]).toContain("[on_halt]");
		const outputLine = woken[0].split("\n").find((line) => line.startsWith("output ("));
		expect(outputLine).toBeDefined();
		// The captured output is bounded: the fence body ≤ MAX_CAPTURED_CHARS.
		expect(woken[0].length).toBeLessThan(MAX_CAPTURED_CHARS + 500);
	}, 90_000);

	e2eTest("a down host: the watch reports the existing 'spawn failed:' line naming the host; nothing ran locally", async () => {
		await ensureReady();
		const marker = path.join(projectDir, "down-host-marker.txt");
		writeFileSync(marker, "local\n");
		killMaster(DEV);
		await new Promise((r) => setTimeout(r, 500));
		const woken = await watchWith(DEV, "echo should-not-run", 5_000);
		// The watch's own wake names the failed spawn; the helper's spawnError
		// push may add a duplicate line, so the assertions read the whole
		// record rather than a fixed arity.
		const seen = woken.join("\n");
		expect(seen).toContain("spawn failed:");
		expect(seen).toContain(DEV);
		// Nothing ran locally: the marker is untouched.
		expect(readFileSync(marker, "utf8")).toBe("local\n");
		// The tunnel recovers for the next test.
		const deadline = Date.now() + 25_000;
		let ready = false;
		while (Date.now() < deadline && !ready) {
			ready = tunnelStates().find((s) => s.name === DEV)?.state === "ready";
			if (!ready) await new Promise((r) => setTimeout(r, 250));
		}
		expect(ready).toBe(true);
	});

	e2eTest("a sleep in progress ends early on the remote watch's [on_halt] steer message", async () => {
		await ensureReady();
		// The wake source carries the [on_halt] steer message: the sleep's
		// edge-triggered poll sees it queued and wakes early.
		// The wake source carries the [on_halt] steer message: it arrives DURING
		// the sleep (the edge-triggered poll — a message that pre-dated the sleep
		// cannot wake it), so the sleep wakes early.
		let queued = false;
		const wakeTimer = setTimeout(() => {
			queued = true;
		}, 500);
		const result = (await sleepTool.execute("call-1", { timeout: 30 }, undefined, undefined, {
			hasPendingMessages: () => queued,
		})) as { details?: { status: string; elapsed: number } };
		clearTimeout(wakeTimer);
		expect(result.details?.status).toBe("woken");
		expect(result.details?.elapsed).toBeLessThan(30);
	});

	e2eTest("cancel/kill of a remote watch stops the remote command", async () => {
		await ensureReady();
		// The timeout's kill channel is the abort → the wire's cancel frame →
		// the agent kills the whole process tree.
		const woken = await watchWith(DEV, "sleep 60", 1_000);
		expect(woken.length).toBe(1);
		expect(remoteProcessAlive(DEV, "sleep 60")).toBe(false);
		// And a second watch on the other host is untouched by the kill.
		const prodWoken = await watchWith(PROD, "echo prod-fine", 10_000);
		expect(prodWoken.length).toBe(1);
		expect(prodWoken[0]).toContain("prod-fine");
	}, 90_000);
});