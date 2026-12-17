/**
 * Tests for the replay spec builder (lib/harness-loop-replay.ts): real session
 * transcripts in, replay fixtures and the corpus files + manifest the loop
 * replays out — selection, the seed's shape (wakes dropped), the corpus
 * round-trip, the held-out refs the leakage audit reads, and the no-throw
 * empty corpus. Plus Task 6's runner surface: `replayArgs`' argv shape, the
 * judge parse (ordinal keys; omitted = fail, unparseable = all fail), the
 * metrics adapter (tokens/cost/taskCount), `newestSessionFile` (the pre-spawn
 * snapshot keeps a pre-existing session out of the attribution),
 * `frozenModelRef`, `defaultSpawn` (process-group kill, on-halt's ruling),
 * `runReplay` (isolation, argv + staged prompt, judge invocation,
 * killed/non-zero fail-closed) and `recordBaselines` — all against a fake
 * `SpawnPi`, never a live model call.
 *
 * Run from the repo root: `bun test agent/extensions/lib/harness-loop-replay.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseTranscript, segmentTasks, type Task } from "./analytics.js";
import { DEFAULT_WEIGHTS, loopPaths, scoreLive, type EvaluatorRequest, type IterationRecord, type ProposerRequest } from "./harness-loop.js";
import { HARNESS_FIXTURES, harnessFixtureId } from "./harness-loop-fixtures.js";
import { agentDir } from "./layout.js";
import {
	baselineCriteria,
	buildReplaySpecs,
	defaultSpawn,
	frozenModelRef,
	heldOutRefs,
	metricsOfRun,
	newestSessionFile,
	parseJudgeReply,
	pathsTouchedInLog,
	piEvaluator,
	piProposer,
	readCorpus,
	recordBaselines,
	REPLAY_TOOLS,
	replayArgs,
	replaySpecFromTask,
	runReplay,
	selectTasks,
	sessionsUnder,
	tokensOfTranscript,
	writeCorpus,
	type ReplayFixture,
	type ReplaySeed,
	type SpawnPi,
} from "./harness-loop-replay.js";
import { piLaunch, type PiLaunch } from "./runtime.js";

// --- JSONL record builders: the shapes `parseTranscript` accepts (the
// analytics.test.ts fixtures' builders, scoped to this suite's tmp trees).

const sessionRecord = (ts: string, cwd: string, id: string): string =>
	JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd });

const userMsg = (ts: string, text: string): string =>
	JSON.stringify({ type: "message", id: `u-${ts}`, parentId: "s1", timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } });

const toolMsg = (ts: string): string =>
	JSON.stringify({ type: "message", id: `a-${ts}`, parentId: "s1", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash" }] } });

const wakeMsg = (ts: string): string => userMsg(ts, "[on_halt] watch halt-1 — success");

/** Writes one session JSONL under `<sessionsDir>/<project>/<file>` and returns its path. */
const writeSession = (sessionsDir: string, project: string, file: string, lines: string[]): string => {
	mkdirSync(join(sessionsDir, project), { recursive: true });
	const path = join(sessionsDir, project, file);
	writeFileSync(path, lines.join("\n"));
	return path;
};

/** A one-task session: session header, a ≥20-char genuine request, one tool call. */
/** A one-task session: session header, a ≥20-char genuine request, one tool call. */
const oneTaskLines = (cwd: string, sessionId = "s1"): string[] => [
	sessionRecord("2026-12-01T00:00:00.000Z", cwd, sessionId),
	userMsg("2026-12-01T00:00:01.000Z", "implement the widget properly"),
	toolMsg("2026-12-01T00:00:02.000Z"),
];

/** The tasks of one session file, through the single transcript parser. */
const tasksOf = (file: string): Task[] => segmentTasks(parseTranscript(file));

describe("sessionsUnder", () => {
	test("lists <dir>/*/*.jsonl sorted; a missing dir is []", () => {
		const dir = mkdtempSync(join(tmpdir(), "sessions-under-"));
		writeSession(dir, "b", "s2.jsonl", oneTaskLines("/b"));
		writeSession(dir, "a", "s1.jsonl", oneTaskLines("/a"));
		writeFileSync(join(dir, "a", "notes.txt"), "not a transcript");

		const listed = sessionsUnder(dir);

		expect(listed).toEqual([join(dir, "a", "s1.jsonl"), join(dir, "b", "s2.jsonl")]);
		expect(sessionsUnder(join(dir, "missing"))).toEqual([]);
	});
});

describe("selectTasks", () => {
	test("dev and held-out are disjoint, and a small corpus returns what exists (no padding)", () => {
		const dir = mkdtempSync(join(tmpdir(), "select-tasks-"));
		const bySession = [
			{ sessionFile: "s1.jsonl", tasks: tasksOf(writeSession(dir, "a", "s1.jsonl", oneTaskLines("/a"))) },
			{ sessionFile: "s2.jsonl", tasks: tasksOf(writeSession(dir, "b", "s2.jsonl", oneTaskLines("/b", "s2"))) },
			{ sessionFile: "s3.jsonl", tasks: tasksOf(writeSession(dir, "c", "s3.jsonl", oneTaskLines("/c", "s3"))) },
		];

		const { dev, heldOut } = selectTasks(bySession, 2, 2);

		expect(dev).toHaveLength(2);
		expect(heldOut).toHaveLength(1);
		expect(dev.filter((t) => heldOut.includes(t))).toHaveLength(0);
		// The order is the selection: (sessionFile asc, startTs asc).
		expect(dev.map((t) => t.id)).toEqual([`s1/${Date.parse("2026-12-01T00:00:01.000Z")}`, `s2/${Date.parse("2026-12-01T00:00:01.000Z")}`]);
	});

	test("a task without a tool call or with a short request is not dev-eligible", () => {
		const dir = mkdtempSync(join(tmpdir(), "select-elig-"));
		const short = writeSession(dir, "a", "s1.jsonl", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/a", "s1"),
			userMsg("2026-12-01T00:00:01.000Z", "do it"),
			toolMsg("2026-12-01T00:00:02.000Z"),
		]);
		const noTools = writeSession(dir, "b", "s2.jsonl", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/b", "s2"),
			userMsg("2026-12-01T00:00:01.000Z", "implement the widget properly"),
		]);

		const { dev, heldOut } = selectTasks(
			[
				{ sessionFile: "s1.jsonl", tasks: tasksOf(short) },
				{ sessionFile: "s2.jsonl", tasks: tasksOf(noTools) },
			],
			1,
			2,
		);

		expect(dev).toHaveLength(0);
		expect(heldOut).toHaveLength(0); // ineligible tasks land in neither split
	});

	test("an ineligible task before the dev cut appears in neither split", () => {
		const dir = mkdtempSync(join(tmpdir(), "select-neither-"));
		const bad = writeSession(dir, "a", "s1.jsonl", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/a", "s1"),
			userMsg("2026-12-01T00:00:01.000Z", "do it"),
			toolMsg("2026-12-01T00:00:02.000Z"),
		]);
		const good = writeSession(dir, "b", "s2.jsonl", oneTaskLines("/b", "s2"));
		const badTask = tasksOf(bad)[0]!;
		const goodTask = tasksOf(good)[0]!;

		const { dev, heldOut } = selectTasks(
			[
				{ sessionFile: "s1.jsonl", tasks: [badTask] },
				{ sessionFile: "s2.jsonl", tasks: [goodTask] },
			],
			1,
			1,
		);

		expect(dev.map((t) => t.id)).toEqual([goodTask.id]);
		expect(heldOut).toEqual([]);
		expect([...dev, ...heldOut].map((t) => t.id)).not.toContain(badTask.id);
	});

});

