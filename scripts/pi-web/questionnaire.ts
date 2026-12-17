/**
 * questionnaire — D6 end to end: detect (JSONL-primary), drive (frozen keymap,
 * through the D7 queue), prove (the matching `toolResult`), fail loud.
 *
 * Detection is JSONL-primary because `blocked` is dead for pi questionnaires
 * (Phase A: 0/20 detections — every open questionnaire read `working`), so a
 * pending questionnaire is **a `questionnaire` toolCall with no matching
 * toolResult on the active branch** — the tool-name constant is imported from
 * `lib/prompt-inputs.ts` (the module that owns it), never restated.
 *
 * Delivery honours the measured contract (spikes §Step 4, C6/C7/C1b):
 *
 *   - options are rendered from the structured `arguments.questions[]`, never
 *     a terminal scrape;
 *   - the program is the frozen keymap (`keys.ts`) sent as ONE socket
 *     `pane.send_keys` call where it fits (C8: whole programs deliver 7/7 in
 *     one call — the fast path), split only where the measurement demands it
 *     (free text rides `pane.send_text`, C3);
 *   - the send runs **under the D7 queue lease**, and proof is the matching
 *     `toolResult` appearing within `DELIVERY_PROOF_MS` — `ok` from herdr is
 *     never proof (every C6-corrupting call replied `ok`);
 *   - on non-confirmation: result `unproven`, a **per-session modal-disabled
 *     flag** is set, and it fails loud. **There is no re-send path** — a
 *     dropped Enter mid-program shifts every answer after it (C7) and a blind
 *     extra Enter answers the next tab (C6) or recalls the prompt from
 *     composer history (C1b). The suite pins "sender called exactly once on
 *     unproven" — that test *is* the anti-goal.
 *
 * Cancel is its own explicit verb: one `esc` → the widget submits
 * `cancelled: true` (C4) → proven the same way. `tabTo` is never called
 * (spikes §Step 4 › surprises #2).
 *
 * All effects are injected (`call`, `branch`, `sleep`, `now`, `queue`), so the
 * whole contract is unit-tested with no live herdr and no real timers.
 *
 * @module scripts/pi-web/questionnaire
 */
import { QUESTIONNAIRE_TOOL } from "../../agent/extensions/lib/prompt-inputs.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import type { SocketReply } from "./herdr-socket.js";
import { cancelProgram, keyProgramFor, validateAnswers } from "./keys.js";
import type { AnswerTarget, KeymapQuestion, KeySegment } from "./keys.js";
import type { PaneInjectQueue } from "./queue.js";

/**
 * Proof window after the completing Enter. Measured toolResult latency is
 * 16–77 ms (median 17); 30 s is ~400× headroom, and the gate staying long is
 * the honest shape of "the fast answer is: not delivered yet" (spikes §Step 4).
 */
export const DELIVERY_PROOF_MS = 30_000;

/** How often the proof loop re-reads the branch. */
export const PROOF_POLL_MS = 500;

/** Lease slack over the proof window, so the lease outlives the proof, not the reverse. */
export const LEASE_SLACK_MS = 5_000;

/** One rendered option (ask-user's `QuestionOption`). */
export interface QuestionOption {
	readonly value: string;
	readonly label: string;
	readonly description?: string;
}

/** One rendered question, normalised the ask-user way (`label` falls back to `Q{i+1}`, `allowOther` defaults true). */
export interface QuestionnaireQuestion extends KeymapQuestion {
	readonly label: string;
	readonly allowOther: boolean;
}

/** A questionnaire the transcript says is open: the tool call drives the modal; its id drives the proof. */
export interface PendingQuestionnaire {
	readonly toolCallId: string;
	/** Parsed `arguments.questions[]`; `[]` when the call's arguments are unusable (pending is still true — the pane is owned). */
	readonly questions: readonly QuestionnaireQuestion[];
	readonly ts: string;
}

/** The delivery contract's three outcomes (plus refusal codes). */
export type DeliveryResult = "delivered" | "cancelled" | "unproven";

export type AnswerOutcome =
	| { ok: true; result: DeliveryResult }
	| {
			ok: false;
			code: "modal-disabled" | "no-questionnaire" | "bad-answers" | "lease-held" | "send-failed" | "unproven";
			reason?: string;
			detail?: string;
	  };

