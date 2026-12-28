/**
 * The shared per-host tunnel registry.
 *
 * Tests run the registry against a fake `spawn` — the child_process seam is
 * injected (the on-halt `HaltEffects` pattern), so the install flow, the
 * request pump, per-host failure isolation, the `opsFor` policy gate and
 * `stopAll`'s stdin-EOF discipline are all exercised without ssh, cargo or
 * a network. The pinned behaviours are the plan's mandates:
 * Review Focus 3 (a down host errors naming it, others keep working, never
 * a local fallback), the exact `tunnel unavailable for host "<h>": <detail>`
 * grammar, refusal-before-down-before-mapPath ordering, machine-scoped
 * ControlMaster (stopAll never touches the master), and monotonic ids.
 *
 * Run from the repo root: `bun test agent/extensions/lib/remote-tunnel.test.ts`
 */
import { describe, expect, test, afterEach } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnOptions } from "node:child_process";

import {
	AGENT_VERSION,
	EXEC_RESULT_CODES,
	EXPECTED_VERSION_LINE,
	MAX_DATA_BYTES,
	MAX_SINGLE_FRAME_BYTES,
	PROTOCOL_VERSION,
	REMOTE_ERROR_CODES,
	decodeB64,
	encodeB64,
	type Frame,
	type ToolInfoLike,
} from "./remote-protocol.js";
import { REMOTE_BINARY, controlPathFor, pushCommandFor, SENTINEL } from "./remote-config.js";
import {
	OWNED_NAMES,
	appendLog,
	backoffDelayMs,
	configProblem,
	hostNames,
	isRemoteActive,
	opsFor,
	primaryHostName,
	remoteConfig,
	remoteCwdOf,
	remoteHomeOf,
	restartHost,
	selfCheck,
	setRefusal,
	setTunnelDepsForTesting,
	startAll,
	stopAll,
	tunnelStates,
	type TunnelState,
} from "./remote-tunnel.js";
import { type StatesFile } from "./tunnel-states.js";

interface FakeChild extends EventEmitter {
	stdin: EventEmitter & {
		written: Buffer[];
		write(b: string | Uint8Array): boolean;
		end(b?: string | Uint8Array): void;
	};
	stdout: EventEmitter;
	stderr: EventEmitter;
	pid: number;
	kills: string[];
	kill(signal?: string): boolean;
	stdinEnded: boolean;
}

function fakeChild(): FakeChild {
	const child = new EventEmitter() as FakeChild;
	const emit = child.emit.bind(child);
	child.emit = (event: string | symbol, ...args: unknown[]): boolean => {
		const result = emit(event, ...args);
		if (event === "exit") emit("close", ...args);
		return result;
	};
	const stdin = new EventEmitter() as FakeChild["stdin"];
	stdin.written = [];
	stdin.write = (b: string | Uint8Array): boolean => {
		stdin.written.push(Buffer.from(b as Uint8Array));
		return true;
	};
	stdin.end = (b?: string | Uint8Array): void => {
		if (b) stdin.written.push(Buffer.from(b as Uint8Array));
		child.stdinEnded = true;
		setTimeout(() => child.emit("exit", 0, null), 1);
	};
	child.stdin = stdin;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	Object.assign(child.stdout, { readable: true });
	Object.assign(child.stderr, { readable: true });
	child.pid = 400_000 + pidCounter++;
	child.kills = [];
	child.kill = (signal?: string) => {
		child.kills.push(signal ?? "SIGTERM");
		return true;
	};
	child.stdinEnded = false;
	return child;
}
let pidCounter = 1;
function writtenFrames(child: FakeChild): Frame[] {
	return Buffer.concat(child.stdin.written)
		.toString("utf8")
		.split("\n")
		.filter((l) => l.length > 0)
		.map((l) => JSON.parse(l) as Frame);
}

function reply(child: FakeChild, frame: Frame): void {
	child.stdout.emit("data", Buffer.from(JSON.stringify(frame) + "\n", "utf8"));
}

/** Let queued setTimeout(…, 1) fake events land. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** Real-timer wait (the reconnect backoff is exercised, never faked). */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `tunnelStates()` until one host reaches `state` or the deadline passes. */
async function waitForState(name: string, state: string, timeoutMs = 6_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (tunnelStates().find((s) => s.name === name)?.state === state) return true;
		await sleep(50);
	}
	return tunnelStates().find((s) => s.name === name)?.state === state;
}

interface Env {
	root: string;
	agentDir: string;
	projDir: string;
	rustDir: string;
	binFile: string;
	cargo: FakeChild[];
	/** Where the cross-session states file goes (`undefined` publishes nothing). */
	statesDir: string;
	bash: FakeChild[];
	control: FakeChild[];
	/** The serve children's ssh argv (W4: the master is the serve channel's ControlMaster=auto). */
	serveArgs: Map<string, string[]>;
	mux: { args: string[]; child: FakeChild; options?: SpawnOptions }[];
	/** Per-mux-spawn exit codes (the ensureMaster test: 255 then 0). */
	muxExits: number[];
	/** Queued stderr for generic mux spawns (ensureMaster probes / version probes),
	 *  emitted BEFORE the queued exit code so `runTool` collects it. */
	muxStderrs: string[];
	/** The `ssh -O check` master-liveness spawns (the controlMasterRunning confirmation). */
	checks: { args: string[]; child: FakeChild }[];
	/** Per-`-O check`-spawn exit codes; the default (empty) is NON-ZERO — the master is NOT running. */
	controlExits: number[];
	/** Queued stderr for `ssh -O check` spawns, emitted BEFORE the queued exit code. */
	controlStderrs: string[];
	/** Makes every `-O check` spawn REJECT (a timeout / a spawn failure): the total-helper pin's knob. */
	controlThrows?: boolean;
	/** Makes every ControlPath-bearing ssh spawn exit 127 with the measured
	 *  Windows OpenSSH 9.5p2 stderr ("getsockname failed: Not a socket") — the
	 *  direct-fallback pin's knob. Default false (the mux works). */
	muxFails?: boolean;

	/** The cwd op's answer mode: "auto" (the default — a get answers /srv/a, a set
	 *  echoes it), "no-cwd" (a result WITHOUT the cwd field: the mirror stays
	 *  empty and the gate's not-established path is the only way through), or
	 *  "refuse-set" (a set answers an error frame — the W3 refused replay). */
	cwdAnswer?: "auto" | "no-cwd" | "refuse-set" | "silence" | "internal" | "is-a-directory";
	serveWriteErrors: Error[];
	holdPing?: boolean;
	holdMux?: boolean;
	heldMux: FakeChild[];

	serve: Map<string, FakeChild[]>;
	cargoFails: boolean;
	probeOutputs: string[];
	pingResult: Record<string, unknown> | null;
	cleanup(): void;
}

const DESIGN = {
	default: "dev",
	hosts: {
		dev: { remote: "user@devhost", remoteCwd: "/srv/a" },
		prod: { remote: "user@prodhost", remoteCwd: "/opt/a" },
	},
};

