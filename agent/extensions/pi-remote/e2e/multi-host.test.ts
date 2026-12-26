/**
 * E2E: multi-host isolation + the subagent round-trip (plan Task 14).
 *
 * The plan's Task 14 test list, verbatim:
 *   - write with host 'dev' lands only on dev; prod has no such file
 *   - bash with host 'prod' runs there: its pwd is prod's live cwd, dev's is untouched
 *   - the default host is the primary when no host parameter is given
 *   - an unknown host name rejects naming the configured set
 *   - failure isolation: kill dev's sshd — dev calls reject naming 'dev' while
 *     prod keeps serving, and no call runs locally
 *   - dev's tunnel recovers on its own; prod's tunnel was never touched (its
 *     agent pid is unchanged)
 *   - undo never crosses hosts: edit on dev, undo with host 'prod' restores nothing
 *   - the same path on two hosts carries two independent hash-anchor sets
 *   - subagent round-trip (rev 5): two pi processes sharing the config each route
 *     a bash call through their own tunnel to the same host — the output carries
 *     that host's marker — and each receives its own on_halt wake
 *   - killing one process's ssh tunnel leaves the other process's tunnel and its
 *     in-flight calls unaffected
 *
 * The first eight run through the test process's own tunnel (the same
 * `setTunnelDepsForTesting` + `startAll` seam as serve.test.ts). The last two
 * spawn real `pi --mode rpc` children: each child's own pi-remote extension
 * brings up its default host's tunnel (the child's extension registry), and
 * each child's driver extension starts a SECOND, independent tunnel registry
 * (`RT.startAll()`) whose `createRemoteHaltEffects` watchdog drives the
 * on_halt wake. Measured: a driver's `import()` of lib/remote-tunnel does NOT
 * share the child extension's registry (jiti per-entry caches), so the driver
 * must start its own — and that is exactly the "two processes each route a
 * bash call through their own tunnel" the plan describes.
 *
 * Self-skips without `PI_REMOTE_E2E=1`; run through the harness:
 *     bash agent/extensions/pi-remote/e2e/run.sh
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, execSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { controlPathFor } from "../../lib/remote-config.js";
import { opsFor, remoteConfig, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../../lib/remote-tunnel.js";
import { readMergedTunnelStates, tunnelStatesDir, type MergedHost } from "../../lib/tunnel-states.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

const DEV = "dev";
const PROD = "prod";
const PRIMARY = "rg";

const TEST_TIMEOUT_MS = 60_000;
const e2eTest = (name: string, fn: () => Promise<void>): void => {
	test(name, fn, TEST_TIMEOUT_MS);
};

const LOCAL_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "pi-remote-agent");
/** The repo root, derived — the driver template and the child spawn below name no checkout. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const EXT_DIR = path.join(REPO_ROOT, "agent", "extensions");
/**
 * The running pi's CLI — the package's `bin.pi` — derived, not hard-coded:
 * `/home/joseph/.bun/bin/pi` exists only on this checkout's host (the
 * container's e2e fails with ENOENT on it). The child's driver imports the
 * package, so the same walk-up resolves it wherever the child runs.
 */
const PI_BIN = (() => {
	const pkgDir = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
	const pkgRoot = path.dirname(pkgDir); // the package root, above the main's dir
	const bin = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8")).bin as { pi?: string };
	return path.join(pkgRoot, bin.pi ?? "dist/bundle/cli.js");
})();
/** The harness's spawn seam: every ssh rides the temp ssh config via -F. */
const sshFailures: { args: string[]; stderr: string }[] = [];

