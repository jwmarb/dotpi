/**
 * harness-loop-replay — the replay spec builder and the headless runner: real
 * session transcripts in, replay fixtures and the corpus files + manifest the
 * loop replays out, and the live `pi -p` trials, judge scoring, and baseline
 * recording that measure a candidate against them.
 *
 * **What this owns:** the transcript → replay-spec path (the corpus builder),
 * **What this owns:** the transcript → replay-spec path (the corpus builder),
 * the corpus read/write + manifest under `loopPaths().fixturesDir`, the
 * held-out refs the leakage audit's `heldOutRefs` input reads, Task 6's
 * runner: the headless `pi -p` child, the judge parse, the metrics adapter,
 * and the baseline recording — and Task 8's drivers over it: the pi subagent
 * proposer ({@link piProposer}) and the replay evaluator ({@link piEvaluator}),
 * the deterministic gate first and the live split only when the gate is green.
 * **Why the parser is reused.** One parser per format: every transcript is
 * read through `lib/analytics.ts`'s `parseTranscript` + `segmentTasks` — no
 * second JSONL reader here, by the plan's global constraint.
 *
 * **Why the ids are `harnessFixtureId("replay", task.id)`.** The opportunity-
 * id shape (sha1 of `rule|scope`) — the same shape every other fixture in the
 * loop mints, so a replay fixture's id is comparable to any other's.
 *
 * **Why the baseline starts empty.** `baseline.score = 0` / `baseline.cost = 0`
 * are placeholders: `recordBaselines` fills them from the live harness.
 *
 * @module lib/harness-loop-replay
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

import { KILL_GRACE_MS, WIN32_DRAIN_MS } from "../on-halt.js";
import { win32TreeKill } from "./win32-kill.js";
import { parseAgentFile } from "./agents.js";
import { computeMetrics, isWake, parseTranscript, segmentTasks, type Opportunity, type Task, type TranscriptEntry } from "./analytics.js";
import { gate, type Split } from "./analytics-gate.js";
import {
	DEFAULT_WEIGHTS,
	MAX_WALL_MS,
	TRIALS,
	diffTrees,
	isChangeSetPath,
	renderProposerPrompt,
	scoreLive,
	type CriterionOutcome,
	type Evaluator,
	type EvaluatorRequest,
	type EvaluatorResult,
	type LoopPaths,
	type Proposer,
	type ProposerRequest,
	type ProposerResult,
	type TrialResult,
} from "./harness-loop.js";
import { harnessFixtureId } from "./harness-loop-fixtures.js";
import { agentDir, agentsDir } from "./layout.js";
import { BE_BUN_ENV, piLaunch, type PiLaunch } from "./runtime.js";
import { readAgentSettings } from "./settings.js";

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

/** The per-fixture rubric: 3 judge lines derived from the seed's request — one reads the request (newlines collapsed), one names the project, one is the replay's own rule. */
export function baselineCriteria(seed: ReplaySeed): string[] {
	const subject = seed.request.length > 0 ? seed.request.slice(0, 80).replace(/\s+/g, " ") : "(no request text)";
	return [
		`replays the recorded request: ${subject}`,
		`works in the recorded project: ${seed.project}`,
		`answers with tool calls, not a bare reply`,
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
 * source sessions, and one row per fixture). The manifest lands BEFORE the
 * prune: the new set's metadata is written whatever the prune does. Returns
 * the manifest.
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
	mkdirSync(paths.fixturesDir, { recursive: true });
	writeFileSync(join(paths.fixturesDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	// Prune stale fixtures: a `<split>/*.json` whose (id, split) pair is not in
	// the new set is removed, so a rebuild never leaves an invisible fixture
	// behind (a leakage hole). The id alone is not the key: the same id can live
	// in both splits. The manifest and non-`.json` files are left alone.
	for (const split of ["held-in", "held-out"] as const) {
		const dir = join(paths.fixturesDir, split);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith(".json")) continue;
			const id = entry.slice(0, -".json".length);
			if (!fixtures.some((fixture) => fixture.id === id && fixture.split === split)) rmSync(join(dir, entry));
		}
	}
	return manifest;
}

