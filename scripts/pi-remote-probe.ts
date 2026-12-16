#!/usr/bin/env bun
/**
 * Live-host probe for pi-remote (the Windows-host proof the Docker e2e suites
 * cannot give without Docker).
 *
 *     bun scripts/pi-remote-probe.ts
 *
 * Exercises the real extension libs against the configured remote host from
 * `agent/settings.json` (`remoteAgent`): config parse, ControlMaster creation
 * (including Windows OpenSSH's mux noise, which `ensureMaster` must tolerate by
 * confirming with `ssh -O check`), tunnel install (must reach ready WITHOUT a
 * `building` transition — the remote's matching binary is adopted), exec / cwd /
 * write / read / grep / find over the wire, the states file (the `XDG_RUNTIME_DIR`
 * absent fallback → agent-dir cache), and the environment round-trip
 * local → host → local (label/token text + the board's `here` mark).
 *
 * The fs/search ops run under a fresh remote workdir (`/tmp/pi-remote-probe-<pid>`)
 * moved into via the `cwd` op — the agent's launch cwd (/home/joseph) is huge, so
 * grepping it would time out for reasons that have nothing to do with the wire.
 *
 * Prints a PASS/FAIL table and exits non-zero on any FAIL. `stopAll()` runs on
 * every exit path; the remote workdir is removed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import {
	controlPathFor,
	readRemoteConfig,
	type RemoteConfig,
	type RemoteHostConfig,
} from "../agent/extensions/lib/remote-config.js";
import { agentDir } from "../agent/extensions/lib/layout.js";
import {
	currentEnvHost,
	envLabel,
	initEnv,
	LOCAL_ENV,
	publishEnvVar,
	resolveEnvName,
	setEnv,
	statusEnvToken,
} from "../agent/extensions/lib/remote-env.js";
import { opsFor, republishStates, startAll, stopAll, tunnelStates } from "../agent/extensions/lib/remote-tunnel.js";
import { readMergedTunnelStates, statesFileName, tunnelStatesDir } from "../agent/extensions/lib/tunnel-states.js";

let failed = 0;
function check(ok: boolean, label: string, detail?: string): void {
	if (!ok) failed += 1;
	const mark = ok ? "PASS" : "FAIL";
	console.log(`[${mark}] ${label}${detail !== undefined && detail !== "" ? ` — ${detail}` : ""}`);
}

function sshCheck(controlPath: string, target: string): { status: number | null; output: string } {
	const r = spawnSync(
		"ssh",
		["-o", `ControlPath=${controlPath}`, "-O", "check", target],
		{ encoding: "utf8", timeout: 15_000 },
	);
	return { status: r.status, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

async function main(): Promise<void> {
	// 1. Config parse.
	const parsed = readRemoteConfig();
	if (!parsed.config) {
		check(false, "config: remoteAgent parses", parsed.problem ?? "remote mode is not configured");
		return;
	}
	const cfg: RemoteConfig = parsed.config;
	const hostName = cfg.default;
	const host: RemoteHostConfig | undefined = cfg.hosts[hostName];
	check(host !== undefined, "config: default host resolves", `${hostName} → ${host?.target ?? "?"}`);
	check(cfg.projectPiDir.length > 0, "config: projectPiDir parsed", cfg.projectPiDir);
	if (!host) return;
	// Env hygiene: the probe always starts from local, whatever the parent shell carried.
	delete process.env.PI_REMOTE_ENV;
	delete process.env.PI_REMOTE_CWD;
	initEnv(cfg);

	// 2. ControlPath + raw ssh -O check before the tunnel starts.
	const cp = controlPathFor(host);
	check(cp.length > 0, "controlPathFor(host)", cp);
	const before = sshCheck(cp, host.target);
	console.log(`       ssh -O check (before startAll): exit=${before.status} ${before.output || "(no output)"}`);
	const muxCapable = before.status !== 127 && !/getsockname failed/i.test(before.output);
	if (!muxCapable) console.log("       ssh binary rejects ControlMaster (Windows OpenSSH 9.5p2) — expecting direct ssh mode");

	// 3. startAll: log every transition; must reach ready with no `building`.
	const transitions: Array<{ state: string; detail?: string }> = [];
	await startAll((s) => {
		transitions.push({ state: s.state, detail: s.detail });
		console.log(`       transition: ${s.name} → ${s.state}${s.detail ? ` — ${s.detail}` : ""}`);
	});
	const states = tunnelStates();
	const row = states.find((s) => s.name === hostName);
	check(row?.state === "ready", "tunnel reaches ready", row ? `${row.state}${row.detail ? ` — ${row.detail}` : ""}` : "no row");
	check(
		!transitions.some((t) => t.state === "building"),
		"install adopts the matching remote binary (no `building` transition)",
		transitions.map((t) => t.state).join(" → "),
	);
	const after = sshCheck(cp, host.target);
	if (muxCapable) {
		check(after.status === 0, "ssh -O check (after startAll): master running", `exit=${after.status} ${after.output}`);
	} else {
		console.log(`       ssh -O check (after startAll): exit=${after.status} ${after.output || "(no output)"}`);
		check(after.status !== 0 && /getsockname failed/i.test(after.output), "mux-less ssh still expected (the tunnel used direct ssh)", `exit=${after.status} ${after.output}`);
	}

	if (row?.state !== "ready") return;

	// 4. Ops over the wire.
	const ops = opsFor(hostName);

	const execOut: Buffer[] = [];
	const execRes = await ops.exec({
		command: "uname -a && echo PI_REMOTE_PROBE_OK",
		cwd: cfg.localCwd,
		timeoutSec: 20,
		onData: (b) => execOut.push(b),
	});
	const execText = Buffer.concat(execOut).toString("utf8");
	check(
		execRes.exitCode === 0 && execText.includes("Linux") && execText.includes("PI_REMOTE_PROBE_OK"),
		"exec: uname -a round-trips",
		`exit=${execRes.exitCode} ${execText.trim().split(/\r?\n/)[0] ?? ""}`,
	);

	const c0 = await ops.cwd();
	const moved = await ops.setCwd("/tmp");
	const back = await ops.setCwd(c0);
	check(c0.startsWith("/"), "cwd get: a POSIX remote path", c0);
	check(moved === "/tmp", "cwd set: /tmp confirmed", moved);
	check(back === c0, "cwd set: restored to the agent's cwd", back);

	// A small remote workdir for the fs/search ops (the launch cwd is huge).
	const remoteWork = `/tmp/pi-remote-probe-${process.pid}`;
	const mkOut: Buffer[] = [];
	const mkRes = await ops.exec({
		command: `mkdir -p ${shellQuote(remoteWork)}`,
		cwd: cfg.localCwd,
		timeoutSec: 10,
		onData: (b) => mkOut.push(b),
	});
	check(mkRes.exitCode === 0, "setup: remote workdir created", remoteWork);
	const work = await ops.setCwd(remoteWork);
	check(work === remoteWork, "cwd set: remote workdir confirmed", work);

	const probeName = `.pi-remote-probe-${process.pid}.txt`;
	const localProbe = join(cfg.localCwd, probeName);
	const mapped = posix.join(work, probeName);
	const marker = `PI_REMOTE_PROBE_MARKER_${process.pid}`;
	const payload = `${marker}\nline two\n`;
	try {
		await ops.writeFile(localProbe, payload);
		check(!existsSync(localProbe), "write_file landed on the REMOTE (no local file created)", localProbe);
		const readBack = (await ops.readFile(localProbe)).toString("utf8");
		check(readBack === payload, "read_file round-trips the written bytes", `${readBack.length} bytes`);

		const grepRes = await ops.grep({
			pattern: marker,
			path: cfg.localCwd,
			glob: null,
			ignoreCase: false,
			literal: true,
			context: 0,
			limit: 10,
		});
		check(
			grepRes.matches.length > 0,
			"grep finds the marker over the wire",
			`engine=${grepRes.engine} matches=${grepRes.matches.length}`,
		);

		const findRes = await ops.find({ pattern: `*${probeName}*`, path: cfg.localCwd, limit: 10 });
		check(
			findRes.paths.some((p) => p.includes(probeName)),
			"find returns the probe file over the wire",
			`engine=${findRes.engine} paths=${JSON.stringify(findRes.paths.slice(0, 3))}`,
		);
	} finally {
		const restored = await ops.setCwd(c0).catch(() => "");
		check(restored === c0, "cwd set: restored after workdir", restored);
		const cleanupOut: Buffer[] = [];
		const cleanupRes = await ops.exec({
			command: `rm -rf -- ${shellQuote(remoteWork)}`,
			cwd: cfg.localCwd,
			timeoutSec: 10,
			onData: (b) => cleanupOut.push(b),
		});
		check(cleanupRes.exitCode === 0, "cleanup: remote workdir removed", `${remoteWork} (${mapped})`);
	}

	// 5. States file + merge.
	const dir = tunnelStatesDir();
	const expectedDir = process.env.XDG_RUNTIME_DIR
		? join(process.env.XDG_RUNTIME_DIR, "pi-remote", "tunnels")
		: join(agentDir(), "cache", "pi-remote", "tunnels");
	check(dir === expectedDir, "tunnelStatesDir: platform path rule", dir);
	const file = join(dir, statesFileName(process.pid));
	check(existsSync(file), "states file written for this pid", file);
	if (existsSync(file)) {
		const snap = JSON.parse(readFileSync(file, "utf8")) as {
			schemaVersion?: number;
			pid?: number;
			env?: string;
			states?: Array<{ name: string; state: string }>;
		};
		check(
			snap.schemaVersion === 3 && snap.pid === process.pid,
			"states file: schema v3 + pid",
			`v${snap.schemaVersion} pid=${snap.pid}`,
		);
		check(snap.env === LOCAL_ENV, "states file: env is local before the switch", String(snap.env));
		check(
			snap.states?.some((s) => s.name === hostName && s.state === "ready") === true,
			"states file: host row ready",
		);
	}
	const mergedBefore = readMergedTunnelStates(dir);
	const mRow = mergedBefore.find((m) => m.name === hostName);
	check(
		mRow?.state === "ready" && mRow.liveSessions >= 1,
		"merged states: ready row with live session",
		`liveSessions=${mRow?.liveSessions}`,
	);

	// 6. Environment round-trip local → host → local.
	const e0 = initEnv(cfg);
	check(e0 === LOCAL_ENV && currentEnvHost() === undefined, "env: initEnv seeds local", e0);
	const localLabel = envLabel(cfg, LOCAL_ENV);
	check(
		localLabel === `local ${cfg.localCwd}`,
		"envLabel: local names the machine cwd",
		localLabel,
	);
	check(statusEnvToken(LOCAL_ENV) === "env: local", "statusEnvToken: local", statusEnvToken(LOCAL_ENV));

	const valid = resolveEnvName(hostName, [hostName]);
	check("env" in valid && valid.env === hostName, "resolveEnvName: host is valid", JSON.stringify(valid));
	const bad = resolveEnvName("definitely-not-a-host", [hostName]);
	check("error" in bad && bad.error.includes(LOCAL_ENV), "resolveEnvName: unknown host is an error", JSON.stringify(bad));

	setEnv(hostName);
	publishEnvVar();
	check(currentEnvHost() === hostName, "setEnv/publish: currentEnvHost names the host", String(currentEnvHost()));
	check(process.env.PI_REMOTE_ENV === hostName, "publishEnvVar: PI_REMOTE_ENV carries the env", process.env.PI_REMOTE_ENV);
	const remoteLabel = envLabel(cfg, hostName, { [hostName]: c0 });
	check(
		remoteLabel === `${hostName} ${host.target}:${c0}`,
		"envLabel: remote names host + target + cwd",
		remoteLabel,
	);
	check(statusEnvToken(hostName) === `env: ${hostName}`, "statusEnvToken: host", statusEnvToken(hostName));
	republishStates();
	const snapHost = JSON.parse(readFileSync(file, "utf8")) as { env?: string };
	check(snapHost.env === hostName, "states file: env is the host after the switch", String(snapHost.env));
	setEnv(LOCAL_ENV);
	publishEnvVar();
	republishStates();
	check(
		currentEnvHost() === undefined && process.env.PI_REMOTE_ENV === LOCAL_ENV,
		"env: back to local",
		String(process.env.PI_REMOTE_ENV),
	);
	const snapBack = JSON.parse(readFileSync(file, "utf8")) as { env?: string };
	check(snapBack.env === LOCAL_ENV, "states file: env is local after returning", String(snapBack.env));
}

try {
	await main();
} catch (err) {
	check(false, "probe threw", err instanceof Error ? err.message : String(err));
} finally {
	try {
		await stopAll();
	} catch {
		// best effort
	}
}
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAIL`);
process.exit(failed === 0 ? 0 : 1);
