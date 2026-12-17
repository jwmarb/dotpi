/**
 * prompt — the composer path, implemented as the measured recipe, not as the
 * API the design assumed (spikes §Headline; protocol §7).
 *
 * All three "obvious" prompt arms silently fail on this host: socket
 * `agent.prompt` only *stages* text, socket `pane.send_keys ["enter"]` returns
 * `{"type":"ok"}` and drops the Enter, and `pane.send_text` with a trailing
 * `\n` never submits. `ok` is NEVER proof of delivery. The recipe this module
 * encodes is the one that reproduced delivery, and it is a verify-and-retry
 * loop, not a call:
 *
 *   1. `pane.send_text {pane_id,text}` — stage, no Enter.
 *   2. Settle ~8 s (the launch race `subagent-herdr` codes around with
 *      `PROMPT_RECOVERY_ATTEMPTS`).
 *   3. CLI `herdr agent send-keys <pane> enter`, **repeated**: 4× at ~2 s.
 *      The CLI arm is mandatory: the socket Enter is the measured silent drop
 *      (`herdr-socket`'s `cliArgsFor` maps `pane.send_keys` → the agent verb).
 *   4. **Verify** — the gold standard is a NEW user entry on the active branch
 *      of the session JSONL; a status `idle|done → working` TRANSITION counts,
 *      a stale `working` does NOT (C1b: a pane left busy by the previous case
 *      false-confirmed `enter #1` and the prompt was never submitted). Stop
 *      sending the instant delivery is confirmed.
 *   5. After the 4th Enter, poll a further ~20 s **without sending** — a late
 *      turn start is success (12/42 deliveries landed on Enter #4).
 *
 * No blind re-send, ever: C1b proved a blind re-send of an answered pane
 * recalls the prompt from composer history and starts a NEW turn. When the
 * loop exhausts, the outcome is a loud `prompt_undelivered` — the daemon
 * surfaces it, it does not type again.
 *
 * D10 gate: a prompt is REFUSED (`questionnaire-pending`) while a
 * questionnaire is pending — the questionnaire owns the pane, and the JSONL
 * detection is the gate (`blocked` is dead: 0/20). Refusing is what keeps a
 * staged prompt from sitting in the composer and being Enter-recalled later.
 *
 * `promptArgs` exports the two CLI-arm argv shapes (idle `--wait` vs the
 * mid-run queued form, the herdr.ts `waitArgs` precedent: argv pinned by a
 * unit test, not by a live herdr); the executor drives the measured
 * send_text→Enter loop, which serves both arms — a mid-run pane queues the
 * input, and the JSONL marker is the proof there, since the status is already
 * `working` and cannot prove a transition.
 *
 * Every effect is injected (`call`/`cliCall`/`status`/`branch`/`sleep`/`now`),
 * so the loop — including "exactly 4 Enters, never a 5th" — is unit-tested
 * with scripted fakes and no wall time.
 *
 * @module scripts/pi-web/prompt
 */
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import type { SocketReply } from "./herdr-socket.js";
import type { AgentStatus } from "./snapshot.js";
import { pendingQuestionnaire } from "./questionnaire.js";
import type { PaneInjectQueue } from "./queue.js";

/** Stage → first Enter. Measured launch-race settle (spikes §Headline step 2). */
export const SETTLE_MS = 8_000;

/** Bounded Enter budget — 4 at ~2 s (measured: 28 confirmed @#1, 2 @#3, 12 @#4 of 42; 4 is the bound, never more). */
export const ENTER_ATTEMPTS = 4;
export const ENTER_SPACING_MS = 2_000;

/** After the 4th Enter: a send-free window where a late turn start counts as success. Fired 0/42 — a safety net, not a latency tax. */
export const LATE_CONFIRM_MS = 20_000;

/** Proof-poll cadence inside the loop. */
export const PROMPT_POLL_MS = 500;

/** The idle arm's herdr-side wait bound (herdr.ts `PROMPT_START_TIMEOUT_MS`). */
export const IDLE_PROMPT_TIMEOUT_MS = 15_000;

export type PromptMode = "idle" | "queued";

/**
 * CLI-arm argv, pinned as data (the `waitArgs` precedent). The idle arm is
 * herdr.ts `promptAgent`'s shape (`--wait --until working`, whose stall code
 * is the structured "Enter was lost" signal); the queued arm is `sendPrompt`'s
 * plain form — the mid-run input the agent queues itself.
 */
export function promptArgs(paneId: string, text: string, mode: PromptMode): string[] {
	return mode === "idle"
		? ["agent", "prompt", paneId, text, "--wait", "--until", "working", "--timeout", String(IDLE_PROMPT_TIMEOUT_MS)]
		: ["agent", "prompt", paneId, text];
}

/** The pane states that prove a delivery by TRANSITION (a stale `working` is not a pre-state, C1b). */
const PROOF_PRE_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>(["idle", "done"]);