/** A fixture file's shape gate: the full ReplayFixture — id and trigger strings, split one of the two literals, the seed's request/project strings and userTurns array, the baseline's numeric score/cost and criteria array, and the rubric array. */
function isFixtureShape(value: unknown): value is ReplayFixture {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.id !== "string" || typeof candidate.trigger !== "string") return false;
	if (candidate.split !== "held-in" && candidate.split !== "held-out") return false;
	const seed = candidate.seed;
	if (typeof seed !== "object" || seed === null) return false;
	const seedRecord = seed as Record<string, unknown>;
	if (typeof seedRecord.request !== "string" || typeof seedRecord.project !== "string" || !Array.isArray(seedRecord.userTurns)) return false;
	const baseline = candidate.baseline;
	if (typeof baseline !== "object" || baseline === null) return false;
	const baselineRecord = baseline as Record<string, unknown>;
	if (typeof baselineRecord.score !== "number" || typeof baselineRecord.cost !== "number" || !Array.isArray(baselineRecord.criteria)) return false;
	return Array.isArray(candidate.rubric);
}

/** A manifest row's shape gate: id, split, trigger and baselineScore — the fields the manifest row itself carries. */
function isManifestRow(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Record<string, unknown>;
	return (
		typeof row.id === "string" &&
		typeof row.trigger === "string" &&
		typeof row.baselineScore === "number" &&
		(row.split === "held-in" || row.split === "held-out")
	);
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
	const rows = (parsed as CorpusManifest).fixtures.filter(isManifestRow);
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

// ---------------------------------------------------------------------------
// Task 6: the headless runner, the judge parse, the metrics adapter
// ---------------------------------------------------------------------------

/** The child's default tools: pi's own four built-ins — the candidate must answer with tool calls, not a bare reply. */
const DEFAULT_REPLAY_TOOLS: readonly string[] = ["read", "bash", "edit", "write"];

/** The judge's tools: read-only — it reads the child's transcript and answers, never acts. */
const JUDGE_TOOLS: readonly string[] = ["read"];

/** One headless pi run's result: the child's streams and exit status; `killed` is true when the spawn's timeout ended it. */
export interface PiRunResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly code: number;
	readonly killed: boolean;
}

/** The spawn seam: `defaultSpawn` in production, a fake in tests — a suite never pays for a live model call. */
export type SpawnPi = (
	program: string,
	args: readonly string[],
	options: { cwd: string; env: Readonly<Record<string, string | undefined>>; timeoutMs: number },
) => Promise<PiRunResult>;

/** Resolves when a pipe's readable side ends — immediately when there is no pipe. */
function streamEnded(stream: NodeJS.ReadableStream | null): Promise<void> {
	return new Promise((res) => {
		if (stream === null) res();
		else stream.on("end", res);
	});
}

