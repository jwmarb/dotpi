/**
 * Tests for scripts/pi-web/abort.ts — the lighter verb.
 *
 * Abort is one `esc` (`app.interrupt`, the measured `agent send-keys <pane>
 * esc` form) with exactly one gate: a JSONL-detected questionnaire owns Esc
 * there (D10 — the modal's cancel button is that verb's home), so abort is
 * refused and the pane is not touched.
 *
 * Run from the repo root: `bun test scripts/pi-web/abort.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { QUESTIONNAIRE_TOOL } from "../../agent/extensions/lib/prompt-inputs.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { abortArgs, abortRun } from "./abort.js";
import type { AbortEffects } from "./abort.js";
import type { SocketReply } from "./herdr-socket.js";
import { createInjectQueue } from "./queue.js";

const TS = "2026-12-17T00:00:00.000Z";
const ok: SocketReply = { ok: true, result: { type: "ok" } };

const qCall = (): TranscriptEntry => ({
	kind: "message",
	ts: TS,
	role: "assistant",
	id: "m1",
	toolCalls: [{ id: "call_q1", name: QUESTIONNAIRE_TOOL, arguments: { questions: [{ id: "q1", prompt: "Pick", options: [{ value: "a", label: "A" }] }] } }],
});

function harness(opts: { branch?: TranscriptEntry[]; reply?: SocketReply; leased?: boolean } = {}) {
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const queue = createInjectQueue({ now: () => 0, send: () => {} });
	if (opts.leased) queue.acquire("w1:p1", "questionnaire-modal");
	const effects: AbortEffects = {
		async call(method, params) {
			calls.push({ method, params });
			return opts.reply ?? ok;
		},
		async branch() {
			return opts.branch ?? [];
		},
		...(opts.leased ? { queue } : {}),
	};
	return { effects, calls, queue };
}

describe("argv (the measured form, pinned)", () => {
	test("agent send-keys <pane> esc — herdr.ts behaviour 5, canonical `esc`", () => {
		expect(abortArgs("w5:p9")).toEqual(["agent", "send-keys", "w5:p9", "esc"]);
	});
});

describe("abort", () => {
	test("working pane: exactly one esc via pane.send_keys (the CLI fallback maps to the same verb)", async () => {
		const h = harness();
		expect(await abortRun("w1:p1", h.effects)).toEqual({ ok: true });
		expect(h.calls).toEqual([{ method: "pane.send_keys", params: { pane_id: "w1:p1", keys: ["esc"] } }]);
	});

	test("REFUSED while a questionnaire is pending — the pane is not touched (Esc there is the modal's cancel)", async () => {
		const h = harness({ branch: [qCall()] });
		const out = await abortRun("w1:p1", h.effects);
		expect(out).toMatchObject({ ok: false, code: "questionnaire-pending" });
		expect(h.calls).toHaveLength(0);
	});

	test("an ANSWERED questionnaire does not gate abort", async () => {
		const h = harness({
			branch: [
				qCall(),
				{ kind: "tool_result", ts: TS, id: "tr1", toolCallId: "call_q1" },
			],
		});
		expect((await abortRun("w1:p1", h.effects)).ok).toBe(true);
	});

	test("a leased pane refuses (D7), and the lease survives abort's refusal", async () => {
		const h = harness({ leased: true });
		expect(await abortRun("w1:p1", h.effects)).toMatchObject({ ok: false, code: "lease-held" });
		expect(h.calls).toHaveLength(0);
		expect(h.queue.busyInfo("w1:p1").owner).toBe("questionnaire-modal");
	});

	test("a herdr refusal rides out as send-failed with its code", async () => {
		const h = harness({ reply: { ok: false, code: "agent_not_found" } });
		expect(await abortRun("w1:p1", h.effects)).toMatchObject({ ok: false, code: "send-failed", reason: "agent_not_found" });
	});
});
