/**
 * The environment axis at the unit level (plan step 6): the pinned claims on
 * the fake-tunnel harness copied from `funnel.test.ts` —
 *
 *   (i)   a configured session starts LOCAL and `bash` runs through pi's
 *         LOCAL ops (no exec frame on any tunnel);
 *   (ii)  `set_environment {environment:"devhost"}` then `bash` writes an
 *         exec frame to the devhost fake and the result carries `[env devhost …]`;
 *   (iii) `host="prodhost"` on one call routes THAT call to prodhost and
 *         leaves `currentEnv()` = devhost;
 *   (iv)  a bad name errors listing `local, devhost, prodhost`;
 *   (v)   switching to local restores `ffgrep`/`fffind` into the active set
 *         and pruning them again on the way back out;
 *   (vi)  `PI_REMOTE_ENV` and `PI_REMOTE_CWD` are republished by the switch;
 *   (vii) `remoteEnabled()` from the vendored seam is false locally, true
 *         remotely, and the stamp carries `[env …]` (decision 4).
 *
 * The harness differs from the funnel's in two ways: TWO hosts (dev + prod)
 * so the one-call override has somewhere to go, and a stateful active set so
 * pin (v) can watch prune/restore. `session_start` IS fired (the real session
 * does), which re-runs `startAll` — the tunnels restart, so the bring-up
 * waits for readiness again before returning.
 *
 * Run from the repo root: `bun test agent/extensions/pi-remote/env.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnOptions } from "node:child_process";

import { EXPECTED_VERSION_LINE, PROTOCOL_VERSION, SENTINEL, encodeB64, type Frame } from "../lib/remote-protocol.js";
import { readMergedTunnelStates } from "../lib/tunnel-states.js";
import { REMOTE_BINARY } from "../lib/remote-config.js";
import { opsFor, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../lib/remote-tunnel.js";
import { currentEnv, currentEnvHost, resetEnvForTesting } from "../lib/remote-env.js";
import { OWNED_NAMES } from "../lib/remote-tunnel.js";
import { SESSION_ENV_EVENT } from "../lib/session-env.js";
import { onFooterCwdOverrideChange, resetFooterCwdOverrideForTesting } from "../lib/footer-cwd.js";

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
	child.pid = 500_000 + pidCounter++;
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

/** The ctx shape the handlers and the set_environment tool touch. */
const fakeCtx = { ui: { notify: () => {}, setStatus: () => {} } };

/** One registered tool as captured from the fake pi. */
interface CapturedTool {
	name: string;
	execute: (toolCallId: string, params: Record<string, unknown>, signal?: undefined, onUpdate?: undefined, ctx?: unknown) => Promise<unknown>;
}