/** The real spawn: an argv array (no shell), stdout/stderr collected, the child killed at `timeoutMs` — detached on POSIX so the kill lands on the whole process group (on-halt's ruling), stdin ignored so the pipe never holds the child. Settlement follows on-halt's drain-grace ruling: `close` normally, but on `exit` a bounded grace also settles — a process OUTSIDE the killed group can hold the write end of stdout open past the child's exit, and `close` would never arrive. A spawn failure — a synchronous throw or an async `error` — resolves `code: 1` with the program and the error in stderr; a TypeError rethrows — a programmer error, not a closed trial. */
export const defaultSpawn: SpawnPi = (program, args, options) =>
	new Promise((resolve) => {
		const detached = process.platform !== "win32";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(program, [...args], { cwd: options.cwd, env: options.env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], detached });
		} catch (err) {
			// A synchronous spawn failure (CreateProcess cannot exec a .js entry on
			// Windows: libuv EFTYPE) fails this trial closed — the same shape as a
			// killed/non-zero child — instead of rejecting the whole run: the program
			// and the error ride stderr. A TypeError is a programmer error (bad argv,
			// bad options), never a closed trial — it rethrows.
			if (err instanceof TypeError) throw err;
			resolve({ stdout: "", stderr: `${program}: ${err instanceof Error ? err.message : String(err)}`, code: 1, killed: false });
			return;
		}
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		// on-halt's kill ruling: signal the whole process group when there is one
		// (POSIX, detached), so grandchildren die with the child. Windows has no
		// process-group kill: fire taskkill /F /T FIRST (once the child is dead,
		// taskkill /T loses its anchor), then the direct child as fallback; the
		// no-pid race falls back to the direct child everywhere.
		const killGroup = (signal: "SIGTERM" | "SIGKILL"): void => {
			if (win32TreeKill(child, signal)) return;
			try {
				if (detached && child.pid !== undefined) {
					process.kill(-child.pid, signal);
					return;
				}
			} catch {
				// Died race: the group may be gone; the direct kill below hits the same ESRCH.
			}
			try {
				child.kill(signal);
			} catch {
				// Same race.
			}
		};
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup("SIGTERM");
			killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
		}, options.timeoutMs);
		let settled = false;
		const settle = (code: number | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(killTimer);
			clearTimeout(drainTimer);
			resolve({ stdout, stderr, code: code ?? 1, killed: timedOut });
		};
		// on-halt's drain grace: settle on whichever wins — the pipes draining or
		// the grace expiring. A writer outside the killed group (setsid,
		// double-fork daemon) holds stdout's write end open past the child's
		// exit; `close` never arrives, so the grace guarantees the settle with
		// whatever output was retained. `close` and `error` settle immediately.
		child.on("exit", (code) => {
			drainTimer = setTimeout(() => settle(code), process.platform === "win32" ? WIN32_DRAIN_MS : KILL_GRACE_MS);
			void Promise.all([streamEnded(child.stdout), streamEnded(child.stderr)]).then(() => settle(code));
		});
		child.on("close", (code) => settle(code));
		child.on("error", (err) => {
			stderr = `${program}: ${err instanceof Error ? err.message : String(err)}`;
			settle(null);
		});
	});

/**
 * The child's argv, the gate's own shape: `-p` headless, the frozen model, the
 * tool allowlist, and the staged prompt as a FILE (`-- @path`) — the request
 * text never crosses as an argument (the `ralph-loop/gate.ts` ruling).
 * `--no-session` is deliberately absent: the child's transcript inside
 * `PI_CODING_AGENT_DIR` is what {@link metricsOfRun} measures.
 */
export function replayArgs(spec: ReplayFixture, promptPath: string, modelRef: string, tools: readonly string[] = DEFAULT_REPLAY_TOOLS): string[] {
	return ["-p", "--model", modelRef, "--tools", tools.join(","), "--", `@${promptPath}`];
}

/**
 * The judge's verdict parse: the first JSON object in stdout, one boolean key
 * per rubric line — the judge answers `{"1": true, "2": false}`, keyed by the
 * line's NUMBER, never its prose (quotes, backslashes and paths in the
 * criterion text need no echo). A criterion the reply omits — or a reply that
 * is not a JSON object at all — is a FAIL, never a pass: the judge's silence
 * fails closed (Review Focus #3).
 */
export function parseJudgeReply(stdout: string, rubric: readonly string[]): CriterionOutcome[] {
	const trimmed = stdout.trim();
	let verdict: Record<string, unknown> | undefined;
	const attempt = (text: string): void => {
		if (verdict !== undefined) return;
		try {
			const parsed: unknown = JSON.parse(text);
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) verdict = parsed as Record<string, unknown>;
		} catch {
			// not this span; the brace window below takes over
		}
	};
	attempt(trimmed);
	if (verdict === undefined) {
		const open = trimmed.indexOf("{");
		const close = trimmed.lastIndexOf("}");
		if (open !== -1 && close > open) attempt(trimmed.slice(open, close + 1));
	}
	return rubric.map((id, index) => ({ id, pass: verdict !== undefined && verdict[String(index + 1)] === true }));
}

/**
 * A transcript's tokens: every assistant message's usage block summed —
 * `input + output + cacheRead + cost.cacheWrite`, the four fields the engine's
 * cost block carries (the `Usage` type's own fields plus its cost block's
 * `cacheWrite`). A message without a usage block contributes nothing.
 */