/** Everything the bridge touches outside itself; the daemon wires these to the socket, the tailer, and the queue. */
export interface QuestionnaireEffects {
	/** The herdr call seam (`herdr-socket`'s `call`): `pane.send_keys` / `pane.send_text`. */
	call(method: string, params: Record<string, unknown>): Promise<SocketReply>;
	/** The active branch of the session's transcript (tailer + `parseTranscript` + `activeBranch`, by the caller). */
	branch(): Promise<readonly TranscriptEntry[]>;
	sleep(ms: number): Promise<void>;
	now(): number;
	/** The D7 queue: every keystroke program runs under its lease (everything mutating goes through the queue). */
	queue: PaneInjectQueue;
	log?(message: string): void;
}

// ---------------------------------------------------------------------------
// Detection (pure)
// ---------------------------------------------------------------------------

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const str = (rec: Record<string, unknown>, key: string): string | undefined =>
	typeof rec[key] === "string" ? (rec[key] as string) : undefined;

/** `arguments.questions[]` parsed defensively; `null` when the shape is not a questionnaire we can render. */
export function parseQuestions(args: unknown): QuestionnaireQuestion[] | null {
	const rec = asRecord(args);
	const raw = rec?.questions;
	if (!Array.isArray(raw) || raw.length === 0) return null;
	const questions: QuestionnaireQuestion[] = [];
	for (let i = 0; i < raw.length; i++) {
		const q = asRecord(raw[i]);
		if (!q) return null;
		const id = str(q, "id") ?? `Q${i + 1}`;
		if (!Array.isArray(q.options)) return null;
		const options: QuestionOption[] = [];
		for (const rawOpt of q.options) {
			const o = asRecord(rawOpt);
			const label = o ? str(o, "label") : undefined;
			if (!o || label === undefined) return null;
			const description = str(o, "description");
			options.push({ value: str(o, "value") ?? label, label, ...(description !== undefined ? { description } : {}) });
		}
		if (options.length === 0) return null;
		questions.push({
			id,
			label: str(q, "label") ?? `Q${i + 1}`,
			...(str(q, "prompt") !== undefined ? { prompt: str(q, "prompt") } : {}),
			options,
			allowOther: q.allowOther !== false, // ask-user's default, spelled once
		});
	}
	return questions;
}

/**
 * The newest `questionnaire` toolCall with no matching toolResult on `branch`,
 * or `null`. JSONL-primary by mandate (0/20 `blocked` readings — the status is
 * not the signal); the branch scoping is what keeps an abandoned-branch
 * questionnaire from gating the live pane.
 */
export function pendingQuestionnaire(branch: readonly TranscriptEntry[]): PendingQuestionnaire | null {
	const answered = new Set<string>();
	for (const entry of branch) {
		if (entry.kind === "tool_result" && entry.toolCallId !== undefined) answered.add(entry.toolCallId);
	}
	let pending: PendingQuestionnaire | null = null;
	for (const entry of branch) {
		if (entry.kind !== "message" || entry.role !== "assistant" || !entry.toolCalls) continue;
		for (const call of entry.toolCalls) {
			if (call.name !== QUESTIONNAIRE_TOOL || answered.has(call.id)) continue;
			const questions = parseQuestions(call.arguments);
			pending = { toolCallId: call.id, questions: questions ?? [], ts: entry.ts };
		}
	}
	return pending;
}

/** True when `branch` carries an answered toolResult for `toolCallId` — the delivery proof. */
export function toolResultPresent(branch: readonly TranscriptEntry[], toolCallId: string): boolean {
	return branch.some((entry) => entry.kind === "tool_result" && entry.toolCallId === toolCallId);
}

// ---------------------------------------------------------------------------
// The bridge (per pane: queue lease + proof loop + modal-disabled latch)
// ---------------------------------------------------------------------------

export interface QuestionnaireBridge {
	/** JSONL-primary detection for this pane. */
	pending(): Promise<PendingQuestionnaire | null>;
	/** True once a delivery went `unproven`: the modal is disabled until the owner clears it (D6 fail-loud). */
	modalDisabled(): boolean;
	clearModalDisabled(): void;
	/** Answer the pending questionnaire. `answers[i]` targets question `i` (0-based option, or free text). */
	answer(answers: readonly AnswerTarget[]): Promise<AnswerOutcome>;
	/** The explicit cancel button: one `esc`, proven the same way (the UI puts its own confirm in front). */
	cancel(): Promise<AnswerOutcome>;
}

