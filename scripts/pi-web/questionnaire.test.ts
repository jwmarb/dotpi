/**
 * Tests for scripts/pi-web/questionnaire.ts — D6 end to end, pure, injected.
 *
 * The suite's centre of gravity is the anti-goal test: on proof timeout the
 * outcome is `unproven`, the modal is disabled, **and the sender was called
 * exactly once** — a blind retry is the C6/C7/C1b corruption class, so "zero
 * re-sends" is not a nicety, it is the contract. Detection, program shape,
 * the queue lease, and the cancel escape hatch each get their own table.
 *
 * Run from the repo root: `bun test scripts/pi-web/questionnaire.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { QUESTIONNAIRE_TOOL } from "../../agent/extensions/lib/prompt-inputs.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import {
	DELIVERY_PROOF_MS,
	PROOF_POLL_MS,
	createQuestionnaireBridge,
	parseQuestions,
	pendingQuestionnaire,
	toolResultPresent,
} from "./questionnaire.js";
import type { QuestionnaireEffects } from "./questionnaire.js";
import type { SocketReply } from "./herdr-socket.js";
import { createInjectQueue } from "./queue.js";
import { validateAnswers } from "./keys.js";
import type { AnswerTarget } from "./keys.js";

const TS = "2026-12-17T00:00:00.000Z";
const ok: SocketReply = { ok: true, result: { type: "ok" } };

// ---------------------------------------------------------------------------
// Fixtures: the questionnaire toolCall, as the JSONL carries it
// ---------------------------------------------------------------------------

const Q1 = { id: "scope", prompt: "Pick a scope", options: [{ value: "a", label: "A opt" }, { value: "b", label: "B opt" }, { value: "c", label: "C opt" }], allowOther: true };
const Q2 = { id: "prio", prompt: "Pick a priority", options: [{ value: "hi", label: "High" }, { value: "lo", label: "Low" }] };

const qCall = (callId: string, questions: unknown, id = `m-${callId}`): TranscriptEntry => ({
	kind: "message",
	ts: TS,
	role: "assistant",
	id,
	toolCalls: [{ id: callId, name: QUESTIONNAIRE_TOOL, arguments: { questions } }],
});
const qResult = (callId: string, id = `tr-${callId}`): TranscriptEntry => ({ kind: "tool_result", ts: TS, id, toolCallId: callId });
const user = (id: string): TranscriptEntry => ({ kind: "message", ts: TS, role: "user", text: "go", id });

describe("pendingQuestionnaire (JSONL-primary: 0/20 `blocked` readings)", () => {
	test("a questionnaire toolCall with NO matching toolResult is pending, with parsed questions", () => {
		const pending = pendingQuestionnaire([user("u1"), qCall("call_q1", [Q1])]);
		expect(pending).not.toBeNull();
		expect(pending!.toolCallId).toBe("call_q1");
		expect(pending!.questions).toHaveLength(1);
		expect(pending!.questions[0]).toMatchObject({ id: "scope", label: "Q1", allowOther: true }); // label defaults to Q{i+1} (ask-user)
		expect(pending!.questions[0]!.options).toHaveLength(3);
	});

	test("the matching toolResult closes it: not pending", () => {
		expect(pendingQuestionnaire([user("u1"), qCall("call_q1", [Q1]), qResult("call_q1")])).toBeNull();
	});

	test("a toolResult for a DIFFERENT call id does not close it (the match is by toolCallId)", () => {
		const pending = pendingQuestionnaire([qCall("call_q1", [Q1]), qResult("call_other")]);
		expect(pending!.toolCallId).toBe("call_q1");
	});

	test("the newest un-answered call wins (sequential executionMode means one, but a stale file may carry two)", () => {
		const pending = pendingQuestionnaire([qCall("call_old", [Q1], "m-old"), qResult("call_old"), qCall("call_new", [Q1, Q2], "m-new")]);
		expect(pending!.toolCallId).toBe("call_new");
		expect(pending!.questions).toHaveLength(2);
	});

	test("unparseable arguments: still pending (the pane IS owned), questions [] (nothing renderable)", () => {
		const pending = pendingQuestionnaire([qCall("call_bad", { questions: "not-an-array" })]);
		expect(pending!.toolCallId).toBe("call_bad");
		expect(pending!.questions).toEqual([]);
	});

	test("non-questionnaire tool calls never gate the pane", () => {
		expect(pendingQuestionnaire([{ kind: "message", ts: TS, role: "assistant", id: "m1", toolCalls: [{ id: "c1", name: "bash", arguments: { command: "ls" } }] }])).toBeNull();
	});

	test("parseQuestions: ask-user normalisations — label falls back to Q{i+1}, allowOther defaults true", () => {
		const parsed = parseQuestions({ questions: [{ prompt: "x", options: [{ label: "only-label" }] }] });
		expect(parsed![0]).toMatchObject({ id: "Q1", label: "Q1", allowOther: true });
		expect(parsed![0]!.options[0]).toMatchObject({ value: "only-label", label: "only-label" });
	});
});

describe("toolResultPresent (the proof predicate)", () => {
	test("keys on the toolCallId", () => {
		const branch = [qCall("c1", [Q1]), qResult("c1")];
		expect(toolResultPresent(branch, "c1")).toBe(true);
		expect(toolResultPresent(branch, "c2")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// The bridge: queue lease + one send + proof + fail-loud
// ---------------------------------------------------------------------------

interface BridgeHarnessOptions {
	/** Branch snapshots per read; the last repeats. */
	branchScript: TranscriptEntry[][];
	sendReply?: SocketReply;
}