export function tokensOfTranscript(entries: readonly TranscriptEntry[]): number {
	let total = 0;
	for (const entry of entries) {
		if (entry.kind === "message" && entry.usage !== undefined) {
			total += entry.usage.input + entry.usage.output + entry.usage.cacheRead + entry.usage.cost.cacheWrite;
		}
	}
	return total;
}

/**
 * One run's measured cost, through the engine's own reader: the transcript's
 * tokens ({@link tokensOfTranscript}), its cost from {@link computeMetrics}
 * totals, and its task count from {@link segmentTasks}.
 */
export function metricsOfRun(transcriptPath: string, agentDirPath: string): { tokens: number; cost: number; taskCount: number } {
	const entries = parseTranscript(transcriptPath);
	const tasks = segmentTasks(entries);
	const metrics = computeMetrics(tasks, [], { agentDirPath, entries });
	return { tokens: tokensOfTranscript(entries), cost: metrics.totals.total, taskCount: tasks.length };
}

/**
 * The newest session file under `candidateDir/sessions` written at or after
 * `sinceMs`, and not in `exclude` — the child's own transcript to measure.
 * `exclude` is the pre-spawn snapshot of the directory: on the live tree the
 * orchestrator's own session file grows during the run and must never be
 * attributed to a trial. Undefined when none exists (a killed child that
 * wrote nothing): the caller charges zero, never throws.
 */
export function newestSessionFile(candidateDir: string, sinceMs: number, exclude?: ReadonlySet<string>): string | undefined {
	let best: { file: string; mtimeMs: number } | undefined;
	for (const file of sessionsUnder(join(candidateDir, "sessions"))) {
		if (exclude?.has(file)) continue;
		try {
			const mtimeMs = statSync(file).mtimeMs;
			if (mtimeMs >= sinceMs && (best === undefined || mtimeMs > best.mtimeMs)) best = { file, mtimeMs };
		} catch {
			// one unreadable file costs only itself
		}
	}
	return best?.file;
}

/**
 * The frozen model ref: the agent dir's OWN `settings.json` `defaultModel`
 * (the {@link readAgentSettings} seam — never a global merge), `""` when
 * unset. The loop reads it once and keeps it fixed across candidates: a ref
 * that changed refuses to continue and names `--restart`.
 */
export function frozenModelRef(agentDirPath: string): string {
	const model = readAgentSettings(agentDirPath).defaultModel;
	return typeof model === "string" ? model : "";
}

/**
 * The live replay's knobs: the trial count, the spawn seam (a test injects a
 * fake — no live model call in a suite), the frozen model ref, the child's
 * tool allowlist (pi's built-ins by default), the wall budget
 * ({@link MAX_WALL_MS} by default; `maxTurns` rides the budget contract — pi
 * exposes no turn flag, so the caller's budget governs), and a log sink.
 */
export interface RunReplayOptions {
	readonly trials: number;
	readonly spawn: SpawnPi;
	readonly modelRef: string;
	readonly launch?: PiLaunch;
	readonly tools?: readonly string[];
	readonly maxWallMs?: number;
	readonly maxTurns?: number;
	readonly log?: (line: string) => void;
}

/** Stage the prompt file: the seed's request, then its genuine user turns numbered. */
function stagePromptFile(workdir: string, seed: ReplaySeed): string {
	const lines = [seed.request, ""];
	seed.userTurns.forEach((turn, index) => {
		lines.push(`${index + 1}. ${turn}`);
	});
	const promptPath = join(workdir, "prompt.md");
	writeFileSync(promptPath, `${lines.join("\n")}\n`);
	return promptPath;
}

/** The judge's prompt: the numbered rubric, the child's transcript path, and the verdict format. */
function judgePromptOf(spec: ReplayFixture, transcriptPath: string | undefined): string {
	return [
		"Judge this replay run against the fixture's rubric.",
		"",
		`The child's transcript: ${transcriptPath ?? "(none — the run wrote no session file)"}`,
		"",
		"Rubric:",
		...spec.rubric.map((criterion, index) => `${index + 1}. ${criterion}`),
		"",
		'Reply with ONE JSON object, no prose: {"1": true, "2": false} — one boolean per numbered rubric line, keyed by its number.',
	].join("\n");
}