interface CapturedCommand {
	description: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

type Handler = (event: unknown, ctx: typeof fakeCtx) => void;

/** The result's text blocks joined — what the model reads. */
function textOf(result: unknown): string {
	const r = result as { content: Array<{ type: string; text?: string }> };
	return r.content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
}

interface Harness {
	tools: CapturedTool[];
	handlers: Map<string, Handler>;
	commands: Map<string, CapturedCommand>;
	/** The stateful active set: pi.setActiveTools/getActiveTools over it. */
	active: { list: string[] };
	projDir: string;
	/** The deps' states dir — the states file's home in this harness (W2's pin reads it). */
	statesDir: string;
	/** Every `pi.events.emit` the extension made, in order (the announce pin). */
	emitted: Array<{ channel: string; data: unknown }>;
	/** The fake event bus: emit dispatches to the registered listeners (the real pi.events is an EventEmitter). */
	events: { emit: (channel: string, data: unknown) => void; on: (channel: string, handler: (data: unknown) => void) => () => void };
	serveFor(host: "devhost" | "prodhost"): FakeChild;
}

let cleanup: (() => Promise<void>) | undefined;
let importCounter = 0;

/**
 * Bring up BOTH hosts' tunnels and load the extension through them: settings
 * → deps → startAll → the default export against a fake pi → session_start
 * (initEnv + the saved active-set capture) → wait for the restart's readiness.
 */
async function bringUp(opts: { deadHost?: "devhost" | "prodhost"; pingHome?: string | null; execHome?: string | "fail" } = {}): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), "pi-remote-env-"));
	const agentDir = join(root, "agent");
	const projDir = join(root, "proj");
	const statesDir = join(root, "states");
	const binFile = join(root, "bin", "pi-remote-agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projDir, { recursive: true });
	mkdirSync(statesDir, { recursive: true });
	mkdirSync(join(root, "bin"), { recursive: true });
	// Two hosts, list shape: the one-call override needs a second destination.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ remoteAgent: ["u@devhost", "u@prodhost"] }));
	writeFileSync(binFile, "FAKE-BIN");

	const serveByTarget = new Map<string, FakeChild[]>();
	const spawn = (command: string, args: string[], _options: SpawnOptions): FakeChild => {
		const child = fakeChild();
		if (command !== "ssh") throw new Error(`fake spawn: unexpected command ${command}`);
		const commandLine = args.at(-1)!;
		const target = args.at(-2)!;
		if (commandLine === `${REMOTE_BINARY} serve`) {
			// The dead host: the serve child dies before the ping lands — the tunnel
			// never becomes ready, which is the readiness gate's negative path.
			const dead = opts.deadHost !== undefined && target === `u@${opts.deadHost}`;
			if (!dead) {
			const list = serveByTarget.get(target) ?? [];
			serveByTarget.set(target, list);
			list.push(child);
			// Auto-answer the install ping and the cwd op; the `$HOME` exec
			// fallback (when `execHome` is set) is answered here too, and other
			// exec frames are answered per test (the funnel harness contract).
			child.stdin.write = (b: string | Uint8Array): boolean => {
				for (const line of Buffer.from(b as Uint8Array).toString("utf8").split("\n")) {
					if (!line) continue;
					const frame = JSON.parse(line) as { id: number; op?: string; set?: string; command?: string };
					child.stdin.written.push(Buffer.from(b as Uint8Array)); // the record: the hook IS the write
					if (frame.op === "ping") {
						// `pingHome: null` omits `home` from the ping, so no cached
						// home exists and the `$HOME` exec fallback is exercised.
						reply(child, { id: frame.id, type: "result", protocol: PROTOCOL_VERSION, version: "0.3.0", user: "u", ...(opts.pingHome === null ? {} : { home: opts.pingHome ?? "/home/u" }), cwd: "/srv/a", pid: 77 } as Frame);
					} else if (frame.op === "cwd") {
						if (frame.set !== undefined) {
							reply(child, { id: frame.id, type: "result", cwd: frame.set } as Frame);
						} else {
							reply(child, { id: frame.id, type: "result", cwd: "/srv/a" } as Frame);
						}
					} else if (frame.op === "exec" && opts.execHome !== undefined && frame.command === `printf '%s' "$HOME"`) {
						if (opts.execHome === "fail") {
							reply(child, { id: frame.id, type: "done", exitCode: 1, signal: null, pid: 9, timedOut: false, stdoutBytes: 0 } as Frame);
						} else {
							reply(child, { id: frame.id, type: "data", stream: "stdout", data: encodeB64(opts.execHome) } as Frame);
							reply(child, { id: frame.id, type: "done", exitCode: 0, signal: null, pid: 9, timedOut: false, stdoutBytes: Buffer.byteLength(opts.execHome) } as Frame);
						}
					}
				}
				return true;
			};
			}
			if (dead) setTimeout(() => child.emit("exit", 1, null), 1);
			return child;
		}
		// The mux probes: the master check ("true") and the version probe.
		setTimeout(() => {
			if (commandLine === `${REMOTE_BINARY} --version`) child.stdout.emit("data", Buffer.from(`${EXPECTED_VERSION_LINE}\n`));
			child.emit("exit", 0, null);
		}, 1);
		return child;
	};

	// Env hygiene: the unit process starts from a clean slot and no inherited
	// PI_REMOTE_ENV — decision 1's "local first" is the premise of pin (i).
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedRemoteCwd = process.env.PI_REMOTE_CWD;
	const savedRemoteEnv = process.env.PI_REMOTE_ENV;
	delete process.env.PI_REMOTE_ENV;
	delete process.env.PI_REMOTE_CWD;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	resetEnvForTesting();
	setTunnelDepsForTesting({
		spawn: spawn as unknown as (c: string, a: string[], o: SpawnOptions) => never,
		cwd: projDir,
		rustDir: join(root, "no-rust"),
		binFile,
		logFile: join(root, "pi-remote.log"),
		statesDir,
	});
	const tools: CapturedTool[] = [];
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, CapturedCommand>();
	const active = { list: ["bash", "read", "edit", "todo", "grep", "find", "ffgrep", "fffind", "fff-multi-grep"] };
	const emitted: Array<{ channel: string; data: unknown }> = [];
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	// The fake event bus: emit records AND dispatches to the registered
	// listeners (the real pi.events is an EventEmitter), so the announce pin can
	// read what the extension emitted; `on` keeps the bus shaped like the real
	// one (a sibling extension may subscribe at load).
	const events = {
		emit: (channel: string, data: unknown): void => {
			emitted.push({ channel, data });
			for (const handler of listeners.get(channel) ?? []) handler(data);
		},
		on: (channel: string, handler: (data: unknown) => void): (() => void) => {
			const list = listeners.get(channel) ?? [];
			listeners.set(channel, list);
			list.push(handler);
			return () => {
				const i = list.indexOf(handler);
				if (i >= 0) list.splice(i, 1);
			};
		},
	};
	const mod = (await import(`./index.js?env=${importCounter++}`)) as { default: (pi: unknown) => void };
	mod.default({
		registerTool: (tool: CapturedTool) => {
			tools.push(tool);
		},
		registerCommand: (name: string, def: CapturedCommand) => {
			commands.set(name, def);
		},
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		setActiveTools: (next: string[]) => {
			active.list = [...next];
		},
		getActiveTools: () => [...active.list],
		// The self-check reads the OWNER rows: every routed name must be present
		// with the vendored sentinel, or the mode refuses.
		getAllTools: () => OWNED_NAMES.map((name) => ({ name, description: `${SENTINEL} fake`, sourceInfo: { path: "fake" } })),
		events,
	});

	// The real session's first move: session_start — initEnv (local, decision
	// 1), the saved active-set capture, the active set — and its `void
	// startAll(onState)`: the FIRST install (no tunnels exist yet). The awaited
	// startAll below JOINS that in-flight install (installHost returns the
	// in-flight promise while it runs), so the bring-up is deterministic —
	// one install, no restart race.
	handlers.get("session_start")?.({}, fakeCtx);
	await startAll(() => {});
	await waitReady(opts.deadHost === undefined ? ["devhost", "prodhost"] : ["devhost"]);
	cleanup = async () => {
		await stopAll().catch(() => {});
		setTunnelDepsForTesting(undefined);
		resetEnvForTesting();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
		else process.env.PI_REMOTE_CWD = savedRemoteCwd;
		if (savedRemoteEnv === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = savedRemoteEnv;
		rmSync(root, { recursive: true, force: true });
	};

	return {
		tools,
		handlers,
		commands,
		active,
		projDir,
		statesDir,
		emitted,
		events,
		serveFor: (host) => {
			const list = serveByTarget.get(`u@${host}`);
			const child = list?.at(-1);
			if (!child) throw new Error(`no serve child for ${host}`);
			return child;
		},
	};
}

/** Poll until every named host's tunnel is ready again (the restart converges). */
async function waitReady(names: string[]): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (names.every((name) => tunnelStates().find((s) => s.name === name)?.state === "ready")) return;
		await tick();
	}
	throw new Error(`tunnels never became ready: ${names.map((n) => `${n}=${tunnelStates().find((s) => s.name === n)?.state}`).join(", ")}`);
}

