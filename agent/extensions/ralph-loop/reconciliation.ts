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
 * Logically exactly one timer exists at any instant, every handle is
 * `unref`'d so reconciliation never keeps pi alive, and every callback is
 * generation-guarded so a stale timer cannot dispatch into a newer
 * epoch. Timer callbacks contain their exceptions.
 *
 * Timer faults are contained explicitly, not just caught:
 *
 *  - `clearTimer` failures are retried on the next clear attempt and
 *    the generation is bumped before clearing, so a timer that could
 *    not be cancelled is logically dead even while still physically
 *    outstanding.
 *  - `setTimer` failures retry on a deferred timer of their own (see
 *    `MAX_SCHEDULE_RETRIES`) instead of leaving the reconciler paused
 *    until another event happens to arrive.
 *  - A throwing `unref` does not strand the timer it was called on:
 *    the timer is live, only its process-lifetime flag failed.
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
	/** Handles whose `clearTimer` threw; retried on the next clear. */
	let staleHandles: unknown[] = [];
	let generation = 0;
	/**
	 * How many deferred retry timers a single failed schedule may spawn
	 * before giving up. The initial attempt plus these retries bounds
	 * `setTimer` calls per schedule episode; the reconciler stays paused
	 * and the next event retries if the budget runs out.
	 */
	const MAX_SCHEDULE_RETRIES = 3;

	const tryClearHandle = (target: unknown): boolean => {
		try {
			deps.clearTimer(target);
			return true;
		} catch {
			return false;
		}
	};

	const clearTimer = (): void => {
		// Retry previously failed clears first, then the live handle.
		// Every attempt is made even if an earlier one throws: a fault
		// on one handle must not strand the others. Handles whose clear
		// still throws are kept in `staleHandles` so a later clear can
		// retry them, instead of the reference being dropped and the
		// timer becoming permanently unaccounted for.
		if (staleHandles.length > 0) {
			staleHandles = staleHandles.filter((stale) => !tryClearHandle(stale));
		}
		if (handle !== undefined) {
			const current = handle;
			handle = undefined;
			if (!tryClearHandle(current)) staleHandles.push(current);
		}
	};

	const deactivate = (): void => {
		generation += 1;
		clearTimer();
		paused = false;
		zeroSince = undefined;
	};

	/**
	 * Attempt one real schedule. Returns false (with `handle` left
	 * undefined) if `setTimer` threw. A throwing `unref` is contained
	 * separately: the timer was created and is live, so the failure
	 * must not be reported as a scheduling failure.
	 */
	const trySchedule = (gen: number, delayMs: number): boolean => {
		try {
			const next = deps.setTimer(() => tick(gen), Math.max(0, delayMs));
			handle = next;
			try {
				next.unref();
			} catch {
				// Live timer, failed lifetime flag: nothing to retry.
			}
			return true;
		} catch {
			handle = undefined;
			return false;
		}
	};

	const scheduleRetry = (gen: number, delayMs: number, retriesLeft: number): void => {
		if (retriesLeft <= 0) return;
		try {
			const retry = deps.setTimer(() => {
				if (gen !== generation || !paused || activeEpoch === undefined) return;
				handle = undefined;
				if (!trySchedule(gen, delayMs)) scheduleRetry(gen, delayMs, retriesLeft - 1);
			}, RECONCILE_POLL_MS);
			handle = retry;
			try {
				retry.unref();
			} catch {
				// Same containment as in `trySchedule`.
			}
		} catch {
			// Even creating the retry timer failed. Consume one retry
			// and try again synchronously — bounded by `retriesLeft`,
		// so this cannot loop forever on a persistent fault.
			scheduleRetry(gen, delayMs, retriesLeft - 1);
		}
	};

	const schedule = (delayMs: number): void => {
		// Bump the generation before clearing: if the clear below throws,
		// the timer that could not be cancelled is already generation-stale
		// and its callback will no-op, rather than living on under the
		// same generation as its replacement.
		generation += 1;
		clearTimer();
		const gen = generation;
		if (!trySchedule(gen, delayMs)) {
			// Stay paused and retry on a timer of our own instead of
			// waiting for the next settle/pause to notice the failure.
			scheduleRetry(gen, delayMs, MAX_SCHEDULE_RETRIES);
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