/** Stage the judge's prompt file and return its path. */
function writeJudgePrompt(workdir: string, spec: ReplayFixture, transcriptPath: string | undefined): string {
	const judgePath = join(workdir, "judge.md");
	writeFileSync(judgePath, `${judgePromptOf(spec, transcriptPath)}\n`);
	return judgePath;
}

/**
 * The live replay: one trial per run — a fresh temp workdir (the child's cwd,
 * never the live tree's), the prompt staged as a file, `PI_CODING_AGENT_DIR`
 * pointed at the candidate dir and `PI_SUBAGENT_RUN_ID` cleared, so the child
 * writes its session INTO the candidate dir and `--no-session` stays off.
 * Attribution is a pre-spawn snapshot of the candidate's session files: only
 * a file the trial itself creates measures the trial — the live tree's
 * pre-existing ones (the orchestrator's own session) never do.
 * Then the judge: a second headless `pi -p --no-session` call (its transcript
 * is never read), read-only, given the numbered rubric and the child's
 * transcript path, asked for one JSON object `{"1": true|false}` keyed by the
 * rubric line's number. A killed or non-zero child is `completed: false` with
 * every criterion failed — its tokens still charged (Review Focus #3).
 */
export async function runReplay(spec: ReplayFixture, candidateDir: string, options: RunReplayOptions): Promise<TrialResult[]> {
	const launch = options.launch ?? piLaunch();
	const tools = options.tools ?? DEFAULT_REPLAY_TOOLS;
	const maxWallMs = options.maxWallMs ?? MAX_WALL_MS;
	const env: Record<string, string | undefined> = { ...process.env, ...BE_BUN_ENV, PI_CODING_AGENT_DIR: candidateDir, PI_SUBAGENT_RUN_ID: undefined };
	const results: TrialResult[] = [];
	for (let trial = 1; trial <= options.trials; trial += 1) {
		const workdir = mkdtempSync(join(tmpdir(), "harness-replay-"));
		try {
			const promptPath = stagePromptFile(workdir, spec.seed);
			// The attribution snapshot: the candidate's session files as they are
			// BEFORE the spawn — a pre-existing file never attributes to this trial.
			const existingSessions = new Set(sessionsUnder(join(candidateDir, "sessions")));
			const run = await options.spawn(launch.program, [...launch.prefixArgs, ...replayArgs(spec, promptPath, options.modelRef, tools)], { cwd: workdir, env, timeoutMs: maxWallMs });
			const transcriptPath = newestSessionFile(candidateDir, 0, existingSessions);
			const measured = transcriptPath !== undefined ? metricsOfRun(transcriptPath, candidateDir) : { tokens: 0, cost: 0, taskCount: 0 };
			const completed = !run.killed && run.code === 0;
			let criteria: CriterionOutcome[];
			if (completed) {
				// The judge's transcript is never read: `--no-session` keeps its
				// session out of the candidate dir (the gate's own flag order).
				const judgePath = writeJudgePrompt(workdir, spec, transcriptPath);
				const verdict = await options.spawn(launch.program, [...launch.prefixArgs, "-p", "--no-session", "--model", options.modelRef, "--tools", JUDGE_TOOLS.join(","), "--", `@${judgePath}`], {
					cwd: workdir,
					env,
					timeoutMs: maxWallMs,
				});
				criteria = parseJudgeReply(verdict.stdout, spec.rubric);
			} else {
				criteria = spec.rubric.map((id) => ({ id, pass: false }));
			}
			results.push({ fixtureId: spec.id, trial, criteria, tokens: measured.tokens, cost: measured.cost, completed });
			options.log?.(`trial ${trial}/${options.trials}: ${spec.id} — ${completed ? "completed" : "failed"} (${measured.tokens} tokens)`);
		} finally {
			try {
				rmSync(workdir, { recursive: true, force: true });
			} catch (err) {
				// Cleanup must never outlive the measurement: a killed child holding
				// the cwd (EBUSY/EPERM on Windows) costs a log line, never the trials.
				options.log?.(`trial ${trial}/${options.trials}: workdir cleanup failed (${err instanceof Error ? err.message : String(err)}) — ${workdir} left behind`);
			}
		}
	}
	return results;
}

