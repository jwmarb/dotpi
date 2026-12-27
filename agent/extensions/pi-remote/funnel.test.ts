/**
 * The routed bash funnel (T7): the bash tool call a model makes, driven through
 * the REAL built-in bash definition over pi-remote's `bashOperations`, against
 * a fake tunnel. This is the feature's headline claim as live assertions (W8):
 * a `cd` in a bash tool call moves `opsFor(host).cwd()` AND the notice reaches
 * the model in the tool result. The pins riding along are the revision's
 * findings in the same seam: the exit-0 gate (C2 — a failed command never moves
 * the mirror), the refused setCwd (W1 — the notice channel, never a throw that
 * discards the command's output), and PI_REMOTE_CWD following the mirror (W2 —
 * a subagent delegated after a cd seeds the NEW cwd).
 *
 * The tunnel is the fake-spawn harness (the lib's test seam): no ssh, cargo or
 * network — the same pattern `lib/remote-tunnel.test.ts` uses, compacted to
 * what the funnel needs (ping + cwd auto-answered; the exec frame is answered
 * per test).
 *
 * index.ts is imported with a cache-busting query so its module-level `cfg` is
 * read through THIS test's deps: bun's module registry is shared across files
 * in one invocation, and a sibling suite's static import would otherwise hand
 * this file a stale — or inert (unconfigured) — instance. The lib modules the
 * query-busted instance imports resolve to the SAME cached instances, so the
 * tunnel registry this test started is the one the extension drives.
 *
 * Run from the repo root: `bun test agent/extensions/pi-remote/funnel.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnOptions } from "node:child_process";
import { AGENT_VERSION, EXPECTED_VERSION_LINE, PROTOCOL_VERSION, SENTINEL, encodeB64, type Frame } from "../lib/remote-protocol.js";
import { resetEnvForTesting, setEnv } from "../lib/remote-env.js";
import { OWNED_NAMES } from "../lib/remote-tunnel.js";
import { REMOTE_BINARY } from "../lib/remote-config.js";
import { opsFor, remoteCwdOf, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../lib/remote-tunnel.js";

interface FakeChild extends EventEmitter {
	stdin: {
		written: Buffer[];
		write(b: string | Uint8Array): boolean;
		end(b?: string | Uint8Array): void;
	};
	stdout: EventEmitter;
	stderr: EventEmitter;
	pid: number;
	kill(signal?: string): boolean;
}

let pidCounter = 1;
function fakeChild(): FakeChild {
	const child = new EventEmitter() as FakeChild;
	child.stdin = {
		written: [],
		write(b: string | Uint8Array): boolean {
			child.stdin.written.push(Buffer.from(b as Uint8Array));
			return true;
		},
		end(b?: string | Uint8Array): void {
			if (b) child.stdin.written.push(Buffer.from(b as Uint8Array));
			// Real ssh: stdin EOF closes the channel, the agent exits 0, ssh exits.
			setTimeout(() => child.emit("exit", 0, null), 1);
		},
	};
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.pid = 400_000 + pidCounter++;
	child.kill = () => true;
	return child;
}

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

/** Let queued setTimeout(…, 1) fake events and the write chain land. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

interface HandlerEvent {
	systemPromptOptions: { sections: Record<string, string>; cwd?: string };
}
type Handler = (event: HandlerEvent, ctx: { ui: { notify: () => void; setStatus: () => void } }) => void;

/** The ctx shape the handlers touch: notify/setStatus only. */
const fakeCtx = { ui: { notify: () => {}, setStatus: () => {} } };
/** One registered tool as captured from the fake pi. */
interface CapturedTool {
	name: string;
	execute: (toolCallId: string, params: Record<string, unknown>, signal?: undefined, onUpdate?: undefined, ctx?: undefined) => Promise<unknown>;
}

