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

export interface OutputSnapshot {
	text: string;
	/** Every char appended, dropped or not. */
	totalChars: number;
	droppedChars: number;
}

/**
 * Bounded output capture: head = first `limit/2`, tail = last `limit/2`, kept
 * live so a chatty child (e.g. `yes`) is capped at the accumulator, before
 * formatting. stdout and stderr are appended into one stream, interleaved in
 * arrival order (Assumption A4 — no per-stream tagging).
 */
export function createOutputAccumulator(limit = MAX_CAPTURED_CHARS): { append(chunk: string): void; snapshot(): OutputSnapshot } {
	const chunks: string[] = [];
	let totalChars = 0;
	return {
		append(chunk: string): void {
			if (chunk.length === 0) return;
			chunks.push(chunk);
			totalChars += chunk.length;
		},
		snapshot(): OutputSnapshot {
			const full = chunks.join("");
			if (full.length <= limit) return { text: full, totalChars, droppedChars: 0 };
			const head = Math.floor(limit / 2);
			const text = full.slice(0, head) + full.slice(full.length - (limit - head));
			return { text, totalChars, droppedChars: totalChars - text.length };
		},
	};
}

/**
 * Truncate a captured output to the wake-message cap: head = `cap/2`, tail =
 * the rest, joined with the spec's `[…truncated N chars…]` marker (the N is
 * the dropped char count, never the rendered marker length). Applied inside
 * the formatter, so no caller can leak a 64 000-char body.
 */
export function truncateOutput(text: string, cap: number = MAX_OUTPUT_CHARS): string {
	if (text.length <= cap) return text;
	const head = Math.floor(cap / 2);
	const tail = cap - head;
	return `${text.slice(0, head)}\n\n[…truncated ${text.length - cap} chars…]\n\n${text.slice(text.length - tail)}`;
}

export interface WakeMessageInput {
	id: string;
	command: string;
	cwd: string;
	outcome: HaltOutcome;
	exitCode: number | null;
	signal: string | null;
	/** Set only on timeout: which signals the kill escalated through. */
	killPhase: "SIGTERM" | "SIGTERM+SIGKILL" | null;
	/** Set instead of the status line when the spawn itself failed. */
	spawnError?: string;
	elapsedMs: number;
	timeoutMs?: number;
	output: string;
}

/**
 * The wake-message grammar. Fixed layout: marker line first (so the agent and
 * tests recognize an `[on_halt]` report), then id/command/cwd, the status line
 * (`exit code: N` / `signal: SIG…` / `timed out after Ns (…)` / `spawn failed:`),
 * elapsed, and a fenced body of `truncateOutput(output)` — applied here, inside
 * the formatter, so no caller can leak a 64 000-char body. Empty output says
 * `(no output)` rather than printing an empty fence.
 */
export function formatWakeMessage(input: WakeMessageInput): string {
	const lines: string[] = [];
	lines.push(`${WAKE_MARKER} watch ${input.id} — ${input.outcome}`);
	lines.push(`command: ${input.command}`);
	lines.push(`cwd: ${input.cwd}`);
	if (input.spawnError !== undefined) {
		lines.push(`spawn failed: ${input.spawnError}`);
	} else if (input.outcome === "timeout") {
		const phase = input.killPhase ? ` (${input.killPhase})` : "";
		lines.push(`timed out after ${Math.round((input.timeoutMs ?? 0) / 1000)}s${phase}`);
	} else if (input.signal !== null) {
		lines.push(`signal: ${input.signal}`);
	} else {
		lines.push(`exit code: ${input.exitCode}`);
	}
	lines.push(`elapsed: ${Math.round(input.elapsedMs / 1000)}s`);
	if (input.output.length === 0) {
		lines.push("(no output)");
	} else {
		lines.push(`output (${input.output.length} chars):`);
		lines.push("```");
		lines.push(truncateOutput(input.output));
		lines.push("```");
	}
	lines.push(`End of ${WAKE_MARKER} watch ${input.id}.`);
	return lines.join("\n");
}