describe("buildReplaySpecs", () => {
	test("reads real transcripts through the analytics parser: seed.request is the task's first user message", () => {
		const agentDirPath = mkdtempSync(join(tmpdir(), "harness-replay-"));
		const sessionsDir = join(agentDirPath, "sessions");
		writeSession(sessionsDir, "proj-a", "s1.jsonl", oneTaskLines("/home/joseph/proj-a"));
		writeSession(sessionsDir, "proj-b", "s2.jsonl", [
			sessionRecord("2026-12-02T00:00:00.000Z", "/home/joseph/proj-b", "s2"),
			userMsg("2026-12-02T00:00:01.000Z", "fix the broken build now"),
			toolMsg("2026-12-02T00:00:02.000Z"),
		]);

		const fixtures = buildReplaySpecs({ agentDirPath, devCount: 2, heldOutCount: 0 });

		expect(fixtures).toHaveLength(2);
		expect(fixtures[0]!.seed).toStrictEqual({ request: "implement the widget properly", project: "/home/joseph/proj-a", userTurns: ["implement the widget properly"] });
		expect(fixtures[1]!.seed).toStrictEqual({ request: "fix the broken build now", project: "/home/joseph/proj-b", userTurns: ["fix the broken build now"] });
		expect(fixtures[0]!.split).toBe("held-in");
		expect(fixtures[1]!.split).toBe("held-in");
	});

	test("dev and held-out fixtures split by the selection rule", () => {
		const agentDirPath = mkdtempSync(join(tmpdir(), "harness-split-"));
		const sessionsDir = join(agentDirPath, "sessions");
		for (const [i, project] of ["p1", "p2", "p3", "p4"].entries()) {
			writeSession(sessionsDir, project, `s${i + 1}.jsonl`, oneTaskLines(`/${project}`, `s${i + 1}`));
		}

		const fixtures = buildReplaySpecs({ agentDirPath, devCount: 2, heldOutCount: 2 });

		expect(fixtures.filter((f) => f.split === "held-in")).toHaveLength(2);
		expect(fixtures.filter((f) => f.split === "held-out")).toHaveLength(2);
		expect(new Set(fixtures.map((f) => f.id)).size).toBe(4);
		const devIds = new Set(fixtures.filter((f) => f.split === "held-in").map((f) => f.id));
		for (const fixture of fixtures.filter((f) => f.split === "held-out")) {
			expect(devIds.has(fixture.id)).toBe(false);
		}
	});

	test("a directory named x.jsonl and a malformed file cost only themselves", () => {
		const agentDirPath = mkdtempSync(join(tmpdir(), "harness-unreadable-"));
		const sessionsDir = join(agentDirPath, "sessions");
		writeSession(sessionsDir, "proj-a", "s1.jsonl", oneTaskLines("/proj-a", "s1"));
		mkdirSync(join(sessionsDir, "proj-b", "x.jsonl"), { recursive: true }); // a directory: readFileSync throws EISDIR
		writeSession(sessionsDir, "proj-c", "s2.jsonl", ["not json at all"]); // malformed content, no throw

		const fixtures = buildReplaySpecs({ agentDirPath, devCount: 2, heldOutCount: 2 });

		expect(fixtures).toHaveLength(1);
		expect(fixtures[0]!.split).toBe("held-in");
		expect(fixtures[0]!.seed.request).toBe("implement the widget properly");
	});


	test("on an empty sessions dir returns [] and does not throw", () => {
		const agentDirPath = mkdtempSync(join(tmpdir(), "harness-replay-empty-"));
		expect(buildReplaySpecs({ agentDirPath, devCount: 4, heldOutCount: 2 })).toEqual([]);
	});
});

describe("replaySpecFromTask", () => {
	test("id is sha1(replay|<task.id>), userTurns drops wakes", () => {
		const dir = mkdtempSync(join(tmpdir(), "replay-spec-"));
		const file = writeSession(dir, "p", "s1.jsonl", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/p", "s1"),
			userMsg("2026-12-01T00:00:01.000Z", "implement the widget properly"),
			toolMsg("2026-12-01T00:00:02.000Z"),
			wakeMsg("2026-12-01T00:00:03.000Z"),
		]);
		const task = tasksOf(file)[0]!;

		const spec = replaySpecFromTask(task, "held-in", "replayed from s1");

		expect(spec.id).toMatch(/^[0-9a-f]{40}$/);
		expect(spec.id).toBe(harnessFixtureId("replay", task.id));
		expect(spec.split).toBe("held-in");
		expect(spec.trigger).toBe("replayed from s1");
		expect(spec.seed.request).toBe("implement the widget properly");
		expect(spec.seed.userTurns).toEqual(["implement the widget properly"]); // the genuine request is a user turn; the [on_halt] wake is not
		expect(spec.baseline).toStrictEqual({ score: 0, criteria: baselineCriteria(spec.seed), cost: 0 });
		expect(spec.rubric.length).toBeGreaterThanOrEqual(3);
		expect(spec.rubric.length).toBeLessThanOrEqual(5);
	});
});

describe("baselineCriteria", () => {
	test("3–5 lines derived from the seed's request", () => {
		const seed: ReplaySeed = { request: "implement the widget properly", project: "/p", userTurns: [] };

		const lines = baselineCriteria(seed);

		expect(lines.length).toBeGreaterThanOrEqual(3);
		expect(lines.length).toBeLessThanOrEqual(5);
		expect(lines.some((line) => line.includes("implement the widget properly"))).toBe(true);
	});

	test("a multi-line request's subject has its newlines collapsed; the fixed lines are three", () => {
		const lines = baselineCriteria({ request: "do A\nthen B", project: "/p", userTurns: [] });
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe("replays the recorded request: do A then B");
		expect(lines.every((line) => !line.includes("rubric"))).toBe(true);
	});
});

