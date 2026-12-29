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

import { AGENT_VERSION, EXPECTED_VERSION_LINE, PROTOCOL_VERSION, SENTINEL, encodeB64, type Frame, type ReaddirEntry } from "../lib/remote-protocol.js";
import { readMergedTunnelStates } from "../lib/tunnel-states.js";
import { REMOTE_BINARY } from "../lib/remote-config.js";
import { opsFor, refusalReason, setRefusal, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../lib/remote-tunnel.js";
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
	description?: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal | undefined, onUpdate?: undefined, ctx?: unknown) => Promise<unknown>;
}

/** One `getAllTools` row, as the self-check reads it. */
interface FakeToolInfo {
	name: string;
	description: string;
	sourceInfo: { path: string };
}


interface CapturedCommand {
	description: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

type Handler = (event: unknown, ctx: typeof fakeCtx) => void;

/** One autocomplete factory captured from `ui.addAutocompleteProvider`. */
type AutocompleteFactory = (current: unknown) => unknown;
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
	/** The config agent dir (`PI_CODING_AGENT_DIR`) — the local-exception root for `ls`. */
	agentDir: string;
	/** The deps' states dir — the states file's home in this harness (W2's pin reads it). */
	statesDir: string;
	/** Every `pi.events.emit` the extension made, in order (the announce pin). */
	emitted: Array<{ channel: string; data: unknown }>;
	/** The fake event bus: emit dispatches to the registered listeners (the real pi.events is an EventEmitter). */
	events: { emit: (channel: string, data: unknown) => void; on: (channel: string, handler: (data: unknown) => void) => () => void };
	/** Autocomplete factories registered through a UI-capable `session_start` ctx. */
	autocompleteFactories: AutocompleteFactory[];
	/** Every `session_start` event dispatched by `reloadForTest` (the reload model). */
	reloadSessionStartEvents: Array<{ reason?: string }>;
	/** Model a Pi reload: teardown, fresh factory import, `session_start` re-dispatch. */
	reloadForTest: () => Promise<void>;
	serveFor(host: "devhost" | "prodhost"): FakeChild;
}

let cleanup: (() => Promise<void>) | undefined;
let importCounter = 0;

/**
 * Bring up BOTH hosts' tunnels and load the extension through them: settings
 * → deps → startAll → the default export against a fake pi → session_start
 * (initEnv + the saved active-set capture) → wait for the restart's readiness.
 */