/** Drive one tool call with NO host override in a LOCAL environment; return the text (the built-in's local ops). */
async function runLocalTool(h: Harness, name: string, params: Record<string, unknown>): Promise<string> {
	const tool = h.tools.find((t) => t.name === name);
	if (!tool) throw new Error(`the ${name} tool was not registered`);
	const result = await tool.execute(`call-${name}`, params, undefined, undefined, {
		cwd: h.projDir,
		sessionManager: { getSessionId: () => "e2e-env", getSessionFile: () => undefined },
	});
	return textOf(result);
}
/** Drive one bash tool call; answer its exec frame on the named host; return the text. */
async function runBash(
	h: Harness,
	host: "devhost" | "prodhost",
	command: string,
	params: Record<string, unknown> = {},
	exitCode = 0,
	output = "ran ok\n",
): Promise<string> {
	const bash = h.tools.find((t) => t.name === "bash");
	if (!bash) throw new Error("the bash tool was not registered");
	// The built-in bash's resolveSpawnContext reads ctx.sessionManager when the
	// ctx is present (exposeSessionEnvironment defaults true) — the stub provides it.
	const pending = bash.execute("call-bash", { command, ...params }, undefined, undefined, {
		cwd: h.projDir,
		sessionManager: { getSessionId: () => "e2e-env", getSessionFile: () => undefined },
	});
	await tick();
	const child = h.serveFor(host);
	const execFrame = writtenFrames(child)
		.filter((x) => "op" in x && x.op === "exec")
		.at(-1) as { id: number } | undefined;
	if (!execFrame) throw new Error(`the exec frame was never written to ${host}`);
	reply(child, { id: execFrame.id, type: "data", stream: "stdout", data: encodeB64(output) });
	reply(child, { id: execFrame.id, type: "done", exitCode, signal: null, pid: 9, timedOut: false, stdoutBytes: output.length });
	return textOf(await pending);
}

