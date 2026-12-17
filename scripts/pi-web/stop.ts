/**
 * stop — D5's drain pipeline, as plan-as-data plus an executor over injected
 * herdr effects.
 *
 * The plan is a pure function of `{status, pending, force, measurements}` so
 * the suite asserts the **step order as data** (the exact sequence per
 * status), and the executor runs exactly that list. The order is the Phase A
 * verdict (spikes §Step 5, design › measurement revisions), not the design's
 * original guess:
 *
 *   `Esc` → wait idle → `ctrl+d` → poll ≤20 s → [`ctrl+c`×2 only if the
 *   measured arm is GO] → `pane.close` → **force-close only when
 *   `force === true`**.
 *
 * Measured law encoded here:
 *
 *   - `ctrl+d` on an empty editor: **GO 20/20**, but the exit surfaces in
 *     12.5–15.4 s (median 14.4) → the post-`ctrl+d` grace is **≥20 s**, and
 *     force-close must not be offered before it elapses. Neither the 1.1 s
 *     nor the 14.4 s measurement is hard-coded (unreconciled); the safe
 *     default is the 20 s ceiling for both.
 *   - One `ctrl+c ctrl+c` call: **NO-GO 10/20** (one effective tap per call) →
 *     default `ctrlCPair: "no-go"`, i.e. the pair is NOT in the plan; when a
 *     future re-measure flips it to GO, the executor sends **two separate
 *     calls with verification between**, never one call.
 *   - `Esc` → idle → (`ctrl+d`) → `pane.close` is the **preferred** arm.
 *   - Force-close is confirm-gated upstream and **never auto-fires**: the
 *     executor has NO timeout path that forces; the `force-close` step exists
 *     only when the caller passed `force === true`.
 *
 * `pending: true` is the JSONL questionnaire signal (never the dead `blocked`
 * status): the leading Esc there IS the questionnaire's cancel (D5 spells it
 * "interrupt any running turn / cancel a questionnaire"). `working` puts a
 * `confirm` step first — the UI's confirm sheet is data in the plan, and the
 * executor refuses to run without `confirmed: true`.
 *
 * Before declaring stopped, the executor parses the last non-empty JSONL line
 * through the injected read: unparsable → a `truncatedTail` warning, **never
 * a repair** — the executor has no write seam at all, structurally.
 *
 * @module scripts/pi-web/stop
 */
import type { SocketReply } from "./herdr-socket.js";
import type { AgentStatus } from "./snapshot.js";

/** Keystroke tokens measured on the stop path (spikes §Step 5: `ctrl+d` GO 20/20 via `agent send-keys`). */
export const STOP_KEYS = { esc: "esc", ctrlD: "ctrl+d", ctrlC: "ctrl+c" } as const;

export interface StopMeasurements {
	/** Bound for `Esc` → `idle|done` (herdr's own state, not a fixed sleep). */
	idleGraceMs: number;
	/** Post-`ctrl+d` grace: ≥20 s (the D5 amendment; covers the 1.1 s ↔ 14.4 s unreconciled spread). */
	ctrlDGraceMs: number;
	/** The one-call `ctrl+c ctrl+c` arm, as measured. NO-GO is the current law. */
	ctrlCPair: "go" | "no-go";
}

/** The safe defaults from the measurements; 20 s is safe for both exit-lag arms (spikes §Step 5 decision). */
export const DEFAULT_STOP_MEASUREMENTS: StopMeasurements = {
	idleGraceMs: 15_000,
	ctrlDGraceMs: 20_000,
	ctrlCPair: "no-go",
};

export type StopStepKind = "confirm" | "esc" | "wait-idle" | "ctrl-d" | "poll-exit" | "ctrl-c-pair" | "pane-close" | "force-close";

export interface StopStep {
	kind: StopStepKind;
	/** Time bound for the polling steps. */
	ms?: number;
	note: string;
}

export interface StopPlanInput {
	status: AgentStatus;
	/** The JSONL questionnaire signal (D10: NOT the `blocked` status). */
	pending: boolean;
	/** The confirm-gated Force close — the ONLY way `force-close` enters the plan. */
	force?: boolean;
	measurements?: StopMeasurements;
}

