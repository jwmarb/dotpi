/**
 * Integration tests for the CLI driver (scripts/harness-loop.ts): the CLI over
 * a tmp agent dir with injected seams — the parse defaults and the usage
 * errors, a full fake run (promote, state, summary), the fixtures manifest
 * listing, the audit text (frozen list, state layout, leakage verdicts), the
 * rollback (state + frontier pointer, `--apply` install, unknown id), and the
 * write scope: nothing lands outside `<agentDir>/analytics/meta-harness`.
 *
 * No live model calls: the proposer and evaluator are fakes and the corpus
 * build over an empty sessions dir spawns nothing.
 *
 * Run from the repo root: `bun test scripts/harness-loop.test.ts` —
 * check.sh's discovery covers `scripts/` (its tsconfig scope and
 * `scripts/*.test.ts`), so the suite also runs there.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import {
	DEFAULT_WEIGHTS,
	FROZEN_PATTERNS,
	appendHistory,
	appendProvenance,
	type Evaluator,
	type EvaluatorResult,
	type GateResult,
	type IterationRecord,
	type LiveScore,
	loopPaths,
	type LoopState,
	type Proposer,
	type ProposerResult,
	type PromotionProvenance,
	readState,
	writeState,
} from "../agent/extensions/lib/harness-loop.js";
import { type ReplayFixture, writeCorpus } from "../agent/extensions/lib/harness-loop-replay.js";
import { type CliOptions, parseCliArgs, runCli, USAGE } from "./harness-loop.js";

/** The base options every command test builds on: a tmp agent dir, the spec's defaults, no logging. */
/** A scratch agent dir with an own `settings.json` — the snapshot surface's one file, so snapshotTree has something to copy (an empty dir leaves the frontier snapshot uncreated and the loop's rename ENOENTs). */
const seededDir = (prefix: string): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	writeFileSync(join(dir, "settings.json"), "{}");
	return dir;
};

/** The base options every command test builds on: a tmp agent dir, the spec's defaults, no logging. */
const baseOptions = (agentDirPath: string): CliOptions => ({
	command: "status",
	iterations: 1,
	trials: 3,
	weights: DEFAULT_WEIGHTS,
	apply: false,
	restart: false,
	devCount: 3,
	heldOutCount: 2,
	agentDirPath,
});
/** The fake proposer: one named mechanism, no changed paths, no touched strings. */
const fakeProposer = (mechanism: string): Proposer => async (): Promise<ProposerResult> => ({ mechanism, changed: [], touched: [] });

/** The fake evaluator: an accepted gate, a fixed live score, no trials, no cost. */
const fakeEvaluator = (score: number): Evaluator =>
	async (): Promise<EvaluatorResult> => ({
		gate: { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] } satisfies GateResult,
		live: { pooledCriterionRate: 1, allPassRate: 1, tokens: 0, cost: 0, score } satisfies LiveScore,
		trials: [],
		cost: 0,
	});

/** One replay fixture over a given id and split — the corpus manifest's shape. */
const replayFixtureOf = (id: string, split: "held-in" | "held-out"): ReplayFixture => ({
	id,
	split,
	trigger: `replayed from ${id}.jsonl`,
	seed: { request: `do ${id}`, project: "proj", userTurns: [] },
	baseline: { score: 0.25, criteria: ["the recorded criterion"], cost: 1 },
	rubric: ["the recorded criterion"],
});

/** A sorted relative file list of a tree (POSIX separators) — the write-scope diff's input. */
function fileListOf(dir: string): string[] {
	const out: string[] = [];
	const walk = (current: string): void => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) walk(path);
			else out.push(relative(dir, path).replaceAll("\\", "/"));
		}
	};
	walk(dir);
	return out.sort();
}

describe("parseCliArgs", () => {
	test("every flag, with the spec's defaults", () => {
		const o = parseCliArgs(["run", "--iterations", "2", "--trials", "1", "--min-delta", "0.02", "--apply", "--restart", "--dev", "3", "--held-out", "2"]);
		expect(o).toMatchObject({ command: "run", iterations: 2, trials: 1, apply: true, restart: true, devCount: 3, heldOutCount: 2, weights: { allpassWeight: 0.5, costLambda: 0.005, minDelta: 0.02 } });
		expect(parseCliArgs([])).toMatchObject({ command: "status", trials: 3, apply: false, restart: false, weights: DEFAULT_WEIGHTS });
	});

	test("an unknown flag, a non-numeric count, a missing rollback id → the usage string", () => {
		for (const argv of [["--bogus"], ["run", "--iterations", "x"], ["rollback"]]) expect(typeof parseCliArgs(argv)).toBe("string");
	});

	test("the usage string names every command and the run's flags", () => {
		for (const name of ["run", "status", "rollback", "audit", "fixtures", "--iterations", "--trials", "--min-delta", "--apply", "--restart", "--dev", "--held-out"]) {
			expect(USAGE).toContain(name);
		}
	});
});