/** Flatten a segment program into the calls to make, coalescing contiguous keys (the C8 one-call fast path). */
function sendPlan(segments: readonly KeySegment[]): { method: "keys" | "text"; keys?: string[]; text?: string }[] {
	const plan: { method: "keys" | "text"; keys?: string[]; text?: string }[] = [];
	for (const segment of segments) {
		if (segment.kind === "text") {
			plan.push({ method: "text", text: segment.text });
			continue;
		}
		const last = plan[plan.length - 1];
		if (last && last.method === "keys") last.keys = [...(last.keys ?? []), ...segment.keys];
		else plan.push({ method: "keys", keys: [...segment.keys] });
	}
	return plan;
}

export function createQuestionnaireBridge(paneId: string, effects: QuestionnaireEffects): QuestionnaireBridge {
	// Per-session modal-disabled latch (D6): set on `unproven`, cleared only by the owner.
	let modalDisabled = false;

	const prove = async (toolCallId: string, startedAt: number): Promise<DeliveryResult> => {
		for (;;) {
			const branch = await effects.branch();
			if (toolResultPresent(branch, toolCallId)) return "delivered";
			if (effects.now() - startedAt >= DELIVERY_PROOF_MS) return "unproven";
			await effects.sleep(PROOF_POLL_MS);
		}
	};

	/** Run a segment program: ONE call per plan entry, under the lease. Never re-runs (the anti-goal). */
	const run = async (
		segments: readonly KeySegment[],
		owner: string,
		outcomeOnProof: DeliveryResult,
		opts: { bypassModalDisabled?: boolean } = {},
	): Promise<AnswerOutcome> => {
		if (modalDisabled && !opts.bypassModalDisabled) return { ok: false, code: "modal-disabled" };
		const branch = await effects.branch();
		const pending = pendingQuestionnaire(branch);
		if (!pending) return { ok: false, code: "no-questionnaire" };

		const acquired = effects.queue.acquire(paneId, owner, { ttlMs: DELIVERY_PROOF_MS + LEASE_SLACK_MS });
		if (!acquired.ok) {
			return { ok: false, code: "lease-held", reason: `pane ${paneId} is leased to ${acquired.holder} (D7 arbitration)` };
		}
		try {
			const startedAt = effects.now();
			for (const step of sendPlan(segments)) {
				const reply: SocketReply =
					step.method === "keys"
						? await effects.call("pane.send_keys", { pane_id: paneId, keys: step.keys })
						: await effects.call("pane.send_text", { pane_id: paneId, text: step.text });
				if (!reply.ok) return { ok: false, code: "send-failed", reason: reply.code, detail: reply.message };
			}
			const proof = await prove(pending.toolCallId, startedAt);
			if (proof === "unproven") {
				modalDisabled = true; // fail loud: the UI must stop offering taps into an unproven state
				effects.log?.(
					`questionnaire ${pending.toolCallId} on ${paneId}: UNPROVEN after ${DELIVERY_PROOF_MS}ms — modal disabled, no re-send (a blind retry is the C6/C7/C1b corruption class)`,
				);
				return { ok: false, code: "unproven", reason: "delivery unproven: the toolResult never appeared within the proof window" };
			}
			return { ok: true, result: outcomeOnProof };
		} finally {
			effects.queue.release(paneId, owner);
		}
	};

	return {
		async pending() {
			return pendingQuestionnaire(await effects.branch());
		},
		modalDisabled: () => modalDisabled,
		clearModalDisabled: () => {
			modalDisabled = false;
		},
		async answer(answers) {
			const branch = await effects.branch();
			const pending = pendingQuestionnaire(branch);
			if (!pending) return { ok: false, code: "no-questionnaire" };
			if (pending.questions.length === 0) {
				return { ok: false, code: "bad-answers", detail: "the pending questionnaire's arguments.questions[] is unparseable — nothing renderable to answer" };
			}
			const invalid = validateAnswers(pending.questions, answers);
			if (invalid) return { ok: false, code: "bad-answers", detail: invalid };
			// The questions render from JSONL (never a scrape); the program is the frozen keymap.
			return run(keyProgramFor(pending.questions, answers), `questionnaire:${pending.toolCallId}`, "delivered");
		},
		async cancel() {
			const branch = await effects.branch();
			const pending = pendingQuestionnaire(branch);
			if (!pending) return { ok: false, code: "no-questionnaire" };
			// Cancel is the escape hatch, so it runs even with the modal disabled: one `esc`
			// cannot shift answers (it has none), and it is how the owner gets out of an
			// unproven questionnaire. The UI's confirm sheet sits in front of it.
			return run([{ kind: "keys", keys: cancelProgram() }], `questionnaire-cancel:${pending.toolCallId}`, "cancelled", { bypassModalDisabled: true });
		},
	};
}
