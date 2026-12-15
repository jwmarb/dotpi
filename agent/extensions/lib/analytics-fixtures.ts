/**
 * analytics-fixtures — the fixture suite: the improvement loop's acceptance
 * inputs. One held-in case targets the loop's known failure — the wake-grammar
 * boundary: an injected wake miscounted as a task start — and the held-out
 * cases guard the other segment behaviours; each records its expected segment
 * outcome under the baseline config ({@link BASELINE}).
 *
 * The metric: the task count a spec segments into — the fragmentation the
 * gate's headline (time-to-complete-task) measures. A wake miscounted as a
 * task start splits the task and its completion is reported at the first
 * boundary, so the count is the comparison quantity; lower is better. The
 * replay is {@link segmentTasks}'s walk with the grammar as a parameter — the
 * config is opaque to the gate, each fixture's {@link Fixture.evaluate}
 * interprets it (the replay driver's job); a malformed config falls to the
 * empty prefix list, every user message a task start — the failure side,
 * fails closed.
 *
 * @module lib/analytics-fixtures
 */
import { createHash } from "node:crypto";

import type { Config, Fixture } from "./analytics-gate.js";
import { isWake, WAKE_PREFIXES, type TranscriptEntry } from "./analytics.js";

/** The baseline config: the engine's wake grammar — the candidate the held-in fixtures must strictly beat. */
export const BASELINE: Config = { wakePrefixes: WAKE_PREFIXES };

/** A fixture's id — the opportunity-id shape (sha1 of `rule|scope`), the provenance's fallback key. */
const fixtureId = (rule: string, scope: string): string => createHash("sha1").update(`${rule}|${scope}`).digest("hex");

// ---------------------------------------------------------------------------
// The specs: the task shapes each fixture replays.
// ---------------------------------------------------------------------------

/** The held-in spec: one genuine request plus two injected wakes — the boundary the known failure miscounts. */
const WAKE_BOUNDARY_SPEC: readonly TranscriptEntry[] = [
	{ kind: "session", ts: "2026-12-14T10:00:00.000Z", id: "fixture-1", cwd: "/proj" },
	{ kind: "message", ts: "2026-12-14T10:00:01.000Z", role: "user", text: "implement the analytics engine" },
	{ kind: "message", ts: "2026-12-14T10:00:02.000Z", role: "assistant", text: "on it" },
	{ kind: "message", ts: "2026-12-14T10:05:00.000Z", role: "user", text: "[subagent update] the parser lands" },
	{ kind: "message", ts: "2026-12-14T10:10:00.000Z", role: "user", text: "[on_halt] the build finished" },
	{ kind: "message", ts: "2026-12-14T10:10:01.000Z", role: "assistant", text: "done" },
];

/** A genuine second request mid-delegation: the wake grammar must not swallow it — a task starts at the request. */
const MID_DELEGATION_SPEC: readonly TranscriptEntry[] = [
	{ kind: "session", ts: "2026-12-14T10:00:00.000Z", id: "fixture-2", cwd: "/proj" },
	{ kind: "message", ts: "2026-12-14T10:00:01.000Z", role: "user", text: "run the suite" },
	{ kind: "custom", ts: "2026-12-14T10:01:00.000Z", customType: "kanban-reminder" },
	{ kind: "message", ts: "2026-12-14T10:02:00.000Z", role: "user", text: "also fix the lint" },
	{ kind: "message", ts: "2026-12-14T10:02:01.000Z", role: "assistant", text: "on it" },
];

/** Entries before the first genuine request — wakes and the session header — belong to no task. */
const PRE_FIRST_REQUEST_SPEC: readonly TranscriptEntry[] = [
	{ kind: "session", ts: "2026-12-14T10:00:00.000Z", id: "fixture-3", cwd: "/proj" },
	{ kind: "custom", ts: "2026-12-14T10:00:01.000Z", customType: "kanban-reminder" },
	{ kind: "message", ts: "2026-12-14T10:00:02.000Z", role: "user", text: "[on_halt] the build finished" },
	{ kind: "message", ts: "2026-12-14T10:01:00.000Z", role: "user", text: "ship it" },
	{ kind: "message", ts: "2026-12-14T10:01:01.000Z", role: "assistant", text: "done" },
];

