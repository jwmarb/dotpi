/**
 * analytics-fixtures — the fixture suite: the improvement loop's acceptance
 * inputs. One held-in case targets the loop's known failure — the wake-grammar
 * boundary: an injected wake miscounted as a task start — and the held-out
 * cases guard the other segment behaviours; each records its expected segment
 * outcome under the baseline config ({@link BASELINE}).
 *
 * The metric: the distance between the task count a spec segments into and
 * its recorded expected count — |count − expected|, 0 when the candidate
 * reproduces the expectation; lower is better. The distance so the gate's
 * "worse = larger" rule fires in both directions: a grammar that swallows
 * every message (overcount) regresses the guards exactly as an injected wake
 * splitting a task (undercount) does. The recorded baseline is the failure
 * side's distance from the expected — the held-in fixture's recorded failure
 * (3 tasks from one request + two wakes, expected 1) is the distance 2; the
 * held-out fixtures record 0, their expected outcome reproducing itself
 * under the baseline. The replay is {@link segmentTasks}'s walk with the
 * grammar as a parameter — the config is opaque to the gate, each fixture's
 * {@link Fixture.evaluate} interprets it (the replay driver's job); a
 * malformed config falls to the empty prefix list, every user message a task
 * start — the failure side, fails closed.
 *
 * @module lib/analytics-fixtures
 */
import { createHash } from "node:crypto";

import type { Config, Fixture, Split } from "./analytics-gate.js";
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
 * One fixture's definition: its split, its provenance trigger, its spec, and
 * the two counts the distance encoding reads — `expected`, the task count
 * under the engine's grammar, and `failCount`, the recorded failure-side
 * count (the empty prefix list, every user message a task start). The
 * recorded baseline is the failure's distance from the expected: the held-in
 * fixture records its failure (3 tasks from one request + two wakes,
 * expected 1 → distance 2); the held-out fixtures record 0 — their expected
 * outcome reproduces itself under the baseline.
 */
interface FixtureDef {
	readonly split: Split;
	readonly scope: string;
	readonly trigger: string;
	readonly spec: readonly TranscriptEntry[];
	readonly expected: number;
	readonly failCount: number;
}

const FIXTURE_DEFS: readonly FixtureDef[] = [
	{
		split: "held-in",
		scope: "injected-wake-boundary",
		trigger: "an injected wake miscounted as a task start: [subagent update] and [on_halt] messages split the task at their boundaries",
		spec: WAKE_BOUNDARY_SPEC,
		expected: 1,
		failCount: 3,
	},
	{
		split: "held-out",
		scope: "mid-delegation-request",
		trigger: "a genuine new user request mid-delegation starts a new task — the wake grammar must not swallow it",
		spec: MID_DELEGATION_SPEC,
		expected: 2,
		failCount: 2,
	},
	{
		split: "held-out",
		scope: "pre-first-request-wakes",
		trigger: "entries before the first genuine request — wakes and the session header — belong to no task",
		spec: PRE_FIRST_REQUEST_SPEC,
		expected: 1,
		failCount: 1,
	},
	{
		split: "held-out",
		scope: "capped-child-interval",
		trigger: "a child run whose .exit sidecar is missing caps at the task end — the task still counts once",
		spec: CAPPED_CHILD_SPEC,
		expected: 1,
		failCount: 1,
	},
	{
		split: "held-out",
		scope: "wakes-only-session",
		trigger: "a session with only injected messages is zero tasks",
		spec: WAKES_ONLY_SPEC,
		expected: 0,
		failCount: 0,
	},
];

/**
 * The suite: each fixture's {@link Fixture.evaluate} the distance between its
 * candidate count and its expected count — |count − expected|, 0 when the
 * candidate reproduces the expectation — so the gate's "worse = larger" rule
 * fires in both directions: overcount and undercount alike regress.
 */
export const FIXTURES: Fixture[] = FIXTURE_DEFS.map((def) => ({
	split: def.split,
	id: fixtureId("wake-grammar", def.scope),
	trigger: def.trigger,
	baseline: { metric: Math.abs(def.failCount - def.expected), resolvedIds: [] },
	evaluate: (config: Config) => ({ metric: Math.abs(countTasks(def.spec, prefixesOf(config)) - def.expected), resolvedIds: [] }),
}));

/** The pin's input: one fixture's spec with its expected task count under the engine's grammar. */
export interface FixtureSpec {
	/** The fixture's scope — the pin test's name. */
	readonly scope: string;
	/** The fixture's spec. */
	readonly spec: readonly TranscriptEntry[];
	/** The task count `segmentTasks` must produce — the engine pins the replay's recorded expectation. */
	readonly expected: number;
}

/** The pin: every fixture's spec with its expected count — the engine test asserts `segmentTasks(spec).length === expected` per entry, replay == engine. */
export const FIXTURE_SPECS: readonly FixtureSpec[] = FIXTURE_DEFS.map(({ scope, spec, expected }) => ({ scope, spec, expected }));