describe("writeCorpus / readCorpus", () => {
	test("round-trips fixtures; the manifest lists ids, splits, triggers, baseline scores", () => {
		const agentDirPath = mkdtempSync(join(tmpdir(), "corpus-"));
		const paths = loopPaths(agentDirPath);
		const sessionsDir = join(agentDirPath, "sessions");
		const file1 = writeSession(sessionsDir, "p1", "s1.jsonl", oneTaskLines("/p1"));
		const file2 = writeSession(sessionsDir, "p2", "s2.jsonl", oneTaskLines("/p2", "s2"));
		const fixtures = [replaySpecFromTask(tasksOf(file1)[0]!, "held-in", "t1"), replaySpecFromTask(tasksOf(file2)[0]!, "held-out", "t2")];

		const manifest = writeCorpus(paths, fixtures, [file1, file2]);

		expect(manifest.sourceSessions).toEqual([file1, file2]);
		expect(manifest.fixtures).toStrictEqual([
			{ id: fixtures[0]!.id, split: "held-in", trigger: "t1", baselineScore: 0 },
			{ id: fixtures[1]!.id, split: "held-out", trigger: "t2", baselineScore: 0 },
		]);
		expect(typeof manifest.builtAt).toBe("string");
		expect(readCorpus(paths)).toEqual(fixtures);
		expect(existsSync(join(paths.fixturesDir, "held-out", `${fixtures[1]!.id}.json`))).toBe(true);
	});

	test("readCorpus on an unwritten corpus returns []", () => {
		expect(readCorpus(loopPaths(mkdtempSync(join(tmpdir(), "corpus-empty-"))))).toEqual([]);
	});

	test("readCorpus on a corrupt manifest returns []", () => {
		const paths = loopPaths(mkdtempSync(join(tmpdir(), "corpus-corrupt-")));
		mkdirSync(paths.fixturesDir, { recursive: true });
		writeFileSync(join(paths.fixturesDir, "manifest.json"), "{not json");
		expect(readCorpus(paths)).toEqual([]);
	});

	test("readCorpus skips a manifest row whose fixture file is missing", () => {
		const dir = mkdtempSync(join(tmpdir(), "corpus-missing-"));
		const paths = loopPaths(dir);
		const sessionsDir = join(dir, "sessions");
		const file1 = writeSession(sessionsDir, "p1", "s1.jsonl", oneTaskLines("/p1", "s1"));
		const file2 = writeSession(sessionsDir, "p2", "s2.jsonl", oneTaskLines("/p2", "s2"));
		const f1 = replaySpecFromTask(tasksOf(file1)[0]!, "held-in", "t1");
		const f2 = replaySpecFromTask(tasksOf(file2)[0]!, "held-out", "t2");
		writeCorpus(paths, [f1, f2], [file1, file2]);
		rmSync(join(paths.fixturesDir, "held-in", `${f1.id}.json`));
		expect(readCorpus(paths)).toEqual([f2]);
	});

	test("writeCorpus prunes a stale fixture file not in the new set", () => {
		const dir = mkdtempSync(join(tmpdir(), "corpus-prune-"));
		const paths = loopPaths(dir);
		const sessionsDir = join(dir, "sessions");
		const fileA = writeSession(sessionsDir, "pa", "a.jsonl", oneTaskLines("/pa", "a"));
		const fileB = writeSession(sessionsDir, "pb", "b.jsonl", oneTaskLines("/pb", "b"));
		const fixtureA = replaySpecFromTask(tasksOf(fileA)[0]!, "held-in", "ta");
		const fixtureB = replaySpecFromTask(tasksOf(fileB)[0]!, "held-out", "tb");
		writeCorpus(paths, [fixtureA], [fileA]);
		writeCorpus(paths, [fixtureB], [fileB]);
		expect(existsSync(join(paths.fixturesDir, "held-in", `${fixtureA.id}.json`))).toBe(false);
		expect(existsSync(join(paths.fixturesDir, "held-out", `${fixtureB.id}.json`))).toBe(true);
		expect(readCorpus(paths)).toEqual([fixtureB]);
	});

	test("writeCorpus prunes by id AND split: a same-id file in the other split is pruned too", () => {
		const dir = mkdtempSync(join(tmpdir(), "corpus-prune-split-"));
		const paths = loopPaths(dir);
		const heldIn: ReplayFixture = { ...RP_FIXTURE, split: "held-in" };
		const heldOut: ReplayFixture = { ...RP_FIXTURE, split: "held-out" };

		writeCorpus(paths, [heldIn, heldOut], []);
		writeCorpus(paths, [heldIn], []);

		expect(existsSync(join(paths.fixturesDir, "held-out", `${heldOut.id}.json`))).toBe(false);
		expect(readCorpus(paths)).toEqual([heldIn]);
	});

	test("readCorpus skips a fixture file that fails the full shape gate", () => {
		const dir = mkdtempSync(join(tmpdir(), "corpus-shape-"));
		const paths = loopPaths(dir);
		const file = writeSession(join(dir, "sessions"), "p", "s1.jsonl", oneTaskLines("/p"));
		const fixture = replaySpecFromTask(tasksOf(file)[0]!, "held-in", "t1");
		writeCorpus(paths, [fixture], [file]);

		const path = join(paths.fixturesDir, "held-in", `${fixture.id}.json`);
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { seed: { userTurns: unknown } };
		parsed.seed.userTurns = "not an array";
		writeFileSync(path, JSON.stringify(parsed));

		expect(readCorpus(paths)).toEqual([]);
	});

	test("readCorpus skips a manifest row that fails the row gate even though its fixture file exists", () => {
		const dir = mkdtempSync(join(tmpdir(), "corpus-row-"));
		const paths = loopPaths(dir);
		const file = writeSession(join(dir, "sessions"), "p", "s1.jsonl", oneTaskLines("/p"));
		const fixture = replaySpecFromTask(tasksOf(file)[0]!, "held-in", "t1");
		writeCorpus(paths, [fixture], [file]);
		const manifestPath = join(paths.fixturesDir, "manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { fixtures: Record<string, unknown>[] };
		// The row's fixture file EXISTS and passes the fixture gate — only the
		// row's own baselineScore is missing. Without the row gate the fixture
		// would load twice, so exactly [fixture] proves isManifestRow ran.
		manifest.fixtures.push({ id: fixture.id, split: fixture.split, trigger: "row without baselineScore" });
		writeFileSync(manifestPath, JSON.stringify(manifest));

		expect(readCorpus(paths)).toEqual([fixture]);
	});
});

describe("heldOutRefs", () => {
	test("names both the id and the corpus path of every held-out fixture", () => {
		const agentDirPath = mkdtempSync(join(tmpdir(), "heldout-"));
		const paths = loopPaths(agentDirPath);
		const sessionsDir = join(agentDirPath, "sessions");
		const file1 = writeSession(sessionsDir, "p1", "s1.jsonl", oneTaskLines("/p1"));
		const file2 = writeSession(sessionsDir, "p2", "s2.jsonl", oneTaskLines("/p2", "s2"));

		const fixtures = buildReplaySpecs({ agentDirPath, devCount: 1, heldOutCount: 1 });
		const heldOut = fixtures.filter((f) => f.split === "held-out");
		expect(heldOut).toHaveLength(1);

		const manifest = writeCorpus(paths, fixtures, [file1, file2]);
		const refs = heldOutRefs(manifest, paths);

		const native = join(paths.fixturesDir, "held-out", `${heldOut[0]!.id}.json`);
		const posix = native.replaceAll("\\", "/");
		expect(refs).toEqual(posix === native ? [heldOut[0]!.id, native] : [heldOut[0]!.id, native, posix]);
	});
});

// --- Task 6: the headless runner, judge scoring, the metrics adapter, and the
// baseline recording. A test never pays for a live model call: `SpawnPi` is
// injected, and `stageTranscript` stands in for the child's own session file.

/** The Task-6 fixture: a replay spec with a real request, and the judge verdict that passes it. */
const RP_SEED: ReplaySeed = { request: "build the parser properly", project: "/p", userTurns: ["build the parser properly"] };
const RP_FIXTURE: ReplayFixture = {
	id: harnessFixtureId("replay", "rp-1"),
	split: "held-in",
	trigger: "replayed from s1",
	seed: RP_SEED,
	baseline: { score: 0, criteria: baselineCriteria(RP_SEED), cost: 0 },
	rubric: baselineCriteria(RP_SEED),
};
/** The judge's passing verdict: one `true` per rubric line, keyed by the line's number. */
const JUDGE_OK = JSON.stringify(Object.fromEntries(RP_FIXTURE.rubric.map((_criterion, index) => [String(index + 1), true])));

/** An assistant message with a full usage block: the transcript's token source. */
const usageMsg = (ts: string, input: number, output: number, cacheRead: number): string =>
	JSON.stringify({
		type: "message",
		id: `a-${ts}`,
		parentId: "s1",
		timestamp: ts,
		message: {
			role: "assistant",
			content: [],
			provider: "p1",
			model: "m1",
			usage: { input, output, cacheRead, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false } },
		},
	});

