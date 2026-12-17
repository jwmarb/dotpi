/**
 * Tests for scripts/pi-web/prompt.ts — the measured delivery loop.
 *
 * No live herdr, no wall time: the clock advances through the injected
 * `sleep`, and the branch/status come from scripts. Every Phase A law the
 * module claims is pinned here:
 *
 *   - both CLI-arm argv shapes (the `waitArgs` precedent — pinned by data);
 *   - a pending questionnaire REFUSES the prompt (nothing staged, D10);
 *   - the JSONL user marker is the gold proof; a status transition from a
 *     NON-BUSY pre-state also proves;
 *   - a stale `working` FALSE-CONFIRMS NOTHING (C1b): pre=`working`, no
 *     marker ⇒ the loop exhausts at exactly 4 Enters, polls the late window
 *     WITHOUT sending, and returns `prompt-undelivered` — no 5th Enter;
 *   - confirmation stops the loop the instant it lands (enter #1 ⇒ 1 send).
 *
 * Run from the repo root: `bun test scripts/pi-web/prompt.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { QUESTIONNAIRE_TOOL } from "../../agent/extensions/lib/prompt-inputs.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import {
	ENTER_ATTEMPTS,
	ENTER_SPACING_MS,
	IDLE_PROMPT_TIMEOUT_MS,
	LATE_CONFIRM_MS,
	SETTLE_MS,
	deliverPrompt,
	promptArgs,
} from "./prompt.js";
import type { PromptEffects, PromptOutcome } from "./prompt.js";
import type { SocketReply } from "./herdr-socket.js";
import type { AgentStatus } from "./snapshot.js";
import { createInjectQueue } from "./queue.js";
import type { PaneInjectQueue } from "./queue.js";

const TS = "2026-12-17T00:00:00.000Z";
const ok: SocketReply = { ok: true, result: { type: "ok" } };

const user = (id: string): TranscriptEntry => ({ kind: "message", ts: TS, role: "user", text: `msg ${id}`, id });
const assistant = (id: string): TranscriptEntry => ({ kind: "message", ts: TS, role: "assistant", text: "ok", id });
const qCall = (callId: string): TranscriptEntry => ({
	kind: "message",
	ts: TS,
	role: "assistant",
	id: `m-${callId}`,
	toolCalls: [{ id: callId, name: QUESTIONNAIRE_TOOL, arguments: { questions: [{ id: "q1", prompt: "Pick", options: [{ value: "a", label: "A" }] }] } }],
});

interface HarnessOptions {
	preStatus?: AgentStatus | "not_found";
	/** Status values after the pre-read, one per probe; the last one repeats. */
	statusScript?: (AgentStatus | "not_found")[];
	/** Branch snapshots: [0] is the pre-read, the rest per probe; the last one repeats. */
	branchScript: TranscriptEntry[][];
	sendTextReply?: SocketReply;
	enterReply?: SocketReply;
	queue?: PaneInjectQueue;
}

function harness(opts: HarnessOptions) {
	let t = 0;
	const statuses: (AgentStatus | "not_found")[] = [opts.preStatus ?? "idle", ...(opts.statusScript ?? [])];
	const branches = opts.branchScript;
	let statusIdx = 0;
	let branchIdx = 0;
	const calls: { kind: "send_text" | "enter" | "other"; method: string; params: Record<string, unknown> }[] = [];
	const effects: PromptEffects = {
		async call(method, params) {
			calls.push({ kind: "other", method, params });
			return opts.sendTextReply ?? ok;
		},
		async cliCall(method, params) {
			calls.push({ kind: "enter", method, params });
			return opts.enterReply ?? ok;
		},
		async status() {
			const s = statuses[Math.min(statusIdx, statuses.length - 1)]!;
			statusIdx++;
			return s;
		},
		async branch() {
			const b = branches[Math.min(branchIdx, branches.length - 1)]!;
			branchIdx++;
			return b;
		},
		async sleep(ms) {
			t += ms;
		},
		now: () => t,
		...(opts.queue ? { queue: opts.queue } : {}),
	};
	return {
		effects,
		calls,
		enters: () => calls.filter((c) => c.kind === "enter"),
		now: () => t,
	};
}

describe("CLI-arm argv (pinned as data, the waitArgs precedent)", () => {
	test("idle arm: --wait --until working --timeout (herdr.ts promptAgent's shape)", () => {
		expect(promptArgs("w5:p9", "hello world", "idle")).toEqual([
			"agent", "prompt", "w5:p9", "hello world", "--wait", "--until", "working", "--timeout", String(IDLE_PROMPT_TIMEOUT_MS),
		]);
	});
	test("queued arm: the plain form (mid-run input the agent queues itself)", () => {
		expect(promptArgs("w5:p9", "steer left", "queued")).toEqual(["agent", "prompt", "w5:p9", "steer left"]);
	});
});

