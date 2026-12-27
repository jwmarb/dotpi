/**
 * Async reconciliation for the ralph/ulw loops.
 *
 * When a settle sees pending async work owned by the current root
 * session, the loop pauses instead of dispatching a continuation. A
 * wake may be dropped (for example across `/reload`), so the loop
 * cannot rely on the next `agent_settled` to notice that the work is
 * gone. This reconciler polls the shared session probe while work is
 * pending, and once the probe first reads zero it waits out a grace
 * period — strictly longer than the completion-coalesce window — before
 * resuming exactly once.
 *
 * Exactly one timer exists at any instant, every handle is `unref`'d
 * so reconciliation never keeps pi alive, and every callback is
 * generation-guarded so a stale timer cannot dispatch into a newer
 * epoch. Timer callbacks contain their exceptions.
 */

import { NOTICE_COALESCE_MS } from "../subagent-herdr/release-ledger.js";
import type { SessionAsyncActivity } from "../lib/session-async.js";

/** How often the reconciler re-probes while async work is pending. */
export const RECONCILE_POLL_MS = 500;

/**
 * How long the reconciler waits after the probe first reads zero
 * before resuming. Strictly longer than `NOTICE_COALESCE_MS`, so a
 * completion that is merely coalescing (not yet delivered) is not
 * mistaken for finished work.
 */
export const RESUME_GRACE_MS = NOTICE_COALESCE_MS + 300;

export interface AsyncReconcilerDeps {
	probe: () => SessionAsyncActivity;
	resume: () => void;
	hasPendingMessages: () => boolean;
	now: () => number;
	setTimer: (callback: () => void, delayMs: number) => { unref(): void };
	clearTimer: (handle: unknown) => void;
}

export interface AsyncReconciler {
	pause(epoch: number, activity: SessionAsyncActivity): void;
	settled(epoch: number, activity: SessionAsyncActivity): void;
	agentStart(epoch: number): void;
	cancel(epoch: number): void;
	isPaused(epoch: number): boolean;
}

export function createAsyncReconciler(deps: AsyncReconcilerDeps): AsyncReconciler {
	let activeEpoch: number | undefined;
	let paused = false;
	let zeroSince: number | undefined;
	let handle: unknown;
	let generation = 0;

	const clearTimer = (): void => {
		if (handle !== undefined) {
			try {
				deps.clearTimer(handle);
			} catch {
				// A failing clear must not strand the reconciler state.
			}
			handle = undefined;
		}
	};

	const deactivate = (): void => {
		generation += 1;
		clearTimer();
		paused = false;
		zeroSince = undefined;
	};

	const schedule = (delayMs: number): void => {
		clearTimer();
		const gen = generation;
		try {
			const next = deps.setTimer(() => tick(gen), Math.max(0, delayMs));
			handle = next;
			next.unref();
		} catch {
			// If scheduling fails the reconciler stays paused and the
			// next settle/pause call can try again.
		}
	};

	const schedulePoll = (): void => schedule(RECONCILE_POLL_MS);

	const scheduleGrace = (): void => {
		if (zeroSince === undefined) zeroSince = deps.now();
		schedule(RESUME_GRACE_MS - (deps.now() - zeroSince));
	};

	const tick = (gen: number): void => {
		if (gen !== generation || !paused || activeEpoch === undefined) return;
		handle = undefined;
		try {
			const activity = deps.probe();
			if (activity.pending) {
				zeroSince = undefined;
				schedulePoll();
				return;
			}
			if (zeroSince === undefined) {
				zeroSince = deps.now();
			}
			if (deps.now() - zeroSince < RESUME_GRACE_MS) {
				scheduleGrace();
				return;
			}
			// Grace expired: recheck, then resume exactly once. Deactivate
			// first so a throwing `resume` cannot double-dispatch.
			let queued = false;
			try {
				queued = deps.hasPendingMessages();
			} catch {
				queued = true;
			}
			deactivate();
			if (!queued) {
				try {
					deps.resume();
				} catch {
					// Contained: reconciliation must never throw into pi.
				}
			}
		} catch {
			// A probe failure keeps polling rather than wedging.
			if (gen === generation && paused) schedulePoll();
		}
	};

	const begin = (epoch: number, activity: SessionAsyncActivity): void => {
		if (epoch !== activeEpoch) {
			// A new epoch replaces any stale pause wholesale.
			generation += 1;
			clearTimer();
			activeEpoch = epoch;
			paused = true;
			zeroSince = undefined;
		} else {
			paused = true;
		}
		if (activity.pending) {
			zeroSince = undefined;
			schedulePoll();
		} else {
			scheduleGrace();
		}
	};

	return {
		pause(epoch, activity) {
			try {
				begin(epoch, activity);
			} catch {
				// Contained: a scheduling failure leaves the loop paused.
			}
		},
		settled(epoch, activity) {
			if (epoch !== activeEpoch || !paused) return;
			try {
				if (activity.pending) {
					zeroSince = undefined;
					schedulePoll();
				} else {
					scheduleGrace();
				}
			} catch {
				// Contained, as in `pause`.
			}
		},
		agentStart(epoch) {
			if (epoch !== activeEpoch) return;
			deactivate();
		},
		cancel(epoch) {
			if (epoch !== activeEpoch) return;
			deactivate();
		},
		isPaused(epoch) {
			return paused && epoch === activeEpoch;
		},
	};
}