/** Stage the child's transcript: one session under `<agentDir>/sessions/proj/`, 150 tokens in its usage. */
const stageTranscript = (agentDir: string): void => {
	writeSession(join(agentDir, "sessions"), "proj", "child.jsonl", [
		sessionRecord("2026-12-01T00:00:00.000Z", "/p"),
		userMsg("2026-12-01T00:00:01.000Z", "build the parser properly"),
		usageMsg("2026-12-01T00:00:02.000Z", 50, 40, 60),
	]);
};

/** An assistant message with a NON-zero cost block: the trial's charged cost is its usage cost block's total. */
const costedUsageMsg = (ts: string, total: number): string =>
	JSON.stringify({
		type: "message",
		id: `a-${ts}`,
		parentId: "s1",
		timestamp: ts,
		message: {
			role: "assistant",
			content: [],
			provider: "p1",
			model: "m1",
			usage: { input: 1, output: 2, cacheRead: 3, cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total, totalFromProvider: false } },
		},
	});

/** Stage the child's transcript with a charged cost: one session `<file>` under `<agentDir>/sessions/proj/`, 10 tokens and `total` cost. */
const stageCostedTranscript = (agentDir: string, file: string): void => {
	writeSession(join(agentDir, "sessions"), "proj", file, [
		sessionRecord("2026-12-01T00:00:00.000Z", "/p"),
		userMsg("2026-12-01T00:00:01.000Z", "build the parser properly"),
		costedUsageMsg("2026-12-01T00:00:02.000Z", 7),
	]);
};

describe("replayArgs", () => {
	test("-p, the frozen model, the staged prompt file, never the prompt text on argv", () => {
		const args = replayArgs(RP_FIXTURE, "/tmp/p/prompt.md", "m1", ["read", "bash"]);

		expect(args[0]).toBe("-p");
		expect(args).toEqual(expect.arrayContaining(["--model", "m1", "--tools", "read,bash"]));
		expect(args.at(-1)).toBe("@/tmp/p/prompt.md");
		expect(args.join(" ")).not.toContain("build the parser"); // the request crossed as a file
	});
});

describe("parseJudgeReply", () => {
	test("a criterion the reply omits is a fail", () => {
		expect(parseJudgeReply('{"1":true}', ["c1", "c2"])).toEqual([{ id: "c1", pass: true }, { id: "c2", pass: false }]);
	});

	test("an unparseable reply fails every criterion", () => {
		expect(parseJudgeReply("the model rambled, no verdict json", ["c1", "c2"]).every((c) => !c.pass)).toBe(true);
	});

	test("a verdict inside a fenced block is found", () => {
		expect(parseJudgeReply('Verdict:\n```json\n{"1": true, "2": false}\n```', ["c1", "c2"])).toEqual([
			{ id: "c1", pass: true },
			{ id: "c2", pass: false },
		]);
	});
});

describe("tokensOfTranscript / metricsOfRun", () => {
	test("tokens sum every usage field the engine reads: input + output + cacheRead + cost.cacheWrite", () => {
		const file = writeSession(mkdtempSync(join(tmpdir(), "tokens-")), "p", "s1.jsonl", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/p"),
			usageMsg("2026-12-01T00:00:01.000Z", 50, 40, 60),
		]);

		expect(tokensOfTranscript(parseTranscript(file))).toBe(150);
	});

	test("metricsOfRun: tokens from usage, cost from computeMetrics totals, taskCount from segmentTasks", () => {
		const dir = mkdtempSync(join(tmpdir(), "metrics-"));
		const file = writeSession(dir, "p", "s1.jsonl", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/p"),
			userMsg("2026-12-01T00:00:01.000Z", "build the parser properly"),
			usageMsg("2026-12-01T00:00:02.000Z", 50, 40, 60),
		]);

		const metrics = metricsOfRun(file, dir);

		expect(metrics.tokens).toBe(150);
		expect(metrics.cost).toBe(0);
		expect(metrics.taskCount).toBe(1);
	});
});

describe("newestSessionFile", () => {
	test("the newest session file at or after sinceMs; undefined when none is", () => {
		const dir = mkdtempSync(join(tmpdir(), "newest-"));
		const sessionsDir = join(dir, "sessions");
		const older = writeSession(sessionsDir, "p", "old.jsonl", oneTaskLines("/p", "s1"));
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); // the mtimes must differ
		const newer = writeSession(sessionsDir, "q", "new.jsonl", oneTaskLines("/q", "s2"));

		expect(newestSessionFile(dir, 0)).toBe(newer);
		expect(newestSessionFile(dir, statSync(older).mtimeMs + 1)).toBe(newer);
		expect(newestSessionFile(dir, statSync(newer).mtimeMs + 1)).toBeUndefined();
	});

	test("exclude drops the named files: a pre-spawn session never attributes", () => {
		const dir = mkdtempSync(join(tmpdir(), "newest-excl-"));
		const sessionsDir = join(dir, "sessions");
		const older = writeSession(sessionsDir, "p", "old.jsonl", oneTaskLines("/p", "s1"));
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); // the mtimes must differ
		const newer = writeSession(sessionsDir, "q", "new.jsonl", oneTaskLines("/q", "s2"));

		expect(newestSessionFile(dir, 0, new Set([newer]))).toBe(older);
		expect(newestSessionFile(dir, 0, new Set([older, newer]))).toBeUndefined();
	});
});

describe("frozenModelRef", () => {
	test("the dir's OWN settings.json defaultModel; \"\" when unset", () => {
		const dir = mkdtempSync(join(tmpdir(), "frozen-"));

		expect(frozenModelRef(dir)).toBe("");
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultModel: "anthropic/claude-x" }));
		expect(frozenModelRef(dir)).toBe("anthropic/claude-x");
	});
});

