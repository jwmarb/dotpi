/**
 * Integration tests for the ralph/ulw session wiring: a pre-existing
 * tagged watch or running disk record pauses the loop on its first
 * settle (there is no watch baseline any more), session ownership
 * comes from `rootSessionIdForProcess`, and session replacement
 * cancels the loop instead of carrying it into the new session.
 *
 * The probe is the real one, driven through the `on-halt` watch
 * registry and seeded herdr records under an isolated agent dir.
 *
 * Run from the repo root: `bun test agent/extensions/ralph-loop/index.test.ts`
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import activate from "./index.js";
import { releaseWatch, resetWatchesForTesting, trackWatch } from "../lib/on-halt-watches.js";
import { resetSessionAsyncForTesting } from "../lib/session-async.js";
import { RECONCILE_POLL_MS, RESUME_GRACE_MS } from "./reconciliation.js";

const ROOT_ID = "root-async-1";
const OTHER_ID = "root-other-9";
const CHILD_ID = "child-session-1";

interface Seen {
	handlers: Record<string, (...args: unknown[]) => unknown>;
	commands: Record<string, (args: string, ctx: unknown) => Promise<unknown>>;
	sent: string[];
	statuses: Map<string, string | undefined>;
	notifications: string[];
}

function stubApi(): { api: ExtensionAPI; seen: Seen } {
	const seen: Seen = {
		handlers: {},
		commands: {},
		sent: [],
		statuses: new Map(),
		notifications: [],
	};
	const api = {
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			seen.handlers[event] = handler;
		},
		registerCommand: (
			name: string,
			def: { handler: (args: string, ctx: unknown) => Promise<unknown> },
		) => {
			seen.commands[name] = def.handler;
		},
		sendUserMessage: (prompt: string) => {
			seen.sent.push(prompt);
		},
		exec: async () => ({ stdout: "", code: 0 }),
	} as unknown as ExtensionAPI;
	return { api, seen };
}

interface TestCtx {
	queued: boolean;
	/** When true, `hasPendingMessages()` throws, as on an invalidated runtime. */
	queuedThrows: boolean;
	ui: {
		setStatus: (key: string, value: string | undefined) => void;
		notify: (message: string, type?: string) => void;
		input: () => Promise<string | undefined>;
		confirm: () => Promise<boolean>;
	};
	hasPendingMessages: () => boolean;
	cwd: string;
	hasUI: boolean;
	sessionManager: { getSessionId: () => string; getSessionFile: () => string };
}

function makeCtx(seen: Seen, sessionId = ROOT_ID, sessionFile = `/sessions/${sessionId}.jsonl`): TestCtx {
	const ctx: TestCtx = {
		queued: false,
		queuedThrows: false,
		ui: {
			setStatus: (key, value) => {
				seen.statuses.set(key, value);
			},
			notify: (message) => {
				seen.notifications.push(message);
			},
			input: async () => undefined,
			confirm: async () => true,
		},
		hasPendingMessages: () => {
			if (ctx.queuedThrows) throw new Error("runtime gone");
			return ctx.queued;
		},
		cwd: "/repo",
		hasUI: true,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
		},
	};
	return ctx;
}

const booted: Seen[] = [];

function boot(): Seen {
	const { api, seen } = stubApi();
	activate(api);
	booted.push(seen);
	return seen;
}

async function startLoop(seen: Seen, ctx: TestCtx, command = "ralph-loop"): Promise<void> {
	await seen.commands[command]!("do the thing", ctx);
}

function messageEnd(seen: Seen, text: string, stopReason = "stop"): void {
	seen.handlers["message_end"]!(
		{ message: { role: "assistant", content: [{ type: "text", text }], stopReason } },
		makeCtx(seen),
	);
}

function settle(seen: Seen, ctx: TestCtx): void {
	seen.handlers["agent_settled"]!({}, ctx);
}

function agentStart(seen: Seen, ctx: TestCtx): void {
	seen.handlers["agent_start"]!({}, ctx);
}