/** A child dispatch with no `.exit` on disk: the child's interval caps at the task end — the task still counts once. (The count does not see the cap; the spec carries the behaviour and the count is its regression guard.) */
const CAPPED_CHILD_SPEC: readonly TranscriptEntry[] = [
	{ kind: "session", ts: "2026-12-14T10:00:00.000Z", id: "fixture-4", cwd: "/proj" },
	{ kind: "message", ts: "2026-12-14T10:00:01.000Z", role: "user", text: "run the child" },
	{ kind: "message", ts: "2026-12-14T10:00:02.000Z", role: "assistant", text: "dispatching", toolCalls: [{ id: "c1", name: "subagent" }] },
	{ kind: "tool_result", ts: "2026-12-14T10:05:00.000Z", toolCallId: "c1", runId: "run-1" },
	{ kind: "message", ts: "2026-12-14T10:05:01.000Z", role: "assistant", text: "done" },
];

/** A session with only injected messages: zero tasks. */
const WAKES_ONLY_SPEC: readonly TranscriptEntry[] = [
	{ kind: "session", ts: "2026-12-14T10:00:00.000Z", id: "fixture-5", cwd: "/proj" },
	{ kind: "custom", ts: "2026-12-14T10:00:01.000Z", customType: "kanban-reminder" },
	{ kind: "message", ts: "2026-12-14T10:00:02.000Z", role: "user", text: "[on_halt] the build finished" },
];

// ---------------------------------------------------------------------------
// The replay
// ---------------------------------------------------------------------------

/** The candidate's wake grammar: `wakePrefixes` when it is an array of strings, the empty list otherwise — the failure side, fails closed. */
function prefixesOf(config: Config): readonly string[] {
	const prefixes = config["wakePrefixes"];
	if (!Array.isArray(prefixes)) return [];
	return prefixes.filter((prefix): prefix is string => typeof prefix === "string");
}

/** The engine's {@link isWake} with the grammar as a parameter: kanban-reminder customs are wakes by kind, a user message is a wake when its text starts with one of `prefixes`. */
function isWakeUnder(entry: TranscriptEntry, prefixes: readonly string[]): boolean {
	if (entry.kind === "custom") return isWake(entry);
	if (entry.kind === "message" && entry.role === "user") {
		const text = entry.text ?? "";
		return prefixes.some((prefix) => text.startsWith(prefix));
	}
	return false;
}

/** The replay: segment the spec under the candidate's wake grammar and count the tasks — the suite's metric. */
function countTasks(entries: readonly TranscriptEntry[], prefixes: readonly string[]): number {
	let count = 0;
	for (const entry of entries) {
		if (entry.kind === "message" && entry.role === "user" && !isWakeUnder(entry, prefixes)) count++;
	}
	return count;
}

// ---------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------

/**
 * The fixture suite: the held-in weakness — the wake-grammar boundary, the
 * known failure — and the held-out regression guards over the other segment
 * behaviours, each with its recorded outcome under the baseline config.
 */
export const FIXTURES: Fixture[] = [
	{
		split: "held-in",
		id: fixtureId("wake-grammar", "injected-wake-boundary"),
		trigger: "an injected wake miscounted as a task start: [subagent update] and [on_halt] messages split the task at their boundaries",
		baseline: { metric: 3, resolvedIds: [] },
		evaluate: (config) => ({ metric: countTasks(WAKE_BOUNDARY_SPEC, prefixesOf(config)), resolvedIds: [] }),
	},
	{
		split: "held-out",
		id: fixtureId("wake-grammar", "mid-delegation-request"),
		trigger: "a genuine new user request mid-delegation starts a new task — the wake grammar must not swallow it",
		baseline: { metric: 2, resolvedIds: [] },
		evaluate: (config) => ({ metric: countTasks(MID_DELEGATION_SPEC, prefixesOf(config)), resolvedIds: [] }),
	},
	{
		split: "held-out",
		id: fixtureId("wake-grammar", "pre-first-request-wakes"),
		trigger: "entries before the first genuine request — wakes and the session header — belong to no task",
		baseline: { metric: 1, resolvedIds: [] },
		evaluate: (config) => ({ metric: countTasks(PRE_FIRST_REQUEST_SPEC, prefixesOf(config)), resolvedIds: [] }),
	},
	{
		split: "held-out",
		id: fixtureId("wake-grammar", "capped-child-interval"),
		trigger: "a child run whose .exit sidecar is missing caps at the task end — the task still counts once",
		baseline: { metric: 1, resolvedIds: [] },
		evaluate: (config) => ({ metric: countTasks(CAPPED_CHILD_SPEC, prefixesOf(config)), resolvedIds: [] }),
	},
	{
		split: "held-out",
		id: fixtureId("wake-grammar", "wakes-only-session"),
		trigger: "a session with only injected messages is zero tasks",
		baseline: { metric: 0, resolvedIds: [] },
		evaluate: (config) => ({ metric: countTasks(WAKES_ONLY_SPEC, prefixesOf(config)), resolvedIds: [] }),
	},
];