describe("defaultSpawn", () => {
	test("spawns an argv array, collects stdout, kills at timeoutMs", async () => {
		const ok = await defaultSpawn(process.execPath, ["-e", "console.log('hi')"], { cwd: tmpdir(), env: process.env, timeoutMs: 10_000 });
		expect(ok.killed).toBe(false);
		expect(ok.code).toBe(0);
		expect(ok.stdout.trim()).toBe("hi");

		const slow = await defaultSpawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { cwd: tmpdir(), env: process.env, timeoutMs: 50 });
		expect(slow.killed).toBe(true);
	}, 30_000);

	test("settles via the drain grace when a grandchild outside the killed group holds stdout past exit", async () => {
		// The child prints, then spawns a grandchild that inherits stdout and
		// outlives the child; `process.exit(0)` keeps the child's own exit from
		// waiting on the stdio flush, so `exit` arrives while `close` still
		// waiting on the grandchild — the drain grace (KILL_GRACE_MS = 5 s on
		// POSIX, WIN32_DRAIN_MS = 500 ms on Windows) must settle it with the
		// child's output.
		const script = `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "inherit" }); console.log("hi"); process.exit(0);`;
		const started = Date.now();
		const res = await defaultSpawn(process.execPath, ["-e", script], { cwd: tmpdir(), env: process.env, timeoutMs: 10_000 });
		expect(res.stdout.trim()).toBe("hi");
		expect(res.code).toBe(0);
		expect(res.killed).toBe(false);
		expect(Date.now() - started).toBeLessThan(7_000); // the 8 s holder would hold `close` past the grace
	}, 30_000);

	test("a synchronous spawn failure (win32 EFTYPE on a .js entry) resolves with the program and error in stderr, never rejects", async () => {
		if (process.platform !== "win32") return;
		const dir = mkdtempSync(join(tmpdir(), "spawn-fail-"));
		try {
			const jsPath = join(dir, "x.js");
			writeFileSync(jsPath, "console.log('hi')\n");
			const res = await defaultSpawn(jsPath, [], { cwd: tmpdir(), env: process.env, timeoutMs: 5_000 });
			expect(res.code).not.toBe(0);
			expect(res.killed).toBe(false);
			expect(res.stderr).toContain(jsPath); // the program names the failure
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/** Hermetic launch for the fake-spawn tests: the host's argv never reaches a child — no prefixArgs on any host. */
const HERMETIC_LAUNCH: PiLaunch = { program: "pi", prefixArgs: [] };

describe("runReplay", () => {
	test("trials runs, each isolated, scored into TrialResult", async () => {
		const spawns: { env: Record<string, string | undefined>; cwd: string }[] = [];
		const logLines: string[] = [];
		const spawn: SpawnPi = async (_p, _a, o) => {
			spawns.push({ env: o.env as Record<string, string | undefined>, cwd: o.cwd });
			stageTranscript(o.env.PI_CODING_AGENT_DIR!);
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};
		const candidateDir = mkdtempSync(join(tmpdir(), "cand-"));

		const trials = await runReplay(RP_FIXTURE, candidateDir, { trials: 3, spawn, modelRef: "m1", launch: HERMETIC_LAUNCH, log: (line) => logLines.push(line) });

		expect(trials).toHaveLength(3);
		expect(new Set(spawns.map((s) => s.cwd)).size).toBe(3); // a fresh temp workdir per trial
		expect(spawns[0]!.env.PI_CODING_AGENT_DIR).toBe(candidateDir); // the candidate harness, not the live tree
		expect(spawns[0]!.env.PI_SUBAGENT_RUN_ID).toBeUndefined();
		expect(trials[0]!.criteria.every((c) => c.pass)).toBe(true);
		expect(trials[0]!.completed).toBe(true);
		expect(trials[0]!.tokens).toBe(150);
		expect(trials[0]!.fixtureId).toBe(RP_FIXTURE.id);
		expect(trials[0]!.trial).toBe(1);
		expect(logLines).toHaveLength(3);
	});

	test("a killed trial is completed:false with every criterion failed and its tokens charged (Review Focus #3)", async () => {
		const trials = await runReplay(RP_FIXTURE, mkdtempSync(join(tmpdir(), "cand-")), {
			trials: 1,
			spawn: async () => ({ stdout: "", stderr: "", code: -1, killed: true }),
			modelRef: "m1",
			launch: HERMETIC_LAUNCH,
		});

		expect(trials[0]).toMatchObject({ completed: false, tokens: 0, criteria: RP_FIXTURE.rubric.map((id) => ({ id, pass: false })) });
	});

	test("a non-zero exit and an unparseable judge reply fail closed, never a pass", async () => {
		const trials = await runReplay(RP_FIXTURE, mkdtempSync(join(tmpdir(), "cand-")), {
			trials: 1,
			spawn: async () => ({ stdout: "the model rambled, no verdict json", stderr: "", code: 0, killed: false }),
			modelRef: "m1",
			launch: HERMETIC_LAUNCH,
		});

		expect(trials[0]!.completed).toBe(true);
		expect(trials[0]!.criteria.every((c) => !c.pass)).toBe(true);
	});

	test("the child gets replayArgs' argv and a staged prompt file: seed.request + numbered userTurns", async () => {
		const captured: { args: readonly string[]; prompt: string }[] = [];
		const spawn: SpawnPi = async (_p, args) => {
			captured.push({ args, prompt: readFileSync(args.at(-1)!.slice(1), "utf8") });
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};
		const candidateDir = mkdtempSync(join(tmpdir(), "cand-"));
		await runReplay(RP_FIXTURE, candidateDir, { trials: 1, spawn, modelRef: "m1", launch: HERMETIC_LAUNCH });

		const childArgs = captured[0]!.args;
		const promptPath = childArgs.at(-1)!.slice(1);
		expect(childArgs[0]).toBe("-p");
		expect(childArgs).toEqual(replayArgs(RP_FIXTURE, promptPath, "m1")); // the gate's exact argv, default tools
		expect(childArgs.join(" ")).not.toContain(RP_SEED.request); // the request crossed as a file
		const prompt = captured[0]!.prompt;
		expect(prompt).toContain(RP_SEED.request);
		RP_SEED.userTurns.forEach((turn, index) => expect(prompt).toContain(`${index + 1}. ${turn}`));
	});

	test("the judge is a second pi -p call: read-only tools, --no-session, ordinal verdicts", async () => {
		const calls: readonly string[][] = [];
		const spawn: SpawnPi = async (_p, args) => {
			calls.push(args);
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};

		const trials = await runReplay(RP_FIXTURE, mkdtempSync(join(tmpdir(), "cand-")), { trials: 1, spawn, modelRef: "m1", launch: HERMETIC_LAUNCH });
		expect(calls).toHaveLength(2);
		const judge = calls[1]!;
		expect(judge.slice(0, 6)).toEqual(["-p", "--no-session", "--model", "m1", "--tools", "read"]);
		expect(judge.at(-1)).toMatch(/^@/);
		// The verdict parses by ordinal: JUDGE_OK keys every rubric line true.
		expect(trials[0]!.criteria.map((c) => c.id)).toEqual(RP_FIXTURE.rubric);
		expect(trials[0]!.criteria.every((c) => c.pass)).toBe(true);
	});

	test("a killed trial still charges the tokens of the transcript it wrote (Review Focus #3)", async () => {
		const spawn: SpawnPi = async (_p, _a, o) => {
			stageTranscript(o.env.PI_CODING_AGENT_DIR!);
			return { stdout: "", stderr: "", code: -1, killed: true };
		};

		const candidateDir = mkdtempSync(join(tmpdir(), "cand-"));

		const trials = await runReplay(RP_FIXTURE, candidateDir, { trials: 1, spawn, modelRef: "m1", launch: HERMETIC_LAUNCH });

		expect(trials[0]).toMatchObject({ completed: false, tokens: 150, criteria: RP_FIXTURE.rubric.map((id) => ({ id, pass: false })) });
	});

	test("a non-zero exit with killed:false fails closed, never a pass", async () => {
		const spawn: SpawnPi = async () => ({ stdout: JUDGE_OK, stderr: "", code: 1, killed: false });
		const candidateDir = mkdtempSync(join(tmpdir(), "cand-"));

		const trials = await runReplay(RP_FIXTURE, candidateDir, { trials: 1, spawn, modelRef: "m1", launch: HERMETIC_LAUNCH });

		expect(trials[0]!.completed).toBe(false);
		expect(trials[0]!.criteria.every((c) => !c.pass)).toBe(true);
	});

	test("a pre-existing session file in the candidate dir is never attributed to the trial", async () => {
		const candidateDir = mkdtempSync(join(tmpdir(), "cand-"));
		// recordBaselines runs against liveAgentDir: the orchestrator's own
		// session file predates every trial and grows during them.
		writeSession(join(candidateDir, "sessions"), "live", "orchestrator.jsonl", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/live"),
			usageMsg("2026-12-01T00:00:01.000Z", 900, 900, 900),
		]);
		const spawn: SpawnPi = async (_p, _a, o) => {
			stageTranscript(o.env.PI_CODING_AGENT_DIR!);
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};

		const trials = await runReplay(RP_FIXTURE, candidateDir, { trials: 1, spawn, modelRef: "m1", launch: HERMETIC_LAUNCH });

		expect(trials[0]!.tokens).toBe(150); // the trial's own file, never the pre-existing one
		// A child that writes nothing is charged zero even with a pre-existing file.
		const silent = await runReplay(RP_FIXTURE, candidateDir, { trials: 1, spawn: async () => ({ stdout: "", stderr: "", code: 0, killed: false }), modelRef: "m1", launch: HERMETIC_LAUNCH });
		expect(silent[0]!.tokens).toBe(0);
	});
});

describe("recordBaselines", () => {
	test("writes the manifest with each fixture's baseline score and cost", async () => {
		const dir = mkdtempSync(join(tmpdir(), "baselines-"));
		const paths = loopPaths(dir);
		const spawn: SpawnPi = async (_p, _a, o) => {
			stageTranscript(o.env.PI_CODING_AGENT_DIR!);
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};

	const manifest = await recordBaselines(paths, [RP_FIXTURE], { trials: 1, spawn, modelRef: "m1", launch: HERMETIC_LAUNCH, liveAgentDir: dir });

		expect(manifest.fixtures[0]!.baselineScore).toBeGreaterThan(0);
		const [onDisk] = readCorpus(paths);
		expect(onDisk!.baseline.score).toBeGreaterThan(0);
	});
});

// --- Task 8: the pi subagent proposer and the replay evaluator. Every
// assertion runs against a fake SpawnPi — no live model call in this suite.

/** A fresh proposer request over a tmp tree: an empty frontier and candidate, dirs ready. */
const PROPOSER_REQ = (): ProposerRequest => {
	const root = mkdtempSync(join(tmpdir(), "proposer-"));
	const frontierDir = join(root, "frontier");
	const candidateDir = join(root, "candidate");
	mkdirSync(join(frontierDir, "extensions", "lib"), { recursive: true });
	mkdirSync(join(candidateDir, "extensions", "lib"), { recursive: true });
	return {
		iteration: 1,
		slug: "iter01-probe",
		frontierDir,
		candidateDir,
		devFixturesDir: join(root, "fixtures", "dev"),
		sessionLogDir: join(candidateDir, "proposer_sessions"),
		history: [],
		findings: [],
	};
};

/** A green deterministic-gate candidate: the live tree's whole `extensions/` tree — the fixtures load the candidate's own modules, and `analytics.ts` imports beyond the four guard files. */
const GREEN_CANDIDATE = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "green-cand-"));
	cpSync(join(agentDir(), "extensions", "lib"), join(dir, "extensions", "lib"), { recursive: true });
	cpSync(join(agentDir(), "extensions", "subagent-herdr"), join(dir, "extensions", "subagent-herdr"), { recursive: true });
	return dir;
};