function flush(): Promise<void> {
	return wait(10);
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const savedRunId = process.env.PI_SUBAGENT_RUN_ID;
const savedRootId = process.env.PI_SUBAGENT_ROOT_SESSION_ID;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
let isolatedAgentDir: string | undefined;

beforeEach(() => {
	booted.length = 0;
	delete process.env.PI_SUBAGENT_RUN_ID;
	delete process.env.PI_SUBAGENT_ROOT_SESSION_ID;
	isolatedAgentDir = mkdtempSync(join(tmpdir(), "ralph-loop-index-"));
	process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
	resetWatchesForTesting();
	resetSessionAsyncForTesting();
});
afterEach(() => {
	// Cancel every reconciler a paused test left running: their timers
	// are unref'd, but a stale resume must not fire into a later test.
	for (const seen of booted) {
		seen.handlers["session_shutdown"]?.({ reason: "shutdown" });
	}
	if (savedRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
	else process.env.PI_SUBAGENT_RUN_ID = savedRunId;
	if (savedRootId === undefined) delete process.env.PI_SUBAGENT_ROOT_SESSION_ID;
	else process.env.PI_SUBAGENT_ROOT_SESSION_ID = savedRootId;
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (isolatedAgentDir !== undefined) {
		rmSync(isolatedAgentDir, { recursive: true, force: true });
		isolatedAgentDir = undefined;
	}
	resetWatchesForTesting();
	resetSessionAsyncForTesting();
});

function seedRunningDiskRecord(sessionId: string, runId = "sub-abcd"): void {
	if (isolatedAgentDir === undefined) throw new Error("beforeEach did not isolate PI_CODING_AGENT_DIR");
	const dir = join(isolatedAgentDir, "subagent-runs", runId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "meta.json"),
		JSON.stringify({
			runId,
			agent: "worker",
			task: "t",
			cwd: "/w",
			status: "running",
			startedAt: Date.now(),
			rootSessionId: sessionId,
		}),
	);
}

describe("ralph-loop pause on pending async work", () => {
	test("a pre-existing watch pauses /ralph-loop on its first settle", async () => {
		trackWatch("halt-pre", ROOT_ID);
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		expect(seen.sent).toHaveLength(1); // opening prompt only
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1); // paused: no continuation
		expect(seen.statuses.get("ralph-loop")).toContain("⏸ async×1");
	});

	test("a pre-existing watch pauses /ulw-loop on its first settle", async () => {
		trackWatch("halt-pre", ROOT_ID);
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx, "ulw-loop");
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1);
		expect(seen.statuses.get("ralph-loop")).toContain("ulw");
		expect(seen.statuses.get("ralph-loop")).toContain("⏸ async×1");
	});

	test("a running disk record pauses the loop", async () => {
		seedRunningDiskRecord(ROOT_ID);
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1);
		expect(seen.statuses.get("ralph-loop")).toContain("⏸ async×1");
	});

	test("a watch owned by another session does not pause the loop", async () => {
		trackWatch("halt-foreign", OTHER_ID);
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(2); // opening + continuation
	});

	test("releasing the watch lets the next settle continue", async () => {
		trackWatch("halt-pre", ROOT_ID);
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1);
		releaseWatch("halt-pre");
		agentStart(seen, ctx);
		messageEnd(seen, "working again");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(2);
	});

	test("a queued user message ignores the settle", async () => {
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		ctx.queued = true;
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1);
	});

	test("a queued user message ignores the settle even while async work is pending", async () => {
		trackWatch("halt-queued", ROOT_ID);
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		ctx.queued = true;
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1);
		// Ignored, not paused: a pause would feed the reconciler, so the
		// next settle (work cleared) would only start the grace period
		// instead of dispatching. An ignore leaves the loop ready to
		// continue on that next settle. (`startLoop` already painted
		// the ⏸ marker, so the footer cannot distinguish the two.)
		// Once the queue drains and the work clears, the loop is still alive.
		ctx.queued = false;
		releaseWatch("halt-queued");
		messageEnd(seen, "working again");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(2);
	});

	for (const [stopReason, notice] of [
		["aborted", "cancelled at iteration 0"],
		["error", "the agent errored"],
	] as const) {
		test(`${stopReason} stops the loop even while async work is pending`, async () => {
			trackWatch("halt-terminal", ROOT_ID);
			const seen = boot();
			const ctx = makeCtx(seen);
			await startLoop(seen, ctx);
			messageEnd(seen, "working", stopReason);
			settle(seen, ctx);
			await flush();
			expect(seen.sent).toHaveLength(1); // no continuation dispatched
			expect(seen.statuses.get("ralph-loop")).toBeUndefined(); // stopped, not paused
			expect(seen.notifications.join("\n")).toContain(notice);
			// The terminal settle is not forgotten when the work clears.
			releaseWatch("halt-terminal");
			messageEnd(seen, "working again");
			settle(seen, ctx);
			await flush();
			expect(seen.sent).toHaveLength(1);
		});
	}
});

describe("nested loop ownership", () => {
	test("nested loop uses inherited root session rather than child run id", async () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-1a2b";
		process.env.PI_SUBAGENT_ROOT_SESSION_ID = ROOT_ID;
		trackWatch("halt-root", ROOT_ID);
		const seen = boot();
		const ctx = makeCtx(seen, CHILD_ID);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1); // paused on the root's work
		expect(seen.statuses.get("ralph-loop")).toContain("⏸ async×1");
	});

	test("a watch tagged only with the child session does not pause a nested loop", async () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-1a2b";
		process.env.PI_SUBAGENT_ROOT_SESSION_ID = ROOT_ID;
		trackWatch("halt-child", CHILD_ID);
		const seen = boot();
		const ctx = makeCtx(seen, CHILD_ID);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(2);
	});
});