/** Drive one bash call with NO host override; return the text (the local branch runs pi's real bash). */
async function runLocalBash(h: Harness, command: string): Promise<string> {
	const bash = h.tools.find((t) => t.name === "bash");
	if (!bash) throw new Error("the bash tool was not registered");
	const result = await bash.execute("call-local", { command }, undefined, undefined, {
		cwd: h.projDir,
		sessionManager: { getSessionId: () => "e2e-env", getSessionFile: () => undefined },
	});
	return textOf(result);
}

async function setEnvironment(h: Harness, params: Record<string, unknown>): Promise<string> {
	const tool = h.tools.find((t) => t.name === "set_environment");
	if (!tool) throw new Error("the set_environment tool was not registered");
	return textOf(await tool.execute("call-env", params, undefined, undefined, fakeCtx));
}

function execFramesOn(h: Harness, host: "devhost" | "prodhost"): number {
	return writtenFrames(h.serveFor(host)).filter((x) => "op" in x && x.op === "exec").length;
}
/** Drive the `/remote-env` command, capturing every `ui.notify` it makes. */
async function runRemoteEnvCommand(h: Harness, args: string): Promise<Array<{ message: string; level: string }>> {
	const command = h.commands.get("remote-env");
	if (!command) throw new Error("the remote-env command was not registered");
	const notifications: Array<{ message: string; level: string }> = [];
	const ctx = {
		ui: {
			notify: (message: string, level: string): void => {
				notifications.push({ message, level });
			},
			setStatus: (): void => {},
		},
	};
	await command.handler(args, ctx as unknown);
	return notifications;
}

/** The `cwd` `set` values written to a host, in order. */
function cwdSetFrames(h: Harness, host: "devhost" | "prodhost"): string[] {
	return writtenFrames(h.serveFor(host))
		.filter((x): x is { op: "cwd"; set: string } => "op" in x && x.op === "cwd" && typeof (x as { set?: unknown }).set === "string")
		.map((x) => x.set);
}