function makeEnv(opts: { withConfig?: "design" | "none" | "broken" | "list" | "pw"; stale?: boolean; exitOnlyServe?: boolean } = {}): Env {
	const root = mkdtempSync(join(tmpdir(), "remote-tunnel-"));
	const agentDir = join(root, "agent");
	const projDir = join(root, "proj");
	const rustDir = join(root, "rust");
	const binFile = join(root, "bin", "pi-remote-agent");
	const statesDir = join(root, "states");
	mkdirSync(statesDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projDir, { recursive: true });
	mkdirSync(join(rustDir, "src"), { recursive: true });
	mkdirSync(join(root, "bin"), { recursive: true });
	const settings =
		opts.withConfig === "none"
			? {}
			: opts.withConfig === "broken"
				? { remoteAgent: { hosts: { dev: { remote: "u@d", remoteCwd: "relative/path" } } } }
				: opts.withConfig === "list"
					? { remoteAgent: ["u@d"] }
					: opts.withConfig === "pw"
						? { remoteAgent: ["u:p@ss@pw"] }
				: { remoteAgent: DESIGN };
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
	writeFileSync(join(rustDir, "Cargo.toml"), "[package]\n");
	writeFileSync(join(rustDir, "src", "main.rs"), "fn main() {}\n");
	writeFileSync(binFile, "PREBUILT-BIN");
	if (opts.stale === true) {
		// Stale: sources a minute newer than the artifact.
		const fresh = new Date(Date.now() + 60_000);
		utimesSync(join(rustDir, "Cargo.toml"), fresh, fresh);
		utimesSync(join(rustDir, "src", "main.rs"), fresh, fresh);
	} else {
		// Not stale: make the sources a day older than the artifact.
		const old = new Date(Date.now() - 86_400_000);
		utimesSync(join(rustDir, "Cargo.toml"), old, old);
		utimesSync(join(rustDir, "src", "main.rs"), old, old);
	}

	const env: Env = {
		root,
		agentDir,
		projDir,
		rustDir,
		binFile,
		cargo: [],
		bash: [],
		control: [],
		serveArgs: new Map(),
		mux: [],
		muxExits: [],
		muxStderrs: [],
		checks: [],
		controlExits: [],
		controlStderrs: [],
		muxFails: false,
		serve: new Map(),
		serveWriteErrors: [],
		holdPing: false,
		holdMux: false,
		heldMux: [],
		cargoFails: false,
		probeOutputs: [EXPECTED_VERSION_LINE],
		pingResult: null,
		statesDir,
		cleanup: () => {},
	};

	const spawn = (command: string, args: string[], _options: SpawnOptions): FakeChild => {
		const child = fakeChild();
		if (command === "cargo") {
			env.cargo.push(child);
			setTimeout(() => {
				if (env.cargoFails) {
					child.stderr.emit("data", Buffer.from("error[E0433]: failed to resolve\n"));
					child.emit("exit", 1, null);
					return;
				}
				const out = join(rustDir, "target", "x86_64-unknown-linux-musl", "release");
				mkdirSync(out, { recursive: true });
				writeFileSync(join(out, "pi-remote-agent"), "FAKE-ARTIFACT");
				child.emit("exit", 0, null);
			}, 1);
			return child as unknown as FakeChild;
		}
		if (command === "bash") {
			env.bash.push(child);
			setTimeout(() => {
				child.stdout.emit("data", Buffer.from("hi\n"));
				child.emit("exit", 0, null);
			}, 1);
			return child as unknown as FakeChild;
		}
		if (command !== "ssh") throw new Error(`fake spawn: unexpected command ${command}`);
		if (args.includes("-N")) {
			env.control.push(child);
			return child as unknown as FakeChild;
		}
		if (env.muxFails && args.some((a) => a.startsWith("ControlPath="))) {
			// Measured (Windows OpenSSH 9.5p2): ANY ControlMaster use fails with
			// the getsockname stderr. The exit code varies with the caller (127
			// console, 255 piped bun, 4294967295 under Node's child_process —
			// the last is pinned here): ensureMaster reads the signature and
			// falls back to DIRECT ssh (no ControlPath in any later argv).
			env.mux.push({ args, child, options: _options });
			setTimeout(() => {
				child.stderr.emit("data", Buffer.from("getsockname failed: Not a socket\nRead from remote host hornet.lan: Unknown error\n"));
				child.emit("exit", 4294967295, null);
			}, 1);
			return child as unknown as FakeChild;
		}
		if (args.includes("-O") && args.includes("check")) {
			// The master-liveness check (controlMasterRunning): its own queue —
			// the default is NON-ZERO, so an unconfigured -O check reads as "no
			// master" and the password arm still runs.
			env.checks.push({ args, child });
			if (env.controlThrows) {
				// runTool REJECTS on a spawn failure, so the helper's catch is the
				// only thing between this and a down host.
				setTimeout(() => child.emit("error", new Error("spawn ssh ENOENT")), 1);
				return child as unknown as FakeChild;
			}
			setTimeout(() => {
				if (env.controlStderrs.length > 0) child.stderr.emit("data", Buffer.from(env.controlStderrs.shift()!));
				child.emit("exit", env.controlExits.length > 0 ? env.controlExits.shift()! : 1, null);
			}, 1);
			return child as unknown as FakeChild;
		}
		const remote = args.at(-2)!;
		const commandLine = args.at(-1)!;
		if (commandLine === `${REMOTE_BINARY} serve`) {
			const list = env.serve.get(remote) ?? [];
			list.push(child);
			env.serve.set(remote, list);
			env.serveArgs.set(remote, args);
			// Auto-answer the install ping; ops frames are answered per test.
			const write = child.stdin.write.bind(child.stdin);
			child.stdin.write = (b: string | Uint8Array): boolean => {
			if (env.serveWriteErrors.length > 0) throw env.serveWriteErrors.shift()!;
				for (const line of Buffer.from(b as Uint8Array).toString("utf8").split("\n")) {
					if (!line) continue;
					const frame = JSON.parse(line) as { id: number; op?: string };
					child.stdin.written.push(Buffer.from(b as Uint8Array)); // the record: the hook IS the write
				if (frame.op === "ping") {
				if (env.holdPing) continue;
					reply(
						child,
						(env.pingResult ?? {
							id: frame.id,
						type: "result",
							protocol: PROTOCOL_VERSION,
							version: AGENT_VERSION,
							user: "u",
							home: "/home/u",
							cwd: "/srv/a",
							pid: 77,
						}) as Frame,
					);
				} else if (frame.op === "cwd") {
					// The cwd op auto-answers like the ping: a get answers the
					// fake's cwd, a set echoes the set (the replay pin). "no-cwd"
					// answers a result without the cwd field — the mirror stays
					// empty, which is how a test reaches the gate's
					// not-established path (a real agent always answers one).
					if (env.cwdAnswer === "no-cwd") {
						reply(child, { id: frame.id, type: "result" } as Frame);
					} else if (env.cwdAnswer === "silence") {
						// W3: no answer at all — the request stays in flight while a test
						// kills the child, so the replay sees transport death (code-less),
						// not an error frame's refusal.
				} else if (env.cwdAnswer === "internal" && frame.set !== undefined) {
					reply(child, { id: frame.id, type: "error", code: "internal", message: `cwd: ${frame.set}: internal failure` } as Frame);
				} else if (env.cwdAnswer === "is-a-directory" && frame.set !== undefined) {
					reply(child, { id: frame.id, type: "error", code: "is_a_directory", message: `cwd: ${frame.set}: exists and is not a directory` } as Frame);

				} else if (env.cwdAnswer === "refuse-set" && frame.set !== undefined) {
						// W3: the agent refuses the replayed cwd — the directory is
						// gone. The error frame is what opFrame rejects on.
						reply(child, { id: frame.id, type: "error", code: "not_found", message: `cwd: ${frame.set}: not found` } as Frame);
					} else {
						reply(child, { id: frame.id, type: "result", cwd: frame.set ?? "/srv/a" } as Frame);
					}
				}
				}
			};
			if (opts.exitOnlyServe) {
				Object.assign(child.stdout, { readable: false });
				Object.assign(child.stderr, { readable: false });
			}

			return child as unknown as FakeChild;
		}
		env.mux.push({ args, child, options: _options });
		setTimeout(() => {
			if (env.holdMux && env.heldMux.length === 0) {
				env.heldMux.push(child);
				return;
			}
			if (env.muxStderrs.length > 0) child.stderr.emit("data", Buffer.from(env.muxStderrs.shift()!));
			if (commandLine === `${REMOTE_BINARY} --version`) {
				const out = env.probeOutputs.length > 1 ? env.probeOutputs.shift()! : env.probeOutputs[0]!;
				child.stdout.emit("data", Buffer.from(`${out}\n`));
			}
			child.emit("exit", env.muxExits.length > 0 ? env.muxExits.shift()! : 0, null);
		}, 1);
		return child as unknown as FakeChild;
	};

	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	process.env.PI_CODING_AGENT_DIR = agentDir;
	setTunnelDepsForTesting({
		spawn: spawn as unknown as (c: string, a: string[], o: SpawnOptions) => never,
		cwd: projDir,
		rustDir,
		binFile,
		logFile: join(root, "pi-remote.log"),
		statesDir,
	});
	env.cleanup = () => {
		setTunnelDepsForTesting(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(root, { recursive: true, force: true });
	};
	return env;
}

let env: Env | undefined;

afterEach(async () => {
	if (env) {
		await stopAll().catch(() => {});
		env.cleanup();
		env = undefined;
	}
});

const serveOf = (e: Env, remote: string): FakeChild => {
	const list = e.serve.get(remote);
	expect(list, `expected a serve child for ${remote}`).toBeTruthy();
	return list![list!.length - 1]!;
};

async function startReady(e: Env): Promise<void> {
	await startAll(() => {});
}

describe("inert without configuration", () => {
	test("no remoteAgent: every exported door says inert, nothing spawns", async () => {
		env = makeEnv({ withConfig: "none" });
		expect(remoteConfig()).toBeUndefined();
		expect(configProblem()).toBeUndefined();
		expect(hostNames()).toEqual([]);
		expect(primaryHostName()).toBe("");
		expect(isRemoteActive()).toBe(false);
		expect(tunnelStates()).toEqual([]);
		await startAll(() => {});
		expect(env.cargo.length + env.control.length + env.mux.length + env.serve.size).toBe(0);
		expect(() => opsFor()).toThrow(/not configured/);
		await expect(stopAll()).resolves.toBeUndefined();
	});

	test("a broken remoteAgent surfaces as configProblem, config stays undefined", () => {
		env = makeEnv({ withConfig: "broken" });
		expect(remoteConfig()).toBeUndefined();
		expect(configProblem()).toContain("remoteCwd");
		expect(isRemoteActive()).toBe(false);
		expect(() => opsFor()).toThrow(/not configured/);
	});
});

describe("install flow", () => {
	test("stale sources build only when the version mismatch demands a push (the lazy build); probe, ping, ready", async () => {
		env = makeEnv({ stale: true });
		// The lazy build: the cargo run rides ensureRemoteBinary's mismatch arm —
		// a matching version never builds. The probe must mismatch for the build.
		env.probeOutputs = ["pi-remote-agent 0.0.9 (protocol 1)", EXPECTED_VERSION_LINE];
		await startReady(env);
		expect(env.cargo).toHaveLength(1);
		expect(env.cargo[0]!.pid).toBeGreaterThan(0);
		expect(readFileSync(env.binFile, "utf8")).toBe("FAKE-ARTIFACT");
		const states = tunnelStates();
		expect(states.map((s) => [s.name, s.state])).toEqual([
			["dev", "ready"],
			["prod", "ready"],
		]);
		expect(states[0]!.version).toBe(AGENT_VERSION);
		expect(isRemoteActive()).toBe(true);
		expect(hostNames()).toEqual(["dev", "prod"]);
		expect(primaryHostName()).toBe("dev");
	});

	test("a stale remote binary is pushed over the mux, then re-probed", async () => {
		env = makeEnv();
		env.probeOutputs = ["pi-remote-agent 0.0.9 (protocol 1)", EXPECTED_VERSION_LINE];
		await startReady(env);
		// Per host: the ControlMaster check ("true"), then the version probe, then
		// — on the mismatch — the LAZY build (a no-op here: the artifact is fresh)
		// and the push (stdin = the artifact), then the re-probe. ensureMaster
		// runs BEFORE the version probe; the build rides the mismatch arm.
		const devMux = env.mux.filter((m) => m.args.includes("user@devhost"));
		expect(devMux[0]!.args.at(-1)).toBe("true");
		expect(devMux[1]!.args.at(-1)).toBe(`${REMOTE_BINARY} --version`);
		expect(devMux[2]!.args.at(-1)).toBe(pushCommandFor(REMOTE_BINARY));
		// No `-n <file>` argv pair: `-n` is an ssh flag (stdin from /dev/null,
		// no argument) — a bare path there parses as the destination. The
		// artifact's bytes ride stdin (asserted below).
		expect(devMux[2]!.args).not.toContain("-n");
		expect(devMux[2]!.args).not.toContain(env.binFile);
		expect(Buffer.concat(devMux[2]!.child.stdin.written).toString("utf8")).toBe("PREBUILT-BIN");
		expect(devMux[3]!.args.at(-1)).toBe(`${REMOTE_BINARY} --version`);
		expect(tunnelStates()[0]!.state).toBe("ready");
	});

	test("the Windows mux noise: a non-zero first probe + a surviving master (`ssh -O check` 0) reach ready — no build, no push, no `building`", async () => {
		env = makeEnv();
		// Measured (OpenSSH_10.0p2): the first probe can print
		// "mux_client_request_session: read from master failed" and exit non-zero
		// while the master it started survives. Both hosts' first probe exits
		// 255; the -O check answers 0 → the master is used, the install proceeds.
		env.muxExits = [255, 255];
		env.controlExits = [0, 0];
		const seen: string[] = [];
		await startAll((s) => seen.push(s.state));
		expect(tunnelStates().every((s) => s.state === "ready")).toBe(true);
		expect(seen).toContain("ready");
		expect(seen).not.toContain("building");
		expect(env.cargo).toHaveLength(0);
		// The -O check ran (once per host); nothing else did: no push, no re-probe.
		expect(env.checks).toHaveLength(2);
		expect(env.checks.every((c) => c.args.includes("-O"))).toBe(true);
		expect(env.mux.every((m) => m.args.at(-1) !== pushCommandFor(REMOTE_BINARY))).toBe(true);
	});

	test("a mux-unsupported ssh (non-zero exit + getsockname on any ControlMaster use) falls back to DIRECT ssh: ready, no building, no ControlPath afterwards", async () => {
		env = makeEnv();
		// Measured (Windows OpenSSH 9.5p2): every ControlMaster use exits 127
		// with "getsockname failed: Not a socket". The first probe's signature
		// flips muxDisabled: the retry and every later ssh run DIRECT.
		env.muxFails = true;
		const seen: string[] = [];
		await startAll((s) => seen.push(s.state));
		expect(tunnelStates().every((s) => s.state === "ready")).toBe(true);
		expect(seen).toContain("ready");
		expect(seen).not.toContain("building");
		// The failed first probes (one per host) carry a ControlPath; the
		// retries and the version probes (both hosts) carry none.
		const muxed = env.mux.filter((m) => m.args.some((a) => a.startsWith("ControlPath=")));
		const direct = env.mux.filter((m) => !m.args.some((a) => a.startsWith("ControlPath=")));
		expect(muxed).toHaveLength(2);
		expect(direct.length).toBeGreaterThanOrEqual(4);
		for (const m of direct) expect(m.args.join(" ")).not.toContain("ControlMaster");
		// The serve channel is direct too: no ControlPath in its argv.
		for (const args of env.serveArgs.values()) {
			expect(args.join(" ")).not.toContain("ControlPath");
			expect(args.join(" ")).not.toContain("ControlMaster");
		}
		expect(env.checks).toHaveLength(0); // controlMasterRunning never runs on the direct path
	});


	test("a rejecting `-O check` is a \"no master\", never a down host: the 255 password arm still runs", async () => {
		env = makeEnv({ withConfig: "pw" });
		env.muxExits = [255, 0];
		env.controlThrows = true;
		await startReady(env);
		// The probe ran, its rejection read as "no master", and ensureMaster went
		// on to the askpass pair — before the helper was total the rejection
		// escaped it and the install died with the timeout detail instead.
		expect(env.checks).toHaveLength(1);
		const states = tunnelStates();
		expect(states[0]!.state).toBe("ready");
		expect(states[0]!.detail).toBeUndefined();
		expect(env.mux).toHaveLength(3); // the key probe, the password probe, the version probe
		expect(env.mux[1]!.args.join(" ")).toContain("-o PreferredAuthentications=password");
	});

	test("a stale-version agent is detected loudly, never silently accepted (C1)", async () => {
		// The probe answers the OLD version line for EVERY probe: the push runs,
		// the re-probe still mismatches → the install fails loudly instead of
		// serving an agent that never got replaced.
		env = makeEnv();
		env.probeOutputs = ["pi-remote-agent 0.1.0 (protocol 1)"];
		await startReady(env);
		const states = tunnelStates();
		expect(states.every((s) => s.state === "down")).toBe(true);
		expect(states[0]!.detail).toContain("version mismatch");
		expect(states[0]!.detail).toContain(AGENT_VERSION);
	});

	test("a chunked write verifies the agent's reported bytes: a stale agent answering bytes:0 throws (C1)", async () => {
		// The stale agent ignores the `size` field and writes nothing: its
		// `{bytes: 0}` answer must be DETECTED, not resolved silently.
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		const blob = Buffer.alloc(MAX_SINGLE_FRAME_BYTES + 100);
		const p = ops.writeFile(join(env.projDir, "big.bin"), blob);
		await tick();
		const wf = writtenFrames(serve).find((f) => f.op === "write_file") as { id: number; op: "write_file" };
		reply(serve, { id: wf.id, type: "result", bytes: 0 }); // the stale agent's answer
		await expect(p).rejects.toThrow(/bytes/);
		// The happy path: the correct bytes resolve.
		const p2 = ops.writeFile(join(env.projDir, "ok.bin"), blob);
		await tick();
		const wf2 = writtenFrames(serve).filter((f) => f.op === "write_file")[1] as { id: number };
		reply(serve, { id: wf2.id, type: "result", bytes: blob.length });
		await expect(p2).resolves.toBeUndefined();
	});

	test("a failed build marks every host down with the first cargo error (the build rides the mismatch arm; a push never runs)", async () => {
		env = makeEnv({ stale: true });
		env.cargoFails = true;
		// The lazy build: the probe must mismatch for the build to run at all.
		env.probeOutputs = ["pi-remote-agent 0.1.0 (protocol 1)"];
		await startReady(env);
		const states = tunnelStates();
		expect(states.every((s) => s.state === "down")).toBe(true);
		expect(states[0]!.detail).toContain("error[E0433]");
		expect(env.control.length).toBe(0);
		expect(() => opsFor("dev")).toThrow(/tunnel unavailable for host "dev"/);
	});


	test("a Cargo.lock-only change rebuilds (the lock is a source the artifact depends on)", async () => {
		env = makeEnv();
		writeFileSync(join(env.rustDir, "Cargo.lock"), "version = 1\n");
		const fresh = new Date(Date.now() + 60_000);
		utimesSync(join(env.rustDir, "Cargo.lock"), fresh, fresh);
		// The lazy build: the probe must mismatch for the build to run at all.
		env.probeOutputs = ["pi-remote-agent 0.0.9 (protocol 1)", EXPECTED_VERSION_LINE];
		await startReady(env);
		expect(env.cargo).toHaveLength(1);
	});
	test("a protocol mismatch in the ping result is a loud down naming both versions", async () => {
		env = makeEnv();
		// Protocol 3 / "0.3.0" is the previous (stale) protocol, deliberately
		// hard-coded here — distinct from the current PROTOCOL_VERSION.
		env.pingResult = { id: 1, type: "result", protocol: 3, version: "0.3.0" };
		await startReady(env);
		const states = tunnelStates();
		expect(states.every((s) => s.state === "down")).toBe(true);
		expect(states[0]!.detail).toContain("protocol 3");
		expect(states[0]!.detail).toContain(`protocol ${PROTOCOL_VERSION}`);
	});

	test("stopAll ends every serve channel; the master is the serve children's ControlMaster=auto, never an `ssh -N` (W4)", async () => {
		env = makeEnv();
		await startReady(env);
		const serves = [...env.serve.values()].flat();
		expect(serves.length).toBe(2);
		await stopAll();
		expect(serves.every((c) => c.stdinEnded)).toBe(true);
		// W4: no orphan `ssh -N` master — every ssh rides ControlMaster=auto,
		// and the master the first ssh creates is the shared one (rev 5).
		expect(env.control.length).toBe(0);
		const cfg = remoteConfig()!;
		for (const h of Object.values(cfg.hosts)) {
			const args = env.serveArgs.get(h.target);
			expect(args, `serve children carry the master identity`).toContain("ControlMaster=auto");
			expect(args).toContain(`ControlPath=${controlPathFor(h)}`);
		}
		expect(serves.every((c) => c.kills.length === 0)).toBe(true); // no `ssh -O exit`, no kill
		await tick();
		expect(tunnelStates().every((s) => s.state === "idle")).toBe(true);
	});

	test("a second startAll on a ready tunnel ends the previous serve channel instead of stranding its agent", async () => {
		env = makeEnv();
		await startReady(env);
		const first = serveOf(env, "user@devhost");
		await startAll(() => {});
		const serves = env.serve.get("user@devhost")!;
		expect(serves).toHaveLength(2);
		const second = serves[1]!;
		expect(second).not.toBe(first);
		// The stale channel got the stopAll/restartHost EOF discipline: its
		// agent exits 0 instead of lingering until teardown.
		expect(first.stdinEnded).toBe(true);
		expect(second.stdinEnded).toBe(false);
		await tick(); // the stale channel's exit lands
		// Its exit is guarded stale: the tunnel stays ready on the new channel.
		expect(tunnelStates().find((s) => s.name === "dev")!.state).toBe("ready");
	});
});

describe("request pump", () => {
	test("exec streams data frames, carries the mapped cwd, ids ascend, done resolves the exec result", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		expect(ops.host).toBe("dev");
		const chunks: Buffer[] = [];
		const p = ops.exec({ command: "echo hi", cwd: join(env.projDir, "sub"), onData: (b) => chunks.push(b) });
		await tick();
		const frames = writtenFrames(serve);
		const execFrame = frames.find((f) => f.op === "exec") as {
			id: number;
			op: "exec";
			command: string;
			cwd: string;
		};
		expect(execFrame, "exec frame was written").toBeDefined();
		expect(execFrame.command).toBe("echo hi");
		expect(execFrame.cwd).toBe("/srv/a/sub"); // localCwd-relative into the host's remoteCwd
		const ids = frames.map((f) => f.id);
		expect(ids).toEqual([...ids].sort((a, b) => a - b)); // monotonic
		reply(serve, { id: execFrame.id, type: "data", stream: "stdout", data: encodeB64("hi\n") });
		reply(serve, {
			id: execFrame.id,
			type: "done",
			exitCode: 0,
			signal: null,
			pid: 9,
			timedOut: false,
			stdoutBytes: 3,
		});
		const r = await p;
		expect(Buffer.concat(chunks).toString("utf8")).toBe("hi\n");
		expect(r).toEqual({ exitCode: 0, signal: null, timedOut: false, aborted: false, pid: 9, stdoutBytes: 3 });
	});


	test("exec routes stderr data frames to onStderr and stdout to onData", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const p = opsFor("dev").exec({ command: "echo hi", cwd: join(env.projDir, "sub"), onData: (b) => stdout.push(b), onStderr: (b) => stderr.push(b) });
		await tick();
		const execFrame = writtenFrames(serve).find((f) => f.op === "exec") as { id: number };
		reply(serve, { id: execFrame.id, type: "data", stream: "stderr", data: encodeB64("warn\n") });
		reply(serve, { id: execFrame.id, type: "data", stream: "stdout", data: encodeB64("hi\n") });
		reply(serve, { id: execFrame.id, type: "done", exitCode: 0, signal: null, pid: 9, timedOut: false, stdoutBytes: 3 });
		const r = await p;
		expect(Buffer.concat(stdout).toString("utf8")).toBe("hi\n");
		expect(Buffer.concat(stderr).toString("utf8")).toBe("warn\n");
		expect(r.exitCode).toBe(0);
	});

	test("exec without onStderr still delivers stderr frames to onData (backwards compatible)", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const chunks: Buffer[] = [];
		const p = opsFor("dev").exec({ command: "echo hi", cwd: env.projDir, onData: (b) => chunks.push(b) });
		await tick();
		const execFrame = writtenFrames(serve).find((f) => f.op === "exec") as { id: number };
		reply(serve, { id: execFrame.id, type: "data", stream: "stderr", data: encodeB64("warn\n") });
		reply(serve, { id: execFrame.id, type: "done", exitCode: 0, signal: null, pid: 9, timedOut: false, stdoutBytes: 0 });
		await p;
		expect(Buffer.concat(chunks).toString("utf8")).toBe("warn\n");
	});

	test("localExec routes local stderr to onStderr and falls back to onData without it", async () => {
		env = makeEnv();
		await startReady(env);
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const p = opsFor("dev").exec({ command: "echo hi", cwd: env.agentDir, onData: (b) => stdout.push(b), onStderr: (b) => stderr.push(b) });
		// The fake bash child is spawned synchronously; emit stderr before its timer fires.
		env.bash.at(-1)!.stderr.emit("data", Buffer.from("local warn\n"));
		await tick();
		await p;
		expect(Buffer.concat(stdout).toString("utf8")).toBe("hi\n");
		expect(Buffer.concat(stderr).toString("utf8")).toBe("local warn\n");
	});


	test("a >786 KiB write rides data frames; the result resolves the op (C1)", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		// Past the single-frame cap: the frame's envelope carries the path, so
		// the boundary is the ENCODED line (C1) — this blob needs 13 data frames.
		const blob = Buffer.alloc(MAX_SINGLE_FRAME_BYTES + 100);
		for (let i = 0; i < blob.length; i++) blob[i] = i & 0xff;
		const p = ops.writeFile(join(env.projDir, "big.bin"), blob);
		await tick();
		const frames = writtenFrames(serve);
		const wf = frames.find((f) => f.op === "write_file") as { id: number; op: "write_file"; path: string; data?: string; size?: number };
		expect(wf.data).toBe(""); // the payload does not ride the request frame
		expect(wf.size).toBe(blob.length);
		const dataFrames = frames.filter((f) => f.type === "data") as { id: number; type: "data"; stream: string; data: string }[];
		expect(dataFrames.length).toBe(Math.ceil(blob.length / MAX_DATA_BYTES));
		expect(dataFrames.every((f) => f.stream === "file")).toBe(true);
		const joined = Buffer.concat(dataFrames.map((f) => decodeB64(f.data)));
		expect(joined.length).toBe(blob.length);
		expect(joined.equals(blob)).toBe(true);
		reply(serve, { id: wf.id, type: "result", bytes: blob.length });
		await expect(p).resolves.toBeUndefined();
	});

	test("a streamed read accumulates data frames and the size-only result (C1)", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		const blob = Buffer.alloc(MAX_DATA_BYTES * 2 + 7);
		for (let i = 0; i < blob.length; i++) blob[i] = i & 0xff;
		const p = ops.readFile(join(env.projDir, "big.bin"));
		await tick();
		const rf = writtenFrames(serve).find((f) => f.op === "read_file") as { id: number };
		reply(serve, { id: rf.id, type: "data", stream: "file", data: encodeB64(blob.subarray(0, MAX_DATA_BYTES)) });
		reply(serve, { id: rf.id, type: "data", stream: "file", data: encodeB64(blob.subarray(MAX_DATA_BYTES)) });
		reply(serve, { id: rf.id, type: "result", size: blob.length });
		expect((await p).equals(blob)).toBe(true);
	});

	test("an aborted grep sends the cancel frame for its request id (W11)", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		const ac = new AbortController();
		const p = ops.grep({ pattern: "x", path: env.projDir, ignoreCase: false, literal: false, context: 0, limit: 10, signal: ac.signal });
		await tick();
		const gf = writtenFrames(serve).find((f) => f.op === "grep") as { id: number };
		ac.abort();
		await tick();
		expect(writtenFrames(serve)).toContainEqual({ id: gf.id, type: "cancel" });
		reply(serve, { id: gf.id, type: "result", matches: [], context: [], truncated: false, limitReached: false, engine: "rg" });
		expect((await p).matches).toEqual([]);
	});
	test("an AbortSignal sends a cancel frame for that request id", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ac = new AbortController();
		const p = opsFor("dev").exec({ command: "sleep 5", cwd: env.projDir, onData: () => {}, signal: ac.signal });
		await tick();
		const execFrame = writtenFrames(serve).find((f) => f.op === "exec") as { id: number };
		ac.abort();
		await tick();
		expect(writtenFrames(serve)).toContainEqual({ id: execFrame.id, type: "cancel" });
		reply(serve, {
			id: execFrame.id,
			type: "done",
			exitCode: 143,
			signal: "SIGTERM",
			pid: 9,
			timedOut: false,
			stdoutBytes: 0,
		});
		expect((await p).exitCode).toBe(143);
	});

	test("every REMOTE_ERROR_CODES member is handled: timeout/aborted resolve the exec, the rest reject", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		for (const code of REMOTE_ERROR_CODES) {
			const p = ops.exec({ command: "x", cwd: env.projDir, onData: () => {} });
			await tick();
			const frame = writtenFrames(serve).filter((f) => f.op === "exec").at(-1)! as { id: number };
			reply(serve, { id: frame.id, type: "error", code, message: `boom ${code}`, timeoutSec: 5 });
			if ((EXEC_RESULT_CODES as readonly string[]).includes(code)) {
				const r = await p;
				expect(r.timedOut || r.aborted, `${code} resolves as a terminal result`).toBe(true);
			} else {
				try {
					await p;
					expect.unreachable(`${code} should reject`);
				} catch (err) {
					expect(err instanceof Error && err.message).toContain(`boom ${code}`);
					expect((err as { code?: unknown }).code, `${code} must ride the rejection`).toBe(code);
				}
			}
		}
	});

	test("exec error frames preserve the wire code: permission rejects with code permission", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const p = opsFor("dev").exec({ command: "head -c 10 -- 'secret.txt'", cwd: env.projDir, onData: () => {} });
		await tick();
		const frame = writtenFrames(serve).filter((f) => f.op === "exec").at(-1)! as { id: number };
		reply(serve, { id: frame.id, type: "error", code: "permission", message: "head: secret.txt: Permission denied" });
		try {
			await p;
			expect.unreachable("permission exec error should reject");
		} catch (err) {
			expect((err as { code?: unknown }).code).toBe("permission");
			expect(err instanceof Error && err.message).toContain("Permission denied");
		}
	});

	test("read_file/write_file/access/map ops ride the tunnel; out-of-root and agent-dir paths obey the gate", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");

		const rp = ops.readFile(join(env.projDir, "a.txt"));
		await tick();
		const rf = writtenFrames(serve).find((f) => f.op === "read_file") as { id: number; path: string };
		expect(rf.path).toBe("/srv/a/a.txt");
		reply(serve, { id: rf.id, type: "result", data: encodeB64("bytes"), size: 5 });
		expect((await rp).toString("utf8")).toBe("bytes");

		// Local-exception paths: no frame, node:fs bytes.
		const localFile = join(env.agentDir, "local.txt");
		writeFileSync(localFile, "local bytes");
		expect((await ops.readFile(localFile)).toString("utf8")).toBe("local bytes");
		await ops.writeFile(localFile, "rewritten");
		expect(readFileSync(localFile, "utf8")).toBe("rewritten");
		expect(writtenFrames(serve).some((f) => f.op === "read_file" && (f as { path: string }).path.includes("local.txt"))).toBe(false);

		// Out-of-root: the loud mapPath error, nothing written.
		await expect(ops.readFile("/etc/hosts")).rejects.toThrow(/outside the roots/);

		// mkdir remote: frame + result.
		const mp = ops.mkdir(join(env.projDir, "d"));
		await tick();
		const mf = writtenFrames(serve).find((f) => f.op === "mkdir") as { id: number; path: string };
		expect(mf.path).toBe("/srv/a/d");
		reply(serve, { id: mf.id, type: "result" });
		await expect(mp).resolves.toBeUndefined();
	});

	test("the find frame carries the mapped remote path, not the caller's raw path", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");

		// Relative: resolves against localCwd, maps under the host's remoteCwd.
		const rel = ops.find({ pattern: "*.ts", path: "known-tree", limit: 10 });
		await tick();
		const relFrame = writtenFrames(serve).filter((f) => f.op === "find").at(-1)! as { id: number; path: string };
		expect(relFrame.path).toBe("/srv/a/known-tree");
		reply(serve, { id: relFrame.id, type: "result", paths: ["/srv/a/known-tree/a/x.ts"], truncated: false, engine: "rg" });
		expect(await rel).toEqual({ paths: ["/srv/a/known-tree/a/x.ts"], truncated: false, engine: "rg" });

		// Absolute under localCwd: the same mapped path — the raw local path
		// never rides the frame (the e2e find contract: results come back
		// under the remote cwd).
		const abs = ops.find({ pattern: "*.ts", path: join(env.projDir, "known-tree"), limit: 10 });
		await tick();
		const absFrame = writtenFrames(serve).filter((f) => f.op === "find").at(-1)! as { id: number; path: string };
		expect(absFrame.path).toBe("/srv/a/known-tree");
		expect(JSON.stringify(absFrame)).not.toContain(env.projDir);
		reply(serve, { id: absFrame.id, type: "result", paths: [], truncated: false, engine: "find" });
		expect(await abs).toEqual({ paths: [], truncated: false, engine: "find" });
	});
});