/**
 * The ordered pipeline for one (status, pending) cell. Plan-as-data:
 * `stop.test.ts` asserts these exact orders per status, so a re-pacing edits
 * the data, not the executor.
 */
export function stopPlan(input: StopPlanInput): StopStep[] {
	const m = input.measurements ?? DEFAULT_STOP_MEASUREMENTS;
	const pending = input.pending || input.status === "blocked";
	const steps: StopStep[] = [];

	if (input.status === "working") {
		steps.push({ kind: "confirm", note: "D5: Stop-while-working opens the confirm sheet — the in-flight turn will be aborted and closed" });
	}
	if (input.status === "unknown") {
		// "agent is leaving" (protocol §5): keystrokes into a leaving agent are noise; wait for herdr's own state, then close.
		steps.push({ kind: "poll-exit", ms: m.ctrlDGraceMs, note: "unknown = agent leaving: poll for disappearance before touching the pane" });
	} else {
		steps.push({
			kind: "esc",
			note: pending
				? "Esc cancels the pending questionnaire (JSONL-detected; the TUI owns Esc)"
				: "Esc interrupts any running turn (app.interrupt)",
		});
		steps.push({ kind: "wait-idle", ms: m.idleGraceMs, note: "herdr's own state: idle|done (idle and done both mean ready for input)" });
		steps.push({ kind: "ctrl-d", note: "app.exit on an EMPTY editor — runs session_shutdown (GO 20/20)" });
		steps.push({ kind: "poll-exit", ms: m.ctrlDGraceMs, note: "≥20 s: the exit surfaces at median 14.4 s; force may not be offered before this elapses" });
	}
	if (m.ctrlCPair === "go") {
		steps.push({ kind: "ctrl-c-pair", note: "measured-GO only: TWO calls with verification between — one call is a coin flip (10/20)" });
	}
	steps.push({ kind: "pane-close", note: "close the persisted done-pane (preferred over ctrl+c×2 when the drain is clean)" });
	if (input.force === true) {
		steps.push({ kind: "force-close", note: "confirm-gated Force close — the caller passed force:true; never auto-fires" });
	}
	return steps;
}

export interface StopEffects {
	/** The herdr call seam: `pane.send_keys` / `pane.close` (socket arm; CLI fallback through `cliArgsFor`). */
	call(method: string, params: Record<string, unknown>): Promise<SocketReply>;
	status(paneId: string): Promise<AgentStatus | "not_found">;
	/** The JSONL questionnaire signal for this pane (never the `blocked` status). */
	pending(paneId: string): Promise<boolean>;
	/** The last non-empty line of the session JSONL, or null when there is no transcript. READ-ONLY — the executor has no write seam. */
	readLastLine(paneId: string): Promise<string | null>;
	sleep(ms: number): Promise<void>;
	now(): number;
	log?(message: string): void;
}

export interface StopOptions {
	/** The confirm sheet's answer (the `working` arm's gate). */
	confirmed?: boolean;
	/** Force close: the ONLY path that puts `force-close` in the plan. */
	force?: boolean;
	measurements?: StopMeasurements;
}

export interface StopOutcome {
	ok: boolean;
	/** The agent is gone (exited, or the pane is closed). */
	stopped: boolean;
	paneClosed: boolean;
	/** The kinds actually executed, in order — the executor's receipt. */
	stepsRun: StopStepKind[];
	/** True when the last JSONL line does not parse: warned, NEVER repaired. */
	truncatedTail?: boolean;
	code?: "confirm-required" | "send-failed";
	detail?: string;
}

const isGone = (s: AgentStatus | "not_found"): boolean => s === "not_found" || s === "done";

/**
 * Run the pipeline for one pane. The step handlers are a closed set — no
 * handler forces, no handler writes to the transcript, and the `force-close`
 * handler double-checks `opts.force` even though the plan gate already means
 * the step cannot exist without it (defense in depth on the destructive verb).
 */
