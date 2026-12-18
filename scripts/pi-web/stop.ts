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
 *     only when the caller passed BOTH `force === true` AND `confirmed === true`
 *     (W3: force-close closes a LIVE pane, so the confirm sheet gates it in every
 *     status, not only `working`).
 *
 * `pending: true` is the JSONL questionnaire signal (never the dead `blocked`
 * status): the leading Esc there IS the questionnaire's cancel (D5 spells it
 * "interrupt any running turn / cancel a questionnaire"). `working` puts a
 * `confirm` step first — the UI's confirm sheet is data in the plan, and the
 * executor refuses to run without `confirmed: true`.
 *
 * ## What counts as gone (protocol §5 — the W1 correction)
 *
 * `agent_status` is herdr's *turn* state, not the process's: **`done` is a turn
 * end and the agent is STILL ALIVE** (a done pane persists with scrollback),
 * `unknown` is "agent leaving" (the fixture's agent-less Kanban pane reads it
 * too), and absence is proven only by a request's `agent_not_found` error code.
 * So the drain polls until herdr PROVES the agent `not_found` (or the grace
 * expires), and only `not_found` may close the pane — reading `done` as an exit
 * closed live panes milliseconds after `ctrl+d`, before pi ever ran
 * `session_shutdown`. W4: `unknown` does NOT end that poll either — it is
 * "leaving", and `pane_closed` follows it ~200 ms later, so the poll keeps
 * running inside its grace to let the cross-checked `agent.get` confirm
 * `agent_not_found`; stopping at `unknown` ended a normal stop
 * exit-unproven with the pane still open.
 * Before declaring stopped, the executor parses the last non-empty JSONL line
 * through the injected read: unparsable → a `truncatedTail` warning, **never
 * a repair** — the executor has no write seam at all, structurally.
 *
 * @module scripts/pi-web/stop
 */
import type { SocketReply } from "./herdr-socket.js";
import type { AgentStatus } from "./snapshot.js";
import type { PaneInjectQueue } from "./queue.js";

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
	/** Force close requested by the caller. */
	force?: boolean;
	/** The confirm sheet's answer: force-close needs it in EVERY status (W3). */
	confirmed?: boolean;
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
	steps.push({ kind: "pane-close", note: "close the pane once herdr PROVED the agent gone (not_found); a `done` pane is a live agent" });
	if (input.force === true && input.confirmed === true) {
		steps.push({ kind: "force-close", note: "confirm-gated Force close — the caller passed force:true AND confirmed:true; never auto-fires" });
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
	/**
	 * The D7 queue (W6). The drain holds the pane's lease for its whole run, so an
	 * abort's Esc, a prompt's 4-Enter loop, or a questionnaire key program cannot
	 * interleave with the drain's own keystrokes on the same pane. A contended
	 * drain is a structured refusal (`lease-held`), never last-write-wins.
	 */
	queue?: PaneInjectQueue;
}

export interface StopOptions {
	/** The confirm sheet's answer: gates `working`'s drain AND any `force` (W3). */
	confirmed?: boolean;
	/** Force close: the ONLY path that puts `force-close` in the plan. */
	force?: boolean;
	measurements?: StopMeasurements;
}

export interface StopOutcome {
	ok: boolean;
	/** The agent is gone (herdr proved `not_found`), or the pane was closed. */
	stopped: boolean;
	paneClosed: boolean;
	/** The kinds actually executed, in order — the executor's receipt. */
	stepsRun: StopStepKind[];
	/** True when the last JSONL line does not parse: warned, NEVER repaired. */
	truncatedTail?: boolean;
	code?: "confirm-required" | "send-failed" | "lease-held" | "exit-unproven";
	detail?: string;
}

/**
 * GONE — the only reading that may close a pane. `not_found` is herdr's
 * `agent_not_found`, the one proof of absence (§5: "absence is proven by a
 * request's `agent_not_found` error code, not by a push"). `done` is NOT it:
 * a done pane is a live agent whose turn ended.
 */
const isGone = (s: AgentStatus | "not_found"): boolean => s === "not_found";

/**
 * GONE or LEAVING — the `wait-idle` and ctrl-c-pair wait predicate. `unknown`
 * is herdr's "agent is leaving" (§5's exit sequence ends there) and an
 * agent-less pane reads it too, so a WAIT ends on it — but leaving is not
 * PROOF, and only {@link isGone} closes a pane. W4 moved `poll-exit` off this
 * predicate onto {@link isGone}: a poll that stops at `unknown` abandons the
 * remaining grace exactly when `agent_not_found` is ~200 ms away.
 */
const isLeaving = (s: AgentStatus | "not_found"): boolean => s === "not_found" || s === "unknown";

/**
 * The drain's lease bound: every polling step's own `ms`, plus slack for the
 * calls and sleeps between them. The lease outlives the pipeline, never the
 * reverse — a lease that expires mid-drain lets the next injector in.
 */
const LEASE_SLACK_MS = 10_000;

/**
 * Run the pipeline for one pane. The step handlers are a closed set — no
 * handler forces, no handler writes to the transcript, and the `force-close`
 * handler double-checks `opts.force` AND `opts.confirmed` even though the plan
 * gate already means the step cannot exist without them (defense in depth on
 * the destructive verb).
 *
 * W6: the whole drain runs under one D7 lease, so a prompt's Enter loop, an
 * abort's Esc, or a questionnaire key program cannot interleave with its
 * keystrokes on the same pane.
 */
