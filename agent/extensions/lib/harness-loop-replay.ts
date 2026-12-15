/**
 * harness-loop-replay — the replay spec builder: real session transcripts in,
 * replay fixtures and the corpus files + manifest the loop replays out.
 *
 * **What this owns:** the transcript → replay-spec path (the corpus builder),
 * the corpus read/write + manifest under `loopPaths().fixturesDir`, and the
 * held-out refs the leakage audit's `heldOutRefs` input reads. The live
 * `pi -p` runner, the judge parser and the metrics adapter land with Task 6/7;
 * this module is the corpus side only.
 *
 * **Why the parser is reused.** One parser per format: every transcript is
 * read through `lib/analytics.ts`'s `parseTranscript` + `segmentTasks` — no
 * second JSONL reader here, by the plan's global constraint.
 *
 * **Why the ids are `harnessFixtureId("replay", task.id)`.** The opportunity-
 * id shape (sha1 of `rule|scope`) — the same shape every other fixture in the
 * loop mints, so a replay fixture's id is comparable to any other's.
 *
 * **Why the baseline is empty.** `baseline.score = 0` / `baseline.cost = 0`
 * are placeholders: Task 6's baseline recording fills them from the live
 * harness. This module only builds the seeds.
 *
 * @module lib/harness-loop-replay
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { isWake, parseTranscript, segmentTasks, type Opportunity, type Task, type TranscriptEntry } from "./analytics.js";
import type { Split } from "./analytics-gate.js";
import type { LoopPaths } from "./harness-loop.js";
import { harnessFixtureId } from "./harness-loop-fixtures.js";

/**
 * The seed of a replay fixture: the request the candidate must answer, the
 * project it was asked in, and the genuine user turns the session carried
 * (wakes dropped — an injected `[on_halt]` message is not a user turn).
 */
export interface ReplaySeed {
	readonly request: string;
	readonly project: string;
	readonly userTurns: readonly string[];
}

/**
 * One replay fixture: the id (sha1 of `replay|<task.id>`), the split it
 * belongs to, the trigger sentence the proposer prompt carries, the seed, the
 * recorded baseline (empty until Task 6's live recording fills it), and the
 * judge's rubric.
 */
export interface ReplayFixture {
	readonly id: string;
	readonly split: Split;
	readonly trigger: string;
	readonly seed: ReplaySeed;
	readonly baseline: { score: number; criteria: readonly string[]; cost: number };
	readonly rubric: readonly string[];
}

/** The corpus manifest: when it was built, which sessions fed it, and one row per fixture. */
export interface CorpusManifest {
	builtAt: string;
	sourceSessions: readonly string[];
	fixtures: { id: string; split: Split; trigger: string; baselineScore: number }[];
}

/**
 * Every session transcript one directory level under `sessionsDir` — the
 * `.jsonl` files only, sorted — the loop's corpus source. A missing directory
 * is `[]`, never a throw: the corpus build must not die on an agent dir with
 * no sessions yet.
 */