describe("classified readdir", () => {
	test("a classified remote path sends exactly one readdir frame unchanged and returns metadata", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		expect(writtenFrames(serve).some((f) => f.op === "readdir")).toBe(false);
		const p = ops.readdir({ kind: "remote", path: "/srv/a/.pi" });
		await tick();
		const frames = writtenFrames(serve).filter((f) => f.op === "readdir") as { id: number; op: "readdir"; path: string }[];
		expect(frames).toHaveLength(1);
		expect(frames[0]!.path).toBe("/srv/a/.pi");
		reply(serve, { id: frames[0]!.id, type: "result", entries: [{ name: "dir", isDir: true }, { name: "file", isDir: false }] });
		await expect(p).resolves.toEqual([{ name: "dir", isDir: true }, { name: "file", isDir: false }]);
	});

	test("a classified local exception lists locally, following symlinks, with no wire frame", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		const fixture = join(env.agentDir, "ls-fixture");
		mkdirSync(join(fixture, "realDir"), { recursive: true });
		writeFileSync(join(fixture, "file.txt"), "x");
		symlinkSync(join(fixture, "realDir"), join(fixture, "linkDir"), "dir");
		const before = writtenFrames(serve).length;
		const entries = await ops.readdir({ kind: "local", path: fixture });
		expect(writtenFrames(serve).length).toBe(before);
		expect([...entries].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
			{ name: "file.txt", isDir: false },
			{ name: "linkDir", isDir: true },
			{ name: "realDir", isDir: true },
		]);
	});

	test("a classified local readdir propagates a missing directory", async () => {
		env = makeEnv();
		await startReady(env);
		await expect(opsFor("dev").readdir({ kind: "local", path: join(env.agentDir, "missing-ls-dir") })).rejects.toThrow();
	});

	test("malformed remote readdir results reject with unexpected readdir result, never []", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		const malformed: Array<Record<string, unknown>> = [
			{},
			{ entries: "nope" },
			{ entries: [{ name: 1, isDir: true }] },
			{ entries: [{ name: "x" }] },
			{ entries: [{ name: "x", isDir: "yes" }] },
			{ entries: [null] },
			{ entries: [{ name: "x", isDir: true }, { bad: true }] },
		];
		for (const bad of malformed) {
			const p = ops.readdir({ kind: "remote", path: "/srv/a" });
			await tick();
			const frame = writtenFrames(serve).filter((f) => f.op === "readdir").at(-1)! as { id: number };
			reply(serve, { id: frame.id, type: "result", ...bad } as Frame);
			await expect(p).rejects.toThrow("unexpected readdir result");
		}
	});

	test("a clean bad_request readdir error rejects without downing the tunnel; cwd() then succeeds", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		const p = ops.readdir({ kind: "remote", path: "/srv/a" });
		await tick();
		const frame = writtenFrames(serve).filter((f) => f.op === "readdir").at(-1)! as { id: number };
		reply(serve, { id: frame.id, type: "error", code: "bad_request", message: "readdir response exceeds the 1048576-byte frame cap" } as Frame);
		const err = await p.catch((e: Error) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toContain("readdir response exceeds");
		expect((err as { code?: unknown }).code).toBe("bad_request");
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("ready");
		expect(await ops.cwd()).toBe("/srv/a");
		// A fresh ping succeeds after the clean cap error (not inferred
		// from state/cwd): exactly one additional ping frame resolves.
		const pingBefore = writtenFrames(serve).filter((f) => f.op === "ping").length;
		await expect(ops.ping()).resolves.toBeUndefined();
		expect(writtenFrames(serve).filter((f) => f.op === "ping")).toHaveLength(pingBefore + 1);

		const again = ops.readdir({ kind: "remote", path: "/srv/a" });

		await tick();
		const frame2 = writtenFrames(serve).filter((f) => f.op === "readdir").at(-1)! as { id: number };
		reply(serve, { id: frame2.id, type: "result", entries: [] });
		await expect(again).resolves.toEqual([]);
	});

	test("malformed classified readdir paths fail closed before I/O", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const ops = opsFor("dev");
		const fixture = join(env.agentDir, "ls-fixture-malformed");
		mkdirSync(fixture, { recursive: true });
		writeFileSync(join(fixture, "must-not-be-read.txt"), "x");
		const framesBefore = writtenFrames(serve).length;
		const malformed: unknown[] = [
			undefined,
			null,
			{ kind: "bogus", path: fixture },
			{ kind: "local" },
			{ kind: "remote", path: 123 },
			{ kind: "local", path: "relative/dir" },
			{ kind: "remote", path: "srv/a" },
			{ kind: "remote", path: "/srv/a\r\n" },
			{ kind: "remote", path: "/srv/a\n" },
		];
		for (const input of malformed) {
			await expect(ops.readdir(input as never)).rejects.toThrow("unexpected readdir path");
		}
		// No malformed input emitted a wire frame (and the bogus kind did
		// not fall through to a local read of the fixture).
		expect(writtenFrames(serve)).toHaveLength(framesBefore);
	});
});