/**
 * Record the corpus's baselines on the live tree: run {@link runReplay} per
 * fixture against `options.liveAgentDir`, set each fixture's `baseline.score`
 * ({@link scoreLive}'s blended score) and `baseline.cost` (the trials' summed
 * cost), write the corpus, and return the manifest.
 */
export async function recordBaselines(paths: LoopPaths, fixtures: readonly ReplayFixture[], options: RunReplayOptions & { liveAgentDir: string }): Promise<CorpusManifest> {
	const recorded: ReplayFixture[] = [];
	for (const fixture of fixtures) {
		const trials = await runReplay(fixture, options.liveAgentDir, options);
		const score = scoreLive(trials, DEFAULT_WEIGHTS).score;
		const cost = trials.reduce((total, trial) => total + trial.cost, 0);
		recorded.push({ ...fixture, baseline: { ...fixture.baseline, score, cost } });
	}
	return writeCorpus(paths, recorded, sessionsUnder(join(options.liveAgentDir, "sessions")));
}

// ---------------------------------------------------------------------------
// Task 8: the pi subagent proposer and the replay evaluator
// ---------------------------------------------------------------------------

/** The proposer child's tool allowlist: the search and edit tools the candidate tree needs — the child acts on disk, it does not merely read. */
export const REPLAY_TOOLS: readonly string[] = ["read", "grep", "find", "ls", "bash", "edit", "write"];

/**
 * The repo-relative `agent/`-prefixed paths a session log names: every
 * path-shaped token in the log's text. JSONL entries are parsed first — a
 * record's string values are the text the child actually saw, escaped
 * backslashes included — then backslashes and a leading `./` normalize,
 * quotes/backticks/brackets and trailing punctuation strip, and a bare
 * relative path is prefixed `agent/` only when its last segment carries an
 * extension (ends with `\.[A-Za-z0-9]+`). ABSOLUTE forms survive: an MSYS
 * `/c/...` token becomes `c:/...`, a `~/...` token expands through the home
 * dir, a drive-lettered `C:/...` token stays absolute — the leakage audit
 * matches them by id and basename, so an absolute path to a held-out fixture
 * is caught. URL (`://`) and `@file` tokens are not paths. Deduped and
 * sorted.
 */
export function pathsTouchedInLog(logText: string): string[] {
	const texts: string[] = [];
	for (const line of logText.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		let parsed: string[] | null = null;
		try {
			const entry: unknown = JSON.parse(trimmed);
			if (typeof entry === "string") parsed = [entry];
			else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
				parsed = Object.values(entry as Record<string, unknown>).filter((value): value is string => typeof value === "string");
			}
		} catch {
			// not JSON: the raw line is the text
		}
		if (parsed !== null) texts.push(...parsed);
		else texts.push(trimmed);
	}
	const found = new Set<string>();
	for (const text of texts) {
		for (const token of text.split(/\s+/)) {
			const tokenPath = token
				.replace(/\\/g, "/")
				.replace(/^\.\//, "")
				.replace(/^["'`(\[]+/, "")
				.replace(/[.,;)\]}'"`]+$/, "");
			if (tokenPath === "" || tokenPath.includes("://") || tokenPath.startsWith("@")) continue;
			// MSYS `/c/...` → `c:/...`; `~/...` expands through the home dir.
			const msys = /^\/([A-Za-z])\//.exec(tokenPath);
			const path = msys !== null ? `${msys[1]!.toLowerCase()}:/${tokenPath.slice(3)}` : tokenPath.startsWith("~/") ? join(homedir(), tokenPath.slice(2)).replaceAll("\\", "/") : tokenPath;
			const parts = path.split("/");
			// An absolute child path: the candidate tree sits under <agent>/analytics/meta-harness/iterations/<iter-slug> — the repo-relative path starts after the iteration slug.
			const iterIdx = parts.indexOf("iterations");
			if (iterIdx !== -1 && iterIdx + 2 < parts.length) {
				found.add(`agent/${parts.slice(iterIdx + 2).join("/")}`);
				continue;
			}
			if (path.startsWith("agent/")) found.add(path);
			else if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) found.add(path);
			else if (path.includes("/") && /\.[A-Za-z0-9]+$/.test(path)) found.add(`agent/${path}`);
		}
	}
	return [...found].sort();
}