describe("runCli run", () => {
	test("drives the loop through the injected seams and prints the summary", async () => {
		const root = seededDir("hl-run-");
		const logged: string[] = [];
		const text = await runCli({ ...baseOptions(root), command: "run", log: (line) => logged.push(line) }, {
			proposer: fakeProposer("test-mechanism"),
			evaluator: fakeEvaluator(0.5),
		});
		expect(text).toContain("iter01 test-mechanism — promoted");
		expect(text).toContain("frontier iter01-test-mechanism — score 0.5");
		expect(text).toContain("provenance: iter01-test-mechanism");
		expect(logged.some((line) => line.includes("building the replay corpus"))).toBe(true);
		const state = readState(loopPaths(root));
		expect(state?.frontierId).toBe("iter01-test-mechanism");
		expect(state?.iteration).toBe(1);
	});

	test("resumes an existing run: the second run continues the iteration count", async () => {
		const root = seededDir("hl-resume-");
		await runCli({ ...baseOptions(root), command: "run" }, { proposer: fakeProposer("first"), evaluator: fakeEvaluator(0.5) });
		const text = await runCli({ ...baseOptions(root), command: "run" }, { proposer: fakeProposer("second"), evaluator: fakeEvaluator(0.6) });
		expect(text).toContain("iter02 second — promoted");
		expect(readState(loopPaths(root))?.iteration).toBe(2);
	});
});

describe("runCli fixtures", () => {
	test("lists the manifest's ids, splits, triggers, and baseline scores", async () => {
		const root = mkdtempSync(join(tmpdir(), "hl-fixtures-"));
		const paths = loopPaths(root);
		writeCorpus(paths, [replayFixtureOf("a".repeat(40), "held-in"), replayFixtureOf("b".repeat(40), "held-out")], ["sess.jsonl"]);
		const text = await runCli({ ...baseOptions(root), command: "fixtures" });
		expect(text).toContain("dev");
		expect(text).toContain("held-out");
		expect(text).toContain("a".repeat(40));
		expect(text).toContain("b".repeat(40));
		expect(text).toContain("baseline 0.25");
		expect(text).toContain(`replayed from ${"a".repeat(40)}.jsonl`);
	});

	test("an unwritten corpus reads as a build hint, not a crash", async () => {
		const root = mkdtempSync(join(tmpdir(), "hl-fixtures-empty-"));
		const text = await runCli({ ...baseOptions(root), command: "fixtures" });
		expect(text).toContain("no corpus");
	});
});

describe("runCli audit", () => {
	test("the frozen list, the state layout, the leakage verdicts", async () => {
		const root = mkdtempSync(join(tmpdir(), "hl-audit-"));
		const paths = loopPaths(root);
		const state: LoopState = { iteration: 1, frontierId: "f1", modelRefHash: "abc123", weights: DEFAULT_WEIGHTS, startedAt: "2026-12-15T00:00:00.000Z", frontierScore: 0.4, frontierEvidence: [] };
		writeState(paths, state);
		const reasons = ["leakage: agent/analytics/meta-harness/fixtures/held-out/abc.json"];
		const record: IterationRecord = { iteration: 1, slug: "f1", mechanism: "leaky mechanism", candidateDir: "x", changed: [], gateAccepted: true, audit: { clean: false, violations: reasons }, liveScore: null, incumbentScore: 0.3, verdict: "rejected", reasons, cost: 0, at: "2026-12-15T00:00:00.000Z" };
		appendHistory(paths, record);
		const provenance: PromotionProvenance = { id: "f1", trigger: "the mechanism", effect: "0.3 → 0.4", filesChanged: [], before: "0.3", after: "0.4", at: "2026-12-15T00:00:00.000Z" };
		appendProvenance(paths, [provenance]);
		mkdirSync(join(paths.frontierDir, "f1"), { recursive: true });
		writeFileSync(join(paths.frontierDir, "f1", "marker.txt"), "m");
		const text = await runCli({ ...baseOptions(root), command: "audit" });
		for (const pattern of FROZEN_PATTERNS) expect(text).toContain(pattern);
		expect(text).toContain("state layout");
		expect(text).toContain("loop_state.json");
		expect(text).toContain("leakage");
		expect(text).toContain("rejected");
		expect(text).toContain("f1");
	});

	test("an unwritten loop reads as empty state, not a crash", async () => {
		const root = mkdtempSync(join(tmpdir(), "hl-audit-empty-"));
		const text = await runCli({ ...baseOptions(root), command: "audit" });
		expect(text).toContain("frozen paths");
		expect(text).toContain("no frontier snapshot");
		expect(text).toContain("none");
	});
});