describe("failure isolation and the policy gate", () => {
	test("a serve child exit rejects only that host, with the exact grammar; the other host keeps working", async () => {
		env = makeEnv();
		await startReady(env);
		const devServe = serveOf(env, "user@devhost");
		const prodServe = serveOf(env, "user@prodhost");
		const devP = opsFor("dev").exec({ command: "x", cwd: env.projDir, onData: () => {} });
		const prodP = opsFor("prod").exec({ command: "y", cwd: env.projDir, onData: () => {} });
		await tick();
		const prodFrame = writtenFrames(prodServe).find((f) => f.op === "exec") as { id: number };
		devServe.emit("exit", 255, null);
		await expect(devP).rejects.toThrow(/^tunnel unavailable for host "dev": /);
		reply(prodServe, {
			id: prodFrame.id,
			type: "done",
			exitCode: 0,
			signal: null,
			pid: 1,
			timedOut: false,
			stdoutBytes: 0,
		});
		expect((await prodP).exitCode).toBe(0); // prod untouched
		await tick();
		expect(tunnelStates().find((s) => s.name === "dev")!.state).toBe("down");
		expect(tunnelStates().find((s) => s.name === "prod")!.state).toBe("ready");
	});

	test("refusal beats everything: opsFor throws the refusal even on a ready host; clearing restores", async () => {
		env = makeEnv();
		await startReady(env);
		expect(isRemoteActive()).toBe(true);
		setRefusal('tool "write" is owned by /npm/pi-better-edit/dist/index.js');
		expect(isRemoteActive()).toBe(false);
		expect(() => opsFor("dev")).toThrow(/remote mode refused.*write/m);
		expect(() => opsFor("dev")).toThrow(/pi-better-edit/);
		setRefusal(undefined);
		expect(isRemoteActive()).toBe(true);
		// The refusal string is cleared; the state stays refused until the
		// documented recovery, restartHost (Task 9's clear path).
		expect(() => opsFor("dev")).toThrow(/tunnel unavailable/); // the state is refused until restart
		await restartHost("dev");
		expect(() => opsFor("dev")).not.toThrow();
	});

	test("opsFor names an unstarted host as unavailable — no local fallback for a local-exception path either", async () => {
		env = makeEnv();
		expect(() => opsFor("dev")).toThrow(/^tunnel unavailable for host "dev"/);
		// Checks come first: opsFor throws before any path is mapped, so the
		// agent-dir path (a local read once ready) is unreachable while down.
		expect(() => opsFor("dev").readFile(join(env.agentDir, "x"))).toThrow(/^tunnel unavailable for host "dev"/);
	});

	test("an unknown host name names the configured names", () => {
		env = makeEnv();
		expect(() => opsFor("staging")).toThrow(/unknown host "staging".*dev, prod/s);
	});

	test("restartHost ends the old channel and brings a new one up", async () => {
		env = makeEnv();
		await startReady(env);
		const old = serveOf(env, "user@devhost");
		await restartHost("dev");
		expect(old.stdinEnded).toBe(true);
		expect(env.serve.get("user@devhost")).toHaveLength(2);
		const fresh = serveOf(env, "user@devhost");
		expect(fresh).not.toBe(old);
		expect(tunnelStates().find((s) => s.name === "dev")!.state).toBe("ready");
	});

	test("backoffDelayMs: 1 s doubling, capped at 30 s", () => {
		expect(backoffDelayMs(0)).toBe(1000);
		expect(backoffDelayMs(1)).toBe(2000);
		expect(backoffDelayMs(2)).toBe(4000);
		expect(backoffDelayMs(4)).toBe(16000);
		expect(backoffDelayMs(5)).toBe(30000);
		expect(backoffDelayMs(50)).toBe(30000);
	});
});

