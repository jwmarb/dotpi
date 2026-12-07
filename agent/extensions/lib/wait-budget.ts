/**
 * The wait budget two tools share: the timeout a model may ask for, and the way
 * elapsed time comes back.
 *
 * **What this owns:** exactly three rules. `validateTimeout` — a model-supplied
 * timeout is a finite number of seconds, greater than 0, at most the limit its
 * caller passes; `elapsedSeconds` — elapsed milliseconds reported at 0.1 s
 * resolution, so a sub-second wait never reads `0s`; and `formatElapsed` — that
 * same number as the `0.4s` string a wake message prints. The limit is a
 * parameter and not a constant because each tool owns its own: a background
 * watch costs nothing and runs for hours, a blocking sleep holds a turn and runs
 * for at most an hour. One exported name meant two numbers.
 *
 * **What it does not own:** nothing that schedules. No `setTimeout`, no poll
 * interval — `sleep`'s `WAKE_POLL_MS` is a wake cadence, not a wait rule — and
 * no wake or render helper. Nor is it a rule about tool results: the `details:
 * {}` guard both tools carry in `renderResult` is a pi-runtime fact (pi's own
 * error results arrive with an empty details object), so it stays with each tool
 * rather than becoming a shared rule. The module is named for the budget it
 * computes, not for waiting: a helper that *runs* a timer belongs with whoever
 * waits, and has to find its own home.
 *
 * Imports nothing at all — no pi package, which `lib/` may not, and no node
 * builtin. A rule this small has no reason to fail at load.
 *
 * @module extensions/lib/wait-budget
 */

/**
 * Validate a model-supplied timeout. Throws when the caller's own limit is not a
 * finite number, and for non-number, non-finite, non-positive, and over-limit
 * timeout values; returns valid fractional values unchanged.
 *
 * The thrown strings are read by a model that passed a bad timeout, so their
 * wording is contract: `lib/wait-budget.test.ts` pins each one byte for byte.
 *
 * @param limitSeconds The ceiling this caller allows. `on_halt` passes its own
 *   `MAX_TIMEOUT_SECONDS` (24 h, a watch is free); `sleep` passes its own (1 h,
 *   it blocks a turn). The message names whatever the caller passed. A limit that
 *   is not a finite number is refused on entry: `timeout > NaN` is `false`, so an
 *   unchecked limit would turn the ceiling arm into a no-op and let a validator
 *   through that accepts every finite positive timeout.
 */
export function validateTimeout(timeout: unknown, limitSeconds: number): number {
	if (!Number.isFinite(limitSeconds)) {
		throw new Error(`timeout limit must be a finite number of seconds, got ${String(limitSeconds)}`);
	}
	if (typeof timeout !== "number" || !Number.isFinite(timeout)) {
		throw new Error(`timeout must be a finite number of seconds, got ${String(timeout)}`);
	}
	if (timeout <= 0) {
		throw new Error(`timeout must be greater than 0 seconds, got ${timeout}`);
	}
	if (timeout > limitSeconds) {
		throw new Error(`timeout must be at most ${limitSeconds} seconds, got ${timeout}`);
	}
	return timeout;
}

/**
 * Elapsed milliseconds at 0.1 s resolution: a sub-second wait must not read
 * `0s`. The number half of the pair, for callers that report elapsed as a field
 * (`sleep`'s `details.elapsed`) rather than as prose.
 */
export function elapsedSeconds(elapsedMs: number): number {
	return Math.round(elapsedMs / 100) / 10;
}

/** The same number as the string it renders into (`42s`, `0.4s`), for prose. */
export function formatElapsed(elapsedMs: number): string {
	return `${elapsedSeconds(elapsedMs)}s`;
}