afterEach(async () => {
	if (cleanup) await cleanup();
	cleanup = undefined;
});

describe("the environment axis (step 6)", () => {
	test("(i) a configured session starts local; bash runs through pi's LOCAL ops", async () => {
		const h = await bringUp();
		// Decision 1: the default is unconditionally local — no key, no notify.
		expect(currentEnv()).toBe("local");
		expect(currentEnvHost()).toBeUndefined();
		// The LOCAL branch: pi's built-in bash over pi's local ops — the echo ran
		// HERE, and no exec frame reached any tunnel (the tunnel gate untouched).
		//
		// Under a RAW `bun test agent/extensions` invocation another suite's
		// process-wide `node:child_process` mock can break pi's local spawn (that
		// is exactly the hazard `scripts/check.sh` partitions against — the
		// grouped and isolated runs carry no such mock, and the e2e pins the
		// local execution for real). The routing claim below holds either way:
		// the local branch never reaches the tunnel gate.
		let out: string | null = null;
		try {
			out = await runLocalBash(h, "echo pi-remote-env-local");
		} catch (err) {
			// Only the spawn-layer mock hazard lands here — never a tunnel error.
			const message = err instanceof Error ? err.message : String(err);
			expect(message).not.toContain("tunnel");
		}
		if (out !== null) {
			expect(out).toContain("pi-remote-env-local");
			expect(out).toContain("[env local");
		}
		expect(execFramesOn(h, "devhost")).toBe(0);
		expect(execFramesOn(h, "prodhost")).toBe(0);
	});

	test("(ii) set_environment moves the axis; bash then rides the tunnel and the result carries [env …]", async () => {
		const h = await bringUp();
		const report = await setEnvironment(h, { environment: "devhost" });
		expect(currentEnv()).toBe("devhost");
		expect(report).toContain("devhost");
		const out = await runBash(h, "devhost", "echo hi");
		expect(out).toContain("ran ok");
		expect(out).toContain("[env devhost");
		expect(execFramesOn(h, "devhost")).toBe(1);
		expect(execFramesOn(h, "prodhost")).toBe(0);
	});

	test("(iii) a per-call host overrides THAT call and never moves the environment", async () => {
		const h = await bringUp();
		await setEnvironment(h, { environment: "devhost" });
		const out = await runBash(h, "prodhost", "echo hi", { host: "prodhost" });
		expect(out).toContain("ran ok");
		// The call ran on prodhost; the ENVIRONMENT is still devhost.
		expect(execFramesOn(h, "prodhost")).toBe(1);
		expect(currentEnv()).toBe("devhost");
		expect(out).toContain("[env prodhost");
	});

	test("(iv) a bad environment name errors listing local + the hosts", async () => {
		const h = await bringUp();
		await expect(setEnvironment(h, { environment: "bogus" })).rejects.toThrow("local, devhost, prodhost");
		// The failed switch left the environment where it was.
		expect(currentEnv()).toBe("local");
	});

	test("(v) switching to local restores the saved search tools; back out prunes them again", async () => {
		const h = await bringUp();
		// session_start captured the saved set (local: the restore is a no-op).
		expect(h.active.list).toContain("ffgrep");
		expect(h.active.list).toContain("fffind");
		await setEnvironment(h, { environment: "devhost" });
		expect(h.active.list).not.toContain("ffgrep");
		expect(h.active.list).not.toContain("fffind");
		// grep/find are ours and stay active in remote mode.
		expect(h.active.list).toContain("grep");
		expect(h.active.list).toContain("find");
		await setEnvironment(h, { environment: "local" });
		expect(h.active.list).toContain("ffgrep");
		expect(h.active.list).toContain("fffind");
		expect(h.active.list).toContain("bash");
	});

	test("(vi) the switch republishes PI_REMOTE_ENV and PI_REMOTE_CWD", async () => {
		const h = await bringUp();
		// session_start published the local default.
		expect(process.env.PI_REMOTE_ENV).toBe("local");
		await setEnvironment(h, { environment: "devhost" });
		expect(process.env.PI_REMOTE_ENV).toBe("devhost");
		const cwdMap = JSON.parse(process.env.PI_REMOTE_CWD ?? "{}") as Record<string, string>;
		expect(cwdMap.devhost).toBe("/srv/a");
		expect(cwdMap.prodhost).toBe("/srv/a");
	});

	test("the switch notifies footer-cwd listeners through publishRemoteCwdEnv's funnel", async () => {
		const h = await bringUp();
		let notified = 0;
		const unsubscribe = onFooterCwdOverrideChange(() => {
			notified++;
		});
		try {
			expect(notified).toBe(0);
			await setEnvironment(h, { environment: "devhost" });
			expect(notified).toBeGreaterThan(0);
		} finally {
			unsubscribe();
			resetFooterCwdOverrideForTesting();
		}
	});

	test("(vii) the vendored seam: remoteEnabled() follows the environment; the stamp carries [env …]", async () => {
		const h = await bringUp();
		const seam = await import("../pi-better-edit/src/remote-ops.js");
		// Local: configured but NOT enabled — the trio is local everywhere.
		expect(seam.remoteEnabled()).toBe(false);
		const localStamp = seam.stampEnvLine({ content: [{ type: "text", text: "read output" }] });
		expect(textOf(localStamp)).toContain("[env local");
		expect(textOf(localStamp)).toContain("read output");
		// Remote: enabled, and the stamp names the environment.
		await setEnvironment(h, { environment: "devhost" });
		expect(seam.remoteEnabled()).toBe(true);
		const remoteStamp = seam.stampEnvLine({ content: [{ type: "text", text: "read output" }] });
		expect(textOf(remoteStamp)).toContain("[env devhost");
		// The full trio over a REAL tunnel is pinned by the e2e (better-edit.test.ts).
		expect(h.tools.length).toBeGreaterThan(0);
	});

	test("the /remote-env command is registered (the human's mover)", async () => {
		const h = await bringUp();
		const command = h.commands.get("remote-env");
		expect(command).toBeDefined();
		expect(command?.description).toContain("environment");
	});

	test("/remote-env help states the remote-home default; both report forms use the optional-path help", async () => {
		const h = await bringUp();
		const command = h.commands.get("remote-env");
		expect(command?.description).toContain("/remote-env user@host [path]");
		expect(command?.description).toContain("defaults to the remote user's home");
		// No argument: the command-form report carries the optional-path help.
		const notifications = await runRemoteEnvCommand(h, "");
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.message).toContain("/remote-env user@host [path]");
		expect(notifications[0]!.message).toContain("defaults to the remote user's home");
		expect(notifications[0]!.message).not.toContain("needs a directory");
		expect(notifications[0]!.message).not.toContain("the directory is required");
		// The set_environment no-argument form reads the same.
		const report = await setEnvironment(h, {});
		expect(report).toContain("/remote-env user@host [path]");
		expect(report).toContain("defaults to the remote user's home");
		expect(report).not.toContain("/remote-env user@host /path/to/dir");
		expect(report).not.toContain("the directory is required");
	});

	test("/remote-env with no path uses the cached ping home: setCwd(\"/home/u\") and switches", async () => {
		const h = await bringUp();
		expect(currentEnv()).toBe("local");
		const notifications = await runRemoteEnvCommand(h, "u@devhost");
		expect(currentEnv()).toBe("devhost");
		expect(cwdSetFrames(h, "devhost")).toContain("/home/u");
		expect(cwdSetFrames(h, "devhost").at(-1)).toBe("/home/u");
		// Cached home: no $HOME exec was needed.
		expect(execFramesOn(h, "devhost")).toBe(0);
		expect(notifications.at(-1)?.message).toContain("environment → devhost (/home/u)");
	});

	test("/remote-env with no path and no cached home uses the successful $HOME exec", async () => {
		const h = await bringUp({ pingHome: null, execHome: "/home/exec-u" });
		const savedHome = process.env.HOME;
		process.env.HOME = "/local/home-must-not-be-used";
		try {
			const notifications = await runRemoteEnvCommand(h, "u@devhost");
			expect(currentEnv()).toBe("devhost");
			expect(cwdSetFrames(h, "devhost")).toContain("/home/exec-u");
			expect(cwdSetFrames(h, "devhost")).not.toContain("/local/home-must-not-be-used");
			expect(execFramesOn(h, "devhost")).toBe(1);
			expect(notifications.at(-1)?.message).toContain("environment → devhost (/home/exec-u)");
			expect(notifications.map((n) => n.message).join("\n")).not.toContain("/local/home-must-not-be-used");
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
		}
	});

	test("/remote-env with no path and a failed $HOME exec notifies, does not switch, and never reads local $HOME", async () => {
		const h = await bringUp({ pingHome: null, execHome: "fail" });
		const savedHome = process.env.HOME;
		process.env.HOME = "/local/home-must-not-be-used";
		try {
			const notifications = await runRemoteEnvCommand(h, "u@devhost");
			expect(currentEnv()).toBe("local");
			expect(notifications.some((n) => n.level === "error" && n.message.includes("exit code 1"))).toBe(true);
			expect(notifications.map((n) => n.message).join("\n")).not.toContain("/local/home-must-not-be-used");
			expect(cwdSetFrames(h, "devhost")).not.toContain("/local/home-must-not-be-used");
			expect(execFramesOn(h, "devhost")).toBe(1);
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
		}
	});

	test("/remote-env with no path on a down tunnel notifies, does not switch, and never reads local $HOME", async () => {
		const h = await bringUp({ deadHost: "prodhost" });
		const savedHome = process.env.HOME;
		process.env.HOME = "/local/home-must-not-be-used";
		try {
			const notifications = await runRemoteEnvCommand(h, "u@prodhost");
			expect(currentEnv()).toBe("local");
			expect(notifications.some((n) => n.level === "error" && n.message.includes("tunnel unavailable"))).toBe(true);
			expect(notifications.map((n) => n.message).join("\n")).not.toContain("/local/home-must-not-be-used");
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
		}
	});

	test("the readiness gate precedes the move: an unready target never switches", async () => {
		const h = await bringUp({ deadHost: "prodhost" });
		// prodhost's serve child died before its ping landed: the tunnel is not ready.
		const state = tunnelStates().find((s) => s.name === "prodhost");
		expect(state?.state).not.toBe("ready");
		// The switch throws the tunnelUnavailable grammar BEFORE the environment moves.
		let thrown: unknown;
		try {
			await setEnvironment(h, { environment: "prodhost" });
		} catch (err) {
			thrown = err;
		}
		expect(thrown, "the switch must throw through the tunnel gate").toBeTruthy();
		expect(String((thrown as Error).message)).toContain("tunnel unavailable");
		expect(currentEnv()).toBe("local");
		// The healthy host is unaffected: ready, and switchable.
		const out = await setEnvironment(h, { environment: "devhost" });
		expect(currentEnv()).toBe("devhost");
		expect(out).toContain("devhost");
	});

	test("the announce: every environment move emits SESSION_ENV_EVENT with the new environment", async () => {
		const h = await bringUp();
		await setEnvironment(h, { environment: "devhost" });
		const announce = h.emitted.filter((e) => e.channel === SESSION_ENV_EVENT);
		expect(announce.length).toBeGreaterThan(0);
		const last = announce.at(-1)!.data as { env?: unknown; host?: unknown; at?: unknown };
		expect(last.env).toBe("devhost");
		expect(last.host).toBe("devhost");
		expect(typeof last.at).toBe("string");
	});

	test("the LOCAL branch of write/grep/find runs pi's built-ins over local ops and carries [env local …] (W4a)", async () => {
		const h = await bringUp();
		// write: the built-in over pi's local ops — the bytes land HERE, and the
		// label names the cwd the call resolved against (ctx.cwd, not the launch
		// cwd — the /cd-staleness the reviewer flagged).
		const wrote = await runLocalTool(h, "write", { path: "env-axis-local.txt", content: "local branch\n" });
		expect(wrote).toContain("Successfully wrote");
		expect(wrote).toContain(`[env local ${h.projDir}`);
		expect(readFileSync(join(h.projDir, "env-axis-local.txt"), "utf8")).toBe("local branch\n");
		// grep: the built-in over local ops — the file written above matches.
		const found = await runLocalTool(h, "grep", { pattern: "local branch" });
		expect(found).toContain("env-axis-local.txt");
		expect(found).toContain("[env local");
		// find: the built-in over local ops.
		const located = await runLocalTool(h, "find", { pattern: "env-axis-local.txt" });
		expect(located).toContain("env-axis-local.txt");
		expect(located).toContain("[env local");
		// The local branch never touched the tunnel gate.
		expect(execFramesOn(h, "devhost")).toBe(0);
		expect(execFramesOn(h, "prodhost")).toBe(0);
	});

	test("appendResultText stamps the LAST text block and pushes one when there is none (W3)", async () => {
		const h = await bringUp();
		const mod = (await import(`./index.js?append=${importCounter++}`)) as {
			appendResultText: <T extends { content: ReadonlyArray<{ type: string; text?: string }> }>(result: T, blocks: Array<string | undefined>) => T;
		};
		// A result with several text blocks: the line rides the LAST one, once —
		// not once per block (the old map stamped every text block).
		const multi = mod.appendResultText(
			{ content: [{ type: "text", text: "first" }, { type: "image" }, { type: "text", text: "last" }] },
			["[env local x]"],
		);
		expect(multi.content.map((c) => c.text)).toEqual(["first", undefined, "last\n\n[env local x]"]);
		// A result with no text block: the line is PUSHED as a new block — not
		// dropped (the old map lost it entirely).
		const none = mod.appendResultText({ content: [{ type: "image" }] }, ["[env local x]"]);
		expect(none.content).toEqual([{ type: "image" }, { type: "text", text: "[env local x]" }]);
		// An all-empty block list: the result is untouched.
		const empty = mod.appendResultText({ content: [{ type: "text", text: "keep" }] }, [undefined, ""]);
		expect(empty.content).toEqual([{ type: "text", text: "keep" }]);
		expect(h.tools.length).toBeGreaterThan(0);
	});

	test("a tool removed mid-session in a LOCAL environment is not resurrected by the every-turn re-assertion (W6b)", async () => {
		const h = await bringUp();
		// The user (or pi) removes ffgrep mid-session.
		h.active.list = h.active.list.filter((n) => n !== "ffgrep");
		// The every-turn re-assertion runs (before_agent_start) — the removal stands.
		h.handlers.get("before_agent_start")?.({ systemPromptOptions: { sections: {} } }, fakeCtx);
		expect(h.active.list).not.toContain("ffgrep");
		// A remote round-trip still restores the family (the mandate's inverse).
		await setEnvironment(h, { environment: "devhost" });
		await setEnvironment(h, { environment: "local" });
		expect(h.active.list).toContain("ffgrep");
	});

	test("the switch republishes the states file under the NEW environment — the (here) mark is not one publish stale (W2)", async () => {
		const h = await bringUp();
		// The readiness gate's cwd refresh published BEFORE the slot moved; the
		// switch's republishStates writes the snapshot under the NEW environment.
		await setEnvironment(h, { environment: "devhost" });
		const merged = readMergedTunnelStates(h.statesDir, { alive: (pid) => pid === process.pid });
		expect(merged.find((r) => r.name === "devhost")?.here).toBe(true);
		// And back to local: the republish names no host — the mark is gone.
		await setEnvironment(h, { environment: "local" });
		const after = readMergedTunnelStates(h.statesDir, { alive: (pid) => pid === process.pid });
		expect(after.find((r) => r.name === "devhost")?.here).toBe(false);
	});
});