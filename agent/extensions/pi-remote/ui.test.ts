/**
 * Task 5 UI wiring: the remote `@` autocomplete registration and the
 * footer-cwd provider, driven through a UI-capable fake `pi`/`ctx`
 * (`hasUI: true`, `ui.addAutocompleteProvider`/`setStatus`/`notify`).
 * `env.test.ts`'s fake ctx has no UI surface, so this harness is built
 * here rather than reusing that one.
 *
 * Pins: one autocomplete registration per context across repeated
 * `session_start` calls (the WeakSet guard), `hasUI` gating, registration
 * errors reported instead of thrown, the primary factory degrading to a
 * fail-closed provider on a wrap-time throw (remote `@` blocked, the rest
 * delegated), a context left unregistered when registration fails so a
 * later `session_start` retries, the footer provider returning
 * `undefined` locally but never `undefined` remotely (remote path or the
 * `"(remote cwd unavailable)"` placeholder), and `session_shutdown`
 * clearing the footer provider and deleting the context.
 *
 * Run from the repo root: `bun test agent/extensions/pi-remote/ui.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnOptions } from "node:child_process";

import { AGENT_VERSION, EXPECTED_VERSION_LINE, PROTOCOL_VERSION, SENTINEL, type Frame } from "../lib/remote-protocol.js";
import { REMOTE_BINARY } from "../lib/remote-config.js";
import { OWNED_NAMES, setTunnelDepsForTesting, startAll, stopAll, tunnelStates } from "../lib/remote-tunnel.js";
import { currentEnv, currentEnvHost, resetEnvForTesting, setEnv } from "../lib/remote-env.js";
import { footerCwdOverride, resetFooterCwdOverrideForTesting } from "../lib/footer-cwd.js";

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
			setTimeout(() => child.emit("exit", 0, null), 1);
		},
	};
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.pid = 500_000 + pidCounter++;
	child.kill = () => true;
	return child;
}

function reply(child: FakeChild, frame: Frame): void {
	child.stdout.emit("data", Buffer.from(JSON.stringify(frame) + "\n", "utf8"));
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

type AutocompleteFactory = (current: unknown) => unknown;

interface Recorder {
	registrations: AutocompleteFactory[];
	notifications: Array<{ message: string; level: string }>;
	statuses: Array<{ key: string; text: string }>;
}

function newRecorder(): Recorder {
	return { registrations: [], notifications: [], statuses: [] };
}

interface UiCtx {
	hasUI: boolean;
	cwd: string;
	ui: {
		notify: (message: string, level: string) => void;
		setStatus: (key: string, text: string) => void;
		addAutocompleteProvider: (factory: AutocompleteFactory) => void;
	};
}

function makeUiCtx(recorder: Recorder, projDir: string, opts: { hasUI?: boolean; throwOnAdd?: boolean } = {}): UiCtx {
	return {
		hasUI: opts.hasUI ?? true,
		cwd: projDir,
		ui: {
			notify: (message, level) => {
				recorder.notifications.push({ message, level });
			},
			setStatus: (key, text) => {
				recorder.statuses.push({ key, text });
			},
			addAutocompleteProvider: (factory) => {
				if (opts.throwOnAdd) throw new Error("addAutocompleteProvider boom");
				recorder.registrations.push(factory);
			},
		},
	};
}

interface CapturedTool {
	name: string;
	execute: (toolCallId: string, params: Record<string, unknown>, signal?: undefined, onUpdate?: undefined, ctx?: unknown) => Promise<unknown>;
}

interface CapturedCommand {
	description: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

type Handler = (event: unknown, ctx: UiCtx) => void;

function textOf(result: unknown): string {
	const r = result as { content: Array<{ type: string; text?: string }> };
	return r.content.map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
}

interface Harness {
	tools: CapturedTool[];
	handlers: Map<string, Handler>;
	commands: Map<string, CapturedCommand>;
	active: { list: string[] };
	projDir: string;
	uiCtx: UiCtx;
	registrations: AutocompleteFactory[];
	notifications: Array<{ message: string; level: string }>;
	statuses: Array<{ key: string; text: string }>;
}

let cleanup: (() => Promise<void>) | undefined;
let importCounter = 0;

async function bringUp(opts: { deadHost?: "devhost" | "prodhost"; throwOnAdd?: boolean } = {}): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), "pi-remote-ui-"));
	const agentDir = join(root, "agent");
	const projDir = join(root, "proj");
	const statesDir = join(root, "states");
	const binFile = join(root, "bin", "pi-remote-agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projDir, { recursive: true });
	mkdirSync(statesDir, { recursive: true });
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ remoteAgent: ["u@devhost", "u@prodhost"] }));
	writeFileSync(binFile, "FAKE-BIN");

	const spawn = (command: string, args: string[], _options: SpawnOptions): FakeChild => {
		const child = fakeChild();
		if (command !== "ssh") throw new Error(`fake spawn: unexpected command ${command}`);
		const commandLine = args.at(-1)!;
		const target = args.at(-2)!;
		if (commandLine === `${REMOTE_BINARY} serve`) {
			const dead = opts.deadHost !== undefined && target === `u@${opts.deadHost}`;
			if (!dead) {
				child.stdin.write = (b: string | Uint8Array): boolean => {
					for (const line of Buffer.from(b as Uint8Array).toString("utf8").split("\n")) {
						if (!line) continue;
						const frame = JSON.parse(line) as { id: number; op?: string; set?: string };
						child.stdin.written.push(Buffer.from(b as Uint8Array));
						if (frame.op === "ping") {
							reply(child, { id: frame.id, type: "result", protocol: PROTOCOL_VERSION, version: AGENT_VERSION, user: "u", home: "/home/u", cwd: "/srv/a", pid: 77 } as Frame);
						} else if (frame.op === "cwd") {
							reply(child, { id: frame.id, type: "result", cwd: frame.set ?? "/srv/a" } as Frame);
						}
					}
					return true;
				};
			}
			if (dead) setTimeout(() => child.emit("exit", 1, null), 1);
			return child;
		}
		setTimeout(() => {
			if (commandLine === `${REMOTE_BINARY} --version`) child.stdout.emit("data", Buffer.from(`${EXPECTED_VERSION_LINE}\n`));
			child.emit("exit", 0, null);
		}, 1);
		return child;
	};

	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedRemoteCwd = process.env.PI_REMOTE_CWD;
	const savedRemoteEnv = process.env.PI_REMOTE_ENV;
	delete process.env.PI_REMOTE_ENV;
	delete process.env.PI_REMOTE_CWD;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	resetEnvForTesting();
	resetFooterCwdOverrideForTesting();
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
	const recorder = newRecorder();
	const uiCtx = makeUiCtx(recorder, projDir, { throwOnAdd: opts.throwOnAdd });

	const mod = (await import(`./index.js?ui=${importCounter++}`)) as { default: (pi: unknown) => void };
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
		getAllTools: () => OWNED_NAMES.map((name) => ({ name, description: `${SENTINEL} fake`, sourceInfo: { path: "fake" } })),
		events: { emit: () => {}, on: () => () => {} },
	});

	handlers.get("session_start")?.({}, uiCtx);
	await startAll(() => {});
	await waitReady(opts.deadHost === undefined ? ["devhost", "prodhost"] : ["devhost", "prodhost"].filter((n) => n !== opts.deadHost));

	cleanup = async () => {
		await stopAll().catch(() => {});
		setTunnelDepsForTesting(undefined);
		resetEnvForTesting();
		resetFooterCwdOverrideForTesting();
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
		uiCtx,
		registrations: recorder.registrations,
		notifications: recorder.notifications,
		statuses: recorder.statuses,
	};
}

async function waitReady(names: string[]): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (names.every((name) => tunnelStates().find((s) => s.name === name)?.state === "ready")) return;
		await tick();
	}
	throw new Error(`tunnels never became ready: ${names.map((n) => `${n}=${tunnelStates().find((s) => s.name === n)?.state}`).join(", ")}`);
}

async function setEnvironment(h: Harness, params: Record<string, unknown>): Promise<string> {
	const tool = h.tools.find((t) => t.name === "set_environment");
	if (!tool) throw new Error("the set_environment tool was not registered");
	return textOf(await tool.execute("call-env", params, undefined, undefined, h.uiCtx));
}

afterEach(async () => {
	if (cleanup) await cleanup();
	cleanup = undefined;
});

describe("pi-remote UI wiring (Task 5)", () => {
	test("one autocomplete registration per context across repeated session_start; factory wraps the current provider", async () => {
		const h = await bringUp();
		expect(h.registrations).toHaveLength(1);

		// Repeated session_start with the SAME context: the WeakSet guard holds.
		h.handlers.get("session_start")?.({}, h.uiCtx);
		expect(h.registrations).toHaveLength(1);

		// A different context registers its own provider.
		const otherRecorder = newRecorder();
		const otherCtx = makeUiCtx(otherRecorder, h.projDir);
		h.handlers.get("session_start")?.({}, otherCtx);
		expect(otherRecorder.registrations).toHaveLength(1);
		expect(h.registrations).toHaveLength(1);

		// The registered factory wraps the current provider; in local mode it delegates.
		const sentinel = { items: [{ value: "LOCAL", label: "LOCAL" }], prefix: "sentinel" };
		const current = {
			getSuggestions: async () => sentinel,
			applyCompletion: () => ({ lines: [] as string[], cursorLine: 0, cursorCol: 0 }),
		};
		const wrapped = h.registrations[0]!(current) as {
			getSuggestions: (lines: string[], cursorLine: number, cursorCol: number, options: unknown) => Promise<unknown>;
		};
		expect(wrapped).not.toBe(current);
		await expect(wrapped.getSuggestions(["hello"], 0, 5, { signal: new AbortController().signal })).resolves.toBe(sentinel);
	});

	test("hasUI:false does not register an autocomplete provider", async () => {
		const h = await bringUp();
		expect(h.registrations).toHaveLength(1);
		const recorder = newRecorder();
		const noUiCtx = makeUiCtx(recorder, h.projDir, { hasUI: false });
		h.handlers.get("session_start")?.({}, noUiCtx);
		expect(recorder.registrations).toHaveLength(0);
	});

	test("a throwing addAutocompleteProvider is reported, not thrown, by session_start", async () => {
		const h = await bringUp({ throwOnAdd: true });
		expect(h.registrations).toHaveLength(0);
		const autocompleteErrors = () =>
			h.notifications.filter((n) => n.level === "error" && n.message.includes("autocomplete registration failed") && n.message.includes("addAutocompleteProvider boom")).length;
		expect(autocompleteErrors()).toBe(1);
		// session_start still completed the rest of its work.
		expect(currentEnv()).toBe("local");
		expect(h.tools.length).toBeGreaterThan(0);
		// The context was NOT marked registered: a repeated session_start retries
		// (and reports again), rather than being skipped by the WeakSet guard.
		h.handlers.get("session_start")?.({}, h.uiCtx);
		expect(h.registrations).toHaveLength(0);
		expect(autocompleteErrors()).toBe(2);
	});

	test("a wrap-time throw degrades inside the primary factory: remote @ blocked, other input delegates, methods preserved", async () => {
		const h = await bringUp();
		expect(h.registrations).toHaveLength(1);

		const sentinel = { items: [{ value: "LOCAL", label: "LOCAL" }], prefix: "sentinel" };
		const applied = { lines: ["applied"], cursorLine: 99, cursorCol: 42 };
		let triggerReads = 0;
		const current = {
			get triggerCharacters() {
				triggerReads += 1;
				if (triggerReads === 1) throw new Error("trigger boom");
				return ["@", "/"];
			},
			getSuggestions: async () => sentinel,
			applyCompletion: () => applied,
			shouldTriggerFileCompletion: (lines: string[], cursorLine: number, _cursorCol: number) => lines[cursorLine] === "yes",
		};
		const wrapped = h.registrations[0]!(current) as {
			triggerCharacters?: string[];
			getSuggestions: (lines: string[], cursorLine: number, cursorCol: number, options: unknown) => Promise<unknown>;
			applyCompletion: (lines: string[], cursorLine: number, cursorCol: number, item: unknown, prefix: string) => unknown;
			shouldTriggerFileCompletion?: (lines: string[], cursorLine: number, cursorCol: number) => boolean;
		};
		expect(wrapped.triggerCharacters).toEqual(["@", "/"]);

		// Remote `@`: fail-closed — no suggestions, never the local delegate.
		setEnv("devhost");
		expect(currentEnvHost()).toBe("devhost");
		await expect(wrapped.getSuggestions(["@foo"], 0, 4, { signal: new AbortController().signal })).resolves.toBeNull();
		// Remote non-`@`: delegates.
		await expect(wrapped.getSuggestions(["hello"], 0, 5, { signal: new AbortController().signal })).resolves.toBe(sentinel);
		// Local mode: `@` delegates too.
		setEnv("local");
		expect(currentEnvHost()).toBeUndefined();
		await expect(wrapped.getSuggestions(["@foo"], 0, 4, { signal: new AbortController().signal })).resolves.toBe(sentinel);

		// Prototype methods are preserved explicitly, not spread from `current`.
		expect(wrapped.applyCompletion(["@foo"], 0, 4, { value: "x", label: "x" }, "@foo")).toBe(applied);
		expect(wrapped.shouldTriggerFileCompletion?.(["yes"], 0, 0)).toBe(true);
		expect(wrapped.shouldTriggerFileCompletion?.(["no"], 0, 0)).toBe(false);
	});

	test("footer provider: undefined locally, remote path remotely, placeholder for an unknown host", async () => {
		const h = await bringUp();
		expect(currentEnvHost()).toBeUndefined();
		expect(footerCwdOverride()).toBeUndefined();

		await setEnvironment(h, { environment: "devhost" });
		expect(currentEnvHost()).toBe("devhost");
		// Ping cwd /srv/a, outside the /home/u home: shown raw, never undefined remotely.
		expect(footerCwdOverride()).toBe("/srv/a");

		setEnv("bogus");
		expect(currentEnvHost()).toBe("bogus");
		expect(footerCwdOverride()).toBe("(remote cwd unavailable)");
		expect(footerCwdOverride()).not.toBeUndefined();
	});

	test("footer provider: placeholder (never undefined) for a known host with no established cwd", async () => {
		const h = await bringUp({ deadHost: "devhost" });
		expect(tunnelStates().find((s) => s.name === "devhost")?.state).not.toBe("ready");
		setEnv("devhost");
		expect(currentEnvHost()).toBe("devhost");
		expect(footerCwdOverride()).toBe("(remote cwd unavailable)");
		expect(h.tools.length).toBeGreaterThan(0);
	});

	test("session_shutdown clears the footer provider and deletes the context so it can register again", async () => {
		const h = await bringUp();
		await setEnvironment(h, { environment: "devhost" });
		expect(footerCwdOverride()).toBe("/srv/a");
		expect(h.registrations).toHaveLength(1);

		h.handlers.get("session_shutdown")?.({}, h.uiCtx);
		expect(footerCwdOverride()).toBeUndefined();

		// The context was deleted from the WeakSet: a fresh session_start registers again.
		h.handlers.get("session_start")?.({}, h.uiCtx);
		expect(h.registrations).toHaveLength(2);
	});
});