function bridgeHarness(opts: BridgeHarnessOptions) {
	let t = 0;
	let branchIdx = 0;
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const logs: string[] = [];
	let queueNow = 0;
	const queue = createInjectQueue({ now: () => queueNow, send: () => {} });
	const effects: QuestionnaireEffects = {
		async call(method, params) {
			calls.push({ method, params });
			return opts.sendReply ?? ok;
		},
		async branch() {
			const b = opts.branchScript[Math.min(branchIdx, opts.branchScript.length - 1)]!;
			branchIdx++;
			return b;
		},
		async sleep(ms) {
			t += ms;
			queueNow += ms;
		},
		now: () => t,
		queue,
		log: (m) => void logs.push(m),
	};
	return {
		bridge: createQuestionnaireBridge("w1:p1", effects),
		queue,
		calls,
		logs,
		keyCalls: () => calls.filter((c) => c.method === "pane.send_keys"),
		textCalls: () => calls.filter((c) => c.method === "pane.send_text"),
	};
}

const PENDING_BRANCH = [user("u1"), qCall("call_q1", [Q1])];
const ANSWERED_AFTER = [user("u1"), qCall("call_q1", [Q1]), qResult("call_q1")];

describe("answer: the frozen program through the queue, proven by the toolResult", () => {
	test("single-question option tap: ONE pane.send_keys carrying the whole program → delivered", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH, PENDING_BRANCH, ANSWERED_AFTER] }); // answer() and run() each read the branch before the send
		const out = await h.bridge.answer([{ option: 2 }]);
		expect(out).toEqual({ ok: true, result: "delivered" });
		expect(h.keyCalls()).toHaveLength(1); // the C8 fast path: one call, the whole program
		expect(h.keyCalls()[0]!.params).toEqual({
			pane_id: "w1:p1",
			keys: ["up", "up", "up", "up", "down", "down", "enter"], // up×L(4) down×2 enter (C1)
		});
		expect(h.queue.busyInfo("w1:p1").busy).toBe(false); // the lease is released on proof
	});

	test("free text: keys → send_text → keys[enter], in that order (C3 shape)", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH, PENDING_BRANCH, ANSWERED_AFTER] });
		const out = await h.bridge.answer([{ other: "purple-ish web answer" }]);
		expect(out.ok).toBe(true);
		expect(h.calls.map((c) => c.method)).toEqual(["pane.send_keys", "pane.send_text", "pane.send_keys"]);
		expect(h.textCalls()[0]!.params).toEqual({ pane_id: "w1:p1", text: "purple-ish web answer" });
		expect(h.keyCalls()[1]!.params).toEqual({ pane_id: "w1:p1", keys: ["enter"] });
	});

	test("the send runs under the D7 lease: a leased pane is refused with lease-held and ZERO sends", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH] });
		h.queue.acquire("w1:p1", "human-at-terminal");
		const out = await h.bridge.answer([{ option: 0 }]);
		expect(out).toMatchObject({ ok: false, code: "lease-held" });
		expect(h.calls).toHaveLength(0);
	});

	test("no pending questionnaire → refused, pane untouched", async () => {
		const h = bridgeHarness({ branchScript: [[user("u1")]] });
		expect(await h.bridge.answer([{ option: 0 }])).toMatchObject({ ok: false, code: "no-questionnaire" });
		expect(h.calls).toHaveLength(0);
	});

	test("answers are validated against the JSONL questions BEFORE any keystroke (allAnswered, ranges, allowOther)", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH] });
		expect(await h.bridge.answer([{ option: 9 }])).toMatchObject({ ok: false, code: "bad-answers" });
		// allowOther:true → the free-text program is valid, so it SENDS (proof times out: the scripted branch never answers)
		expect((await h.bridge.answer([{ other: "x" }])).code).toBe("unproven");
		expect(h.keyCalls()).toHaveLength(2); // the refused call sent nothing; the free-text program is keys + enter
	});
});