describe("runCli rollback", () => {
	test("restores the frontier named in provenance; --apply installs it; an unknown id is an error line", async () => {
		const root = mkdtempSync(join(tmpdir(), "hl-rollback-"));
		const paths = loopPaths(root);
		const provenance: PromotionProvenance = { id: "f7", trigger: "the test mechanism", effect: "0 → 0.5", filesChanged: ["agent/skills/x/SKILL.md"], before: "0", after: "0.5", at: "2026-12-15T00:00:00.000Z" };
		appendProvenance(paths, [provenance]);
		appendHistory(paths, { iteration: 3, slug: "f7", mechanism: "the test mechanism", candidateDir: "x", changed: [], gateAccepted: true, audit: { clean: true, violations: [] }, liveScore: null, incumbentScore: 0, verdict: "promoted", reasons: [], cost: 0, at: "2026-12-15T00:00:00.000Z" });
		mkdirSync(join(paths.frontierDir, "f7", "skills", "x"), { recursive: true });
		writeFileSync(join(paths.frontierDir, "f7", "skills", "x", "SKILL.md"), "v7\n");
		mkdirSync(join(root, "skills", "x"), { recursive: true });
		writeFileSync(join(root, "skills", "x", "SKILL.md"), "v9\n");
		const rollback = { ...baseOptions(root), command: "rollback", rollbackId: "f7" };

		const applied = await runCli({ ...rollback, apply: true });
		expect(readFileSync(join(root, "skills", "x", "SKILL.md"), "utf-8")).toBe("v7\n");
		expect(applied).toContain("f7");
		const state = readState(loopPaths(root));
		expect(state?.frontierId).toBe("f7");
		expect(state?.iteration).toBe(3);
		expect(state?.frontierScore).toBe(0.5);
		expect(readFileSync(paths.frontierFile, "utf-8")).toContain('"f7"');

		writeFileSync(join(root, "skills", "x", "SKILL.md"), "v9\n");
		const pointer = await runCli(rollback);
		expect(pointer).toContain("f7");
		expect(readFileSync(join(root, "skills", "x", "SKILL.md"), "utf-8")).toBe("v9\n");
		expect(readState(loopPaths(root))?.frontierId).toBe("f7");

		const unknown = await runCli({ ...rollback, rollbackId: "nope" });
		expect(unknown).toContain("unknown id");
		expect(unknown).not.toContain("v7");
	});
});

describe("the CLI's write scope", () => {
	test("the CLI writes only under <agentDir>/analytics/meta-harness", async () => {
		const root = seededDir("hl-scope-");
		const before = fileListOf(root);
		const text = await runCli({ ...baseOptions(root), command: "run" }, { proposer: fakeProposer("scoped"), evaluator: fakeEvaluator(0.2) });
		expect(text).toContain("scoped");
		const added = fileListOf(root).filter((file) => !before.includes(file));
		expect(added.length).toBeGreaterThan(0);
		for (const file of added) expect(file.startsWith("analytics/")).toBe(true);
		expect(existsSync(join(root, "analytics", "meta-harness", "loop_state.json"))).toBe(true);
	});
});

describe("runCli status", () => {
	test("prints the loop state, the frontier score, and the last verdicts", async () => {
		const root = seededDir("hl-status-");
		const empty = await runCli({ ...baseOptions(root), command: "status" });
		expect(empty).toContain("no loop state");
		await runCli({ ...baseOptions(root), command: "run" }, { proposer: fakeProposer("status-mech"), evaluator: fakeEvaluator(0.4) });
		const text = await runCli({ ...baseOptions(root), command: "status" });
		expect(text).toContain("frontier iter01-status-mech");
		expect(text).toContain("score 0.4");
		expect(text).toContain("promoted");
	});
});