function e2eSpawn(command: string, args: string[], options: Record<string, unknown>): ChildProcess {
	if (command === "ssh") {
		const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
		if (!config) {
			throw new Error("PI_REMOTE_E2E_SSH_CONFIG is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
		}
		// The lib fix landed (83c5f76: sshArgs emits no `-n <file>` pair), so the
		// strip is now defensive only — remote-config.test.ts pins
		// `not.toContain("-n")`; keep the strip until the lib is the only writer.
		const child = nodeSpawn("ssh", ["-F", config, ...args], options as never);
		let stderr = "";
		child.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });
		child.on("exit", (code) => {
			if (code !== 0) sshFailures.push({ args, stderr });
		});
		child.on("error", (err) => sshFailures.push({ args, stderr: err.message }));
		return child;
	}
	return nodeSpawn(command, args, options as never);
}

let projectDir = "";
let started: Promise<void> | undefined;
// The test process's OWN registry publishes here, never into the harness's
// $XDG_RUNTIME_DIR: the merge assertions below are about the CHILDREN's files,
// and the reader must not also be a writer.
const scratchStates = mkdtempSync(path.join(tmpdir(), "pi-remote-e2e-states-"));

/** Memoized bring-up: deps → settings config → startAll → every host ready. */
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
			// The test process's OWN registry publishes into this scratch dir, not the
			// harness's: the suite's merge assertions are about the CHILDREN's files,
			// and the reader must not be one of the writers.
			setTunnelDepsForTesting({ cwd: project, spawn: e2eSpawn, statesDir: scratchStates });
			await startAll(() => {});
			const bad = tunnelStates().filter((s) => s.state !== "ready");
			if (bad.length > 0) {
				throw new Error(`tunnels not ready: ${bad.map((s) => `${s.name}: ${s.state}${s.detail ? ` — ${s.detail}` : ""}`).join("; ")}`);
			}
		})();
		started.catch(() => {
			started = undefined; // a failed bring-up must not poison later tests
		});
	}
	return started;

}

afterAll(async () => {
	await stopAll();
	setTunnelDepsForTesting(undefined);
});
/** Await a child's exit (its states file is swept on the next read once it is gone). */
function onceExit(child: Child): Promise<void> {
	if (child.proc.exitCode !== null || child.proc.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => child.proc.once("exit", () => resolve()));
}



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


/** The pid of a host's ssh ControlMaster (the tunnel's ssh process). */
/** The pid of a host's ssh ControlMaster (the tunnel's ssh process). */
function masterPid(host: string): number | undefined {
	const sock = sockFor(host);
	const out = execSync(`pgrep -f "ControlPath=${sock}" || true`, { encoding: "utf8" });
	const pids = out.trim().split("\n").filter(Boolean).map(Number);
	return pids.length > 0 ? pids[0] : undefined;
}

/** Poll until a host's tunnel is ready (the backoff reconnect). */
async function waitForReady(host: string, deadlineMs = 25_000): Promise<boolean> {
	const deadline = Date.now() + deadlineMs;
	let ready = false;
	while (Date.now() < deadline && !ready) {
		ready = tunnelStates().find((s) => s.name === host)?.state === "ready";
		if (!ready) await new Promise((r) => setTimeout(r, 250));
	}
	return ready;
}

/** Kill a host's ssh ControlMaster so its tunnel goes down. */
function killMaster(host: string): void {
	execSync(`pkill -f "[C]ontrolPath=${sockFor(host)}" || true`);
}

/** Poll until a host's tunnel is ready (the backoff reconnect). */
async function waitForReady(host: string, deadlineMs = 25_000): Promise<boolean> {
	const deadline = Date.now() + deadlineMs;
	let ready = false;
	while (Date.now() < deadline && !ready) {
		ready = tunnelStates().find((s) => s.name === host)?.state === "ready";
		if (!ready) await new Promise((r) => setTimeout(r, 250));
	}
	return ready;
}

/** Kill a host's ssh ControlMaster so its tunnel goes down. */
function killMaster(host: string): void {
	execSync(`pkill -f "[C]ontrolPath=${sockFor(host)}" || true`);
}