describe("self-check", () => {
	test("OWNED_NAMES covers the routed eight; selfCheck passes only when every winner carries SENTINEL", () => {
		env = makeEnv();
		expect(OWNED_NAMES).toEqual(["bash", "write", "grep", "find", "ls", "read", "edit", "undo_last_edit"]);
		const tools: ToolInfoLike[] = OWNED_NAMES.map((n) => ({
			name: n,
			description: `x ${SENTINEL}`,
			sourceInfo: { path: "/ext/pi-remote/index.ts" },
		}));
		expect(selfCheck(tools).ok).toBe(true);
		const lost = selfCheck(tools.map((t) => (t.name === "read" ? { ...t, description: "npm read" } : t)));
		expect(lost.ok).toBe(false);
		expect(lost.missing).toEqual([{ name: "read", winner: "/ext/pi-remote/index.ts" }]);
	});

	test("selfCheck narrows to the given names; the default stays the whole family", () => {
		env = makeEnv();
		const tools: ToolInfoLike[] = [
			{ name: "bash", description: `x ${SENTINEL}`, sourceInfo: { path: "/ext/pi-remote/index.ts" } },
			{ name: "ls", description: "the local ls", sourceInfo: { path: "/pkg/local-ls/dist/index.js" } },
			{ name: "read", description: "npm read", sourceInfo: { path: "/pkg/pi-better-edit/dist/index.js" } },
		];
		// A subset checks only the given names: foreign winners outside it do not refuse.
		expect(selfCheck(tools, ["bash"]).ok).toBe(true);
		expect(selfCheck(tools, ["ls"])).toEqual({
			ok: false,
			missing: [{ name: "ls", winner: "/pkg/local-ls/dist/index.js" }],
		});
		// The default covers the whole family, but only present foreign winners
		// are reported: absent names produce no entries at all.
		const all = selfCheck(tools);
		expect(all.ok).toBe(false);
		expect(all.missing).toEqual([
			{ name: "ls", winner: "/pkg/local-ls/dist/index.js" },
			{ name: "read", winner: "/pkg/pi-better-edit/dist/index.js" },
		]);
	});
});

describe("log", () => {
	test("appendLog writes timestamped lines to the injected log file", () => {
		env = makeEnv();
		appendLog("host dev → ready");
		appendLog("host prod → down: ssh failed");
		const lines = readFileSync(join(env.root, "pi-remote.log"), "utf8")
			.split("\n")
			.filter((l) => l !== "");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z host dev → ready$/);
		expect(lines[1]).toContain("host prod → down: ssh failed");
	});
});

describe("cross-session states file", () => {
	test("startAll publishes this process's whole registry under its own pid", async () => {
		env = makeEnv();
		await startReady(env);
		const files = readdirSync(env.statesDir);
		expect(files).toEqual([`${process.pid}.json`]);
		const parsed = JSON.parse(readFileSync(join(env.statesDir, files[0]!), "utf8")) as StatesFile;
		expect(parsed.pid).toBe(process.pid);
		expect(parsed.states).toEqual(tunnelStates());
	});

	test("every transition republishes: stopAll writes every host idle", async () => {
		env = makeEnv();
		await startReady(env);
		const file = join(env.statesDir, `${process.pid}.json`);
		const before = readFileSync(file, "utf8");
		expect((JSON.parse(before) as StatesFile).states.map((s) => s.state)).toEqual(["ready", "ready"]);
		await stopAll();
		const after = readFileSync(file, "utf8");
		expect(after).not.toBe(before);
		expect((JSON.parse(after) as StatesFile).states.map((s) => s.state)).toEqual(["idle", "idle"]);
	});

	test("the state listener fires after the publish: it reads the snapshot this transition wrote", async () => {
		env = makeEnv();
		const seen: string[] = [];
		// The listener runs synchronously inside `notify`, so a read inside it is
		// the ordering pin: `publishStates` first means the file it reads is the
		// one this transition just wrote. The previous order (listener first) left
		// the last read one transition behind, and the board's repaint always lagged.
		await startAll(() => {
			seen.push(readFileSync(join(env!.statesDir, `${process.pid}.json`), "utf8"));
		});
		expect(seen.length).toBeGreaterThan(0);
		const last = JSON.parse(seen[seen.length - 1]!) as StatesFile;
		expect(last.states.map((s) => s.state)).toEqual(["ready", "ready"]);
	});

	test("no remoteAgent configuration publishes nothing", async () => {
		env = makeEnv({ withConfig: "none" });
		await startAll(() => {});
		expect(readdirSync(env.statesDir)).toEqual([]);
	});
});