function fakePi(tools: CapturedTool[], handlers: Map<string, Handler>): Record<string, unknown> {
	return {
		registerTool: (tool: CapturedTool) => {
			tools.push(tool);
		},
		// The /remote-env command registers on the real pi; the funnel drives no
		// commands, so the registration is accepted and dropped.
		registerCommand: () => {},
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		setActiveTools: () => {},
		getActiveTools: () => [],
		// The self-check reads the OWNER rows: every routed name must be present
		// with the vendored sentinel, or before_agent_start refuses the whole mode
		// (a real pi session has them registered by this extension/the vendored
		// edit trio).
		getAllTools: () => OWNED_NAMES.map((name) => ({ name, description: `${SENTINEL} fake`, sourceInfo: { path: "fake" } })),
		// `on` keeps the bus shaped like the real pi.events (an EventEmitter);
		// the funnel pins no events, so the bus is inert.
		events: { emit: () => {}, on: () => () => {} },
	};
}

interface Funnel {
	bash: CapturedTool;
	serve: FakeChild;
	projDir: string;
	handlers: Map<string, Handler>;
}
let cleanup: (() => Promise<void>) | undefined;
let importCounter = 0;

/**
 * Bring up one host's tunnel and load the extension through it: settings →
 * deps → startAll → the default export against a fake pi → the bash tool.
 * `cwdRefuse` makes the fake agent refuse every cwd set (W1's trigger).
 * `refuseReplay` refuses one set value (the connect replay's, W4's trigger);
 * `seedCwd` seeds PI_REMOTE_CWD before connect (so the connect REPLAYS it).
 */