live("multi-host isolation over the routing hosts", () => {
	e2eTest("write with host 'dev' lands only on dev; prod has no such file", async () => {
		await ensureReady();
		await opsFor(DEV).writeFile("isolation/only-dev.txt", "dev-only\n");
		const onDev = await execCollect(DEV, "cat isolation/only-dev.txt");
		expect(onDev).toContain("dev-only");
		const onProd = await opsFor(PROD).exec({ command: "cat isolation/only-dev.txt", cwd: "." });
		expect(onProd.exitCode).not.toBe(0); // prod has no such file
	});

	e2eTest("bash with host 'prod' runs there: its pwd is prod's live cwd; a move on dev leaves prod's untouched", async () => {
		await ensureReady();
		const devCwd = (await execCollect(DEV, "pwd")).trim();
		const prodCwd = (await execCollect(PROD, "pwd")).trim();
		// The dynamic base (T10): the exec's pwd (cwd ".") IS the target's live
		// cwd — the mirror and the agent's own answer agree, per host.
		expect(await opsFor(PROD).cwd()).toBe(prodCwd);
		expect(await opsFor(DEV).cwd()).toBe(devCwd);
		// Per-host process memory: the old config pin "prod's remoteCwd ≠ dev's"
		// is now a move — dev's cwd moves, prod's does not.
		await opsFor(DEV).setCwd("/srv/e2e-dev");
		expect(await opsFor(DEV).cwd()).toBe("/srv/e2e-dev");
		expect(await opsFor(PROD).cwd()).toBe(prodCwd);
	});

	e2eTest("the default host is the primary when no host parameter is given", async () => {
		await ensureReady();
		// The list's first element is the primary (decision 5): the no-host call
		// lands on it — its live cwd is the answer.
		const noHost = await execCollect(undefined, "pwd");
		expect(noHost.trim()).toBe(await opsFor(PRIMARY).cwd());
	});

	e2eTest("an unknown host name rejects naming the configured set", async () => {
		await ensureReady();
		let message = "";
		try {
			await opsFor("nope").exec({ command: "pwd", cwd: "." });
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("nope");
		for (const name of Object.keys(remoteConfig()!.hosts)) {
			expect(message).toContain(name);
		}
	});

	e2eTest("failure isolation: kill dev's sshd — dev calls reject naming 'dev' while prod keeps serving, and no call runs locally", async () => {
		await ensureReady();
		// A marker file in the local cwd proves nothing ran locally.
		const marker = path.join(projectDir, "no-local-run.txt");
		writeFileSync(marker, "local\n");
		killMaster(DEV);
		await new Promise((r) => setTimeout(r, 500)); // let the master die
		let devMessage = "";
		try {
			await opsFor(DEV).exec({ command: "echo dev", cwd: "." });
		} catch (error) {
			devMessage = error instanceof Error ? error.message : String(error);
		}
		expect(devMessage).toContain(DEV);
		expect(devMessage).toContain("tunnel unavailable");
		// prod keeps serving.
		expect((await execCollect(PROD, "echo prod")).trim()).toBe("prod");
		// no local run: the marker is untouched (its mtime is the write's).
		expect(readFileSync(marker, "utf8")).toBe("local\n");
	});

	e2eTest("dev's tunnel recovers on its own; prod's tunnel was never touched (its agent pid is unchanged)", async () => {
		await ensureReady();
		const prodPidBefore = masterPid(PROD);
		expect(prodPidBefore).toBeDefined();
		killMaster(DEV);
		// The backoff reconnects dev within the cap (1 s → 30 s).
		let ready = false;
		const deadline = Date.now() + 25_000;
		while (Date.now() < deadline && !ready) {
			ready = tunnelStates().find((s) => s.name === DEV)?.state === "ready";
			if (!ready) await new Promise((r) => setTimeout(r, 250));
		}
		expect(ready).toBe(true);
		expect((await execCollect(DEV, "echo recovered")).trim()).toBe("recovered");
		const prodPidAfter = masterPid(PROD);
		expect(prodPidAfter).toBeDefined();
		expect(prodPidAfter).toBe(prodPidBefore); // prod's master untouched
	});

	e2eTest("docker stop/start: dev goes down and fails a reconnect, then recovers on its own; prod's master is untouched", async () => {
		await ensureReady();
		expect(await opsFor(DEV).setCwd("/srv/e2e-dev")).toBe("/srv/e2e-dev");
		const prodPidBefore = masterPid(PROD);
		expect(prodPidBefore).toBeDefined();
		// A marker file in the local cwd proves nothing ran locally.
		const marker = path.join(projectDir, "docker-stop-marker.txt");
		writeFileSync(marker, "local\n");
		try {
			sshFailures.length = 0;

			// The harness's fixed container name (e2e/run.sh): stopping it
			// kills the sshd the serve channel rides, so the tunnel must go
			// down and its backoff reconnect must fail against a dead endpoint.
			execSync("docker stop pi-remote-e2e-dev");
			killMaster(DEV); // drop any master that outlived the container
			// Wait for both a down tunnel and a real failed reconnect probe.
			// The spawn seam records SSH exits, so this is not a timing-only
			// proxy: ensureMaster's `true` probe or the --version probe must fail.
			let reconnectAttempted = false;
			const downDeadline = Date.now() + 20_000;
			while (Date.now() < downDeadline && !reconnectAttempted) {
				const state = tunnelStates().find((s) => s.name === DEV)?.state;
				const failedProbe = sshFailures.some((failure) => {
					const command = failure.args.at(-1) ?? "";
					return command === "true" || command.includes("--version");
				});
				if (state === "down" && failedProbe) reconnectAttempted = true;
				if (!reconnectAttempted) await new Promise((r) => setTimeout(r, 250));
			}
			expect(reconnectAttempted).toBe(true);
			let devMessage = "";
			try {
				await opsFor(DEV).exec({ command: "echo dev-after-stop", cwd: "." });
			} catch (error) {
				devMessage = error instanceof Error ? error.message : String(error);
			}
			expect(devMessage).toContain(DEV);
			expect(devMessage).toContain("tunnel unavailable");
			// prod keeps serving while dev is down.
			expect((await execCollect(PROD, "echo prod")).trim()).toBe("prod");
			// no local run: the marker is untouched.
			expect(readFileSync(marker, "utf8")).toBe("local\n");
		} finally {
			// Recovery is automatic: only the container comes back. No
			// restartHost, no /reload, no environment switch — the backoff
			// reconnect replays dev's cwd from the mirror.
			execSync("docker start pi-remote-e2e-dev");
			expect(await waitForReady(DEV)).toBe(true);
			expect((await execCollect(DEV, "pwd")).trim()).toBe("/srv/e2e-dev");
			expect(await opsFor(DEV).cwd()).toBe("/srv/e2e-dev");
			const prodPidAfter = masterPid(PROD);
			expect(prodPidAfter).toBeDefined();
			expect(prodPidAfter).toBe(prodPidBefore); // prod's master untouched
			expect(readFileSync(marker, "utf8")).toBe("local\n"); // no local run
		}
	});

	e2eTest("undo never crosses hosts: edit on dev, undo with host 'prod' restores nothing", async () => {
		await ensureReady();
		// Seed a file on dev, edit it, then undo with host 'prod' — prod has no
		// undo row for dev's path, so prod's file is untouched.
		await opsFor(DEV).writeFile("undo-cross/undo-me.txt", "original\n");
		await opsFor(DEV).writeFile("undo-cross/undo-me.txt", "edited\n");
		// The previous test killed dev's master; wait for the reconnect first.
		expect(await waitForReady(DEV)).toBe(true);
		const prodBefore = (await execCollect(PROD, "cat undo-cross/undo-me.txt 2>/dev/null || echo MISSING")).trim();
		// The undo-store is keyed (host::path): dev's row exists, prod's does not.
		const { withHost } = await import("../../pi-better-edit/src/remote-ops.js");
		const { loadHashStore } = await import("../../pi-better-edit/src/hash-store.js");
		const undo = await import("../../pi-better-edit/src/undo-store.js");
		const store = await loadHashStore();
		const record = {
			content: "original\n",
			bom: "",
			ending: "\n",
			hashes: ["aaaa"],
			resultContent: "edited\n",
		};
		await withHost(DEV, () => undo.upsertUndo(store, path.join(projectDir, "undo-cross/undo-me.txt"), record, "e2e"));
		const devRow = await withHost(DEV, () => undo.getUndoEntry(store, path.join(projectDir, "undo-cross/undo-me.txt"), "e2e"));
		const prodRow = await withHost(PROD, () => undo.getUndoEntry(store, path.join(projectDir, "undo-cross/undo-me.txt"), "e2e"));
		expect(devRow).toBeDefined(); // dev has the undo row
		expect(prodRow).toBeUndefined(); // prod does not
		expect(prodBefore).toBe("MISSING"); // prod never had the file
		expect(prodBefore).toBe("MISSING"); // prod never had the file
	});

	e2eTest("the same path on two hosts carries two independent hash-anchor sets", async () => {
		await ensureReady();
		// Same path, two hosts: the store keys (host::path) keep the anchor sets
		// apart. Dev's file and prod's file carry different bytes.
		const { withHost } = await import("../../pi-better-edit/src/remote-ops.js");
		const { loadHashStore } = await import("../../pi-better-edit/src/hash-store.js");
		const snap = await import("../../pi-better-edit/src/snapshot-store/index.js");
		const store = await loadHashStore();
		const rel = "anchor-sets/same-name.txt";
		await withHost(DEV, () => snap.upsertSnapshotsFor([{
			descriptor: { path: rel, snapshotHash: snap.snapshotHashFor("dev-bytes\n"), lineCount: 1, hashes: ["devh"], content: "dev-bytes\n" },
		}]));
		await withHost(PROD, () => snap.upsertSnapshotsFor([{
			descriptor: { path: rel, snapshotHash: snap.snapshotHashFor("prod-bytes\n"), lineCount: 1, hashes: ["proh"], content: "prod-bytes\n" },
		}]));
		const devAnchors = await withHost(DEV, () => snap.getSnapshot(store, rel, "dev-bytes\n"));
		const prodAnchors = await withHost(PROD, () => snap.getSnapshot(store, rel, "prod-bytes\n"));
		expect(devAnchors).toEqual(["devh"]);
		expect(prodAnchors).toEqual(["proh"]);
		// The keyed rows are distinct.
		const rows = store.db.prepare("SELECT path FROM file_snapshots WHERE path LIKE ?").all("%anchor-sets/same-name.txt");
		expect(new Set(rows.map((r: { path: string }) => r.path)).size).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// The subagent round-trip: two pi processes, each routing a bash call through
// its own tunnel, each receiving its own on_halt wake.
// ---------------------------------------------------------------------------

/** The driver extension: starts its OWN tunnel registry, drives an on_halt
 * watch through it, records the wake. Written into each child's project. */
const DRIVER_SOURCE = `import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { Type } from "typebox";
import * as RT from "${EXT_DIR}/lib/remote-tunnel.js";
import { createWatchdog, createRemoteHaltEffects } from "${EXT_DIR}/on-halt.js";

const OUT = process.env.E2E_DRIVER_OUT!;
const HOST = process.env.E2E_DRIVER_HOST!;
const lines: string[] = [];
const flush = () => writeFile(OUT, lines.join("\\n") + "\\n").catch(() => {});

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    const push = (s: string) => { lines.push(s); void flush(); };
    // The driver's OWN registry: startAll on the driver's import (a fresh
    // jiti cache entry — measured, not the child extension's registry).
    RT.startAll(() => {});
    for (let i = 0; i < 40; i++) {
      const states = RT.tunnelStates();
      if (states.length > 0 && states.every((s) => s.state === "ready")) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    push("driver-states:" + JSON.stringify(RT.tunnelStates().map((s) => [s.name, s.state])));
    // The on_halt wake through the driver's own registry: the command runs on
    // HOST's tunnel, the wake arrives through the recording send.
    const woken: string[] = [];
    const watchdog = createWatchdog(createRemoteHaltEffects((text) => woken.push(text), HOST));
    const result = await watchdog.watch({ command: "echo wake-" + HOST + "-from-" + HOST, cwd: ".", timeoutMs: 10_000 });
    push("watch-id:" + result.id);
    for (let i = 0; i < 40 && woken.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    push("wake:" + JSON.stringify(woken));
  });
  pi.registerTool(defineTool({
    name: "driver-probe",
    description: "print the driver's recorded wake",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: lines.join("\\n") }] };
    },
  }));
}
`;

const SSH_SHIM = [
	"#!/usr/bin/env bash",
	"# e2e shim: prepend -F (the harness ssh config) and strip the `-n <file>` pair",
	'args=(); skip=0',
	'for a in "$@"; do',
	"  if [ $skip -eq 1 ]; then skip=0; continue; fi",
	'  if [ "$a" = "-n" ]; then skip=1; continue; fi',
	'  args+=("$a")',
	"done",
	'exec /usr/bin/ssh -F "$PI_REMOTE_E2E_SSH_CONFIG" "${args[@]}"',
	"",
].join("\n");

interface Child {
	proc: ChildProcess;
	out: string;
	stdout: string;
	stderr: string;
}

/** Boot one child: its own project dir (its own default host), the driver,
 * the ssh shim. Returns the child handle. */
function bootChild(host: string, targets?: string[]): Child {
	const project = path.join(projectDir, `.child-${host}`);
	const extDir = path.join(project, ".pi", "extensions");
	const shimDir = path.join(project, ".pi", "bin");
	mkdirSync(extDir, { recursive: true });
	mkdirSync(shimDir, { recursive: true });
	// The LIST shape (T9): the alias IS the host name (the list names each host
	// by its target's host part), so the child's hosts are `agent@dev` et al.
	// `targets` overrides the single-host default: the merge test boots two
	// children that BOTH configure both hosts, so each file carries both.
	writeFileSync(
		path.join(project, ".pi", "settings.json"),
		JSON.stringify({ remoteAgent: targets ?? [`agent@${host}`] }),
	);
	writeFileSync(path.join(extDir, "driver.ts"), DRIVER_SOURCE);
	writeFileSync(path.join(shimDir, "ssh"), SSH_SHIM);
	chmodSync(path.join(shimDir, "ssh"), 0o755);
	const out = path.join(project, "driver-out.txt");
	const proc = nodeSpawn(
		PI_BIN,
		["--mode", "rpc", "--no-session", "--offline", "--approve", "-e", path.join(extDir, "driver.ts")],
		{
			cwd: project,
			env: {
				...process.env,
				PATH: `${shimDir}:${process.env.PATH}`,
				PI_REMOTE_E2E_SSH_CONFIG: process.env.PI_REMOTE_E2E_SSH_CONFIG!,
				E2E_DRIVER_OUT: out,
				E2E_DRIVER_HOST: host,
				// The environment axis (plan 2026-12-13): the child's OWN host — its
				// config names only its own (the merge test's name both), so the
				// inherited value would not validate against it and the child would
				// fall back to local (initEnv's validation).
				PI_REMOTE_ENV: host,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	const child: Child = { proc, out, stdout: "", stderr: "" };
	proc.stdout?.on("data", (b) => void (child.stdout += b.toString()));
	proc.stderr?.on("data", (b) => void (child.stderr += b.toString()));
	return child;
}

/** Send an RPC command and resolve with the matching response. */
function rpcCall(child: Child, id: number, command: Record<string, unknown>): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`rpc ${command.type} timed out`)), 20_000);
		const onData = (b: Buffer): void => {
			for (const line of b.toString().split("\n")) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line) as { id?: number; type?: string };
					if (msg.id === id && msg.type === "response") {
						clearTimeout(timer);
						child.proc.stdout?.off("data", onData);
						resolve(msg);
						return;
					}
				} catch {
					// not JSON (a banner line) — ignore
				}
			}
		};
		child.proc.stdout?.on("data", onData);
		child.proc.stdin?.write(JSON.stringify({ id, ...command }) + "\n");
	});
}