describe("the cwd client (Task 5)", () => {
	// Naming ruling (plan decision 4, host part): a list target "u@d" is the HOST
	// "d" — the registry, the mirror and opsFor are keyed by NAME, so every
	// assertion below keys on "d"; the ssh destination ("u@d") keys the fake's
	// serve map, which is why serveOf still takes it.

	// NTFS reports 0o666 and does not enforce chmod: the mode bits are pinned
	// only where the platform enforces them (POSIX).
	const MODES_ENFORCED = process.platform !== "win32";
	test("connect adopts the agent's cwd: the get frame, the answer stored", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		const serve = serveOf(env, "u@d");
		const cwdFrame = writtenFrames(serve).find((f) => "op" in f && f.op === "cwd") as { id: number; op?: string; set?: string };
		expect(cwdFrame, "the get frame was written").toBeDefined();
		expect(cwdFrame.set).toBeUndefined();
		// The fake auto-answers the cwd op (like the ping): the get answered
		// /srv/a, and the adopt stored it — no manual reply needed.
		expect(remoteCwdOf("d")).toBe("/srv/a");
	});

	test("the reconnect replays the cwd: a set frame with the pre-drop value", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		const first = serveOf(env, "u@d");
		const getFrame = writtenFrames(first).find((f) => "op" in f && f.op === "cwd") as { id: number; op?: string; set?: string };
		expect(getFrame, "the first connect adopted").toBeDefined();
		expect(remoteCwdOf("d")).toBe("/srv/a");
		await restartHost("d");
		const second = serveOf(env, "u@d");
		const setFrames = writtenFrames(second).filter((f) => "op" in f && f.op === "cwd") as { id: number; op?: string; set?: string }[];
		expect(setFrames.some((f) => f.set === "/srv/a")).toBe(true);
		expect(remoteCwdOf("d")).toBe("/srv/a");
	});

	test("opsFor throws naming the host when the cwd is not established", async () => {
		env = makeEnv({ withConfig: "list" });
		// "no-cwd": the agent answers the cwd op with a result that carries no cwd
		// — the mirror stays empty, the tunnel is ready, and the gate is the only
		// path through. (A conforming agent always answers one; this pins the
		// client's defence, the same family as C1's stale-agent answers.)
		env.cwdAnswer = "no-cwd";
		await startReady(env);
		const ops = opsFor("d");
		const err = await ops.exec({ command: "echo hi", cwd: ".", onData: () => {} }).catch((e: Error) => e);
		expect(err).toBeInstanceOf(Error);
		const message = (err as Error).message;
		expect(message).toContain('host "d"');
		expect(message).toContain("not established");
	});

	test("the auth sequence: BatchMode 255 → a password spawn with the askpass pair, no password in any argv", async () => {
		env = makeEnv({ withConfig: "pw" });
		env.muxExits = [255, 0];
		await startReady(env);
		// The install order the pins encode: the master check (key, 255) → the
		// password retry (0) → the version probe over the now-up master.
		expect(env.mux).toHaveLength(3);
		expect(env.mux[0]!.args.at(-1)).toBe("true");
		expect(env.mux[0]!.args.join(" ")).toContain("-o BatchMode=yes");
		expect(env.mux[1]!.args.at(-1)).toBe("true");
		expect(env.mux[1]!.args.join(" ")).toContain("-o PubkeyAuthentication=no");
		expect(env.mux[1]!.args.join(" ")).toContain("-o PreferredAuthentications=password");
		expect(env.mux[2]!.args.at(-1)).toBe(`${REMOTE_BINARY} --version`);
		expect(env.mux.some((m) => m.args.join(" ").includes("p@ss"))).toBe(false);
		expect(env.mux[1]!.options?.env?.SSH_ASKPASS).toContain("askpass-pw.sh");
		expect(env.mux[1]!.options?.env?.SSH_ASKPASS_REQUIRE).toBe("force");
		// The pair lives in the PER-PID subdirectory (W10): the states sweep
		// reclaims a dead pid's whole family by the same liveness rule as its file.
		const script = join(env.statesDir, String(process.pid), "askpass-pw.sh");
		const pass = join(env.statesDir, String(process.pid), ".pass-pw");
		expect(existsSync(script)).toBe(true);
		expect(existsSync(pass)).toBe(true);
		expect(readFileSync(script, "utf8")).toContain("cat");
		expect(readFileSync(pass, "utf8")).toContain("p@ss");
		if (MODES_ENFORCED) {
			// NTFS reports 0o666 and does not enforce chmod: the mode bits are
			// pinned only where the platform enforces them (POSIX).
			expect(statSync(script).mode & 0o777).toBe(0o700);
			expect(statSync(pass).mode & 0o777).toBe(0o600);
		}
		await stopAll();
		expect(existsSync(script)).toBe(false);
		expect(existsSync(pass)).toBe(false);
	});

	test("the askpass writer owns its directory: a missing states dir does not down the password host", async () => {
		env = makeEnv({ withConfig: "pw" });
		env.muxExits = [255, 0];
		// The e2e's first suite caught this: installs run in parallel and the
		// first publishStates to create the states dir can lose the race with
		// ensureMaster's askpass write — ENOENT downed the password host.
		rmSync(env.statesDir, { recursive: true, force: true });
		await startReady(env);
		expect(tunnelStates()[0]!.state).toBe("ready");
		expect(existsSync(join(env.statesDir, String(process.pid), "askpass-pw.sh"))).toBe(true);
	});

	test("a descendant seeds its cwd from PI_REMOTE_CWD: the connect replays it", async () => {
		const saved = process.env.PI_REMOTE_CWD;
		process.env.PI_REMOTE_CWD = JSON.stringify({ d: "/srv/inherited" });
		try {
			env = makeEnv({ withConfig: "list" });
			await startReady(env);
			const serve = serveOf(env, "u@d");
			const cwdFrames = writtenFrames(serve).filter((f) => "op" in f && f.op === "cwd") as { id: number; op?: string; set?: string }[];
			// The seed makes the connect REPLAY (a set) instead of adopting: the
			// child's fresh agent is moved to the parent's cwd, one round trip.
			expect(cwdFrames.some((f) => f.set === "/srv/inherited")).toBe(true);
			expect(remoteCwdOf("d")).toBe("/srv/inherited");
		} finally {
			if (saved === undefined) delete process.env.PI_REMOTE_CWD;
			else process.env.PI_REMOTE_CWD = saved;
		}
	});

	test("a refused cwd replay does not down the tunnel: adopt the real cwd, carry the refusal (W3)", async () => {
		const saved = process.env.PI_REMOTE_CWD;
		// The seed names a directory the host does not have: the replay's set is
		// refused (an error frame). W3: that must NOT down-host the tunnel —
		// opFrame rejects → openServeChannel throws → failTunnel marks the host
		// down → every reconnect replays the same refusal, forever, while
		// mapPath's cd remedy stays unreachable (opsFor throws for a down tunnel).
		process.env.PI_REMOTE_CWD = JSON.stringify({ d: "/srv/gone" });
		try {
			env = makeEnv({ withConfig: "list" });
			env.cwdAnswer = "refuse-set";
			await startReady(env);
			// READY, not down: the mirror adopted the agent's real cwd (the fake's
			// get answer) and the refusal rides the state's detail.
			expect(tunnelStates()[0]!.state).toBe("ready");
			expect(remoteCwdOf("d")).toBe("/srv/a");
			const detail = tunnelStates()[0]!.detail;
			expect(detail).toContain("cwd replay refused");
			expect(detail).toContain("/srv/gone");
			// And opsFor works again: the remedy path is reachable.
			expect(() => opsFor("d")).not.toThrow();
		} finally {
			if (saved === undefined) delete process.env.PI_REMOTE_CWD;
			else process.env.PI_REMOTE_CWD = saved;
		}
	});

	test("the ping's home is cached: remoteHomeOf names the AGENT's home, not the local cwd", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		// The ping's answer is the ONLY writer of `t.home`, and the funnel's `~`
		// fallback is its only reader: `cd ~` in a bash call resolves against THIS,
		// never against the local project dir (index.ts's `?? config.localCwd` is a
		// last resort for an unconnected tunnel, not the answer for a connected one).
		expect(remoteHomeOf("d")).toBe("/home/u");
		expect(remoteHomeOf("d")).not.toBe(env.projDir);
	});

	test("the serve child dying mid-replay marks the host DOWN, not ready (the W3 catch)", async () => {
		env = makeEnv({ withConfig: "list" });
		// "silence": the agent never answers the cwd op, so the request stays in
		// flight while the child dies. failTunnel rejects it with a code-LESS error
		// (transport death, not an error frame), the replay's catch must rethrow it,
		// and the state stays down with the reconnect scheduled. Swallowing it here
		// would report a dead host ready until the backoff lands.
		env.cwdAnswer = "silence";
		const installing = startAll(() => {});
		const serveDeadline = Date.now() + 1_000;
		while (!env.serve.get("u@d")?.length && Date.now() < serveDeadline) await tick();
		const serve = serveOf(env, "u@d");
		serve.emit("exit", 255, null);
		await installing;
		const state = tunnelStates()[0]!;
		expect(state.state).toBe("down");
		expect(state.detail).toContain("agent channel closed");
		expect(state.detail).not.toContain("tunnel unavailable");
		expect(remoteCwdOf("d") ?? "").toBe(""); // the mirror was never established
	});

	test("a cwd op that lands clears the stale replay-refusal detail (W4) and publishes it (W5)", async () => {
		const saved = process.env.PI_REMOTE_CWD;
		process.env.PI_REMOTE_CWD = JSON.stringify({ d: "/srv/gone" });
		try {
			env = makeEnv({ withConfig: "list" });
			env.cwdAnswer = "refuse-set";
			await startReady(env);
			expect(tunnelStates()[0]!.detail).toContain("cwd replay refused");
			const statesFile = join(env.statesDir, `${process.pid}.json`);
			const published = (): StatesFile => JSON.parse(readFileSync(statesFile, "utf8")) as StatesFile;
			expect(published().states[0]!.detail).toContain("cwd replay refused");
			// The remedy the refusal's own advice points at: run a command, its cd
			// moves the agent. Once a cwd op re-establishes the mirror the detail
			// describes a cwd that no longer exists — the status line, the board and
			// the prompt section must stop saying "cwd replay refused (/srv/gone)".
			env.cwdAnswer = "auto";
			await opsFor("d").setCwd("/srv/moved");
			expect(remoteCwdOf("d")).toBe("/srv/moved");
			expect(tunnelStates()[0]!.detail).toBeUndefined();
			// W5: the mirror is live for the FILE's reader (the board in another
			// process), not only at a state transition — the set published it.
			expect(published().states[0]!.cwd).toBe("/srv/moved");
			expect(published().states[0]!.detail).toBeUndefined();
			// A get that lands refreshes the file the same way (the fake's get
			// answers /srv/a — a stateless answer, this harness's contract).
			expect(await opsFor("d").cwd()).toBe("/srv/a");
			expect(published().states[0]!.cwd).toBe("/srv/a");
		} finally {
			if (saved === undefined) delete process.env.PI_REMOTE_CWD;
			else process.env.PI_REMOTE_CWD = saved;
		}
	});

	test("the display states carry the live cwd: tunnelStates().cwd tracks the mirror (W6)", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		// The list shape seeds nothing: current.cwd starts undefined, and the
		// display states merge the LIVE mirror (t.cwd) — the status line, the
		// states file and W6's effectiveCwd all read this snapshot. Without the
		// merge the board row reads as the LOCAL cwd even after a cd moved the
		// agent (measured before the merge: current.cwd stayed undefined while
		// remoteCwdOf moved). The adopted cwd is the mirror's, not the seed's.
		expect(tunnelStates()[0]!.cwd).toBe("/srv/a");
		await opsFor("d").setCwd("/srv/moved");
		expect(remoteCwdOf("d")).toBe("/srv/moved");
		expect(tunnelStates()[0]!.cwd).toBe("/srv/moved");
	});
});