async function bringUp(opts: { cwdRefuse?: boolean; refuseReplay?: string; seedCwd?: string } = {}): Promise<Funnel> {
	const root = mkdtempSync(join(tmpdir(), "pi-remote-funnel-"));
	const agentDir = join(root, "agent");
	const projDir = join(root, "proj");
	const statesDir = join(root, "states");
	const binFile = join(root, "bin", "pi-remote-agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projDir, { recursive: true });
	mkdirSync(statesDir, { recursive: true });
	mkdirSync(join(root, "bin"), { recursive: true });
	// The list shape (the revision's config): one host, no seed.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ remoteAgent: ["u@devhost"] }));
	// A current artifact: no cargo build (an absent crate dir → srcMtime 0 → the
	// binary is never stale).
	writeFileSync(binFile, "FAKE-BIN");

	const serveChildren: FakeChild[] = [];
	const cwdRefuse = opts.cwdRefuse === true;
	// W4's trigger: refuse ONE set value (the connect replay's) and let every
	// later move through — the state a refused replay leaves behind.
	const refuseReplay = opts.refuseReplay;
	// The fake agent's cwd: a set moves it, a get answers where it is — the real
	// agent's contract, so the mirror and the agent's copy agree after a setCwd
	// (a stateless "get always answers /srv/a" would falsify the move).
	let agentCwd = "/srv/a";
	const spawn = (command: string, args: string[], _options: SpawnOptions): FakeChild => {
		const child = fakeChild();
		if (command !== "ssh") throw new Error(`fake spawn: unexpected command ${command}`);
		const commandLine = args.at(-1)!;
		if (commandLine === `${REMOTE_BINARY} serve`) {
			serveChildren.push(child);
			// Auto-answer the install ping and the cwd op; exec frames are
			// answered per test (the funnel's round trip).
			child.stdin.write = (b: string | Uint8Array): boolean => {
				for (const line of Buffer.from(b as Uint8Array).toString("utf8").split("\n")) {
					if (!line) continue;
					const frame = JSON.parse(line) as { id: number; op?: string; set?: string };
					child.stdin.written.push(Buffer.from(b as Uint8Array)); // the record: the hook IS the write
					if (frame.op === "ping") {
						reply(child, { id: frame.id, type: "result", protocol: PROTOCOL_VERSION, version: AGENT_VERSION, user: "u", home: "/home/u", cwd: "/srv/a", pid: 77 } as Frame);
					} else if (frame.op === "cwd") {
						if (frame.set !== undefined) {
							if (cwdRefuse || frame.set === refuseReplay) {
								reply(child, { id: frame.id, type: "error", code: "not_found", message: `cwd: ${frame.set}: not found` } as Frame);
							} else {
								agentCwd = frame.set;
								reply(child, { id: frame.id, type: "result", cwd: agentCwd } as Frame);
							}
						} else {
							reply(child, { id: frame.id, type: "result", cwd: agentCwd } as Frame);
						}
					}
				}
				return true;
			};
			return child;
		}
		if (args.includes("-O") && args.includes("check")) {
			// The master-liveness check (controlMasterRunning): dead code here —
			// the first probe always exits 0, so it never fires — kept total.
			setTimeout(() => child.emit("exit", 0, null), 1);
			return child;
		}
		// The mux probes: the master check ("true") — ensureMaster runs it FIRST —
		// then the version probe; a non-zero first probe is confirmed with
		// `ssh -O check` before failing (the Windows mux noise).
		setTimeout(() => {
			if (commandLine === `${REMOTE_BINARY} --version`) child.stdout.emit("data", Buffer.from(`${EXPECTED_VERSION_LINE}\n`));
			child.emit("exit", 0, null);
		}, 1);
		return child;
	};

	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedRemoteCwd = process.env.PI_REMOTE_CWD;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	if (opts.seedCwd !== undefined) process.env.PI_REMOTE_CWD = JSON.stringify({ devhost: opts.seedCwd });
	else delete process.env.PI_REMOTE_CWD;
	setTunnelDepsForTesting({
		spawn: spawn as unknown as (c: string, a: string[], o: SpawnOptions) => never,
		cwd: projDir,
		rustDir: join(root, "no-rust"),
		binFile,
		logFile: join(root, "pi-remote.log"),
		statesDir,
	});
	await startAll(() => {});
	const state = tunnelStates().find((s) => s.name === "devhost");
	if (state?.state !== "ready") {
		throw new Error(`tunnel not ready: ${state?.state}${state?.detail ? ` — ${state.detail}` : ""}`);
	}

	// The routed funnel's premise is the REMOTE environment: the env axis made
	// local the unconditional default (decision 1), so bringUp switches the
	// session's environment to the fake host — the routed tools route as before.
	setEnv("devhost");

	const tools: CapturedTool[] = [];
	const handlers = new Map<string, Handler>();
	const mod = (await import(`./index.js?funnel=${importCounter++}`)) as { default: (pi: unknown) => void };
	mod.default(fakePi(tools, handlers));
	const bash = tools.find((t) => t.name === "bash");
	if (!bash) throw new Error("the bash tool was not registered");
	const serve = serveChildren.at(-1);
	if (!serve) throw new Error("no serve child");

	cleanup = async () => {
		await stopAll().catch(() => {});
		resetEnvForTesting();
		setTunnelDepsForTesting(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
		else process.env.PI_REMOTE_CWD = savedRemoteCwd;
		rmSync(root, { recursive: true, force: true });
	};
	return { bash, serve, projDir, handlers };
}

/** Drive one bash tool call; answer its exec frame; return the tool result's text. */
async function runBash(f: Funnel, command: string, exitCode: number, output = "ran ok\n"): Promise<string> {
	const pending = f.bash.execute("call-1", { command }, undefined, undefined, undefined);
	await tick();
	// The LAST exec frame: a test may drive more than one call through the same
	// tunnel, and the first frame's id is already settled.
	const execFrame = writtenFrames(f.serve).filter((x) => "op" in x && x.op === "exec").at(-1) as { id: number } | undefined;
	if (!execFrame) throw new Error("the exec frame was never written");
	reply(f.serve, { id: execFrame.id, type: "data", stream: "stdout", data: encodeB64(output) });
	reply(f.serve, { id: execFrame.id, type: "done", exitCode, signal: null, pid: 9, timedOut: false, stdoutBytes: output.length });
	const result = (await pending) as { content: Array<{ type: string; text?: string }> };
	return result.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

describe("the routed bash funnel (T7)", () => {
	afterEach(async () => {
		if (cleanup) await cleanup();
		cleanup = undefined;
	});

	test("a `cd` in a bash tool call moves the cwd AND the notice reaches the model (W8)", async () => {
		const f = await bringUp();
		const text = await runBash(f, "cd /srv/b", 0);
		// The headline claim: the notice is IN THE TOOL RESULT the model sees.
		expect(text).toContain("remote cwd → /srv/b");
		// And the funnel actually moved the tunnel's cwd (trackCwd → setCwd, one
		// round trip) — the mirror is the agent's copy.
		expect(await opsFor("devhost").cwd()).toBe("/srv/b");
		expect(remoteCwdOf("devhost")).toBe("/srv/b");
	});

	test("PI_REMOTE_CWD follows the mirror: a subagent seeded after the cd inherits the NEW cwd (W2)", async () => {
		const f = await bringUp();
		await runBash(f, "cd /srv/b", 0);
		expect(JSON.parse(process.env.PI_REMOTE_CWD ?? "{}")).toEqual({ devhost: "/srv/b" });
	});

	test("a command that failed never moves the mirror (C2)", async () => {
		const f = await bringUp();
		// `test -d /srv/x && cd /srv/x` whose test failed: bash never entered the
		// directory, so tracking its `cd` would move the mirror — and every later
		// relative path — to a base the model did not choose.
		const text = await runBash(f, "test -d /srv/x && cd /srv/x", 1);
		expect(text).not.toContain("remote cwd");
		expect(await opsFor("devhost").cwd()).toBe("/srv/a");
		expect(process.env.PI_REMOTE_CWD ?? "{}").not.toContain("/srv/x");
	});

	test("a refused setCwd rides the notice; the command's output survives (W1)", async () => {
		const f = await bringUp({ cwdRefuse: true });
		const text = await runBash(f, "cd /srv/refused", 0);
		// The output SURVIVED: a rejected setCwd thrown out of `exec` would have
		// discarded it — the bash tool failing with a codec error while stdout is
		// dropped (trackCwd fabricates paths it can't know; the agent's
		// canonicalize answers not_found).
		expect(text).toContain("ran ok");
		// The refusal is the notice channel's, not a throw:
		expect(text).toContain("remote cwd not moved: the target refused /srv/refused");
		expect(await opsFor("devhost").cwd()).toBe("/srv/a");
	});

	test("`cd ~` and a bare `cd` move the agent to ITS home, not the local cwd", async () => {
		const f = await bringUp();
		// The shipped guideline: "a bare cd or ~ returns to the agent's home". The
		// home is the ping's answer cached on the tunnel (/home/u here); the LOCAL
		// project dir is a different machine's path and must never be the answer.
		expect(await opsFor("devhost").cwd()).toBe("/srv/a");
		const tilde = await runBash(f, "cd ~", 0);
		expect(tilde).toContain("remote cwd → /home/u");
		expect(await opsFor("devhost").cwd()).toBe("/home/u");
		const bare = await runBash(f, "cd", 0);
		expect(bare).toContain("remote cwd → /home/u");
		expect(await opsFor("devhost").cwd()).toBe("/home/u");
		expect(remoteCwdOf("devhost")).not.toBe(f.projDir);
	});

	test("before_agent_start: a READY detail rides the prompt, a cleared one does not (W4); the refresh republishes PI_REMOTE_CWD (W2)", async () => {
		const f = await bringUp({ seedCwd: "/srv/gone", refuseReplay: "/srv/gone" });
		const start = f.handlers.get("before_agent_start");
		if (!start) throw new Error("the extension registered no before_agent_start handler");
		const run = (): HandlerEvent => {
			const event: HandlerEvent = { systemPromptOptions: { sections: {} } };
			start(event, fakeCtx);
			return event;
		};
		// The refused replay is a READY tunnel's detail: the model must see it in
		// the section its routing decision reads (the W4 guard is `state ===
		// "ready" && detail !== undefined`).
		expect(run().systemPromptOptions.sections["remote_agents"]).toContain("cwd replay refused (/srv/gone)");
		// The remedy: a cd away from the bad target. Its setCwd landed, so the
		// refusal describes a cwd that no longer exists — the next run's prompt
		// must stop promising it.
		await runBash(f, "cd /srv/b", 0);
		expect(run().systemPromptOptions.sections["remote_agents"]).not.toContain("cwd replay refused");
		// The post-refresh publish: the handler's best-effort `opsFor(name).cwd()`
		// republishes the map a subagent seeds from, so a stale env cannot hand a
		// child a pre-refresh cwd.
		process.env.PI_REMOTE_CWD = JSON.stringify({ devhost: "/srv/stale" });
		run();
		await tick();
		expect(JSON.parse(process.env.PI_REMOTE_CWD ?? "{}")).toEqual({ devhost: "/srv/b" });
	});
});
