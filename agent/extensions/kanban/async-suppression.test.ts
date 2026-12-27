/**
 * Async-reminder suppression for the kanban settle guard: while the current
 * root session owns pending async work (here, a tagged `on_halt` watch), the
 * `agent_before_settle` handler must return without calling `nudgeFor`, so it
 * neither emits a reminder nor consumes the `nudged` signature for the
 * board state. Once the watch is released the same settle must produce the
 * ordinary `kanban-reminder`.
 *
 * Run from the repo root: `bun test agent/extensions/kanban/async-suppression.test.ts`
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { releaseWatch, resetWatchesForTesting, trackWatch } from "../lib/on-halt-watches.js";
import { resetSessionAsyncForTesting } from "../lib/session-async.js";
import type * as LibModule from "./lib.js";

// Captured before the mock is installed: `mock.module` rewrites the namespace
// object itself, so a snapshot taken afterwards would be the mock (and recurse).
const realLibExports = { ...(await import("./lib.js")) };
const realNudgeFor: typeof LibModule.nudgeFor = realLibExports.nudgeFor;

let nudgeCalls = 0;

/** Counting wrapper over the real `nudgeFor`: delegates, so behavior is unchanged. */
mock.module("./lib.js", () => ({
	...realLibExports,
	nudgeFor: (state: Parameters<typeof realNudgeFor>[0], runs: Parameters<typeof realNudgeFor>[1]) => {
		nudgeCalls++;
		return realNudgeFor(state, runs);
	},
}));

const SESSION_ID = "root-async";
const OTHER_SESSION_ID = "root-other";

interface Registered {
	toolObjs: Array<{
		name: string;
		execute?: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => unknown;
	}>;
	handlers: Record<string, (...args: unknown[]) => unknown>;
}

/** A stub API that records what a factory registers, and nothing else. */
function stubApi(): { api: ExtensionAPI; seen: Registered } {
	const seen: Registered = { toolObjs: [], handlers: {} };
	const api = {
		registerTool: (tool: Registered["toolObjs"][number]) => {
			seen.toolObjs.push(tool);
		},
		registerCommand: () => {},
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			seen.handlers[event] = handler;
		},
	} as unknown as ExtensionAPI;
	return { api, seen };
}

const savedRunId = process.env.PI_SUBAGENT_RUN_ID;
const savedRootSessionId = process.env.PI_SUBAGENT_ROOT_SESSION_ID;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
let isolatedAgentDir: string | undefined;

beforeEach(() => {
	delete process.env.PI_SUBAGENT_RUN_ID;
	delete process.env.PI_SUBAGENT_ROOT_SESSION_ID;
	// Hermetic probe: `index.ts` calls `probeSessionAsync(rootSessionId)` with
	// no options, which resolves the runs dir from `PI_CODING_AGENT_DIR` at
	// call time. Point it at a fresh, empty temp agent dir so no real
	// `subagent-runs` record (e.g. one tagged with SESSION_ID) can suppress
	// or mask a control; `resetSessionAsyncForTesting` below drops any
	// cached classification left from a previous dir.
	isolatedAgentDir = mkdtempSync(join(tmpdir(), "kanban-async-suppression-"));
	process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
	nudgeCalls = 0;
	resetWatchesForTesting();
	resetSessionAsyncForTesting();
});

afterEach(() => {
	if (savedRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
	else process.env.PI_SUBAGENT_RUN_ID = savedRunId;
	if (savedRootSessionId === undefined) delete process.env.PI_SUBAGENT_ROOT_SESSION_ID;
	else process.env.PI_SUBAGENT_ROOT_SESSION_ID = savedRootSessionId;
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (isolatedAgentDir !== undefined) {
		rmSync(isolatedAgentDir, { recursive: true, force: true });
		isolatedAgentDir = undefined;
	}
	resetWatchesForTesting();
	resetSessionAsyncForTesting();
});

afterAll(() => {
	// Restore the process-wide module mock so later suites see the real lib.js.
	mock.module("./lib.js", () => realLibExports);
});

/** Boot a fresh kanban instance and add one actionable card to its board. */
async function bootWithCard(): Promise<Registered> {
	const { api, seen } = stubApi();
	(await import("./index.js")).default(api);
	const tool = seen.toolObjs.find((t) => t.name === "kanban")!;
	await tool.execute!("t1", { op: "add", titles: ["a card"] }, undefined, undefined, { hasUI: false });
	return seen;
}

type SettleResult = { entries: Array<{ type: string; customType?: string }>; continue: boolean } | undefined;

function settle(seen: Registered, ctx?: unknown): Promise<SettleResult> {
	const handler = seen.handlers["agent_before_settle"]!;
	return handler({ outcome: "completed", entries: [] }, ctx) as Promise<SettleResult>;
}

const sessionCtx = { sessionManager: { getSessionId: () => SESSION_ID } };
const throwingSessionCtx = {
	sessionManager: {
		getSessionId: () => {
			throw new Error("session manager unavailable");
		},
	},
};
const invalidSessionCtx = { sessionManager: { getSessionId: () => "not a session id!" } };

/** Seed a running on-disk record owned by SESSION_ID in the isolated agent dir. */
function seedRunningDiskRecord(runId = "sub-abcd"): void {
	if (isolatedAgentDir === undefined) {
		throw new Error("beforeEach did not isolate PI_CODING_AGENT_DIR");
	}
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
			rootSessionId: SESSION_ID,
		}),
	);
}

describe("kanban async suppression", () => {
	test("pending async work suppresses the reminder without consuming the nudged signature", async () => {
		const seen = await bootWithCard();

		trackWatch("halt-1", SESSION_ID);
		const suppressed = await settle(seen, sessionCtx);
		expect(suppressed).toBeUndefined();
		expect(suppressed?.entries).toBeUndefined();
		expect(suppressed?.continue).toBeUndefined();
		expect(nudgeCalls).toBe(0);

		releaseWatch("halt-1");
		const result = await settle(seen, sessionCtx);
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "kanban-reminder" });
		expect(nudgeCalls).toBe(1);
	});

	test("zero activity keeps ordinary reminder behavior", async () => {
		const seen = await bootWithCard();

		const result = await settle(seen, sessionCtx);
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "kanban-reminder" });
		expect(nudgeCalls).toBe(1);
	});

	test("a running disk record in the isolated runs dir suppresses the reminder", async () => {
		const seen = await bootWithCard();

		seedRunningDiskRecord();
		const suppressed = await settle(seen, sessionCtx);
		expect(suppressed).toBeUndefined();
		expect(nudgeCalls).toBe(0);
	});

	test("a watch owned by another session does not suppress the reminder", async () => {
		const seen = await bootWithCard();

		trackWatch("halt-foreign", OTHER_SESSION_ID);
		const result = await settle(seen, sessionCtx);
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "kanban-reminder" });
		expect(nudgeCalls).toBe(1);
	});

	test("missing session context fails open to the ordinary reminder", async () => {
		const seen = await bootWithCard();

		const result = await settle(seen);
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "kanban-reminder" });
		expect(nudgeCalls).toBe(1);
	});

	test("a throwing getSessionId fails open to the ordinary reminder", async () => {
		const seen = await bootWithCard();

		const result = await settle(seen, throwingSessionCtx);
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "kanban-reminder" });
		expect(nudgeCalls).toBe(1);
	});

	test("an invalid getSessionId fails open to the ordinary reminder", async () => {
		const seen = await bootWithCard();

		const result = await settle(seen, invalidSessionCtx);
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "kanban-reminder" });
		expect(nudgeCalls).toBe(1);
	});
});