export async function stopSession(paneId: string, opts: StopOptions, effects: StopEffects): Promise<StopOutcome> {
	const stepsRun: StopStepKind[] = [];
	// "not_found" (the agent already gone) is the plan's `unknown` arm: poll for disappearance, then close.
	const rawStatus = await effects.status(paneId);
	const plan = stopPlan({
		status: rawStatus === "not_found" ? "unknown" : rawStatus,
		pending: await effects.pending(paneId),
		force: opts.force,
		confirmed: opts.confirmed,
		measurements: opts.measurements,
	});
	// W3: force-close closes a LIVE pane, so the confirm sheet gates it in EVERY
	// status — a `force` without `confirmed` is refused here, not silently
	// degraded to a drain that cannot close anything.
	if (opts.force === true && opts.confirmed !== true) {
		return {
			ok: false,
			stopped: false,
			paneClosed: false,
			stepsRun,
			code: "confirm-required",
			detail: "force-close closes a live pane: it needs confirmed:true in every status, not only while working (D5)",
		};
	}

	const owner = `stop:${paneId}`;
	if (effects.queue) {
		const boundMs = plan.reduce((total, step) => total + (step.ms ?? 0), 0) + LEASE_SLACK_MS;
		const acquired = effects.queue.acquire(paneId, owner, { ttlMs: boundMs });
		if (!acquired.ok) {
			return { ok: false, stopped: false, paneClosed: false, stepsRun, code: "lease-held", detail: `pane ${paneId} is leased to ${acquired.holder} (D7 arbitration)` };
		}
	}
	try {
		return await drain(paneId, opts, effects, plan, stepsRun);
	} finally {
		effects.queue?.release(paneId, owner);
	}
}

async function drain(
	paneId: string,
	opts: StopOptions,
	effects: StopEffects,
	plan: StopStep[],
	stepsRun: StopStepKind[],
): Promise<StopOutcome> {
	// `drained`: the exit keystrokes and the polls ran. `gone`: herdr PROVED the
	// agent absent — the only reading that may close a pane (W1).
	let drained = false;
	let gone = false;
	let paneClosed = false;

	const pollUntil = async (ms: number, done: (s: AgentStatus | "not_found") => boolean): Promise<boolean> => {
		const deadline = effects.now() + ms;
		for (;;) {
			const s = await effects.status(paneId);
			if (isGone(s)) gone = true; // every reading is a chance to prove absence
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
					return { ok: false, stopped: gone, paneClosed, stepsRun, code: "send-failed", detail: `${step.kind}: ${sent.code}` };
				}
				stepsRun.push(step.kind);
				break;
			}
			case "ctrl-c-pair": {
				// TWO calls with verification between (measured NO-GO for one call).
				stepsRun.push(step.kind);
				await effects.call("pane.send_keys", { pane_id: paneId, keys: [STOP_KEYS.ctrlC] });
				if (await pollUntil(5_000, isLeaving)) {
					drained = true;
					break;
				}
				await effects.call("pane.send_keys", { pane_id: paneId, keys: [STOP_KEYS.ctrlC] });
				drained = true;
				await pollUntil(5_000, isLeaving);
				break;
			}
			case "wait-idle":
				// Ready for input (idle|done) OR leaving: either ends the wait.
				await pollUntil(step.ms ?? 15_000, (s) => s === "idle" || s === "done" || isLeaving(s));
				stepsRun.push(step.kind);
				break;
			case "poll-exit":
				// W4: the predicate is PROOF, not leaving. `unknown` (agent leaving)
				// keeps the poll running inside its grace — `pane_closed` follows ~200 ms
				// later, and the daemon's cross-checked status turns that into
				// `not_found` mid-grace; stopping at `unknown` ended a normal stop
				// exit-unproven with the pane still open. Only `not_found` closes.
				drained = true;
				await pollUntil(step.ms ?? 20_000, isGone);
				stepsRun.push(step.kind);
				break;
			case "pane-close":
				// Graceful close: only on PROVEN absence. A `done` pane hosts a live
				// agent whose turn ended — closing it there skips `session_shutdown`
				// (the W1 bug). Closing a live pane is `force-close`'s job, confirm-gated.
				if (gone) {
					const closed = await effects.call("pane.close", { pane_id: paneId });
					paneClosed = closed.ok || closed.code === "pane_not_found";
					if (paneClosed) stepsRun.push(step.kind);
				}
				break;
			case "force-close": {
				if (opts.force !== true || opts.confirmed !== true) break; // unreachable by construction; asserted again
				const closed = await effects.call("pane.close", { pane_id: paneId });
				paneClosed = closed.ok || closed.code === "pane_not_found";
				if (paneClosed) stepsRun.push(step.kind);
				break;
			}
		}
	}

	// Stopped means the AGENT is gone or the pane is closed — not "we pressed the keys".
	const stopped = gone || paneClosed;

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

	// The drain ran but herdr never proved the agent gone: say so, and close nothing.
	// Force-close (confirm-gated) is the owner's explicit answer for that pane.
	if (drained && !stopped) {
		return {
			ok: false,
			stopped: false,
			paneClosed: false,
			stepsRun,
			code: "exit-unproven",
			detail: "the drain ran but herdr never reported the agent not_found — the pane was left open rather than closed on an unproven exit",
			...(truncatedTail !== undefined ? { truncatedTail } : {}),
		};
	}

	return { ok: stopped, stopped, paneClosed, stepsRun, ...(truncatedTail !== undefined ? { truncatedTail } : {}) };
}