describe("dispatchPrompt races at fire time", () => {
	// The settle-time checks in `evaluateSettle` pass, so a continuation
	// is queued on a macrotask. These tests change the world between
	// `settle()` returning and that timer firing, which is exactly when
	// the guards inside `dispatchPrompt` must re-check.
	test("a user message queued after the settle suppresses the queued continuation", async () => {
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		ctx.queued = true; // arrives before the setTimeout(0) fires
		await flush();
		expect(seen.sent).toHaveLength(1); // opening only
	});

	test("a throwing hasPendingMessages at fire time suppresses the continuation", async () => {
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		ctx.queuedThrows = true; // runtime invalidated before the timer fires
		await flush();
		expect(seen.sent).toHaveLength(1);
		// The throw abandons this dispatch only; the loop is still alive.
		ctx.queuedThrows = false;
		messageEnd(seen, "working again");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(2);
	});

	test("replacing the loop before the timer fires does not dispatch the old continuation", async () => {
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx, "ralph-loop");
		messageEnd(seen, "working");
		settle(seen, ctx); // old continuation queued, not yet fired
		// `startLoop` bumps the epoch but does not clear the pending
		// continuation timer, so the identity/epoch guards are the only
		// thing standing between the old timer and the new loop.
		await seen.commands["ulw-loop"]!("do the other thing", ctx);
		expect(seen.sent).toHaveLength(2); // both openings
		expect(seen.sent[1]).toContain("do the other thing");
		await flush();
		expect(seen.sent).toHaveLength(2);
		expect(seen.sent.join("\n")).not.toContain("Your last turn did not end");
		// The replacement loop itself continues normally.
		messageEnd(seen, "new loop working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(3);
	});

	test("a second settle before the first timer fires supersedes the first dispatch", async () => {
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		messageEnd(seen, "working again");
		settle(seen, ctx); // cancels the first queued continuation
		await flush();
		expect(seen.sent).toHaveLength(2); // opening + exactly one continuation
	});
});


describe("session lifecycle", () => {
	test("reload cancels stale reconciliation and same-session restart rediscovers durable activity", async () => {
		trackWatch("halt-durable", ROOT_ID);
		const first = boot();
		const ctx1 = makeCtx(first);
		await startLoop(first, ctx1);
		messageEnd(first, "working");
		settle(first, ctx1);
		await flush();
		expect(first.sent).toHaveLength(1);

		// Reload: shutdown reaches the old closure, teardown only.
		first.handlers["session_shutdown"]!({ reason: "reload" }, ctx1);

		// Give a stale reconciler every chance to fire: clear the work
		// and wait past a poll plus the full resume grace. The old
		// closure must not resume (or dispatch) into the reloaded one.
		releaseWatch("halt-durable");
		await wait(RECONCILE_POLL_MS + RESUME_GRACE_MS + 50);
		expect(first.sent).toHaveLength(1);

		// The watch is durable across reload, so re-arm it for the
		// restarted loop to rediscover.
		trackWatch("halt-durable", ROOT_ID);
		const second = boot();
		const ctx2 = makeCtx(second);
		await startLoop(second, ctx2);
		messageEnd(second, "working again");
		settle(second, ctx2);
		await flush();
		expect(second.sent).toHaveLength(1); // rediscovered the durable watch
		expect(second.statuses.get("ralph-loop")).toContain("⏸ async×1");
	});

	for (const reason of ["new", "resume", "fork"] as const) {
		test(`/${reason} stops the loop and the new session does not inherit the old watch`, async () => {
			trackWatch("halt-old", ROOT_ID);
			const seen = boot();
			const ctx = makeCtx(seen, ROOT_ID);
			await startLoop(seen, ctx);
			messageEnd(seen, "working");
			settle(seen, ctx);
			await flush();
			expect(seen.sent).toHaveLength(1);

			const nextId = `session-${reason}-new`;
			const nextCtx = makeCtx(seen, nextId);
			seen.handlers["session_start"]!({ reason, previousSessionFile: `/sessions/${ROOT_ID}.jsonl` }, nextCtx);
			await flush();
			expect(seen.sent).toHaveLength(1); // no continuation into the new session

			// A loop started in the new session sees only its own id's work.
			await startLoop(seen, nextCtx);
			messageEnd(seen, "fresh work");
			settle(seen, nextCtx);
			await flush();
			expect(seen.sent).toHaveLength(3); // opening (new loop) + continuation
		});
	}

	test("/loop-stop cancels a paused loop", async () => {
		trackWatch("halt-pre", ROOT_ID);
		const seen = boot();
		const ctx = makeCtx(seen);
		await startLoop(seen, ctx);
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		await seen.commands["loop-stop"]!("", ctx);
		releaseWatch("halt-pre");
		messageEnd(seen, "working");
		settle(seen, ctx);
		await flush();
		expect(seen.sent).toHaveLength(1);
	});
});
