/**
/**
 * analytics-fixtures — the fixture suite: the improvement loop's acceptance
 * inputs. One held-in case targets the loop's known failure — the wake-grammar
 * boundary: an injected wake miscounted as a task start — and the held-out
 * cases guard the other segment behaviours.
 *
 * The metric: the distance between the task count a spec segments into and
 * its recorded expected count — |count − expected|, 0 when the candidate
 * reproduces the expectation; lower is better. The distance so the gate's
 * "worse = larger" rule fires in both directions: a grammar that swallows
 * every message (overcount) regresses the guards exactly as an injected wake
 * splitting a task (undercount) does.
 *
 * The recorded baseline is 0 for every fixture — the baseline config
 * ({@link BASELINE}, the engine's grammar) reproduces every spec's expected
 * count — and the gate resolves a held-in fixture when the candidate's
 * distance matches it: a candidate that merely beats the recorded failure
 * distance still miscounts. The failure side is recorded separately
 * (`failDistance`): the empty-prefix walk's distance from expected — 2 for
 * the held-in spec (3 tasks from one request + two wakes, expected 1); the
 * held-out specs' failure sides are 0, except the two that overcount by one
 * (the pre-first wakes and the wakes-only session — the labels the old
 * `failCount` field got wrong).
 *
 * Scope (v1): the gate covers the wake-grammar distance only — the task
 * count. {@link segmentTime}'s segment outcomes are not measured: the
 * capped-child spec carries the interval-cap behaviour and its count is the
 * regression guard.
 *
 * The replay is {@link segmentTasks}'s walk with the grammar as a parameter —
 * the config is opaque to the gate, each fixture's {@link Fixture.evaluate}
 * interprets it (the replay driver's job); the grammar itself is the engine's
 * {@link isWakeWith} with the candidate's prefixes — one implementation, never
 * re-derived. A malformed config falls to the empty prefix list, every user
 * message a task start — the failure side, fails closed.
 *
 * @module lib/analytics-fixtures
 */
import { createHash } from "node:crypto";

import type { Config, Fixture, Split } from "./analytics-gate.js";
import { isWakeWith, WAKE_PREFIXES, type TranscriptEntry } from "./analytics.js";
/** The baseline config: the engine's wake grammar — the recorded outcome: every fixture's distance 0 under it. */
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

/** The replay: segment the spec under the candidate's wake grammar — the engine's {@link isWakeWith} — and count the tasks; the suite's metric. */
function countTasks(entries: readonly TranscriptEntry[], prefixes: readonly string[]): number {
	let count = 0;
	for (const entry of entries) {
		if (entry.kind === "message" && entry.role === "user" && !isWakeWith(entry, prefixes)) count++;
	}
	return count;
}

// ---------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------

/**
/**
 * One fixture's definition: its split, its provenance trigger, its spec, and
 * the two counts the distance encoding reads — `expected`, the task count
 * under the engine's grammar, and `failDistance`, the recorded failure side's
 * distance from it (the empty prefix list, every user message a task start:
 * 2 for the held-in spec, 0/1/0/1 for the held-out ones — the two overcount
 * labels the old `failCount` field got wrong). The recorded baseline is 0 for
 * every fixture — the baseline config reproduces the expectations — and the
 * failure distance is the record of the failure, not the comparison.
 */
interface FixtureDef {
	readonly split: Split;
	readonly scope: string;
	readonly trigger: string;
	readonly spec: readonly TranscriptEntry[];
	readonly expected: number;
	readonly failDistance: number;
}

const FIXTURE_DEFS: readonly FixtureDef[] = [
	{
		split: "held-in",
		scope: "injected-wake-boundary",
		trigger: "an injected wake miscounted as a task start: [subagent update] and [on_halt] messages split the task at their boundaries",
		spec: WAKE_BOUNDARY_SPEC,
		expected: 1,
		failDistance: 2,
	},
	{
		split: "held-out",
		scope: "mid-delegation-request",
		trigger: "a genuine new user request mid-delegation starts a new task — the wake grammar must not swallow it",
		spec: MID_DELEGATION_SPEC,
		expected: 2,
		failDistance: 0,
	},
	{
		split: "held-out",
		scope: "pre-first-request-wakes",
		trigger: "entries before the first genuine request — wakes and the session header — belong to no task",
		spec: PRE_FIRST_REQUEST_SPEC,
		expected: 1,
		failDistance: 1,
	},
	{
		split: "held-out",
		scope: "capped-child-interval",
		trigger: "a child run whose .exit sidecar is missing caps at the task end — the task still counts once",
		spec: CAPPED_CHILD_SPEC,
		expected: 1,
		failDistance: 0,
	},
	{
		split: "held-out",
		scope: "wakes-only-session",
		trigger: "a session with only injected messages is zero tasks",
		spec: WAKES_ONLY_SPEC,
		expected: 0,
		failDistance: 1,
	},
];

/**
 * The suite: each fixture's {@link Fixture.evaluate} the distance between its
 * candidate count and its expected count — |count − expected|, 0 when the
 * candidate reproduces the expectation — and the recorded baseline 0: the
 * gate resolves a held-in fixture when the candidate's distance matches it
 * (the expectation reproduced), so the failure side (`failDistance`) is a
 * record, not the comparison.
 */
export const FIXTURES: Fixture[] = FIXTURE_DEFS.map((def) => ({
	split: def.split,
	id: fixtureId("wake-grammar", def.scope),
	trigger: def.trigger,
	baseline: { metric: 0, resolvedIds: [] },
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