describe("piProposer", () => {
	test("piProposer: the prompt crosses as a file, the session log lands in the iteration dir", async () => {
		const captured: { args: readonly string[]; env: Record<string, string | undefined> }[] = [];
		const spawn: SpawnPi = async (_p, args, o) => {
			captured.push({ args, env: o.env as never });
			return { stdout: "MECHANISM: added a wake guard\n", stderr: "", code: 0, killed: false };
		};
		const req = PROPOSER_REQ();

		const res = await piProposer({ spawn, launch: HERMETIC_LAUNCH })(req);

		expect(captured[0]!.args[0]).toBe("-p");
		expect(captured[0]!.args.at(-1)).toMatch(/proposer_prompt\.md$/);
		expect(existsSync(join(req.candidateDir, ".harness", "proposer_prompt.md"))).toBe(true);
		expect(readFileSync(join(req.candidateDir, ".harness", "proposer_prompt.md"), "utf8")).toContain("Iteration 1");
		expect(existsSync(join(req.sessionLogDir, "proposer.jsonl"))).toBe(true);
		expect(readFileSync(join(req.sessionLogDir, "proposer.jsonl"), "utf8")).toContain("MECHANISM: added a wake guard");
		expect(res.mechanism).toBe("added a wake guard");
		// The tools allowlist, and the live-tree ruling: PI_CODING_AGENT_DIR is
		// never pointed at the candidate — the child edits it, not lives in it.
		expect(captured[0]!.args).toEqual(expect.arrayContaining(["--tools", REPLAY_TOOLS.join(",")]));
	expect(captured[0]!.env.PI_CODING_AGENT_DIR).toBe(process.env.PI_CODING_AGENT_DIR ?? agentDir()); // the live tree, never the candidate — the env's own value first
		expect(captured[0]!.env.PI_SUBAGENT_RUN_ID).toBeUndefined();
	});

	test("T8: the child lives in the live tree and edits the candidate in place; its session's cost is the run's cost", async () => {
		const captured: { env: Record<string, string | undefined>; cwd: string }[] = [];
		const liveDir = mkdtempSync(join(tmpdir(), "t8-live-"));
		const spawn: SpawnPi = async (_p, _a, o) => {
			captured.push({ env: o.env as never, cwd: o.cwd! });
			writeFileSync(join(o.cwd, "extensions", "lib", "live-edit.ts"), "live edit\n");
			writeSession(join(liveDir, "sessions"), "proj", "child.jsonl", [
				sessionRecord("2026-12-01T00:00:00.000Z", "/p"),
				userMsg("2026-12-01T00:00:00.500Z", "edit the live tree"),
				usageMsg("2026-12-01T00:00:01.000Z", 50, 40, 60),
				costedUsageMsg("2026-12-01T00:00:02.000Z", 0.02),
			]);
			return { stdout: "MECHANISM: m\n", stderr: "", code: 0, killed: false };
		};
		const req = PROPOSER_REQ();
		// The env's own value wins over the live dir: assert the live-tree
		// semantics with PI_CODING_AGENT_DIR unset, then with it set.
		const saved = process.env.PI_CODING_AGENT_DIR;
		try {
			delete process.env.PI_CODING_AGENT_DIR;
			const res = await piProposer({ spawn, liveAgentDir: liveDir, launch: HERMETIC_LAUNCH })(req);
			expect(captured[0]!.env.PI_CODING_AGENT_DIR).toBe(liveDir);
			expect(captured[0]!.cwd).toBe(req.candidateDir);
			expect(existsSync(join(req.candidateDir, "extensions", "lib", "live-edit.ts"))).toBe(true);
			expect(existsSync(join(liveDir, "extensions", "lib", "live-edit.ts"))).toBe(false);
			expect(res.cost).toBe(0.02);
			process.env.PI_CODING_AGENT_DIR = "another-tree";
			await piProposer({ spawn, liveAgentDir: liveDir, launch: HERMETIC_LAUNCH })(req);
			expect(captured[1]!.env.PI_CODING_AGENT_DIR).toBe("another-tree");
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		}
	});



	test("piProposer: changed = diffTrees(frontier, candidate); a proposer that changed nothing reports []", async () => {
		const spawn: SpawnPi = async () => ({ stdout: "MECHANISM: wake guard\n", stderr: "", code: 0, killed: false });
		const req = PROPOSER_REQ();
		writeFileSync(join(req.frontierDir, "extensions", "lib", "analytics.ts"), "baseline\n");
		writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "baseline\n");

	const untouched = await piProposer({ spawn, launch: HERMETIC_LAUNCH })(req);
		expect(untouched.changed).toEqual([]); // the staged prompt file is not a snapshot path

		writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "patched\n");
	const edited = await piProposer({ spawn, launch: HERMETIC_LAUNCH })(req);
		expect(edited.changed).toEqual(["agent/extensions/lib/analytics.ts"]);
	});

	test("piProposer: a killed child reports mechanism '' and one violation-shaped touched entry, not a throw", async () => {
		const spawn: SpawnPi = async () => ({ stdout: "", stderr: "", code: -1, killed: true });
		const req = PROPOSER_REQ();

	const res = await piProposer({ spawn, launch: HERMETIC_LAUNCH })(req);

		expect(res.mechanism).toBe("");
		expect(res.touched).toHaveLength(1);
		expect(existsSync(join(req.sessionLogDir, "proposer.jsonl"))).toBe(true);
	});


	test("piProposer: a spawn-level failure (empty stdout, non-zero code) reports one touched entry, never the program-prefixed stderr's junk paths", async () => {
		const spawn: SpawnPi = async () => ({ stdout: "", stderr: "C:/Program Files/pi/cli.js: spawn EFTYPE\n", code: 1, killed: false });
		const req = PROPOSER_REQ();

		const res = await piProposer({ spawn, launch: HERMETIC_LAUNCH })(req);

		expect(res.mechanism).toBe("");
		expect(res.touched).toHaveLength(1);
		expect(res.touched[0]).toContain("EFTYPE");
	});
	test("piProposer: touched is the child's output paths, never the prompt's echoed history (no self-poisoning)", async () => {
		const spawn: SpawnPi = async () => ({ stdout: "read agent/extensions/lib/analytics.ts\nMECHANISM: wake guard\n", stderr: "", code: 0, killed: false });
		const req = PROPOSER_REQ();
		const record: IterationRecord = {
			iteration: 1,
			slug: "iter01-probe",
			mechanism: "wake guard",
			candidateDir: req.candidateDir,
			changed: [],
			gateAccepted: false,
			audit: { clean: false, violations: ["leakage: agent/analytics/meta-harness/fixtures/held-out/abc123.json"] },
			liveScore: null,
			incumbentScore: 0,
			verdict: "rejected",
			reasons: ["leakage: agent/analytics/meta-harness/fixtures/held-out/abc123.json"],
			cost: 0,
		};

	const res = await piProposer({ spawn, launch: HERMETIC_LAUNCH })({ ...req, history: [record] });

		// The prompt echoes the prior reasons — the leakage path IS in the prompt
		// record; touched must never read it back.
		expect(readFileSync(join(req.candidateDir, ".harness", "proposer_prompt.md"), "utf8")).toContain("agent/analytics/meta-harness/fixtures/held-out/abc123.json");
		expect(res.touched).not.toContain("agent/analytics/meta-harness/fixtures/held-out/abc123.json");
		expect(res.touched).toEqual(["agent/extensions/lib/analytics.ts"]);
	});

});

