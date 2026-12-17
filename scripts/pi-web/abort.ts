/**
 * abort — D5's lighter verb: `Esc` (`app.interrupt`) and nothing else.
 *
 * Abort interrupts the current turn; it does not exit pi, does not touch the
 * pane, and stays deliberately separate from Stop (D5: "Abort (Esc only)
 * stays a separate, lighter control from Stop session"). The measured form is
 * `herdr agent send-keys <pane> esc` (herdr.ts behaviour 5 — canonical token
 * `esc`; one Escape interrupts both a streaming response and a running tool
 * call). `herdr-socket`'s `cliArgsFor` maps `pane.send_keys` → exactly that
 * verb, so the CLI fallback arm lands the same keystroke.
 *
 * D10 gate: REFUSED while a questionnaire is pending (JSONL detection, not
 * the dead `blocked` status) — inside the questionnaire TUI, Esc is the
 * *questionnaire's* cancel (ask-user `submit(true)`), and the questionnaire
 * modal owns that verb (its own confirm-gated cancel button). Sending Esc
 * from the abort control there would answer-cancel behind the owner's back.
 *
 * @module scripts/pi-web/abort
 */
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import type { SocketReply } from "./herdr-socket.js";
import { pendingQuestionnaire } from "./questionnaire.js";
import { KEY } from "./keys.js";
import type { PaneInjectQueue } from "./queue.js";

/** The measured argv (herdr.ts behaviour 5), pinned by the suite. */
export function abortArgs(paneId: string): string[] {
	return ["agent", "send-keys", paneId, KEY.esc];
}

export interface AbortEffects {
	/** The herdr call seam: `pane.send_keys {pane_id, keys:["esc"]}` (socket arm; CLI fallback = {@link abortArgs}). */
	call(method: string, params: Record<string, unknown>): Promise<SocketReply>;
	/** The active branch of the session JSONL, for the questionnaire gate. */
	branch(paneId: string): Promise<readonly TranscriptEntry[]>;
	log?(message: string): void;
	/** The D7 queue (optional): the keystroke runs under its lease. */
	queue?: PaneInjectQueue;
}

export type AbortOutcome = { ok: true } | { ok: false; code: "questionnaire-pending" | "send-failed" | "lease-held"; reason?: string };

/** One Esc, gate-checked. No proof loop: Esc is fire-and-interrupt (a heavier contract is Stop's, and the matrix's). */
export async function abortRun(paneId: string, effects: AbortEffects): Promise<AbortOutcome> {
	if (effects.queue) {
		const acquired = effects.queue.acquire(paneId, `abort:${paneId}`);
		if (!acquired.ok) return { ok: false, code: "lease-held", reason: `pane ${paneId} is leased to ${acquired.holder} (D7 arbitration)` };
	}
	try {
		// D10: the questionnaire owns Esc there — `questionnaire.cancel()` is that verb's home.
		const branch = await effects.branch(paneId);
		if (pendingQuestionnaire(branch)) {
			return { ok: false, code: "questionnaire-pending", reason: "a questionnaire owns this pane — Esc there is its cancel; use answer/cancel (JSONL-detected, not status)" };
		}
		const sent = await effects.call("pane.send_keys", { pane_id: paneId, keys: [KEY.esc] });
		if (!sent.ok) return { ok: false, code: "send-failed", reason: sent.code };
		return { ok: true };
	} finally {
		effects.queue?.release(paneId, `abort:${paneId}`);
	}
}