export async function stopSession(paneId: string, opts: StopOptions, effects: StopEffects): Promise<StopOutcome> {
	const stepsRun: StopStepKind[] = [];
	// "not_found" (the agent already gone) is the plan's `unknown` arm: poll for disappearance, then close.
	const rawStatus = await effects.status(paneId);
	const plan = stopPlan({ status: rawStatus === "not_found" ? "unknown" : rawStatus, pending: await effects.pending(paneId), force: opts.force, measurements: opts.measurements });

	let exited = false;
	let paneClosed = false;

	const pollUntil = async (ms: number, done: (s: AgentStatus | "not_found") => boolean): Promise<boolean> => {
		const deadline = effects.now() + ms;
		for (;;) {
			const s = await effects.status(paneId);
			if (done(s)) return true;
			if (effects.now() >= deadline) return false;
			await effects.sleep(500);
		}
	};

	for (const step of plan) {
		switch (step.kind) {
			case "confirm":
				if (opts.confirmed !== true) {
					return { ok: false, stopped: false, paneClosed: false, stepsRun, code: "confirm-required", detail: "Stop-while-working needs the confirm sheet's answer (the in-flight turn will be aborted)" };
				}
				stepsRun.push(step.kind);
				break;
			case "esc":
			case "ctrl-d": {
				const key = step.kind === "esc" ? STOP_KEYS.esc : STOP_KEYS.ctrlD;
				const sent = await effects.call("pane.send_keys", { pane_id: paneId, keys: [key] });
				// A send failure to a pane that is already gone is not a stop failure: poll from here.
				if (!sent.ok && sent.code !== "agent_not_found" && sent.code !== "pane_not_found") {
					return { ok: false, stopped: exited, paneClosed, stepsRun, code: "send-failed", detail: `${step.kind}: ${sent.code}` };
				}
				stepsRun.push(step.kind);
				break;
			}
			case "ctrl-c-pair": {
				// TWO calls with verification between (measured NO-GO for one call).
				stepsRun.push(step.kind);
				await effects.call("pane.send_keys", { pane_id: paneId, keys: [STOP_KEYS.ctrlC] });
				if (await pollUntil(5_000, isGone)) {
					exited = true;
					break;
				}
				await effects.call("pane.send_keys", { pane_id: paneId, keys: [STOP_KEYS.ctrlC] });
				exited = await pollUntil(5_000, isGone);
				break;
			}
			case "wait-idle":
				exited = exited || (await pollUntil(step.ms ?? 15_000, (s) => s === "idle" || s === "done" || s === "not_found"));
				stepsRun.push(step.kind);
				break;
			case "poll-exit":
				exited = await pollUntil(step.ms ?? 20_000, isGone);
				stepsRun.push(step.kind);
				break;
			case "pane-close":
				// Graceful close of a persisted pane: only after the agent is gone. A live pane's close is `force-close`'s verb.
				if (exited) {
					const closed = await effects.call("pane.close", { pane_id: paneId });
					paneClosed = closed.ok || closed.code === "pane_not_found";
					if (paneClosed) stepsRun.push(step.kind);
				}
				break;
			case "force-close": {
				if (opts.force !== true) break; // unreachable by construction; asserted again
				const closed = await effects.call("pane.close", { pane_id: paneId });
				paneClosed = closed.ok || closed.code === "pane_not_found";
				if (paneClosed) stepsRun.push(step.kind);
				break;
			}
		}
	}

	const stopped = exited || paneClosed;

	// D5's last-entry check: parse the last non-empty JSONL line. Warn, never repair —
	// the web app reads transcripts; pi and herdr own the writes.
	let truncatedTail: boolean | undefined;
	const lastLine = await effects.readLastLine(paneId);
	if (lastLine !== null) {
		try {
			JSON.parse(lastLine);
		} catch {
			truncatedTail = true;
			effects.log?.(`stop ${paneId}: transcript tail does not parse (truncatedTail) — reported, not repaired`);
		}
	}

	return { ok: stopped, stopped, paneClosed, stepsRun, ...(truncatedTail !== undefined ? { truncatedTail } : {}) };
}
