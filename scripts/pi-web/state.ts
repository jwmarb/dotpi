/**
 * state — D10's control × state matrix, as ONE pure table.
 *
 * The matrix answers one question for the UI and the server alike: *is this
 * control legal right now, and if not, why?* It is keyed on
 * `{status, pending}` and nothing else — no fs, no herdr, no clock — so the
 * whole table is pinned by `state.test.ts` (5 herdr states × pending ∈
 * {true,false}) and the server can enforce it on every POST (409 + the same
 * reason string the UI renders).
 *
 * ## The two measured laws this table encodes
 *
 * 1. **`pending` is JSONL-primary, never `blocked`.** Phase A measured that
 *    herdr reported `agent_status: blocked` for **0/20** open questionnaires
 *    (every one read `working`), so the questionnaire signal is a `questionnaire`
 *    toolCall with no matching toolResult on the active branch (step 17). The
 *    `pending` input here is that JSONL signal. A `blocked` *status* with
 *    `pending: false` is therefore NOT a questionnaire — it is an unexplained
 *    block, and the table treats it conservatively (see below).
 * 2. **The questionnaire owns the pane's input.** While `pending`, Esc *is* the
 *    questionnaire's cancel (ask-user `submit(true)`), so `abort` must not fire
 *    there, and prompt/model/steer would type into a modal. Only `answer` and
 *    `cancel` are legal input controls; that is the "blocked-ish ⇒ answer/cancel
 *    only" row, and it is keyed on `pending`, not on the dead `blocked` status.
 *
 * ## Two families, because the verbs are not one kind
 *
 * - **Input controls** (`prompt, steer, answer, cancel, abort, model, thinking`)
 *   inject into the pane, so they are gated by `(status, pending)` — the matrix
 *   proper. `answer`/`cancel` are gated on `pending` alone: with no pending
 *   questionnaire there is nothing to answer, in any status (the design's
 *   idle/done row lists "prompt, model/thinking switch, start, stop", not
 *   answer/cancel).
 * - **Lifecycle controls** (`start, stop, forceClose`) manage the session, not
 *   the pane's input, so they stay legal in every state — with their gating
 *   carried in the reason. `stop` is always available because D5's drain
 *   pipeline *begins* with Esc, which is exactly how a stuck questionnaire is
 *   cancelled; refusing `stop` while `pending` would trap the owner. `stop`
 *   while `working` opens the confirm sheet (D5), and `forceClose` is
 *   confirm-gated and never auto-fires — both are reasons, not refusals.
 *
 * ## The two states the headline rows do not name
 *
 * `blocked` with `pending: false` (herdr says blocked, the JSONL says no
 * questionnaire) and `unknown` (herdr's "agent is leaving") are not "ready" and
 * not "working". Both are conservative: every input control is refused (the
 * agent is not confirmed ready to take input), while the lifecycle controls stay
 * legal so the owner can still stop or close it. This is the one place the table
 * goes beyond the three headline rows, and it is the safe direction.
 *
 * `AgentStatus` is imported (type-only) from `snapshot.ts` — herdr's own enum,
 * the daemon's one vocabulary, never restated here.
 *
 * @module scripts/pi-web/state
 */
import type { AgentStatus } from "./snapshot.js";

/** Every control the matrix decides. The UI renders exactly this set. */
export type ControlName =
	| "prompt"
	| "steer"
	| "answer"
	| "cancel"
	| "abort"
	| "model"
	| "thinking"
	| "start"
	| "stop"
	| "forceClose";

/** One control's verdict: legal now, and the reason the UI shows (or the server's 409 body). */
export interface ControlDecision {
	allowed: boolean;
	reason: string;
}

/** The whole matrix for one `(status, pending)` cell. */
export type ControlMatrix = Record<ControlName, ControlDecision>;

/** The matrix's only inputs: herdr's status and the JSONL questionnaire signal. */
export interface MatrixInput {
	status: AgentStatus;
	/** True when the active branch carries an unanswered `questionnaire` toolCall (JSONL-primary). */
	pending: boolean;
}

const yes = (reason: string): ControlDecision => ({ allowed: true, reason });
const no = (reason: string): ControlDecision => ({ allowed: false, reason });

/**
 * The D10 matrix. Pure: same `(status, pending)`, same table, on any host.
 *
 * The reasons are written for the UI to render verbatim and for the server to
 * put in a 409 body, so a refusal always says *why* and *what to do instead*.
 */
export function allowedControls(input: MatrixInput): ControlMatrix {
	const { status, pending } = input;
	const ready = status === "idle" || status === "done";
	const working = status === "working";

	// Shared reason fragments — the same sentence, spelled once.
	const notReady = `the agent is not confirmed ready (status: ${status}) — wait for idle, or stop it`;
	const ownsPane = "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)";

	return {
		// --- input controls: gated by (status, pending) ---
		prompt: pending
			? no(ownsPane)
			: working
				? no("the composer is busy mid-run — steer a follow-up instead, or abort the turn")
				: ready
					? yes("send a prompt to the composer")
					: no(notReady),
		steer: pending
			? no(ownsPane)
			: ready || working
				? yes("queue a follow-up message for the next turn")
				: no(notReady),
		answer: pending ? yes("answer the pending questionnaire (options render from the JSONL tool call)") : no("no questionnaire is pending — the answer control appears only when the JSONL shows one"),
		cancel: pending ? yes("cancel the pending questionnaire (Esc submits cancelled:true)") : no("no questionnaire is pending"),
		abort: pending
			? no("a questionnaire owns Esc — its cancel button is the Esc there; use answer/cancel")
			: ready || working
				? yes("interrupt the current turn (Esc = app.interrupt)")
				: no(notReady),
		model: pending
			? no(ownsPane)
			: ready
				? yes("switch model (idle only; confirmed afterwards by a model_change entry on the transcript)")
				: working
					? no("model switch is disabled mid-run — the composer is busy")
					: no(notReady),
		thinking: pending
			? no(ownsPane)
			: ready
				? yes("switch thinking level (idle only; confirmed by a thinking_level_change entry)")
				: working
					? no("thinking switch is disabled mid-run")
					: no(notReady),

		// --- lifecycle controls: always legal, gating carried in the reason ---
		start: yes("start a new session (independent of this pane's state)"),
		stop: working
			? yes("opens the confirm sheet (D5: the in-flight turn will be aborted and closed)")
			: yes("drain pipeline (Esc → ctrl+d → close); a pending questionnaire is cancelled by the pipeline's leading Esc"),
		forceClose: yes("confirm-gated Force close — never auto-fires (D5)"),
	};
}

/**
 * The one control's decision, for server-side enforcement: a POST maps to a
 * control name, and this is whether it is legal plus the reason. The server
 * answers 409 with `reason` when `allowed` is false.
 */
export function controlDecision(matrix: ControlMatrix, name: ControlName): ControlDecision {
	return matrix[name];
}