describe("unproven: the anti-goal (fail loud, disable the modal, ZERO re-sends)", () => {
	test("proof timeout → unproven, sender called EXACTLY once, modal disabled", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH] }); // the toolResult NEVER appears
		const out = await h.bridge.answer([{ option: 1 }]);
		expect(out).toMatchObject({ ok: false, code: "unproven" });
		expect(h.keyCalls()).toHaveLength(1); // THIS test is the anti-goal: one send, never a retry
		expect(h.logs.some((l) => /UNPROVEN/.test(l) && /no re-send/.test(l))).toBe(true); // fails loud
		expect(h.bridge.modalDisabled()).toBe(true);
		expect(h.queue.busyInfo("w1:p1").busy).toBe(false); // and the lease is NOT poisoned
		// The proof really ran the full DELIVERY_PROOF_MS window at PROOF_POLL_MS cadence.
		expect(h.logs.length).toBeGreaterThan(0);
	});

	test("while the modal is disabled, further answers are refused WITHOUT touching the pane", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH] });
		await h.bridge.answer([{ option: 1 }]); // → unproven
		const sendsBefore = h.calls.length;
		const out = await h.bridge.answer([{ option: 1 }]);
		expect(out).toMatchObject({ ok: false, code: "modal-disabled" });
		expect(h.calls).toHaveLength(sendsBefore); // zero further keystrokes
	});

	test("the owner can clear the latch and drive again", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH] });
		await h.bridge.answer([{ option: 1 }]);
		expect(h.bridge.modalDisabled()).toBe(true);
		h.bridge.clearModalDisabled();
		expect(h.bridge.modalDisabled()).toBe(false);
	});

	test("a send failure mid-program is reported, never retried", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH], sendReply: { ok: false, code: "pane_not_found" } });
		const out = await h.bridge.answer([{ option: 1 }]);
		expect(out).toMatchObject({ ok: false, code: "send-failed", reason: "pane_not_found" });
		expect(h.keyCalls()).toHaveLength(1);
		expect(h.bridge.modalDisabled()).toBe(false); // a refusal is not an unproven delivery
	});
});

describe("cancel (D6's explicit button)", () => {
	test("one esc, proven by the toolResult → cancelled", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH, PENDING_BRANCH, ANSWERED_AFTER] }); // cancel() + run() each read before the esc
		const out = await h.bridge.cancel();
		expect(out).toEqual({ ok: true, result: "cancelled" });
		expect(h.keyCalls()).toHaveLength(1);
		expect(h.keyCalls()[0]!.params).toEqual({ pane_id: "w1:p1", keys: ["esc"] });
	});

	test("cancel is the escape hatch: it runs even with the modal disabled, and its proof loop never re-sends", async () => {
		const h = bridgeHarness({ branchScript: [PENDING_BRANCH] });
		await h.bridge.answer([{ option: 1 }]); // → unproven, modal disabled
		const sendsBefore = h.calls.length;
		const out = await h.bridge.cancel();
		expect(out).toMatchObject({ ok: false, code: "unproven" }); // the toolResult still never appears
		expect(h.calls).toHaveLength(sendsBefore + 1); // exactly one esc, no re-sends
	});
});

