/**
 * Tests for the replay spec builder (lib/harness-loop-replay.ts): real session
 * transcripts in, replay fixtures and the corpus files + manifest the loop
 * replays out — selection, the seed's shape (wakes dropped), the corpus
 * round-trip, the held-out refs the leakage audit reads, and the no-throw
 * empty corpus.
 *
 * Run from the repo root: `bun test agent/extensions/lib/harness-loop-replay.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseTranscript, segmentTasks, type Task } from "./analytics.js";
import { loopPaths } from "./harness-loop.js";
import { harnessFixtureId } from "./harness-loop-fixtures.js";
import {
	baselineCriteria,
	buildReplaySpecs,
	heldOutRefs,
	readCorpus,
	replaySpecFromTask,
	selectTasks,
	sessionsUnder,
	writeCorpus,
	type ReplaySeed,
} from "./harness-loop-replay.js";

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