async function bringUp(opts: { deadHost?: "devhost" | "prodhost"; pingHome?: string | null; execHome?: string | "fail"; inheritedEnv?: string; getAllTools?: () => FakeToolInfo[]; activeTools?: string[] } = {}): Promise<Harness> {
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
	// Per-target fake-agent cwd: stateful (a `cwd` `set` moves it), defaulting
	// to `/srv/a` so tests that never switch keep the historical fixture.
	const cwdByTarget = new Map<string, string>();
	const cwdOf = (target: string): string => cwdByTarget.get(target) ?? "/srv/a";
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
						reply(child, { id: frame.id, type: "result", protocol: PROTOCOL_VERSION, version: AGENT_VERSION, user: "u", ...(opts.pingHome === null ? {} : { home: opts.pingHome ?? "/home/u" }), cwd: cwdOf(target), pid: 77 } as Frame);
					} else if (frame.op === "cwd") {
						if (frame.set !== undefined) {
							cwdByTarget.set(target, frame.set);
							reply(child, { id: frame.id, type: "result", cwd: frame.set } as Frame);
						} else {
							reply(child, { id: frame.id, type: "result", cwd: cwdOf(target) } as Frame);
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

	// Env hygiene: the unit process starts from a clean slot, and no inherited
	// PI_REMOTE_ENV unless the caller supplies one — decision 1's "local
	// first" is the premise of pin (i); `inheritedEnv` exercises the opposite.
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedRemoteCwd = process.env.PI_REMOTE_CWD;
	const savedRemoteEnv = process.env.PI_REMOTE_ENV;
	if (opts.inheritedEnv === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = opts.inheritedEnv;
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
	const active = { list: [...(opts.activeTools ?? ["bash", "read", "edit", "todo", "grep", "find", "ffgrep", "fffind", "fff-multi-grep"])] };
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
	// Reusable across the initial load and `reloadForTest`'s fresh import: both
	// factories register into the same harness sinks.
	const fakePi = {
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
		getAllTools: opts.getAllTools ?? (() => OWNED_NAMES.map((name) => ({ name, description: `${SENTINEL} fake`, sourceInfo: { path: "fake" } }))),
		events,
	};
	const mod = (await import(`./index.js?env=${importCounter++}`)) as { default: (pi: unknown) => void };
	mod.default(fakePi);
	// The UI-capable session ctx: `registerRemoteAutocomplete` only registers
	// when `hasUI` is set, so the initial `session_start` uses this ctx to
	// record the real remote autocomplete wrapper for the reload pins.
	const autocompleteFactories: AutocompleteFactory[] = [];
	const sessionCtx = {
		hasUI: true,
		ui: {
			notify: () => {},
			setStatus: () => {},
			addAutocompleteProvider: (factory: AutocompleteFactory): void => {
				autocompleteFactories.push(factory);
			},
			refreshAutocomplete: () => {},
		},
	};

	// The real session's first move: session_start — initEnv (local, decision
	// 1), the saved active-set capture, the active set — and its `void
	// startAll(onState)`: the FIRST install (no tunnels exist yet). The awaited
	// startAll below JOINS that in-flight install (installHost returns the
	// in-flight promise while it runs), so the bring-up is deterministic —
	// one install, no restart race.
	handlers.get("session_start")?.({}, sessionCtx as unknown as typeof fakeCtx);
	await startAll(() => {});
	await waitReady(opts.deadHost === undefined ? ["devhost", "prodhost"] : ["devhost"]);
	cleanup = async () => {
		await stopAll().catch(() => {});
		setTunnelDepsForTesting(undefined);
		resetEnvForTesting();
		setRefusal(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
		else process.env.PI_REMOTE_CWD = savedRemoteCwd;
		if (savedRemoteEnv === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = savedRemoteEnv;
		rmSync(root, { recursive: true, force: true });
	};
	const reloadSessionStartEvents: Array<{ reason?: string }> = [];
	/**
	 * Model a Pi reload against the fake sinks (see
	 * `reloadInvalidatingRemoteEnvContext` for what this does and does not
	 * prove): tear down via the old `session_shutdown`, clear the old
	 * registrations, fresh-import the factory, and re-dispatch
	 * `session_start`. The active set, environment, and per-target fake
	 * cwd map survive — only the registration sinks are rebuilt.
	 */
	const reloadForTest = async (): Promise<void> => {
		await handlers.get("session_shutdown")?.({ reason: "reload" }, sessionCtx as unknown as typeof fakeCtx);
		handlers.clear();
		tools.length = 0;
		commands.clear();
		autocompleteFactories.length = 0;
		for (const list of listeners.values()) list.length = 0;
		const fresh = (await import(`./index.js?env=${importCounter++}`)) as { default: (pi: unknown) => void };
		fresh.default(fakePi);
		const event = { reason: "reload" };
		reloadSessionStartEvents.push(event);
		handlers.get("session_start")?.(event, sessionCtx as unknown as typeof fakeCtx);
		await waitReady(opts.deadHost === undefined ? ["devhost", "prodhost"] : ["devhost"]);
	};

	return {
		tools,
		handlers,
		commands,
		active,
		projDir,
		agentDir,
		statesDir,
		emitted,
		events,
		autocompleteFactories,
		reloadSessionStartEvents,
		reloadForTest,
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

/** The `readdir` frames written to a host, in order. */
function readdirFrames(h: Harness, host: "devhost" | "prodhost"): Array<{ id: number; path: string }> {
	return writtenFrames(h.serveFor(host)).filter((x): x is { id: number; op: "readdir"; path: string } => "op" in x && x.op === "readdir").map((x) => ({ id: x.id, path: x.path }));
}
function readdirFramesOn(h: Harness, host: "devhost" | "prodhost"): number {
	return readdirFrames(h, host).length;
}
function readdirFramePaths(h: Harness, host: "devhost" | "prodhost"): string[] {
	return readdirFrames(h, host).map((f) => f.path);
}
function statFramesOn(h: Harness, host: "devhost" | "prodhost"): number {
	return writtenFrames(h.serveFor(host)).filter((x) => "op" in x && x.op === "stat").length;
}

function lsCtx(h: Harness, ctxCwd?: string) {
	return {
		cwd: ctxCwd ?? h.projDir,
		sessionManager: { getSessionId: () => "e2e-env", getSessionFile: () => undefined },
	};
}

async function startLs(h: Harness, params: Record<string, unknown>, ctxCwd?: string, signal?: AbortSignal): Promise<{ pending: Promise<unknown> }> {
	const ls = h.tools.find((t) => t.name === "ls");
	if (!ls) throw new Error("the ls tool was not registered");
	const pending = ls.execute("call-ls", params, signal, undefined, lsCtx(h, ctxCwd));
	await tick();
	// Wrap in an object: returning `pending` directly from an async
	// function would adopt it, so `await startLs` would wait on the
	// unanswered request instead of handing it back for replying.
	return { pending };
}

function lastReaddirFrame(h: Harness, host: "devhost" | "prodhost"): { id: number; path: string } {
	const frame = readdirFrames(h, host).at(-1);
	if (!frame) throw new Error(`no readdir frame was written to ${host}`);
	return frame;
}

/** Drive a remote `ls`, answering its one readdir frame with `entries`. */
async function runLsRemote(h: Harness, host: "devhost" | "prodhost", params: Record<string, unknown>, entries: ReaddirEntry[], ctxCwd?: string): Promise<string> {
	const { pending } = await startLs(h, params, ctxCwd);
	reply(h.serveFor(host), { id: lastReaddirFrame(h, host).id, type: "result", entries } as Frame);
	return textOf(await pending);
}

/** Drive a remote `ls`, answering its one readdir frame with an error frame. */
async function runLsRemoteError(h: Harness, host: "devhost" | "prodhost", params: Record<string, unknown>, code: string, message: string, ctxCwd?: string): Promise<string> {
	const { pending } = await startLs(h, params, ctxCwd);
	reply(h.serveFor(host), { id: lastReaddirFrame(h, host).id, type: "error", code, message } as Frame);
	return textOf(await pending);
}

/** Drive a remote `ls`, answering its one readdir frame with a malformed result. */
async function runLsMalformed(h: Harness, host: "devhost" | "prodhost", params: Record<string, unknown>, bad: Record<string, unknown>, ctxCwd?: string): Promise<string> {
	const { pending } = await startLs(h, params, ctxCwd);
	reply(h.serveFor(host), { id: lastReaddirFrame(h, host).id, type: "result", ...bad } as Frame);
	return textOf(await pending);
}

/** Drive `ls` directly (local branch or a local-exception decision: no readdir frame is answered). */
async function runLsDirect(h: Harness, params: Record<string, unknown>, ctxCwd?: string): Promise<string> {
	const ls = h.tools.find((t) => t.name === "ls");
	if (!ls) throw new Error("the ls tool was not registered");
	return textOf(await ls.execute("call-ls", params, undefined, undefined, lsCtx(h, ctxCwd)));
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
/** The full command context `/remote-env` may see; existing callers pass none. */
interface RemoteEnvCommandContext {
	waitForIdle?: () => Promise<void>;
	reload?: () => Promise<void>;
	hasUI?: boolean;
	ui?: {
		addAutocompleteProvider?: (factory: AutocompleteFactory) => void;
		refreshAutocomplete?: () => void;
		setStatus?: (key: string, text: string) => void;
	};
}

/** Drive the `/remote-env` command, capturing every `ui.notify` it makes. */
async function runRemoteEnvCommand(h: Harness, args: string, fullCtx?: RemoteEnvCommandContext): Promise<Array<{ message: string; level: string }>> {
	const command = h.commands.get("remote-env");
	if (!command) throw new Error("the remote-env command was not registered");
	const notifications: Array<{ message: string; level: string }> = [];
	const ctx = {
		...(fullCtx ?? {}),
		ui: {
			...(fullCtx?.ui ?? {}),
			notify: (message: string, level: string): void => {
				notifications.push({ message, level });
			},
			setStatus: (key: string, text: string): void => {
				fullCtx?.ui?.setStatus?.(key, text);
			},
		},
	};
	await command.handler(args, ctx as unknown);
	return notifications;
}

interface ReloadSpyCounts {
	reloadCalls: number;
	waitForIdleCalls: number;
	/** `"waitForIdle"` / `"reload"` in callback order. */
	order: string[];
}

/**
 * A model of Pi's reload, not real Pi. `reload()` delegates to
 * `h.reloadForTest()`: it awaits the old `session_shutdown` handler with
 * `{ reason: "reload" }` and the UI session context, clears the old
 * handlers, tools, commands, autocomplete factories, and event
 * subscriptions (preserving the active set, the environment, and the fake
 * cwd map), fresh-imports `./index.js` and invokes its factory against the
 * same fake registration sinks, then dispatches the new `session_start`
 * with `{ reason: "reload" }` (recorded in `h.reloadSessionStartEvents`)
 * and waits for tunnel readiness. The fresh import approximates the real
 * extension-cache clear on reload. This does NOT execute real Pi resource
 * loading, `AgentSession.reload()`, or TUI autocomplete teardown/setup —
 * a reload that re-registers successfully in this model still needs the
 * live-TUI check. A remote `/remote-env` switch must never reach this spy.
 */
function reloadInvalidatingRemoteEnvContext(h: Harness, counts: ReloadSpyCounts): RemoteEnvCommandContext {
	return {
		waitForIdle: async (): Promise<void> => {
			counts.waitForIdleCalls++;
			counts.order.push("waitForIdle");
		},
		reload: async (): Promise<void> => {
			counts.reloadCalls++;
			counts.order.push("reload");
			await h.reloadForTest();
		},
	};
}

interface UserBashOperations {
	exec: (command: string, cwd: string, options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number }) => Promise<{ exitCode: number; cwdNotice?: string }>;
}

/** Invoke the registered `user_bash` handler and return its operations. */
function invokeUserBash(h: Harness): UserBashOperations {
	const handler = h.handlers.get("user_bash");
	if (!handler) throw new Error("the user_bash handler was not registered");
	const result = handler(undefined as unknown, fakeCtx) as unknown as { operations?: UserBashOperations } | undefined;
	if (!result?.operations) throw new Error("the user_bash handler returned no operations");
	return result.operations;
}

/** Drive one `!` command through `user_bash`, answering its exec frame on `opts.host`. */
async function runUserBash(h: Harness, command: string, opts: { host: "devhost" | "prodhost" }): Promise<{ result: { exitCode: number }; execFrame: Extract<Frame, { op: "exec" }> }> {
	const before = execFramesOn(h, opts.host);
	const pending = invokeUserBash(h).exec(command, h.projDir, { onData: () => {} });
	await tick();
	const frames = writtenFrames(h.serveFor(opts.host)).filter((x): x is Extract<Frame, { op: "exec" }> => "op" in x && x.op === "exec");
	const execFrame = frames[before];
	if (!execFrame) throw new Error(`the user_bash exec frame was never written to ${opts.host} (before=${before}, frames=${frames.length})`);
	reply(h.serveFor(opts.host), { id: execFrame.id, type: "data", stream: "stdout", data: encodeB64("user-bash ok\n") } as Frame);
	reply(h.serveFor(opts.host), { id: execFrame.id, type: "done", exitCode: 0, signal: null, pid: 9, timedOut: false, stdoutBytes: Buffer.byteLength("user-bash ok\n") } as Frame);
	return { result: await pending, execFrame };
}

interface WrappedAutocompleteProvider {
	getSuggestions: (lines: string[], cursorLine: number, cursorCol: number, options: { signal: AbortSignal }) => Promise<unknown>;
}

/** Drive the wrapped autocomplete provider, answering its find exec frame on `opts.host`. */
async function runWrappedAutocomplete(h: Harness, wrapped: WrappedAutocompleteProvider, line: string, opts: { host: "devhost" | "prodhost"; baseDir: string }): Promise<{ result: unknown; execFrame: Extract<Frame, { op: "exec" }> }> {
	const before = execFramesOn(h, opts.host);
	const pending = wrapped.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
	let execFrame: Extract<Frame, { op: "exec" }> | undefined;
	for (let i = 0; i < 100; i++) {
		execFrame = writtenFrames(h.serveFor(opts.host)).filter((x): x is Extract<Frame, { op: "exec" }> => "op" in x && x.op === "exec")[before];
		if (execFrame) break;
		await tick();
	}
	if (!execFrame) throw new Error(`the autocomplete exec frame was never written to ${opts.host} for ${line}`);
	const entries = Buffer.concat([
		Buffer.from("f"), Buffer.from([0]), Buffer.from(`${opts.baseDir}/remote-only.ts`), Buffer.from([0]),
		Buffer.from("f"), Buffer.from([0]), Buffer.from(`${opts.baseDir}/other.ts`), Buffer.from([0]),
	]);
	reply(h.serveFor(opts.host), { id: execFrame.id, type: "data", stream: "stdout", data: encodeB64(entries) } as Frame);
	reply(h.serveFor(opts.host), { id: execFrame.id, type: "done", exitCode: 0, signal: null, pid: 9, timedOut: false, stdoutBytes: entries.length } as Frame);
	return { result: await pending, execFrame };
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

	test("a remote /remote-env switch does not reload: the user_bash handler survives and routes ! commands to devhost", async () => {
		const h = await bringUp();
		expect(h.handlers.has("user_bash")).toBe(true);
		const counts: ReloadSpyCounts = { reloadCalls: 0, waitForIdleCalls: 0, order: [] };
		const notifications = await runRemoteEnvCommand(h, "u@devhost /srv/b", reloadInvalidatingRemoteEnvContext(h, counts));
		expect(counts.reloadCalls).toBe(0);
		expect(counts.waitForIdleCalls).toBe(0);
		expect(counts.order).toEqual([]);
		expect(h.reloadSessionStartEvents).toEqual([]);
		expect(currentEnv()).toBe("devhost");
		expect(cwdSetFrames(h, "devhost").at(-1)).toBe("/srv/b");
		expect(notifications.at(-1)?.message).toContain("environment → devhost (/srv/b)");
		// No reload is proven by the zero counters, empty order, and empty reloadSessionStartEvents above; registration survival is secondary.
		expect(h.handlers.has("user_bash")).toBe(true);
		const { result, execFrame } = await runUserBash(h, "echo user-bash", { host: "devhost" });
		expect(result.exitCode).toBe(0);
		// The actual wire frame, not a synthesized expectation.
		expect(execFrame.command).toBe("echo user-bash");
		expect(execFrame.cwd).toBe("/srv/b");
		expect(execFramesOn(h, "prodhost")).toBe(0);
	});

	test("a remote /remote-env switch does not reload: the remote autocomplete wrapper survives and returns remote-only @ suggestions", async () => {
		const h = await bringUp();
		expect(h.autocompleteFactories).toHaveLength(1);
		const counts: ReloadSpyCounts = { reloadCalls: 0, waitForIdleCalls: 0, order: [] };
		await runRemoteEnvCommand(h, "u@devhost /srv/b", reloadInvalidatingRemoteEnvContext(h, counts));
		expect(counts.reloadCalls).toBe(0);
		expect(counts.waitForIdleCalls).toBe(0);
		expect(counts.order).toEqual([]);
		expect(h.reloadSessionStartEvents).toEqual([]);
		expect(currentEnv()).toBe("devhost");
		// No reload is proven by the zero counters, empty order, and empty reloadSessionStartEvents above; registration survival is secondary.
		expect(h.autocompleteFactories).toHaveLength(1);
		let localCalls = 0;
		const local = {
			triggerCharacters: ["@", "/"],
			getSuggestions: async (): Promise<unknown> => {
				localCalls++;
				return { items: [{ value: "@LOCAL", label: "LOCAL" }], prefix: "@LOCAL" };
			},
			applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({ lines, cursorLine, cursorCol }),
			shouldTriggerFileCompletion: () => false,
		};
		const wrapped = h.autocompleteFactories[0]!(local) as unknown as WrappedAutocompleteProvider;
		const { result, execFrame } = await runWrappedAutocomplete(h, wrapped, "@remote", { host: "devhost", baseDir: "/srv/b" });
		const parsed = result as { prefix: string; items: Array<{ value: string }> } | null;
		expect(parsed?.prefix).toBe("@remote");
		expect(parsed?.items.map((item) => item.value)).toEqual(["@remote-only.ts"]);
		expect(localCalls).toBe(0);
		// `ops.exec` sends cwd "." with the absolute base in the command; the
		// tunnel gate resolves "." to the live tunnel cwd before the wire.
		expect(execFrame.cwd).toBe("/srv/b");
		expect(execFrame.command).toContain("find -L");
		expect(execFrame.command).toContain("'/srv/b'");
		expect(execFrame.command).not.toContain("'/srv/a'");
		expect(execFramesOn(h, "prodhost")).toBe(0);
	});

	test("remote-to-remote /remote-env uses new host and cwd without retaining old cwd", async () => {
		const h = await bringUp();
		const counts: ReloadSpyCounts = { reloadCalls: 0, waitForIdleCalls: 0, order: [] };
		// Same-host cwd move: devhost /srv/b, then devhost /srv/c.
		await runRemoteEnvCommand(h, "u@devhost /srv/b", reloadInvalidatingRemoteEnvContext(h, counts));
		await runRemoteEnvCommand(h, "u@devhost /srv/c", reloadInvalidatingRemoteEnvContext(h, counts));
		expect(counts.reloadCalls).toBe(0);
		expect(counts.waitForIdleCalls).toBe(0);
		expect(counts.order).toEqual([]);
		expect(h.reloadSessionStartEvents).toEqual([]);
		expect(currentEnv()).toBe("devhost");
		expect(currentEnvHost()).toBe("devhost");
		expect(cwdSetFrames(h, "devhost").slice(-2)).toEqual(["/srv/b", "/srv/c"]);
		let localCalls = 0;
		const local = {
			triggerCharacters: ["@", "/"],
			getSuggestions: async (): Promise<unknown> => {
				localCalls++;
				return { items: [{ value: "@LOCAL", label: "LOCAL" }], prefix: "@LOCAL" };
			},
			applyCompletion: (lines: string[], cursorLine: number, cursorCol: number) => ({ lines, cursorLine, cursorCol }),
			shouldTriggerFileCompletion: () => false,
		};
		const wrapped = h.autocompleteFactories[0]!(local) as unknown as WrappedAutocompleteProvider;
		const bash = await runUserBash(h, "echo remote-b", { host: "devhost" });
		expect(bash.result.exitCode).toBe(0);
		expect(bash.execFrame.command).toBe("echo remote-b");
		expect(bash.execFrame.cwd).toBe("/srv/c");
		const auto = await runWrappedAutocomplete(h, wrapped, "@remote", { host: "devhost", baseDir: "/srv/c" });
		const parsed = auto.result as { prefix: string; items: Array<{ value: string }> } | null;
		expect(parsed?.items.map((item) => item.value)).toEqual(["@remote-only.ts"]);
		expect(auto.execFrame.cwd).toBe("/srv/c");
		expect(auto.execFrame.command).toContain("find -L");
		expect(auto.execFrame.command).toContain("'/srv/c'");
		expect(auto.execFrame.command).not.toContain("'/srv/b'");
		expect(auto.execFrame.command).not.toContain("'/srv/a'");
		// Different-host remote-to-remote: devhost -> prodhost /srv/d.
		await runRemoteEnvCommand(h, "u@prodhost /srv/d", reloadInvalidatingRemoteEnvContext(h, counts));
		expect(counts.reloadCalls).toBe(0);
		expect(counts.waitForIdleCalls).toBe(0);
		expect(counts.order).toEqual([]);
		expect(h.reloadSessionStartEvents).toEqual([]);
		expect(currentEnv()).toBe("prodhost");
		expect(currentEnvHost()).toBe("prodhost");
		expect(cwdSetFrames(h, "prodhost").at(-1)).toBe("/srv/d");
		const devExecBefore = execFramesOn(h, "devhost");
		const prodBash = await runUserBash(h, "echo remote-b", { host: "prodhost" });
		expect(prodBash.result.exitCode).toBe(0);
		expect(prodBash.execFrame.command).toBe("echo remote-b");
		expect(prodBash.execFrame.cwd).toBe("/srv/d");
		const prodAuto = await runWrappedAutocomplete(h, wrapped, "@remote", { host: "prodhost", baseDir: "/srv/d" });
		const prodParsed = prodAuto.result as { prefix: string; items: Array<{ value: string }> } | null;
		expect(prodParsed?.items.map((item) => item.value)).toEqual(["@remote-only.ts"]);
		expect(prodAuto.execFrame.cwd).toBe("/srv/d");
		expect(prodAuto.execFrame.command).toContain("find -L");
		expect(prodAuto.execFrame.command).toContain("'/srv/d'");
		expect(prodAuto.execFrame.command).not.toContain("'/srv/c'");
		expect(prodAuto.execFrame.command).not.toContain("'/srv/b'");
		// The prodhost operations wrote nothing to the old host.
		expect(execFramesOn(h, "devhost")).toBe(devExecBefore);
		expect(localCalls).toBe(0);
	});

	test("/remote-env local awaits idle reload and re-registers local handlers", async () => {
		const h = await bringUp();
		const counts: ReloadSpyCounts = { reloadCalls: 0, waitForIdleCalls: 0, order: [] };
		await runRemoteEnvCommand(h, "u@devhost /srv/b", reloadInvalidatingRemoteEnvContext(h, counts));
		expect(currentEnv()).toBe("devhost");
		expect(counts.reloadCalls).toBe(0);
		expect(counts.waitForIdleCalls).toBe(0);
		expect(counts.order).toEqual([]);
		expect(h.reloadSessionStartEvents).toEqual([]);
		await runRemoteEnvCommand(h, "local", reloadInvalidatingRemoteEnvContext(h, counts));
		expect(currentEnv()).toBe("local");
		expect(currentEnvHost()).toBeUndefined();
		expect(counts.waitForIdleCalls).toBe(1);
		expect(counts.reloadCalls).toBe(1);
		expect(counts.order).toEqual(["waitForIdle", "reload"]);
		expect(h.reloadSessionStartEvents).toEqual([{ reason: "reload" }]);
		// Re-registered by the fresh factory import in the reload model.
		expect(h.handlers.has("user_bash")).toBe(true);
		expect(h.handlers.has("session_start")).toBe(true);
		expect(h.autocompleteFactories).toHaveLength(1);
		expect(h.tools.some((tool) => tool.name === "bash")).toBe(true);
		// Local mode: the re-registered `user_bash` handler defers to pi.
		const userBash = h.handlers.get("user_bash") as ((event: unknown, ctx: unknown) => unknown) | undefined;
		expect(userBash?.(undefined, fakeCtx)).toBeUndefined();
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

describe("ls routing (step 6)", () => {
	test("exactly one ls definition carries the original path/limit plus host and a sentinel description", async () => {
		const h = await bringUp();
		const lsTools = h.tools.filter((t) => t.name === "ls");
		expect(lsTools).toHaveLength(1);
		const def = lsTools[0]!;
		expect(def.description).toContain(SENTINEL);
		expect(def.description).toContain("List directory contents");
		const props = def.parameters?.properties ?? {};
		expect(Object.keys(props).sort()).toEqual(["host", "limit", "path"]);
		expect(JSON.stringify(props.host)).toContain("devhost");
		expect(JSON.stringify(props.host)).toContain("prodhost");
		expect(JSON.stringify(props.path)).toContain("Directory to list");
		expect(JSON.stringify(props.limit)).toContain("Maximum number of entries");
	});

	test("remote ls with an unknown host rejects instead of throwing synchronously", async () => {
		const h = await bringUp();
		const ls = h.tools.find((t) => t.name === "ls");
		if (!ls) throw new Error("the ls tool was not registered");
		// opsForHost used to run in execute's synchronous prefix, so an
		// unknown host threw before any promise existed. The call must now
		// return a rejected promise (with or without an abort signal).
		let pending: Promise<unknown> | undefined;
		expect(() => {
			pending = ls.execute("call-ls", { host: "nope", path: "/srv/a" }, undefined, undefined, lsCtx(h));
		}).not.toThrow();
		expect(pending).toBeDefined();
		await expect(pending).rejects.toThrow('unknown host "nope"');
	});

	test("local ls lists real local files and directories with a / suffix and [env local …], no tunnel frames", async () => {
		const h = await bringUp();
		mkdirSync(join(h.projDir, "adir"), { recursive: true });
		writeFileSync(join(h.projDir, "afile.txt"), "x");
		const out = await runLocalTool(h, "ls", {});
		expect(out).toContain("adir/");
		expect(out).toContain("afile.txt");
		expect(out).toContain(`[env local ${h.projDir}`);
		expect(readdirFramesOn(h, "devhost")).toBe(0);
		expect(readdirFramesOn(h, "prodhost")).toBe(0);
		expect(statFramesOn(h, "devhost")).toBe(0);
		expect(statFramesOn(h, "prodhost")).toBe(0);
	});

	test("remote ls: absolute, local-display, and no-path ctx.cwd calls return the same sorted fixture, one readdir, zero stat", async () => {
		const h = await bringUp();
		await setEnvironment(h, { environment: "devhost" });
		const entries: ReaddirEntry[] = [{ name: "zeta", isDir: false }, { name: "Alpha", isDir: false }, { name: "dir", isDir: true }];
		const expected = "Alpha\ndir/\nzeta";
		const absolute = await runLsRemote(h, "devhost", { path: "/srv/a" }, entries);
		expect(absolute).toContain(expected);
		expect(absolute).toContain("[env devhost");
		expect(readdirFramePaths(h, "devhost")).toEqual(["/srv/a"]);
		const localDisplay = await runLsRemote(h, "devhost", { path: h.projDir }, entries, h.projDir);
		expect(localDisplay).toContain(expected);
		expect(localDisplay).toContain("[env devhost");
		expect(readdirFramePaths(h, "devhost")).toEqual(["/srv/a", "/srv/a"]);
		const noPath = await runLsRemote(h, "devhost", {}, entries, "/srv/a");
		expect(noPath).toContain(expected);
		expect(noPath).toContain("[env devhost");
		expect(readdirFramePaths(h, "devhost")).toEqual(["/srv/a", "/srv/a", "/srv/a"]);
		expect(readdirFramesOn(h, "prodhost")).toBe(0);
		expect(statFramesOn(h, "devhost")).toBe(0);
		expect(statFramesOn(h, "prodhost")).toBe(0);
	});

	test("remote .pi/agent listings never read local config; an explicit local absolute .pi maps into the live cwd on the wire", async () => {
		const h = await bringUp();
		mkdirSync(join(h.projDir, ".pi"), { recursive: true });
		writeFileSync(join(h.projDir, ".pi", "local-only.txt"), "local");
		writeFileSync(join(h.agentDir, "local-only.txt"), "local");
		await setEnvironment(h, { environment: "devhost" });
		const remoteRoot: ReaddirEntry[] = [{ name: "remote-root-only", isDir: false }, { name: "remote-root-dir", isDir: true }];
		const remotePi: ReaddirEntry[] = [{ name: "remote-pi-only", isDir: false }, { name: "remote-pi-dir", isDir: true }];
		const remoteAgent: ReaddirEntry[] = [{ name: "remote-agent-only", isDir: false }, { name: "remote-agent-dir", isDir: true }];
		const root = await runLsRemote(h, "devhost", { path: "/srv/a" }, remoteRoot);
		expect(root).toContain("remote-root-only");
		expect(root).not.toContain("local-only");
		const relativePi = await runLsRemote(h, "devhost", { path: ".pi" }, remotePi, "/srv/a");
		expect(relativePi).toContain("remote-pi-only");
		expect(relativePi).not.toContain("local-only");
		const absolutePi = await runLsRemote(h, "devhost", { path: "/srv/a/.pi" }, remotePi);
		expect(absolutePi).toContain("remote-pi-only");
		expect(absolutePi).not.toContain("local-only");
		const relativeAgent = await runLsRemote(h, "devhost", { path: "agent" }, remoteAgent, "/srv/a");
		expect(relativeAgent).toContain("remote-agent-only");
		expect(relativeAgent).not.toContain("local-only");
		const absoluteAgent = await runLsRemote(h, "devhost", { path: "/srv/a/agent" }, remoteAgent);
		expect(absoluteAgent).toContain("remote-agent-only");
		expect(absoluteAgent).not.toContain("local-only");
		expect(readdirFramePaths(h, "devhost")).toEqual(["/srv/a", "/srv/a/.pi", "/srv/a/.pi", "/srv/a/agent", "/srv/a/agent"]);
		for (const p of readdirFramePaths(h, "devhost")) {
			expect(p).not.toContain(h.projDir);
			expect(p).not.toContain(h.agentDir);
		}
		// Task 5: the factory registers the resource-view provider, so once the
		// environment is remote the virtual-resource policy is active and an
		// explicit local absolute .pi path maps into the live cwd (no local
		// exception for project .pi) — the listing is answered on the wire.
		const before = readdirFramesOn(h, "devhost");
		const { pending } = await startLs(h, { host: "devhost", path: join(h.projDir, ".pi") });
		reply(h.serveFor("devhost"), { id: lastReaddirFrame(h, "devhost").id, type: "result", entries: remotePi } as Frame);
		const local = textOf(await pending);
		expect(local).toContain("remote-pi-only");
		expect(local).not.toContain("local-only");
		expect(readdirFramesOn(h, "devhost")).toBe(before + 1);
		expect(lastReaddirFrame(h, "devhost").path).toBe("/srv/a/.pi");
		expect(statFramesOn(h, "devhost")).toBe(0);
	});

	test("coded not_found/not_a_directory map to exact messages, remote and local", async () => {
		const h = await bringUp();
		await expect(runLsRemoteError(h, "devhost", { host: "devhost", path: "/srv/a/missing" }, "not_found", "no such directory")).rejects.toThrow("Path not found: /srv/a/missing");
		await expect(runLsRemoteError(h, "devhost", { host: "devhost", path: "/srv/a/file" }, "not_a_directory", "not a directory")).rejects.toThrow("Not a directory: /srv/a/file");
		mkdirSync(join(h.projDir, ".pi"), { recursive: true });
		writeFileSync(join(h.projDir, ".pi", "file.txt"), "x");
		await expect(runLsDirect(h, { host: "devhost", path: join(h.projDir, ".pi", "missing-subdir") })).rejects.toThrow(`Path not found: ${join(h.projDir, ".pi", "missing-subdir")}`);
		await expect(runLsDirect(h, { host: "devhost", path: join(h.projDir, ".pi", "file.txt") })).rejects.toThrow(`Not a directory: ${join(h.projDir, ".pi", "file.txt")}`);
	});

	test("malformed, permission, bad_request, and tunnel boom rejections pass through unchanged", async () => {
		const h = await bringUp();
		await expect(runLsMalformed(h, "devhost", { host: "devhost", path: "/srv/a" }, { entries: "nope" })).rejects.toThrow("unexpected readdir result");
		await expect(runLsRemoteError(h, "devhost", { host: "devhost", path: "/srv/a/secret" }, "permission", "permission denied: /srv/a/secret")).rejects.toThrow("permission denied: /srv/a/secret");
		await expect(runLsRemoteError(h, "devhost", { host: "devhost", path: "/srv/a" }, "bad_request", "readdir response exceeds the 1048576-byte frame cap")).rejects.toThrow("readdir response exceeds the 1048576-byte frame cap");
		await expect(runLsRemoteError(h, "devhost", { host: "devhost", path: "/srv/a" }, "internal", "tunnel boom")).rejects.toThrow("tunnel boom");
	});
	test("remote ls rejects a pre-aborted call before any readdir", async () => {
		const h = await bringUp();
		const controller = new AbortController();
		controller.abort();
		const before = readdirFramesOn(h, "devhost");
		const { pending } = await startLs(h, { host: "devhost", path: "/srv/a" }, undefined, controller.signal);
		await expect(pending).rejects.toThrow("Operation aborted");
		expect(readdirFramesOn(h, "devhost")).toBe(before);
	});

	test("remote ls rejects when aborted while readdir is in flight", async () => {
		const h = await bringUp();
		const controller = new AbortController();
		const { pending } = await startLs(h, { host: "devhost", path: "/srv/a" }, undefined, controller.signal);
		const frame = lastReaddirFrame(h, "devhost");
		controller.abort();
		// The late answer must not turn the aborted call into a normal result.
		reply(h.serveFor("devhost"), { id: frame.id, type: "result", entries: [{ name: "late", isDir: false }] } as Frame);
		await expect(pending).rejects.toThrow("Operation aborted");
	});

	test("remote ls abort during home lookup forwards cancellation", async () => {
		const h = await bringUp({ pingHome: null, execHome: "/home/exec-u" });
		const ls = h.tools.find((t) => t.name === "ls");
		if (!ls) throw new Error("the ls tool was not registered");
		const controller = new AbortController();
		// execute's synchronous prefix writes the $HOME exec frame and
		// registers the abort listener, so aborting immediately after it
		// returns aborts the lookup while it is still pending.
		const pending = ls.execute("call-ls", { host: "devhost", path: "~/sub" }, controller.signal, undefined, lsCtx(h));
		const execFrame = writtenFrames(h.serveFor("devhost")).filter((x) => "op" in x && x.op === "exec").at(-1) as { id: number } | undefined;
		expect(execFrame).toBeDefined();
		controller.abort();
		await expect(pending).rejects.toThrow("Operation aborted");
		expect(writtenFrames(h.serveFor("devhost"))).toContainEqual({ id: execFrame!.id, type: "cancel" });
		expect(readdirFramesOn(h, "devhost")).toBe(0);
	});

	test("multiline ping home falls back to validated exec home", async () => {
		const h = await bringUp({ pingHome: "/home/u\n/home/v", execHome: "/srv/a" });
		const { pending } = await startLs(h, { host: "devhost", path: "~/sub" });
		expect(execFramesOn(h, "devhost")).toBe(1);
		expect(lastReaddirFrame(h, "devhost").path).toBe("/srv/a/sub");
		reply(h.serveFor("devhost"), { id: lastReaddirFrame(h, "devhost").id, type: "result", entries: [{ name: "remote-marker", isDir: false }] } as Frame);
		const out = textOf(await pending);
		expect(out).toContain("remote-marker");
	});

});

/** How many times `name` appears in the stateful active set. */
function countActive(h: Harness, name: string): number {
	return h.active.list.filter((n) => n === name).length;
}

describe("the filtered-child self-check and ls active-set (step 7)", () => {
	test("the read-only librarian filter (bash only, sentinel winner) stays unrefused in an inherited devhost session, with ls still filtered out", async () => {
		// The actual `tools:` line in agent/agents/librarian.md — reproduced
		// here, without editing that file. `getAllTools` returns only the
		// sentinel-bearing `bash` winner row: every other owned name is
		// ABSENT from the filtered result, which the self-check ignores.
		const h = await bringUp({
			inheritedEnv: "devhost",
			activeTools: ["bash", "read_skill", "subagent", "subagent_tasks"],
			getAllTools: () => [{ name: "bash", description: `${SENTINEL} fake`, sourceInfo: { path: "fake" } }],
		});
		// bringUp fired session_start once; fire both handlers explicitly:
		// a second session_start reinstalls the tunnels, so wait for the
		// readiness the bring-up itself waits for before the gate check.
		h.handlers.get("session_start")?.({}, fakeCtx);
		await waitReady(["devhost", "prodhost"]);
		h.handlers.get("before_agent_start")?.({ systemPromptOptions: { sections: {} } }, fakeCtx);
		expect(currentEnv()).toBe("devhost");
		expect(refusalReason()).toBeUndefined();
		expect(() => opsFor("devhost")).not.toThrow();
		// The filtered active list still lacks ls — and gained nothing else.
		expect(h.active.list).not.toContain("ls");
		expect(h.active.list).toEqual(["bash", "read_skill", "subagent", "subagent_tasks"]);
	});

	test("remote pruning leaves an active ls in place, and local restoration does not duplicate it", async () => {
		const withLs = ["bash", "read", "edit", "todo", "grep", "find", "ffgrep", "fffind", "fff-multi-grep", "ls"];
		const h = await bringUp({ activeTools: withLs });
		expect(countActive(h, "ls")).toBe(1);
		// Remote: the fff family is pruned, but ls is untouched — including
		// under the every-turn before_agent_start re-assertion.
		await setEnvironment(h, { environment: "devhost" });
		expect(h.active.list).not.toContain("ffgrep");
		expect(h.active.list).not.toContain("fffind");
		expect(countActive(h, "ls")).toBe(1);
		h.handlers.get("before_agent_start")?.({ systemPromptOptions: { sections: {} } }, fakeCtx);
		expect(countActive(h, "ls")).toBe(1);
		// Local: the saved search tools come back, and ls — already present —
		// is not re-added from the saved set.
		await setEnvironment(h, { environment: "local" });
		expect(h.active.list).toContain("ffgrep");
		expect(h.active.list).toContain("fffind");
		expect(countActive(h, "ls")).toBe(1);
	});

	test("a remote/local round-trip leaves exactly one ls", async () => {
		const withLs = ["bash", "read", "edit", "todo", "grep", "find", "ffgrep", "fffind", "fff-multi-grep", "ls"];
		const h = await bringUp({ activeTools: withLs });
		for (let round = 0; round < 2; round++) {
			await setEnvironment(h, { environment: "devhost" });
			expect(countActive(h, "ls")).toBe(1);
			await setEnvironment(h, { environment: "local" });
			expect(countActive(h, "ls")).toBe(1);
		}
	});

	test("a deliberately filtered list without ls remains without it through a remote/local round-trip", async () => {
		const withLs = ["bash", "read", "edit", "todo", "grep", "find", "ffgrep", "fffind", "fff-multi-grep", "ls"];
		const h = await bringUp({ activeTools: withLs });
		expect(countActive(h, "ls")).toBe(1);
		// Deliberately filter ls out mid-session (the W6b shape, for ls): the
		// every-turn re-assertion must not resurrect it, and the local
		// restoration — which re-adds only the pruned search names from the
		// saved set — must not either.
		h.active.list = h.active.list.filter((n) => n !== "ls");
		h.handlers.get("before_agent_start")?.({ systemPromptOptions: { sections: {} } }, fakeCtx);
		expect(countActive(h, "ls")).toBe(0);
		await setEnvironment(h, { environment: "devhost" });
		expect(countActive(h, "ls")).toBe(0);
		await setEnvironment(h, { environment: "local" });
		expect(countActive(h, "ls")).toBe(0);
		h.handlers.get("before_agent_start")?.({ systemPromptOptions: { sections: {} } }, fakeCtx);
		expect(countActive(h, "ls")).toBe(0);
	});
});