describe("pathsTouchedInLog", () => {
	test("pathsTouchedInLog prefixes agent/ and dedupes", () => {
		expect(pathsTouchedInLog("read agent/extensions/lib/analytics.ts\nedit extensions/lib/analytics.ts")).toEqual(["agent/extensions/lib/analytics.ts"]);
	});

	test("pathsTouchedInLog parses JSONL entries: the escaped paths inside a log record are paths too", () => {
		const log = `${JSON.stringify({ type: "prompt", text: "read agent\\extensions\\lib\\analytics.ts" })}\n`;
		expect(pathsTouchedInLog(log)).toEqual(["agent/extensions/lib/analytics.ts"]);
	});

	test("pathsTouchedInLog strips quotes and trailing punctuation and rejects URL tokens", () => {
		const log = "read https://example.com/docs.md\n`agent/extensions/lib/agent.ts`, extensions/lib/beta.ts. (extensions/lib/gamma.ts)";
		expect(pathsTouchedInLog(log)).toEqual(["agent/extensions/lib/agent.ts", "agent/extensions/lib/beta.ts", "agent/extensions/lib/gamma.ts"]);
	});

	test("pathsTouchedInLog maps an absolute path back into repo space", () => {
		expect(pathsTouchedInLog('edit C:\\ws\\pi\\agent\\analytics\\meta-harness\\iterations\\iter01-x\\skills\\x\\SKILL.md')).toEqual(["agent/skills/x/SKILL.md"]);
	});


});

describe("REPLAY_TOOLS", () => {
	test("the child's tool allowlist is the brief's seven", () => {
		expect(REPLAY_TOOLS).toEqual(["read", "grep", "find", "ls", "bash", "edit", "write"]);
	});
});