/**
 * The loop's pi subagent: the proposer, headless. `PI_CODING_AGENT_DIR` is
 * the live tree — the env's own value, else `agentDir()` — never the candidate:
 * the child edits the candidate copy on disk (the prompt names its path), and
 * its own session belongs to the live tree.
 * The
 * run's record lands in `<sessionLogDir>/proposer.jsonl` (the prompt, the
 * child's events, its reply) and `touched` is read from the log's event and
 * stderr records — never from the prompt record, which echoes the frozen list
 * and the history's reasons. The prompt
 * crosses as a staged file (`-- @path`), never argv text; the agent
 * definition's prompt body (default `worker`, resolved through `parseAgentFile`
 * — one parser per format) crosses the same way when its file parses. A
 * missing or unparsable definition costs the flag, never the run. `changed` is the real diff
 * ({@link diffTrees}) under the driver's change-set rule ({@link
 * isChangeSetPath}): the snapshot surface only — the staged prompt and the
 * session log are not edits. A killed child resolves with `mechanism: ""` and
 * one violation-shaped touched entry naming the kill — as does a spawn-level failure (empty stdout, non-zero code); it never throws. `cost`
 * is the child's own spend: the newest live-tree session file the run wrote,
 * measured through {@link metricsOfRun} — 0 when the child wrote none.
 * The launch resolves per call — `options.launch` else `piLaunch()` — never
 * stale at construction, matching {@link runReplay}.
 */