export interface PromptEffects {
	/** Socket arm: stages the prompt (`pane.send_text`). */
	call(method: string, params: Record<string, unknown>): Promise<SocketReply>;
	/** CLI arm: the Enter that lands (`pane.send_keys` → `herdr agent send-keys <pane> enter`). */
	cliCall(method: string, params: Record<string, unknown>): Promise<SocketReply>;
	status(paneId: string): Promise<AgentStatus | "not_found">;
	/** The active branch of the session JSONL (tailer + parser + branch walk, by the caller). */
	branch(paneId: string): Promise<readonly TranscriptEntry[]>;
	sleep(ms: number): Promise<void>;
	now(): number;
	log?(message: string): void;
	/** The D7 queue (optional): when given, the delivery runs under its lease. */
	queue?: PaneInjectQueue;
}

export type PromptOutcome =
	| { ok: true; proof: "jsonl-marker" | "status-transition"; entersSent: number }
	| { ok: false; code: "questionnaire-pending" | "agent-gone" | "prompt-undelivered" | "lease-held" | "send-failed"; reason?: string; entersSent?: number };

const userEntryIds = (branch: readonly TranscriptEntry[]): Set<string> => {
	const ids = new Set<string>();
	for (const entry of branch) {
		if (entry.kind === "message" && entry.role === "user" && entry.id !== undefined) ids.add(entry.id);
	}
	return ids;
};

/**
 * Deliver one prompt to one pane. The caller composes the effects over
 * `herdr-socket` (the `call`/`cliCall` pair is exactly its surface), the
 * tailer's branch, and the per-pane status.
 */
export async function deliverPrompt(paneId: string, text: string, effects: PromptEffects): Promise<PromptOutcome> {
	const owner = `prompt:${effects.now()}`;
	if (effects.queue) {
		const acquired = effects.queue.acquire(paneId, owner);
		if (!acquired.ok) return { ok: false, code: "lease-held", reason: `pane ${paneId} is leased to ${acquired.holder} (D7 arbitration)` };
	}
	try {
		return await deliverLocked(paneId, text, effects);
	} finally {
		effects.queue?.release(paneId, owner);
	}
}

async function deliverLocked(paneId: string, text: string, effects: PromptEffects): Promise<PromptOutcome> {
	// D10: a questionnaire owns the pane; typing into it is C1b's composer-history hazard.
	const preBranch = await effects.branch(paneId);
	if (pendingQuestionnaire(preBranch)) {
		return { ok: false, code: "questionnaire-pending", reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" };
	}
	const preStatus = await effects.status(paneId);
	if (preStatus === "not_found") return { ok: false, code: "agent-gone" };
	const preUserIds = userEntryIds(preBranch);

	const staged = await effects.call("pane.send_text", { pane_id: paneId, text });
	if (!staged.ok) return { ok: false, code: "send-failed", reason: staged.code };

	await effects.sleep(SETTLE_MS);

	/** One proof probe: JSONL marker (gold) first, then the status transition. Never a stale-status read. */
	const probe = async (): Promise<"jsonl-marker" | "status-transition" | "gone" | null> => {
		const branch = await effects.branch(paneId);
		for (const entry of branch) {
			if (entry.kind === "message" && entry.role === "user" && entry.id !== undefined && !preUserIds.has(entry.id)) {
				return "jsonl-marker";
			}
		}
		const now = await effects.status(paneId);
		if (now === "not_found") return "gone";
		if (now === "working" && PROOF_PRE_STATUSES.has(preStatus)) return "status-transition";
		return null;
	};

	let entersSent = 0;
	for (let attempt = 1; attempt <= ENTER_ATTEMPTS; attempt++) {
		// The CLI arm, always: the socket Enter is the measured silent drop (§4.7).
		const sent = await effects.cliCall("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
		entersSent = attempt;
		if (!sent.ok) {
			return { ok: false, code: "send-failed", reason: sent.code, entersSent };
		}
		await effects.sleep(ENTER_SPACING_MS);
		const proof = await probe();
		if (proof === "jsonl-marker" || proof === "status-transition") return { ok: true, proof, entersSent };
		if (proof === "gone") return { ok: false, code: "agent-gone", entersSent };
	}

	// The late window: 12/42 deliveries needed the full budget and started seconds later.
	// Poll WITHOUT sending — a re-send is the C1b corruption class, not a remedy.
	const deadline = effects.now() + LATE_CONFIRM_MS;
	while (effects.now() < deadline) {
		await effects.sleep(PROMPT_POLL_MS);
		const proof = await probe();
		if (proof === "jsonl-marker" || proof === "status-transition") return { ok: true, proof, entersSent };
		if (proof === "gone") return { ok: false, code: "agent-gone", entersSent };
	}

	effects.log?.(`prompt to ${paneId}: UNDELIVERED after ${entersSent} Enters + ${LATE_CONFIRM_MS}ms late window — no re-send (C1b)`);
	return { ok: false, code: "prompt-undelivered", entersSent };
}