// ── Remote-restart regression coverage (planner step 1, test-first) ──────────
// These pin the outage / classification / cancellation / stale-ControlPath /
// cwd-replay behaviours whose production fix lands in a later step. Several
// already pass (they pin existing non-reconnect behaviour); the retry,
// startAll-cancellation, stale-path and failed-reconnect-replay cases are
// expected RED until the fix.
const CONNECTION_REFUSED = "ssh: connect to host d port 22: Connection refused\n";
const ensureMasterProbes = (e: Env): number => e.mux.filter((m) => m.args.at(-1) === "true").length;

describe("remote-restart regression: endpoint outage retries install", () => {
	test("an SSH endpoint outage retries install until ready: two connection-refused probes, then success, no restartHost", async () => {
		env = makeEnv({ withConfig: "list" });
		// First two ensureMaster probes: exit 255 + connection refused (stderr
		// emitted before the exit, via the queued-stderr harness). The -O check
		// likewise reports no master. A later probe succeeds.
		env.muxExits = [255, 255, 0, 0];
		env.muxStderrs = [CONNECTION_REFUSED, CONNECTION_REFUSED];
		env.controlExits = [1, 1];
		env.controlStderrs = [CONNECTION_REFUSED, CONNECTION_REFUSED];
		await startAll(() => {});
		// The initial install failed; the retry must come from the real backoff
		// timer (1 s, then 2 s), not from a manual restartHost call.
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(await waitForState("d", "ready", 4_500)).toBe(true);
		expect(tunnelStates()[0]!.state).toBe("ready");
		expect(ensureMasterProbes(env)).toBeGreaterThanOrEqual(3);
		expect(env.checks.length).toBeGreaterThanOrEqual(2);
		expect(env.serve.get("u@d")?.length).toBe(1);
	});
});

describe("remote-restart regression: non-transient failures do not schedule reconnect", () => {
	test("an authentication failure does not schedule reconnect", async () => {
		env = makeEnv({ withConfig: "pw" });
		// Key probe and password probe both fail on authentication.
		env.muxExits = [255, 255];
		env.muxStderrs = ["Permission denied (publickey,password).\n", "Permission denied (publickey,password).\n"];
		await startAll(() => {});
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(tunnelStates()[0]!.detail).toContain("Permission denied");
		const muxCount = env.mux.length;
		await sleep(1_200); // past the first backoff: a scheduled reconnect would have re-probed
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(env.mux.length).toBe(muxCount);
		expect(env.serve.size).toBe(0);
	});

	test("a host-key failure does not schedule reconnect", async () => {
		env = makeEnv({ withConfig: "list" });
		env.muxExits = [255];
		env.muxStderrs = ["Host key verification failed.\n"];
		await startAll(() => {});
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(tunnelStates()[0]!.detail).toContain("Host key verification failed");
		const muxCount = env.mux.length;
		await sleep(1_200);
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(env.mux.length).toBe(muxCount);
		expect(env.serve.size).toBe(0);
	});

	test("a protocol mismatch does not schedule reconnect", async () => {
		env = makeEnv({ withConfig: "list" });
		env.pingResult = { id: 1, type: "result", protocol: 2, version: "9.9.9" };
		await startAll(() => {});
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(env.serve.get("u@d")?.[0]?.stdinEnded).toBe(true);
		const muxCount = env.mux.length;
		const serveCount = env.serve.get("u@d")?.length ?? 0;
		await sleep(1_200);
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(env.mux.length).toBe(muxCount);
		expect(env.serve.get("u@d")?.length ?? 0).toBe(serveCount);
	});

	test("a coded agent error does not schedule reconnect: the tunnel stays ready", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		const serve = serveOf(env, "u@d");
		const p = opsFor("d").exec({ command: "x", cwd: env.projDir, onData: () => {} });
		await tick();
		const frame = writtenFrames(serve).filter((f) => f.op === "exec").at(-1)! as { id: number };
		reply(serve, { id: frame.id, type: "error", code: "permission", message: "head: secret.txt: Permission denied" });
		await expect(p).rejects.toThrow(/Permission denied/);
		expect(tunnelStates()[0]!.state).toBe("ready");
		await sleep(1_200);
		expect(tunnelStates()[0]!.state).toBe("ready");
		expect(env.serve.get("u@d")?.length).toBe(1);
	});

	test("a remote done exit code 255 remains a command result, not a tunnel failure", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		const serve = serveOf(env, "u@d");
		const p = opsFor("d").exec({ command: "false", cwd: env.projDir, onData: () => {} });
		await tick();
		const frame = writtenFrames(serve).filter((f) => f.op === "exec").at(-1)! as { id: number };
		reply(serve, { id: frame.id, type: "done", exitCode: 255, signal: null, pid: 9, timedOut: false, stdoutBytes: 0 });
		expect((await p).exitCode).toBe(255);
		expect(tunnelStates()[0]!.state).toBe("ready");
		await sleep(1_200);
		expect(tunnelStates()[0]!.state).toBe("ready");
		expect(env.serve.get("u@d")?.length).toBe(1);
	});
});

describe("remote-restart regression: pending reconnect cancellation", () => {
	test("stopAll cancels a pending reconnect: no stale timer starts an install", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		const serve = serveOf(env, "u@d");
		serve.emit("exit", 255, null);
		await tick();
		expect(tunnelStates()[0]!.state).toBe("down"); // reconnect scheduled (1 s backoff)
		const muxCount = env.mux.length;
		await stopAll();
		expect(tunnelStates()[0]!.state).toBe("idle");
		await sleep(1_200); // past the cancelled timer
		expect(env.mux.length).toBe(muxCount);
		expect(env.serve.get("u@d")?.length).toBe(1);
		expect(tunnelStates()[0]!.state).toBe("idle");
	});

	test("a manual startAll cancels a pending reconnect: no stale timer starts an unexpected install", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		const first = serveOf(env, "u@d");
		first.emit("exit", 255, null);
		await tick();
		expect(tunnelStates()[0]!.state).toBe("down"); // reconnect scheduled (1 s backoff)
		await startAll(() => {}); // the manual install must supersede the pending timer
		expect(tunnelStates()[0]!.state).toBe("ready");
		const muxCount = env.mux.length;
		const serveCount = env.serve.get("u@d")?.length;
		await sleep(1_200); // past the superseded timer
		expect(env.mux.length).toBe(muxCount);
		expect(env.serve.get("u@d")?.length).toBe(serveCount);
		expect(tunnelStates()[0]!.state).toBe("ready");
	});
});