export function piProposer(options: { spawn?: SpawnPi; agent?: string; tools?: readonly string[]; liveAgentDir?: string; launch?: PiLaunch } = {}): Proposer {
	const run: SpawnPi = options.spawn ?? defaultSpawn;
	const agent = options.agent ?? "worker";
	const tools = options.tools ?? REPLAY_TOOLS;
	const liveDir = options.liveAgentDir ?? agentDir();
	return async (req: ProposerRequest): Promise<ProposerResult> => {
		const harnessDir = join(req.candidateDir, ".harness");
		mkdirSync(harnessDir, { recursive: true });
		const promptPath = join(harnessDir, "proposer_prompt.md");
		const prompt = renderProposerPrompt(req, { devDir: req.devFixturesDir });
		writeFileSync(promptPath, `${prompt}\n`);
		const args = ["-p", "--model", frozenModelRef(req.candidateDir), "--tools", tools.join(",")];
		try {
			const info = parseAgentFile(readFileSync(join(agentsDir(), `${agent}.md`), "utf8"), `${agent}.md`);
			if (info !== null && info.promptBody !== "") {
				const systemPath = join(harnessDir, "proposer_system.md");
				writeFileSync(systemPath, `${info.promptBody}\n`);
				args.push("--append-system-prompt", systemPath);
			}
		} catch {
			// a missing definition costs the flag, never the run
		}
		args.push("--", `@${promptPath}`);
		const sinceMs = Date.now();
		const preSessions = new Set(sessionsUnder(join(liveDir, "sessions")));
		const env: Record<string, string | undefined> = { ...process.env, ...BE_BUN_ENV, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? liveDir, PI_SUBAGENT_RUN_ID: undefined };
		// Resolved per call, never stale at construction — matching runReplay's ruling.
		const launch = options.launch ?? piLaunch();
		const res = await run(launch.program, [...launch.prefixArgs, ...args], { cwd: req.candidateDir, env, timeoutMs: MAX_WALL_MS });
		const lines = [JSON.stringify({ type: "prompt", text: prompt })];
		const output: string[] = [];
		for (const line of res.stdout.split("\n")) {
			if (line === "") continue;
			lines.push(JSON.stringify({ type: "event", text: line }));
			output.push(line);
		}
		if (res.stderr !== "") {
			lines.push(JSON.stringify({ type: "stderr", text: res.stderr }));
			output.push(res.stderr);
		}
		lines.push(JSON.stringify({ type: "reply", text: res.stdout }));
		if (res.killed) lines.push(JSON.stringify({ type: "killed", text: "killed: true" }));
		mkdirSync(req.sessionLogDir, { recursive: true });
		const logPath = join(req.sessionLogDir, "proposer.jsonl");
		writeFileSync(logPath, lines.map((line) => `${line}\n`).join(""));
		const mechanism =
			res.stdout
				.split("\n")
				.map((line) => line.trim())
				.find((line) => line.startsWith("MECHANISM:"))
				?.slice("MECHANISM:".length)
				.trim() ?? "";
		// touched comes from the child's own output records (event/stderr) only —
		// never the prompt record, which echoes the frozen list and the history's
		// reasons: one leakage rejection would self-poison every later iteration.
		// A spawn-level failure (empty stdout, non-zero code) carries the
		// program's own diagnostic on stderr (`C:/Program Files/...: EFTYPE`) —
		// its tokens would junk touched. The killed branch's shape instead:
		// mechanism '' and one entry naming the failure.
		const spawnFailed = !res.killed && res.code !== 0 && res.stdout === "" && res.stderr !== "";
		const touched = res.killed ? ["killed: true"] : spawnFailed ? [res.stderr.trim()] : pathsTouchedInLog(output.join("\n"));
		// staged prompt and the session log are not snapshot paths, and the
		// real diff must not read them as edits.
		const changed = diffTrees(req.frontierDir, req.candidateDir)
			.map((path) => path.slice("agent/".length))
			.filter(isChangeSetPath)
			.map((path) => `agent/${path}`);
		// The child's own spend: the newest live-tree session file it wrote
		// since the spawn, minus the pre-spawn snapshot — 0 when it wrote none.
		const childSession = newestSessionFile(liveDir, sinceMs, preSessions);
		const cost = childSession === undefined ? 0 : metricsOfRun(childSession, liveDir).cost;
		return { mechanism, changed, touched, cost };
	};
}

/**
 * The evaluator: the deterministic gate first (free), the live replay split
 * only when the gate is green. A red gate returns `{ gate, live: null,
 * trials: [], cost: 0 }` with no spawn at all; a green gate runs
 * {@link runReplay} per fixture for `trials` runs, aggregates the trials,
 * scores them ({@link scoreLive} over the whole set, the spec's weights), and
 * sums the cost. The frozen model ref — the candidate tree's own settings
 * `defaultModel`, the live tree's by construction — rides every spawn.
 */
export function piEvaluator(options: { spawn?: SpawnPi; trials?: number; modelRef?: string; launch?: PiLaunch | undefined } = {}): Evaluator {
	const run: SpawnPi = options.spawn ?? defaultSpawn;
	return async (req: EvaluatorRequest): Promise<EvaluatorResult> => {
		const gateResult = gate(req.deterministic, { candidateDir: req.candidateDir });
		if (!gateResult.accepted) return { gate: gateResult, live: null, trials: [], cost: 0 };
		const modelRef = options.modelRef ?? frozenModelRef(req.candidateDir);
		const trials = req.trials || options.trials || TRIALS;
		const all: TrialResult[] = [];
		let cost = 0;
		for (const fixture of req.fixtures) {
			// CorpusFixture is the structural view of ReplayFixture (the lib
			// cycle rule): the driver injects the real fixtures, the cast
			// unwraps them for the runner.
			const results = await runReplay(fixture as ReplayFixture, req.candidateDir, { trials, spawn: run, modelRef, launch: options.launch });
			all.push(...results);
			cost += results.reduce((total, trial) => total + trial.cost, 0);
		}
		return { gate: gateResult, live: scoreLive(all, DEFAULT_WEIGHTS), trials: all, cost };
	};
}