/**
 * on_halt extension — launches a shell command in the background and wakes the
 * agent when the process exits, errors, or times out.
 *
 * The point is to end the "blocking `bash` call / sleep-poll loop" pattern:
 * the `on_halt(command, timeout)` tool returns a watch id immediately, and a
 * `[on_halt]` steer message carries the outcome (success / error / timeout),
 * the exit code or signal, and the captured stdout+stderr when the process
 * settles. Rationale and the full contract live in the design doc:
 * docs/superpowers/specs/2026-12-04-process-event-listener-design.md.
 *
 * The ack deliberately does NOT return `terminate: true`: that would end the
 * batch without a model turn (the failure sleep.ts's header documents, and
 * "the single most common way a run ends up reporting nothing" in a subagent).
 * Ending a turn needs no tool — the ack text tells the model to end it, and
 * the wake arrives as a steer message on the next turn.
 *
 * Every `pi.sendUserMessage` is wrapped in try/catch: it throws synchronously
 * once the extension runtime is invalidated (/reload, new/switched session),
 * and an uncaught throw from a timer/process-exit callback reaches pi's
 * uncaughtException handler and kills pi itself.
 *
 * Install location: ~/.pi/agent/extensions/on-halt.ts
 * (auto-discovered; hot-reload with /reload)
 */

import { defineTool, type AgentToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ---------------------------------------------------------------------------
// Pure logic (tested from lib/on-halt.test.ts)
// ---------------------------------------------------------------------------

export const MAX_OUTPUT_CHARS = 16_000;
/** Accumulator ceiling: 4× the message cap, so truncation counts stay honest
 * while the wake message itself always fits. */
export const MAX_CAPTURED_CHARS = 64_000;
/** 24 h — a 2-hour `make -j` build must be watchable. `sleep` caps at 3600
 * because it blocks a turn; a watch costs nothing. */
export const MAX_TIMEOUT_SECONDS = 86_400;
export const KILL_GRACE_MS = 5_000;
export const WAKE_MARKER = "[on_halt]";

export type HaltOutcome = "success" | "error" | "timeout";

/**
 * Classify how a watched process settled. A timeout outranks the exit status
 * it caused: a child SIGTERM'd (or SIGKILL'd) by the timeout is a timeout,
 * never an error.
 */
export function classifyExit(e: { exitCode: number | null; signal: string | null; timedOut: boolean }): HaltOutcome {
	if (e.timedOut) return "timeout";
	if (e.exitCode === 0 && e.signal === null) return "success";
	return "error";
}

/**
 * Validate a model-supplied timeout. Throws for non-number, non-finite,
 * non-positive, and over-limit values; returns valid fractional values
 * unchanged.
 */
export function validateTimeout(timeout: unknown): number {
	if (typeof timeout !== "number" || !Number.isFinite(timeout)) {
		throw new Error(`timeout must be a finite number of seconds, got ${String(timeout)}`);
	}
	if (timeout <= 0) {
		throw new Error(`timeout must be greater than 0 seconds, got ${timeout}`);
	}
	if (timeout > MAX_TIMEOUT_SECONDS) {
		throw new Error(`timeout must be at most ${MAX_TIMEOUT_SECONDS} seconds, got ${timeout}`);
	}
	return timeout;
}

/** The id grammar the wake message names. */
export function watchIdFor(seq: number): string {
	return `halt-${seq}`;
}