describe("D10 gate", () => {
	test("a pending questionnaire REFUSES the prompt — nothing is staged, no Enter is sent", async () => {
		const h = harness({ branchScript: [[user("u1"), qCall("call_q1")]] });
		const out = await deliverPrompt("w1:p1", "typed into a questionnaire", h.effects);
		expect(out).toMatchObject({ ok: false, code: "questionnaire-pending" });
		expect(h.calls).toHaveLength(0); // the pane is untouched: the questionnaire owns it
	});
});

describe("delivery loop (recipe: send_text → settle → CLI Enter ×4 → verify → stop)", () => {
	test("JSONL marker on Enter #1 confirms and STOPS the loop — exactly one Enter", async () => {
		const h = harness({
			branchScript: [[user("u1")], [user("u1"), assistant("a1"), user("u2")]], // u2 = the new user entry
		});
		const out = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out).toEqual({ ok: true, proof: "jsonl-marker", entersSent: 1 });
		expect(h.enters()).toHaveLength(1); // stop the instant delivery is confirmed
		expect(h.calls[0]).toMatchObject({ method: "pane.send_text", params: { pane_id: "w1:p1", text: "hello" } });
		expect(h.enters()[0]).toMatchObject({ method: "pane.send_keys", params: { keys: ["enter"] } }); // the CLI arm (herdr-socket maps it to `agent send-keys`)
		expect(h.now()).toBe(SETTLE_MS + ENTER_SPACING_MS);
	});

	test("status transition idle→working also proves (pre-state non-busy)", async () => {
		const h = harness({
			preStatus: "idle",
			statusScript: ["idle", "working"], // probe#1, probe#2 (the pre-read consumed the default preStatus)
			branchScript: [[user("u1")]],
		});
		const out = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out).toMatchObject({ ok: true, proof: "status-transition", entersSent: 2 });
	});

	test("a stale `working` false-confirms NOTHING (C1b): exactly 4 Enters, late window WITHOUT sending, loud undelivered", async () => {
		const h = harness({
			preStatus: "working", // pane left busy by the previous case
			statusScript: ["working"], // and it never transitions
			branchScript: [[user("u1")]], // and no marker ever appears
		});
		const out = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out).toMatchObject({ ok: false, code: "prompt-undelivered", entersSent: ENTER_ATTEMPTS });
		expect(h.enters()).toHaveLength(ENTER_ATTEMPTS); // the bound is the bound: never a 5th
		// settle + 4 spacings + the late window — all spent POLLING, not sending.
		expect(h.now()).toBeGreaterThanOrEqual(SETTLE_MS + ENTER_ATTEMPTS * ENTER_SPACING_MS + LATE_CONFIRM_MS);
	});

	test("a late turn-start inside the 20 s send-free window counts as success", async () => {
		const h = harness({
			preStatus: "idle",
			statusScript: ["idle", "idle", "idle", "idle", "idle", "working"], // transitions after the 4th probe
			branchScript: [[user("u1")]],
		});
		const out = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out).toMatchObject({ ok: true, proof: "status-transition", entersSent: ENTER_ATTEMPTS });
		expect(h.enters()).toHaveLength(ENTER_ATTEMPTS); // the late window sends nothing
	});

	test("send_text failing (pane_not_found) aborts before any Enter", async () => {
		const h = harness({ branchScript: [[user("u1")]], sendTextReply: { ok: false, code: "pane_not_found" } });
		const out = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out).toMatchObject({ ok: false, code: "send-failed", reason: "pane_not_found" });
		expect(h.enters()).toHaveLength(0);
	});

	test("the agent disappearing mid-loop is `agent-gone`, not undelivered", async () => {
		const h = harness({
			preStatus: "idle",
			statusScript: ["not_found"], // probe#1 already sees the pane gone
			branchScript: [[user("u1")]],
		});
		const out = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out).toMatchObject({ ok: false, code: "agent-gone", entersSent: 1 });
	});
});

describe("D7 queue", () => {
	test("a leased pane refuses the prompt (lease-held), sending nothing", async () => {
		const q = createInjectQueue({ now: () => 0, send: () => {} });
		q.acquire("w1:p1", "human-typing");
		const h = harness({ branchScript: [[user("u1")]], queue: q });
		const out: PromptOutcome = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out).toMatchObject({ ok: false, code: "lease-held" });
		expect(h.calls).toHaveLength(0);
	});

	test("the delivery lease is released on the undelivered path too", async () => {
		let t = 0;
		const q = createInjectQueue({ now: () => t, send: () => {} });
		const h = harness({ preStatus: "working", statusScript: ["working"], branchScript: [[user("u1")]], queue: q });
		const out = await deliverPrompt("w1:p1", "hello", h.effects);
		expect(out.ok).toBe(false);
		expect(q.busyInfo("w1:p1").busy).toBe(false);
	});
});