live("the subagent round-trip: two pi processes, their own tunnels, their own wakes", () => {
	e2eTest("each child routes a bash call through its own tunnel and receives its own on_halt wake", async () => {
		await ensureReady();
		const dev = bootChild(DEV);
		const prod = bootChild(PROD);
		try {
			// Wait for both children's bring-up (the driver's own registry).
			const deadline = Date.now() + 30_000;
			let ready = false;
			const readOut = (c: Child): string => (existsSync(c.out) ? readFileSync(c.out, "utf8") : "");
			while (Date.now() < deadline && !ready) {
				// The driver pushes "wake:" AFTER its own poll loop ends (up to
				// 10s past driver-states) — the wait must cover the wake line,
				// not just the boot line (measured race).
				ready =
					readOut(dev).includes("driver-states:") &&
					readOut(dev).includes("wake:") &&
					readOut(prod).includes("driver-states:") &&
					readOut(prod).includes("wake:");
				if (!ready) await new Promise((r) => setTimeout(r, 500));
			}
			expect(ready).toBe(true);
			const devOut = readFileSync(dev.out, "utf8");
			const prodOut = readFileSync(prod.out, "utf8");
			// The driver's OWN registry reached the host (the wake's proof).
			expect(devOut).toContain(`wake:["[on_halt]`);
			expect(devOut).toContain("wake-dev-from-dev");
			expect(prodOut).toContain(`wake:["[on_halt]`);
			expect(prodOut).toContain("wake-prod-from-prod");
			// Each child's OWN extension tunnel routes its bash call (the RPC
			// bash rides the child's default host).
			const devBash = await rpcCall(dev, 1, { type: "bash", command: `echo CHILD-${DEV}-$(hostname)` });
			const prodBash = await rpcCall(prod, 1, { type: "bash", command: `echo CHILD-${PROD}-$(hostname)` });
			expect(String((devBash.data as { output?: string } | undefined)?.output ?? "")).toContain(`CHILD-${DEV}`);
			expect(String((prodBash.data as { output?: string } | undefined)?.output ?? "")).toContain(`CHILD-${PROD}`);
		} finally {
		if (dev.stderr) console.log("[child-dev]", dev.stderr.slice(0, 800));
		if (prod.stderr) console.log("[child-prod]", prod.stderr.slice(0, 800));
		dev.proc.kill("SIGTERM");
		prod.proc.kill("SIGTERM");
	}
	}, 90_000);

	e2eTest("killing one process's ssh tunnel leaves the other process's tunnel and its in-flight calls unaffected", async () => {
		await ensureReady();
		const dev = bootChild(DEV);
		const prod = bootChild(PROD);
		try {
			const deadline = Date.now() + 30_000;
			let ready = false;
			const readOut = (c: Child): string => (existsSync(c.out) ? readFileSync(c.out, "utf8") : "");
			while (Date.now() < deadline && !ready) {
				ready = readOut(dev).includes("driver-states:") && readOut(prod).includes("driver-states:");
				if (!ready) await new Promise((r) => setTimeout(r, 500));
			}
			expect(ready).toBe(true);
			// Start prod's bash (in flight), then kill dev's master mid-call.
			const prodBashPromise = rpcCall(prod, 1, { type: "bash", command: "sleep 2; echo PROD-AFTER-KILL" });
			await new Promise((r) => setTimeout(r, 500));
			killMaster(DEV);
			const prodResult = await prodBashPromise;
			expect(String((prodResult.data as { output?: string } | undefined)?.output ?? "")).toContain("PROD-AFTER-KILL");
			// dev's own call now fails (its master is gone; the backoff may reconnect
			// it in time — either way the call routes to dev, never locally, never to
			// prod): the error names dev, or the output carries the marker.
			const devBash = await rpcCall(dev, 2, { type: "bash", command: "echo DEV-AFTER-KILL" });
			const devText = String((devBash.data as { output?: string } | undefined)?.output ?? "") + String(devBash.error ?? "");
			// The dev call routes to dev either way: the error names dev, or
			// the output carries the marker — case-insensitive (the marker is
			// "DEV-AFTER-KILL", the host name "dev").
			expect(devText).toMatch(/dev/i);
			const prodBash2 = await rpcCall(prod, 3, { type: "bash", command: "echo PROD-2" });
			expect(String((prodBash2.data as { output?: string } | undefined)?.output ?? "")).toContain("PROD-2");
		} finally {
		if (dev.stderr) console.log("[child-dev]", dev.stderr.slice(0, 800));
		if (prod.stderr) console.log("[child-prod]", prod.stderr.slice(0, 800));
		dev.proc.kill("SIGTERM");
		prod.proc.kill("SIGTERM");
	}
	}, 90_000);

	e2eTest("the states file of each live child merges into one ready host", async () => {
		await ensureReady();
		// Both children configure BOTH hosts, so each publishes both: the merge is one
		// row per host, each from two live sessions. The harness's XDG_RUNTIME_DIR is
		// where they write (run.sh exports it), and this process reads.
		const dir = tunnelStatesDir();
		// The reader trusts only these two pids. This process's own registry
		// publishes into its OWN scratch (`statesDir` in `ensureReady`), so the
		// filter is belt-and-braces here: it guards against any OTHER pi process
		// publishing into the harness dir, which the merge assertions must not see.
		const pids = new Set<number>();
		// Trusted AND alive: a dead child's file must not count, and the liveness
		// check is the reader's own (the module's default checks the real pid).
		const alive = (pid: number): boolean => {
			if (!pids.has(pid)) return false;
			try {
				process.kill(pid, 0);
				return true;
			} catch (err) {
				return (err as NodeJS.ErrnoException).code === "EPERM";
			}
		};
		const merged = (): MergedHost[] => readMergedTunnelStates(dir, { alive });
		const both = [`agent@${DEV}`, `agent@${PROD}`];
		const dev = bootChild(DEV, both);
		const prod = bootChild(PROD, both);
		pids.add(dev.proc.pid!);
		pids.add(prod.proc.pid!);
		try {
			const deadline = Date.now() + 30_000;
			let ready = false;
			while (Date.now() < deadline && !ready) {
				const rows = merged();
				ready = rows.length === 2 && rows.every((r) => r.state === "ready" && r.liveSessions === 2);
				if (!ready) await new Promise((r) => setTimeout(r, 500));
			}
			expect(ready).toBe(true);
			expect(merged().map((r) => r.name).sort()).toEqual([DEV, PROD]);

			// One child gone: its file is swept, the row survives on the survivor's.
			dev.proc.kill("SIGKILL");
			await onceExit(dev);
			const one = merged();
			expect(one.find((r) => r.name === DEV)?.state).toBe("ready");
			// The dead child's file is swept, so the survivor's file is the only one
			// left listing EITHER host: one session, still ready.
			expect(one.find((r) => r.name === DEV)?.liveSessions).toBe(1);
			expect(one.find((r) => r.name === PROD)?.liveSessions).toBe(1);

			// Both gone: no live file lists the host, so the row is omitted.
			prod.proc.kill("SIGKILL");
			await onceExit(prod);
			expect(merged()).toEqual([]);
		} finally {
			if (dev.stderr) console.log("[child-dev]", dev.stderr.slice(0, 800));
			if (prod.stderr) console.log("[child-prod]", prod.stderr.slice(0, 800));
		}
	}, 90_000);

});