describe("piEvaluator", () => {
	test("piEvaluator: a red deterministic gate skips the live split and spends no tokens", async () => {
		const calls: string[] = [];
		const killSpawn: SpawnPi = async (_p, args) => {
			calls.push(args.join(" "));
			return { stdout: "", stderr: "", code: 0, killed: false };
		};
		const req: EvaluatorRequest = { candidateDir: mkdtempSync(join(tmpdir(), "red-cand-")), fixtures: [RP_FIXTURE], trials: 3, deterministic: HARNESS_FIXTURES };

	const result = await piEvaluator({ spawn: killSpawn, launch: HERMETIC_LAUNCH })(req);

		expect(result.gate.accepted).toBe(false);
		expect(result.live).toBeNull();
		expect(result.trials).toEqual([]);
		expect(result.cost).toBe(0);
		expect(calls).toHaveLength(0);
	});

	test("piEvaluator: a green gate runs trials runs per fixture and scores them", async () => {
		const spawn: SpawnPi = async (_p, _a, o) => {
			stageTranscript(o.env.PI_CODING_AGENT_DIR!);
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};

	const result = await piEvaluator({ spawn, trials: 3, launch: HERMETIC_LAUNCH })({ candidateDir: GREEN_CANDIDATE(), fixtures: [RP_FIXTURE], trials: 3, deterministic: HARNESS_FIXTURES });

		expect(result.gate.accepted).toBe(true);
		expect(result.trials).toHaveLength(3);
		expect(result.live!.score).toBeGreaterThan(0);
		expect(result.cost).toBe(0);
	});


	test("piEvaluator: two fixtures aggregate every trial, sum the cost, and score across all trials", async () => {
		let spawns = 0;
		const spawn: SpawnPi = async (_p, _a, o) => {
			stageCostedTranscript(o.env.PI_CODING_AGENT_DIR!, `child-${++spawns}.jsonl`);
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};
		const second: ReplayFixture = { ...RP_FIXTURE, id: harnessFixtureId("replay", "rp-2") };

	const result = await piEvaluator({ spawn, launch: HERMETIC_LAUNCH })({ candidateDir: GREEN_CANDIDATE(), fixtures: [RP_FIXTURE, second], trials: 2, deterministic: HARNESS_FIXTURES });

		expect(result.gate.accepted).toBe(true);
		expect(result.trials).toHaveLength(4); // 2 fixtures × 2 trials
		expect(result.cost).toBe(28); // 4 trials × the 7 each one's cost block charges
		expect(result.live!.score).toBe(scoreLive(result.trials, DEFAULT_WEIGHTS).score); // scored across ALL trials
	});

	test("piEvaluator: the frozen model ref is the live settings' model, for every spawn", async () => {
		const captured: readonly string[][] = [];
		const spawn: SpawnPi = async (_p, args) => {
			captured.push([...args]);
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};
		const candidateDir = mkdtempSync(join(tmpdir(), "frozen-eval-"));
		writeFileSync(join(candidateDir, "settings.json"), JSON.stringify({ defaultModel: "m1" }));

	const result = await piEvaluator({ spawn, launch: HERMETIC_LAUNCH })({ candidateDir, fixtures: [RP_FIXTURE], trials: 1, deterministic: [] });

		expect(result.gate.accepted).toBe(true); // vacuous: no fixtures
		expect(captured).toHaveLength(2); // the child and its judge
		for (const args of captured) {
			expect(args).toContain("--model");
			expect(args[args.indexOf("--model") + 1]).toBe("m1");
		}
	});
});
describe("piLaunch wiring", () => {
	test("runReplay spawns launch.program with launch.prefixArgs ahead of the gate's argv — child and judge", async () => {
		const captured: { program: string; args: readonly string[] }[] = [];
		const spawn: SpawnPi = async (p, args) => {
			captured.push({ program: p, args });
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};
		const candidateDir = mkdtempSync(join(tmpdir(), "cand-"));

		await runReplay(RP_FIXTURE, candidateDir, { trials: 1, spawn, modelRef: "m1", launch: { program: "node", prefixArgs: ["cli.js"] } });

		expect(captured).toHaveLength(2);
		const child = captured[0]!;
		expect(child.program).toBe("node");
		const promptPath = child.args.at(-1)!.slice(1);
		expect(child.args).toEqual(["cli.js", ...replayArgs(RP_FIXTURE, promptPath, "m1")]); // the prefix rides ahead of the gate's argv
		const judge = captured[1]!;
		expect(judge.program).toBe("node");
		expect(judge.args.slice(0, 7)).toEqual(["cli.js", "-p", "--no-session", "--model", "m1", "--tools", "read"]);
	});

	test("piProposer spawns launch.program with launch.prefixArgs ahead of its argv", async () => {
		const captured: { program: string; args: readonly string[] }[] = [];
		const spawn: SpawnPi = async (p, args) => {
			captured.push({ program: p, args });
			return { stdout: "MECHANISM: x\n", stderr: "", code: 0, killed: false };
		};
		const req = PROPOSER_REQ();

		await piProposer({ spawn, launch: { program: "node", prefixArgs: ["cli.js"] } })(req);

		expect(captured[0]!.program).toBe("node");
		expect(captured[0]!.args[0]).toBe("cli.js");
		expect(captured[0]!.args[1]).toBe("-p");
		expect(captured[0]!.args.at(-1)).toMatch(/proposer_prompt\.md$/);
	});

	test("piEvaluator passes its launch to runReplay: program and prefixArgs ahead of the gate's argv", async () => {
		const captured: { program: string; args: readonly string[] }[] = [];
		const spawn: SpawnPi = async (p, args) => {
			captured.push({ program: p, args });
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};
		const req: EvaluatorRequest = { candidateDir: mkdtempSync(join(tmpdir(), "eval-cand-")), fixtures: [RP_FIXTURE], trials: 1, deterministic: [] };

		await piEvaluator({ spawn, launch: { program: "node", prefixArgs: ["cli.js"] } })(req);

		expect(captured.length).toBeGreaterThan(0); // the green gate spawned the child and its judge
		for (const call of captured) {
			expect(call.program).toBe("node");
			expect(call.args[0]).toBe("cli.js");
		}
	});

	test("piProposer resolves piLaunch per call, never stale at construction", async () => {
		const captured: { program: string; args: readonly string[] }[] = [];
		const spawn: SpawnPi = async (p, args) => {
			captured.push({ program: p, args });
			return { stdout: "", stderr: "", code: 0, killed: false };
		};
		const req = PROPOSER_REQ();
		const proposer = piProposer({ spawn });
		const saved = process.argv[1];
		try {
			process.argv[1] = "/x/first.js";
			await proposer(req);
			process.argv[1] = "/x/second.js";
			await proposer(req);
		} finally {
			process.argv[1] = saved;
		}
		// The host's launch differs per argv1; each call must honour the argv AT
		// CALL TIME — win32 carries it in prefixArgs, POSIX in the program.
		const first = piLaunch("/x/first.js", process.execPath);
		const second = piLaunch("/x/second.js", process.execPath);
		expect(captured).toHaveLength(2);
		expect({ program: captured[0]!.program, prefixArgs: captured[0]!.args.slice(0, first.prefixArgs.length) }).toEqual(first);
		expect({ program: captured[1]!.program, prefixArgs: captured[1]!.args.slice(0, second.prefixArgs.length) }).toEqual(second);
	});

	test("runReplay's default launch resolves piLaunch() per call: program and prefixArgs match the host's argv", async () => {
		const captured: { program: string; args: readonly string[] }[] = [];
		const spawn: SpawnPi = async (p, args) => {
			captured.push({ program: p, args });
			return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false };
		};
		const candidateDir = mkdtempSync(join(tmpdir(), "cand-"));
		const saved = process.argv[1];
		try {
			process.argv[1] = "/x/default.js";
			await runReplay(RP_FIXTURE, candidateDir, { trials: 1, spawn, modelRef: "m1" });
		} finally {
			process.argv[1] = saved;
		}
		// The host's launch differs per argv1: the DEFAULT branch must honour the
		// argv AT CALL TIME — win32 carries it in prefixArgs, POSIX in the program.
		const expected = piLaunch("/x/default.js", process.execPath);
		expect(captured).toHaveLength(2); // the child and its judge
		expect({ program: captured[0]!.program, prefixArgs: captured[0]!.args.slice(0, expected.prefixArgs.length) }).toEqual(expected);
	});
});