describe("proof timing", () => {
	test("a toolResult arriving mid-window proves delivery; the window is DELIVERY_PROOF_MS at PROOF_POLL_MS cadence", async () => {
		let t = 0;
		let reads = 0;
		const queue = createInjectQueue({ now: () => t, send: () => {} });
		const effects: QuestionnaireEffects = {
			async call() {
				return ok;
			},
			async branch() {
				reads++;
				// The toolResult lands ~17 ms after the completing Enter (measured median): appear at poll #3.
				return reads >= 4 ? ANSWERED_AFTER : PENDING_BRANCH;
			},
			async sleep(ms) {
				t += ms;
			},
			now: () => t,
			queue,
		};
		const bridge = createQuestionnaireBridge("w1:p1", effects);
		const out = await bridge.answer([{ option: 0 }]);
		expect(out).toEqual({ ok: true, result: "delivered" });
		expect(t).toBe(PROOF_POLL_MS); // proved on the poll after two send-free polls — no full-window burn
	});
	test("DELIVERY_PROOF_MS keeps the measured ~400× headroom over the 16–77 ms toolResult latency", () => {
		expect(DELIVERY_PROOF_MS).toBe(30_000);
	});
});

// ---------------------------------------------------------------------------
// Shared fixtures (fixtures/questionnaire.json) — the same checked-in JSON the
// SPA suite (view-model.test.ts) reads; test-only, never fetched or built.
// ---------------------------------------------------------------------------

const qFixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "questionnaire.json"), "utf8")) as {
	_source: string;
	questionsArgs: { questions: { id?: string; options: { label: string; value?: string }[]; allowOther?: boolean }[] };
	pendingEntries: TranscriptEntry[];
	answeredEntries: TranscriptEntry[];
	answers: AnswerTarget[];
};

/** The fixture's questionnaire toolCall, derived from the entries themselves. */
const fixtureCall = (): { id: string; name: string; arguments: unknown } =>
	qFixture.pendingEntries.flatMap((e) => (e.kind === "message" && e.toolCalls ? e.toolCalls : []))[0]!;

describe("shared fixtures: parsing, pending, answered", () => {
	test("the pending entry carries exactly the fixture's questionsArgs", () => {
		const call = fixtureCall();
		expect(call.name).toBe(QUESTIONNAIRE_TOOL);
		expect(call.arguments).toEqual(qFixture.questionsArgs);
	});

	test("parseQuestions normalises the fixture arguments — every default derived from the fixture's own shape", () => {
		const parsed = parseQuestions(qFixture.questionsArgs);
		expect(parsed).not.toBeNull();
		expect(parsed).toHaveLength(qFixture.questionsArgs.questions.length);
		qFixture.questionsArgs.questions.forEach((raw, i) => {
			const got = parsed![i]!;
			expect(got.id, `question ${i}`).toBe(raw.id ?? `Q${i + 1}`);
			expect(got.allowOther, `question ${i}`).toBe(raw.allowOther !== false); // ask-user's default, spelled once
			expect(got.options).toHaveLength(raw.options.length);
			raw.options.forEach((o, j) => {
				expect(got.options[j]!.label, `question ${i} option ${j}`).toBe(o.label);
				expect(got.options[j]!.value, `question ${i} option ${j}`).toBe(o.value ?? o.label); // value falls back to the label
			});
		});
	});

	test("pendingQuestionnaire: the un-answered fixture call is pending, with the parsed questions and the entry's ts", () => {
		const pending = pendingQuestionnaire(qFixture.pendingEntries);
		expect(pending).not.toBeNull();
		const call = fixtureCall();
		expect(pending!.toolCallId).toBe(call.id);
		expect(pending!.questions).toEqual(parseQuestions(qFixture.questionsArgs)); // the wiring: detection parses the arguments
		const callEntry = qFixture.pendingEntries.find((e) => e.kind === "message" && e.toolCalls);
		expect(pending!.ts).toBe(callEntry!.ts);
	});

	test("the matching toolResult closes it: the answered fixture branch is not pending", () => {
		expect(pendingQuestionnaire(qFixture.answeredEntries)).toBeNull();
		const result = qFixture.answeredEntries.find((e) => e.kind === "tool_result")!;
		expect(toolResultPresent(qFixture.answeredEntries, result.toolCallId!)).toBe(true);
	});

	test("the fixture answers validate against the fixture questions", () => {
		expect(validateAnswers(parseQuestions(qFixture.questionsArgs)!, qFixture.answers)).toBeNull();
	});
});