describe("remote-restart regression: stale ControlPath", () => {
	const useControlPath = (config: "pw" | "list") => {
		env = makeEnv({ withConfig: config });
		const dir = mkdtempSync(join(tmpdir(), "pi-remote-ctrl-"));
		const controlPath = join(dir, "master.sock");
		setTunnelDepsForTesting({ controlPathFor: () => controlPath });
		return { dir, controlPath };
	};

	test.skipIf(process.platform === "win32")("a failed master check removes a stale ControlPath before the password retry", async () => {
		const { dir, controlPath } = useControlPath("pw");
		try {
			writeFileSync(controlPath, "stale");
			env.muxExits = [255, 0];
			env.muxStderrs = [CONNECTION_REFUSED];
			env.controlExits = [1, 1];
			env.controlStderrs = [CONNECTION_REFUSED, CONNECTION_REFUSED];
			await startAll(() => {});
			expect(tunnelStates()[0]!.state).toBe("ready");
			expect(existsSync(controlPath)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform === "win32")("a successful master check leaves the ControlPath and shared master untouched", async () => {
		const { dir, controlPath } = useControlPath("list");
		try {
			writeFileSync(controlPath, "live-master");
			env.muxExits = [255];
			env.controlExits = [0];
			await startAll(() => {});
			expect(tunnelStates()[0]!.state).toBe("ready");
			expect(env.checks).toHaveLength(1);
			expect(existsSync(controlPath)).toBe(true);
			expect(readFileSync(controlPath, "utf8")).toBe("live-master");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform === "win32")("an unknown master recheck leaves the ControlPath untouched", async () => {
		const { dir, controlPath } = useControlPath("pw");
		try {
			writeFileSync(controlPath, "live-master");
			env.muxExits = [255, 0];
			env.muxStderrs = [CONNECTION_REFUSED];
			env.controlExits = [1, 1];
			env.controlStderrs = [CONNECTION_REFUSED, "master check unknown"];
			await startAll(() => {});
			expect(tunnelStates()[0]!.state).toBe("ready");
			expect(env.checks).toHaveLength(2);
			expect(readFileSync(controlPath, "utf8")).toBe("live-master");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("remote-restart regression: failed reconnect still replays the saved cwd", () => {
	test("a failed reconnect replays the pre-drop cwd and reaches ready only after replay", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		// Move the mirror away from the adopted cwd, then drop the channel.
		await opsFor("d").setCwd("/srv/moved");
		expect(remoteCwdOf("d")).toBe("/srv/moved");
		const first = serveOf(env, "u@d");
		// First reconnect probe: connection refused. Second attempt succeeds.
		env.muxExits = [255, 0, 0];
		env.muxStderrs = [CONNECTION_REFUSED];
		env.controlExits = [1];
		env.controlStderrs = [CONNECTION_REFUSED];
		first.emit("exit", 255, null);
		await tick();
		expect(tunnelStates()[0]!.state).toBe("down");
		// Past the first backoff (1 s): the failed attempt must not have
		// brought a channel up, and must have scheduled a second attempt.
		await sleep(1_200);
		expect(tunnelStates()[0]!.state).toBe("down");
		expect(env.serve.get("u@d")?.length).toBe(1);
		expect(await waitForState("d", "ready", 3_000)).toBe(true);
		expect(remoteCwdOf("d")).toBe("/srv/moved");
		const second = serveOf(env, "u@d");
		expect(second).not.toBe(first);
		const cwdFrames = writtenFrames(second).filter((f) => "op" in f && f.op === "cwd") as { set?: string }[];
		expect(cwdFrames.some((f) => f.set === "/srv/moved")).toBe(true);
	});
});


describe("remote-restart reviewer regressions", () => {
	const retryDiagnostic = async (diagnostic: string) => {
		env = makeEnv({ withConfig: "list" });
		env.muxExits = [255, 0, 0];
		env.muxStderrs = [diagnostic];
		env.controlExits = [1];
		env.controlStderrs = [diagnostic];
		await startAll(() => {});
		expect(await waitForState("d", "ready", 4_500)).toBe(true);
	};

	test("OpenSSH connection-closed-by-IP diagnostics retry install", async () => {
		await retryDiagnostic("Connection closed by 127.0.0.1 port 22\n");
	});

	test("OpenSSH disconnected-from-IP diagnostics retry install", async () => {
		await retryDiagnostic("Disconnected from 127.0.0.1 port 22\n");
	});
	test("OpenSSH connection-to-host closed diagnostics retry install", async () => {
		await retryDiagnostic("Connection to hornet.lan closed by remote host\n");
	});
	test("OpenSSH active-session connection-closed diagnostics retry install", async () => {
		await retryDiagnostic("Read from remote host u@d: Connection closed\n");
	});

	test("OpenSSH active-session disconnected diagnostics retry install", async () => {
		await retryDiagnostic("Read from remote host u@d: disconnected\n");
	});





	test("runTool waits for close to collect probe stderr", async () => {
		env = makeEnv({ withConfig: "list" });
		env.holdMux = true;
		const starting = startAll(() => {}).catch((err) => err);
		await tick();
		const held = env.heldMux[0]!;
		EventEmitter.prototype.emit.call(held, "exit", 255, null);
		await tick();
		held.stderr.emit("data", Buffer.from(CONNECTION_REFUSED));
		held.emit("close", 255, null);
		await Promise.race([starting, sleep(250)]);
		expect(await waitForState("d", "ready", 4_500)).toBe(true);
	});


	const expectStdinError = async (code: string) => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const pending = opsFor("dev").exec({ command: "x", cwd: env.projDir, onData: () => {} }).catch((err) => err);
		await tick();
		const error = Object.assign(new Error(code), { code });
		expect(() => serve.stdin.emit("error", error)).not.toThrow();
		const failure = await pending;
		expect(String(failure)).toContain("tunnel unavailable");
		expect(await waitForState("dev", "ready", 4_500)).toBe(true);
	};

	test("stdin EPIPE is handled and reconnects", async () => {
		await expectStdinError("EPIPE");
	});

	test("stdin EOF is handled and reconnects", async () => {
		await expectStdinError("EOF");
	});

	test("serve authentication exit does not schedule reconnect", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		serve.stderr.emit("data", Buffer.from("Permission denied (publickey)\n"));
		serve.emit("exit", 255, null);
		await tick();
		const count = env.mux.length;
		await sleep(1_200);
		expect(env.mux.length).toBe(count);
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});
	test("serve stderr arriving after exit vetoes reconnect", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		// Model Node's exit -> final stderr -> close ordering explicitly.
		EventEmitter.prototype.emit.call(serve, "exit", 255, null);
		serve.stderr.emit("data", Buffer.from("Permission denied (publickey)\n"));
		serve.emit("close", 255, null);
		await tick();
		const count = env.mux.length;
		await sleep(1_200);
		expect(env.mux.length).toBe(count);
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});



	test("stdin error after auth stderr does not reconnect", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		serve.stderr.emit("data", Buffer.from("Permission denied (publickey)\n"));
		serve.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
		await tick();
		const count = env.mux.length;
		await sleep(1_200);
		expect(env.mux.length).toBe(count);
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});


	test("readable serve exit rejects pending work before close", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const pending = opsFor("dev").exec({ command: "x", cwd: env.projDir, onData: () => {} }).catch((err) => err);
		await tick();
		EventEmitter.prototype.emit.call(serve, "exit", 255, null);
		const outcome = await Promise.race([pending, sleep(250).then(() => "timeout")]);
		expect(outcome).not.toBe("timeout");
		expect(String(outcome)).toContain("tunnel unavailable");
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
		expect(() => opsFor("dev")).toThrow(/tunnel unavailable/);
		serve.emit("close", 255, null);
	});

	test("stdin error before auth stderr does not reconnect", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const count = env.mux.length;
		serve.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
		serve.stderr.emit("data", Buffer.from("Permission denied (publickey)\n"));
		EventEmitter.prototype.emit.call(serve, "exit", 255, null);
		serve.emit("close", 255, null);
		await sleep(1_200);
		expect(env.mux.length).toBe(count);
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});

	test("child error before auth stderr does not reconnect", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const count = env.mux.length;
		serve.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
		serve.stderr.emit("data", Buffer.from("Permission denied (publickey)\n"));
		serve.emit("close", 255, null);
		await sleep(1_200);
		expect(env.mux.length).toBe(count);
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});

	test("exit-only double with late auth cancels provisional reconnect", async () => {
		env = makeEnv({ exitOnlyServe: true });
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const count = env.mux.length;
		EventEmitter.prototype.emit.call(serve, "exit", 255, null);
		await sleep(150);
		serve.stderr.emit("data", Buffer.from("Permission denied (publickey)\n"));
		await sleep(1_200);
		expect(env.mux.length).toBe(count);
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});

	test("ENOENT followed by empty close does not reconnect", async () => {
		env = makeEnv();
		await startReady(env);
		const serve = serveOf(env, "user@devhost");
		const count = env.mux.length;
		serve.emit("error", new Error("spawn ssh ENOENT"));
		serve.emit("close", 255, null);
		await sleep(1_200);
		expect(env.mux.length).toBe(count);
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});


	const installServeExitRetry = async (stderrText?: string) => {
		env = makeEnv({ withConfig: "list" });
		env.holdPing = true;
		const installing = startAll(() => {}).catch((err) => err);
		const serveDeadline = Date.now() + 1_000;
		while (!env.serve.get("u@d")?.length && Date.now() < serveDeadline) await tick();
		const serve = serveOf(env, "u@d");
		// Keep the raw exit -> microtask -> late stderr -> close ordering.
		serve.stdin.end = () => {};
		env.holdPing = false;
		EventEmitter.prototype.emit.call(serve, "exit", 255, null);
		await tick();
		if (stderrText !== undefined) serve.stderr.emit("data", Buffer.from(stderrText));
		serve.emit("close", 255, null);
		await Promise.race([installing, sleep(250)]);
		expect(await waitForState("d", "ready", 4_500)).toBe(true);
	};

	test("install-phase serve exit with endpoint stderr retries", async () => {
		await installServeExitRetry("ssh: connect to host d port 22: Connection refused\n");
	});

	test("install-phase silent serve exit retries", async () => {
		await installServeExitRetry();
	});

	test("cwd is_a_directory refusal adopts and stays ready", async () => {
		const saved = process.env.PI_REMOTE_CWD;
		process.env.PI_REMOTE_CWD = JSON.stringify({ d: "/srv/x" });
		try {
			env = makeEnv({ withConfig: "list" });
			env.cwdAnswer = "is-a-directory";
			await startReady(env);
			expect(tunnelStates()[0]!.state).toBe("ready");
			expect(tunnelStates()[0]!.detail).toContain("cwd replay refused");
			expect(remoteCwdOf("d")).toBe("/srv/a");
		} finally {
			if (saved === undefined) delete process.env.PI_REMOTE_CWD;
			else process.env.PI_REMOTE_CWD = saved;
		}
	});


	test("install-phase stdin EPIPE retries without a child exit", async () => {
		env = makeEnv({ withConfig: "list" });
		env.serveWriteErrors = [Object.assign(new Error("write EPIPE"), { code: "EPIPE" })];
		await startAll(() => {});
		expect(await waitForState("d", "ready", 4_500)).toBe(true);
	});

	test("cwd internal error is not treated as a path refusal", async () => {
		env = makeEnv();
		env.cwdAnswer = "internal";
		await startAll(() => {});
		expect(tunnelStates().find((s) => s.name === "dev")?.state).toBe("down");
	});

	test("manual reinstall quiesces old channel and retained exec", async () => {
		env = makeEnv({ withConfig: "list" });
		await startReady(env);
		const oldOps = opsFor("d");
		const oldChild = serveOf(env, "u@d");
		env.holdMux = true;
		const installing = startAll(() => {}).catch((err) => err);
		await tick();
		expect(oldChild.stdinEnded).toBe(true);
		expect(() => opsFor("d")).toThrow(/tunnel unavailable/);
		const oldResult = await Promise.race([
			oldOps.exec({ command: "echo old", cwd: env.projDir, onData: () => {} }).catch((err) => err),
			sleep(250).then(() => "timeout"),
		]);
		expect(oldResult).not.toBe("timeout");
		expect(String(oldResult)).toContain("tunnel unavailable");
		const held = env.heldMux[0]!;
		held.emit("exit", 0, null);
		await installing;
		expect(await waitForState("d", "ready", 4_500)).toBe(true);
		const newChild = serveOf(env, "u@d");
		expect(newChild).not.toBe(oldChild);
		oldChild.emit("exit", 255, null);
		await tick();
		expect(tunnelStates()[0]?.state).toBe("ready");
		const after = await Promise.race([
			oldOps.exec({ command: "echo retained", cwd: env.projDir, onData: () => {} }).catch((err) => err),
			sleep(250).then(() => "timeout"),
		]);
		expect(after).not.toBe("timeout");
		expect(String(after)).toContain("tunnel unavailable");
		expect(writtenFrames(newChild).some((f) => "op" in f && f.op === "exec")).toBe(false);
	});


	test("stopAll during a held install cannot be overwritten by ready", async () => {
		env = makeEnv({ withConfig: "list" });
		env.holdMux = true;
		const starting = startAll(() => {}).catch((err) => err);
		await tick();
		const held = env.heldMux[0]!;
		await stopAll();
		held.emit("exit", 0, null);
		await Promise.race([starting, sleep(250)]);
		expect(tunnelStates()[0]?.state).toBe("idle");
		expect(env.serve.size).toBe(0);
	});

	test("refusal during a held install cannot be overwritten by ready", async () => {
		env = makeEnv({ withConfig: "list" });
		env.holdMux = true;
		const starting = startAll(() => {}).catch((err) => err);
		await tick();
		try {
			setRefusal("owned by another extension");
			const held = env.heldMux[0]!;
			held.emit("exit", 0, null);
		await Promise.race([starting, sleep(250)]);
			expect(tunnelStates()[0]?.state).toBe("refused");
			expect(env.serve.size).toBe(0);
		} finally {
			setRefusal(undefined);
		}
	});
	test("an old install failure cannot end a restarted channel", async () => {
		env = makeEnv({ withConfig: "list" });
		env.holdMux = true;
		const starting = startAll(() => {}).catch((err) => err);
		await tick();
		const held = env.heldMux[0]!;
		await restartHost("d");
		env.heldMux.shift();
		const current = serveOf(env, "u@d");
		expect(tunnelStates()[0]?.state).toBe("ready");
		held.stderr.emit("data", Buffer.from(CONNECTION_REFUSED));
		held.emit("exit", 255, null);
		await Promise.race([starting, sleep(250)]);
		expect(tunnelStates()[0]?.state).toBe("ready");
		expect(current.stdinEnded).toBe(false);
		expect(env.serve.get("u@d")?.length).toBe(1);
	});


});