export function sessionsUnder(sessionsDir: string): string[] {
	if (!existsSync(sessionsDir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = join(sessionsDir, entry.name);
		for (const file of readdirSync(dir, { withFileTypes: true })) {
			if (file.name.endsWith(".jsonl")) out.push(join(dir, file.name));
		}
	}
	return out.sort();
}

/** A task's request: its first entry's text when that entry is a genuine user message, else `""`. */
function requestOf(task: Task): string {
	const first = task.entries[0];
	return first !== undefined && first.kind === "message" && first.role === "user" ? (first.text ?? "") : "";
}

/** A task's tool-call count: summed across its messages' `toolCall` refs — ≥1 makes it dev-eligible. */
function toolCallCountOf(task: Task): number {
	let count = 0;
	for (const entry of task.entries) {
		if (entry.kind === "message") count += entry.toolCalls?.length ?? 0;
	}
	return count;
}

/**
 * The selection rule: order every task by `(sessionFile asc, startTs asc)`,
 * dev = the first `devCount` eligible tasks (≥1 tool call and a ≥20-char
 * request); held-out = the next `heldOutCount` eligible tasks after the dev
 * cut — an ineligible task lands in neither split, disjoint by construction,
 * and a small corpus returns what exists (no padding).
 */
export function selectTasks(
	bySession: readonly { sessionFile: string; tasks: Task[] }[],
	devCount: number,
	heldOutCount: number,
): { dev: Task[]; heldOut: Task[] } {
	const ordered = [...bySession]
		.sort((a, b) => (a.sessionFile < b.sessionFile ? -1 : a.sessionFile > b.sessionFile ? 1 : 0))
		.flatMap((session) => [...session.tasks].sort((a, b) => a.startTs - b.startTs));
	const eligible = (task: Task): boolean => toolCallCountOf(task) >= 1 && requestOf(task).length >= 20;
	const dev = ordered.filter(eligible).slice(0, devCount);
	const lastDev = dev[dev.length - 1];
	const cut = lastDev !== undefined ? ordered.lastIndexOf(lastDev) + 1 : 0;
	const heldOut = ordered.slice(cut).filter(eligible).slice(0, heldOutCount);
	return { dev, heldOut };
}

/** The per-fixture rubric: 3–5 judge lines derived from the seed's request — one reads the request, one names the project, the rest are the replay's own rules. */
export function baselineCriteria(seed: ReplaySeed): string[] {
	const subject = seed.request.length > 0 ? seed.request.slice(0, 80) : "(no request text)";
	return [
		`replays the recorded request: ${subject}`,
		`works in the recorded project: ${seed.project}`,
		`answers with tool calls, not a bare reply`,
		`is judged against this fixture's rubric`,
	];
}

/**
 * One replay fixture from one task: the id is the opportunity-id shape over
 * `replay|<task.id>`, the seed is the task's first user message and its
 * non-wake user turns, and the baseline is empty (score/cost 0) until Task
 * 6's live recording fills it.
 */
export function replaySpecFromTask(task: Task, split: Split, trigger: string): ReplayFixture {
	const seed: ReplaySeed = {
		request: requestOf(task),
		project: task.projectId,
		userTurns: task.entries
			.filter((entry): entry is Extract<TranscriptEntry, { kind: "message" }> => entry.kind === "message" && entry.role === "user" && !isWake(entry))
			.map((entry) => entry.text ?? ""),
	};
	const criteria = baselineCriteria(seed);
	return {
		id: harnessFixtureId("replay", task.id),
		split,
		trigger,
		seed,
		baseline: { score: 0, criteria, cost: 0 },
		rubric: criteria,
	};
}

/**
 * The corpus build: walk every session under the agent dir, segment each
 * transcript into tasks, apply the selection rule, and mint the replay
 * fixtures — dev tasks as held-in, held-out tasks as held-out. An empty or
 * missing sessions dir is `[]`, never a throw; one unreadable transcript is a
 * note and a skip (it costs only itself).
 */
export function buildReplaySpecs(options: { agentDirPath: string; devCount: number; heldOutCount: number; findings?: readonly Opportunity[] }): ReplayFixture[] {
	const bySession: { sessionFile: string; tasks: Task[] }[] = [];
	for (const sessionFile of sessionsUnder(join(options.agentDirPath, "sessions"))) {
		try {
			bySession.push({ sessionFile, tasks: segmentTasks(parseTranscript(sessionFile)) });
		} catch {
			continue; // one unreadable transcript is a note and a skip
		}
	}
	const fileOfTask = new Map<Task, string>();
	for (const session of bySession) for (const task of session.tasks) fileOfTask.set(task, session.sessionFile);
	const { dev, heldOut } = selectTasks(bySession, options.devCount, options.heldOutCount);
	const fixtureOf = (task: Task, split: Split): ReplayFixture => {
		const trigger = `replayed from ${basename(fileOfTask.get(task) ?? "")}`;
		return replaySpecFromTask(task, split, trigger);
	};
	return [...dev.map((task) => fixtureOf(task, "held-in")), ...heldOut.map((task) => fixtureOf(task, "held-out"))];
}

/**
 * Writes the corpus: one `<id>.json` per fixture under
 * `fixturesDir/<split>/`, plus `fixtures/manifest.json` (the built time, the
 * source sessions, and one row per fixture). Returns the manifest.
 */
export function writeCorpus(paths: LoopPaths, fixtures: readonly ReplayFixture[], sourceSessions: readonly string[]): CorpusManifest {
	const manifest: CorpusManifest = {
		builtAt: new Date().toISOString(),
		sourceSessions: [...sourceSessions],
		fixtures: fixtures.map((fixture) => ({ id: fixture.id, split: fixture.split, trigger: fixture.trigger, baselineScore: fixture.baseline.score })),
	};
	for (const fixture of fixtures) {
		const dir = join(paths.fixturesDir, fixture.split);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${fixture.id}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
	}
	// Prune stale fixtures: a `<split>/*.json` not in the new set is removed, so a
	// rebuild never leaves an invisible fixture behind (a leakage hole). The
	// manifest and non-`.json` files are left alone.
	for (const split of ["held-in", "held-out"] as const) {
		const dir = join(paths.fixturesDir, split);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith(".json")) continue;
			const id = entry.slice(0, -".json".length);
			if (!fixtures.some((fixture) => fixture.id === id)) rmSync(join(dir, entry));
		}
	}
	mkdirSync(paths.fixturesDir, { recursive: true });
	writeFileSync(join(paths.fixturesDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	return manifest;
}

/** A fixture's shape gate: string `id`, `split`, and `trigger` — the fields every consumer reads. */
function isFixtureShape(value: unknown): value is ReplayFixture {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return typeof candidate.id === "string" && typeof candidate.split === "string" && typeof candidate.trigger === "string";
}

/**
 * Reads the corpus back: the manifest's rows, each re-loaded from its own
 * `<split>/<id>.json`. An unwritten corpus (no manifest) is `[]`, never a
 * throw — the loop's gate treats "no corpus" as "nothing to replay".
 */
export function readCorpus(paths: LoopPaths): ReplayFixture[] {
	const manifestPath = join(paths.fixturesDir, "manifest.json");
	if (!existsSync(manifestPath)) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch {
		return []; // a corrupt manifest is "no corpus", never a throw
	}
	if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as CorpusManifest).fixtures)) return [];
	const rows = (parsed as CorpusManifest).fixtures.filter(isFixtureShape);
	const out: ReplayFixture[] = [];
	for (const row of rows) {
		try {
			const fixture: unknown = JSON.parse(readFileSync(join(paths.fixturesDir, row.split, `${row.id}.json`), "utf8"));
			if (isFixtureShape(fixture)) out.push(fixture);
		} catch {
			// a row whose fixture file is missing or unparsable is skipped
		}
	}
	return out;
}

/**
 * The leakage audit's input: every held-out fixture's id AND its corpus path —
 * the native `join` path and a forward-slash-normalized one, so a proposer
 * session that touched either (POSIX transcript text included) is caught.
 */
export function heldOutRefs(manifest: CorpusManifest, paths: LoopPaths): string[] {
	return manifest.fixtures
		.filter((fixture) => fixture.split === "held-out")
		.flatMap((fixture) => {
			const native = join(paths.fixturesDir, "held-out", `${fixture.id}.json`);
			const posix = native.replaceAll("\\", "/");
			return posix === native ? [fixture.id, native] : [fixture.id, native, posix];
		});
}