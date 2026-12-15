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
	MAX_BUDGET_USD,
	appendHistory,
	appendProvenance,
	type Evaluator,
	type EvaluatorResult,
	type IterationRecord,
	type LiveScore,
	scoreLive,
	loopPaths,
	type LoopState,
	type Proposer,
	type ProposerResult,
	type PromotionProvenance,
	readState,
	readHistory,
	runLoop,
	type TrialResult,
	writeState,
} from "../agent/extensions/lib/harness-loop.js";
import type { GateResult } from "../agent/extensions/lib/analytics-gate.js";
import { buildReplaySpecs, defaultSpawn, frozenModelRef, type ReplayFixture, recordBaselines, writeCorpus } from "../agent/extensions/lib/harness-loop-replay.js";
import { type CliOptions, parseCliArgs, runCli, USAGE } from "./harness-loop.js";

/** The base options every command test builds on: a tmp agent dir, the spec's defaults, no logging. */
/** A scratch agent dir with an own `settings.json` — the snapshot surface's one file, so snapshotTree has something to copy (an empty dir leaves the frontier snapshot uncreated and the loop's rename ENOENTs). */
const seededDir = (prefix: string): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultModel: "m1" })); // the frozen model ref: an empty one fails fast at the seed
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
	maxBudgetUsd: MAX_BUDGET_USD,
	devCount: 3,
	heldOutCount: 2,
	agentDirPath,
});
/** The fake proposer: one named mechanism and one real surface write per iteration — a non-empty real diff; no touched strings. */
const fakeProposer = (mechanism: string): Proposer => async (req): Promise<ProposerResult> => {
	mkdirSync(join(req.candidateDir, "extensions", "lib"), { recursive: true });
	writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), `patched ${req.iteration}\n`);
	return { mechanism, changed: ["agent/extensions/lib/analytics.ts"], touched: [], cost: 0 };
};

/** The seed call's weak evidence: one failed criterion — the incumbent scores 0. */
const weakEvidence: readonly TrialResult[] = [{ fixtureId: "a".repeat(40), trial: 1, criteria: [{ id: "first", pass: false }], tokens: 0, cost: 0, completed: true }];

/** The candidate's evidence at `score`: one all-pass trial, tokens charged so scoreLive = score — a promotion must carry evidence rows. */
const evidenceAt = (score: number): readonly TrialResult[] => [{ fixtureId: "b".repeat(40), trial: 1, criteria: [{ id: "first", pass: true }], tokens: (1.5 - score) * 2e8, cost: 0, completed: true }];

/** The fake evaluator: the first (seed) call gets the weak evidence, every candidate call gets `score`'s — the seed guard rejects an unmeasured incumbent, and a promotion carries evidence rows. */
const fakeEvaluator = (score: number): Evaluator => {
	let seed = true;
	return async (): Promise<EvaluatorResult> => {
		const trials = seed ? weakEvidence : evidenceAt(score);
		seed = false;
		return {
			gate: { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] } satisfies GateResult,
			live: scoreLive(trials, DEFAULT_WEIGHTS),
			trials,
			cost: 0,
		};
	};
};

/** An evaluator over a score queue: each call consumes the next score (tokens charged so scoreLive = score), the last repeats. The driver's seed call consumes the first — shared across runCli calls so a resumed run measures its own iterations. */
const queuedEvaluator = (scores: readonly number[]): Evaluator => {
	let i = 0;
	return async (): Promise<EvaluatorResult> => {
		const score = scores[Math.min(i, scores.length - 1)]!;
		i += 1;
		return {
			gate: { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] } satisfies GateResult,
			live: scoreLive(evidenceAt(score), DEFAULT_WEIGHTS),
			trials: evidenceAt(score),
			cost: 0,
		};
	};
};

/** The fake evaluator with real evidence: one trial, 2 criteria, 1 pass → scoreLive 0.5. The rollback path re-measures the frontier with it — the next run's incumbent. */
const halfPassEvaluator = (): Evaluator =>
	async (): Promise<EvaluatorResult> => ({
		gate: { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] } satisfies GateResult,
		live: { pooledCriterionRate: 0.5, allPassRate: 0, tokens: 0, cost: 0, score: 0.5 } satisfies LiveScore,
		trials: [{ fixtureId: "a".repeat(40), trial: 1, criteria: [{ id: "first", pass: true }, { id: "second", pass: false }], tokens: 0, cost: 0, completed: true }],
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
	test("run-only flags on rollback are the usage string; --apply parses on both", () => {
		for (const argv of [["rollback", "f7", "--restart"], ["rollback", "f7", "--iterations", "2"], ["rollback", "f7", "--trials", "1"], ["rollback", "f7", "--dev", "1"], ["rollback", "f7", "--held-out", "1"], ["rollback", "f7", "--min-delta", "0.02"]]) {
			expect(typeof parseCliArgs(argv)).toBe("string");
		}
		expect(parseCliArgs(["rollback", "f7", "--apply"])).toMatchObject({ command: "rollback", rollbackId: "f7", apply: true });
		expect(parseCliArgs(["run", "--restart"])).toMatchObject({ command: "run", restart: true });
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
		const ev = queuedEvaluator([0, 0.5, 0.6]);
		await runCli({ ...baseOptions(root), command: "run" }, { proposer: fakeProposer("first"), evaluator: ev });
		const text = await runCli({ ...baseOptions(root), command: "run" }, { proposer: fakeProposer("second"), evaluator: ev });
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

		const applied = await runCli({ ...rollback, apply: true }, { evaluator: halfPassEvaluator() });
		expect(readFileSync(join(root, "skills", "x", "SKILL.md"), "utf-8")).toBe("v7\n");
		expect(applied).toContain("f7");
		const state = readState(loopPaths(root));
		expect(state?.frontierId).toBe("f7");
		expect(state?.iteration).toBe(3);
		expect(state?.frontierScore).toBe(0.5);
		expect(readFileSync(paths.frontierFile, "utf-8")).toContain('"f7"');

		writeFileSync(join(root, "skills", "x", "SKILL.md"), "v9\n");
		const pointer = await runCli(rollback, { evaluator: halfPassEvaluator() });
		expect(pointer).toContain("f7");
		expect(readFileSync(join(root, "skills", "x", "SKILL.md"), "utf-8")).toBe("v9\n");
		expect(readState(loopPaths(root))?.frontierId).toBe("f7");

		const unknown = await runCli({ ...rollback, rollbackId: "nope" });
		expect(unknown).toContain("no frontier snapshot");
		expect(unknown).not.toContain("v7");
	});
});

describe("runCli rollback — the re-measured incumbent", () => {
	test("rollback then run: the incumbent is the rolled-back frontier's evidence score — a candidate just under incumbent + min_delta must not promote", async () => {
		const root = seededDir("hl-rollback-run-");
		const paths = loopPaths(root);
		const at = "2026-12-15T00:00:00.000Z";
		appendProvenance(paths, [{ id: "f7", trigger: "the test mechanism", effect: "0 → 0.5", filesChanged: [], before: "0", after: "0.5", at }]);
		appendHistory(paths, { iteration: 1, slug: "f7", mechanism: "the test mechanism", candidateDir: "x", changed: [], gateAccepted: true, audit: { clean: true, violations: [] }, liveScore: null, incumbentScore: 0, verdict: "promoted", reasons: [], cost: 0, at });
		mkdirSync(join(paths.frontierDir, "f7", "skills", "x"), { recursive: true });
		writeFileSync(join(paths.frontierDir, "f7", "skills", "x", "SKILL.md"), "v7\n");

		const evidence: readonly TrialResult[] = [{ fixtureId: "a".repeat(40), trial: 1, criteria: [{ id: "first", pass: true }, { id: "second", pass: false }], tokens: 0, cost: 0, completed: true }];
		await runCli({ ...baseOptions(root), command: "rollback", rollbackId: "f7" }, {
			evaluator: async (): Promise<EvaluatorResult> => ({
				gate: { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] } satisfies GateResult,
				live: { pooledCriterionRate: 0.5, allPassRate: 0, tokens: 0, cost: 0, score: 0.5 } satisfies LiveScore,
				trials: evidence,
				cost: 0,
			}),
		});
		const state = readState(paths);
		expect(state?.frontierId).toBe("f7");
		expect(state?.frontierScore).toBe(0.5);
		expect(state?.frontierEvidence).toEqual(evidence);

		// The next run's incumbent is that evidence's score (0.5), so a candidate
		// at 0.505 — just under incumbent + min_delta (0.51) — must not promote.
		const text = await runCli({ ...baseOptions(root), command: "run" }, { proposer: fakeProposer("weak"), evaluator: fakeEvaluator(0.505) });
		expect(text).toContain("rejected");
		expect(text).toContain("min_delta");
		expect(readState(paths)?.frontierId).toBe("f7");
	});

	test("a red re-measurement leaves the pointer where it was — fail closed", async () => {
		const root = seededDir("hl-rollback-red-");
		const paths = loopPaths(root);
		appendProvenance(paths, [{ id: "f7", trigger: "m", effect: "0 → 0.5", filesChanged: [], before: "0", after: "0.5", at: "2026-12-15T00:00:00.000Z" }]);
		mkdirSync(join(paths.frontierDir, "f7"), { recursive: true });
		const text = await runCli({ ...baseOptions(root), command: "rollback", rollbackId: "f7" }, {
			evaluator: async (): Promise<EvaluatorResult> => ({ gate: { accepted: false, heldInResolved: false, heldOutRegressed: false, provenance: [] }, live: null, trials: [], cost: 0 }),
		});
		expect(text).toContain("red");
		expect(readState(paths)).toBeNull();
		expect(existsSync(paths.frontierFile)).toBe(false);
	});
	test("empty re-measurement evidence leaves the pointer where it was — fail closed", async () => {
		const root = seededDir("hl-rollback-empty-");
		const paths = loopPaths(root);
		const at = "2026-12-15T00:00:00.000Z";
		appendProvenance(paths, [{ id: "f7", trigger: "m", effect: "0 → 0.5", filesChanged: [], before: "0", after: "0.5", at }]);
		writeState(paths, { iteration: 2, frontierId: "f6", modelRefHash: "abc123", weights: DEFAULT_WEIGHTS, startedAt: at, frontierScore: 0.4, frontierEvidence: [] });
		mkdirSync(join(paths.frontierDir, "f7"), { recursive: true });
		const text = await runCli({ ...baseOptions(root), command: "rollback", rollbackId: "f7" }, {
			// An empty corpus re-measures to no trials: the gate is green and the
			// live score non-null (score 0), so only the empty evidence fails it.
			evaluator: async (): Promise<EvaluatorResult> => ({ gate: { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] }, live: { pooledCriterionRate: 0, allPassRate: 0, tokens: 0, cost: 0, score: 0 }, trials: [], cost: 0 }),
		});
		expect(text).toContain("cannot re-measure");
		expect(text).toContain("stays f6");
		expect(readState(paths)?.frontierId).toBe("f6");
		expect(existsSync(paths.frontierFile)).toBe(false);
	});

});

describe("runCli corpus build", () => {
	test("the build goes through the buildCorpusImpl seam: specs, then baselines, then the corpus", async () => {
		const root = seededDir("hl-build-seam-");
		const paths = loopPaths(root);
		const calls: string[] = [];
		await runCli({ ...baseOptions(root), command: "run", devCount: 2, heldOutCount: 1 }, {
			buildCorpusImpl: async (buildPaths, knobs) => {
				const fixtures = buildReplaySpecs({ agentDirPath: knobs.agentDirPath, devCount: knobs.devCount, heldOutCount: knobs.heldOutCount });
				calls.push(`buildReplaySpecs:${knobs.devCount}:${knobs.heldOutCount}:${knobs.trials}`);
				await recordBaselines(buildPaths, fixtures, { trials: knobs.trials, spawn: defaultSpawn, modelRef: frozenModelRef(knobs.agentDirPath), liveAgentDir: knobs.agentDirPath });
				calls.push("recordBaselines");
			},
			proposer: fakeProposer("seam"),
			evaluator: fakeEvaluator(0.5),
		});
		expect(calls).toEqual(["buildReplaySpecs:2:1:3", "recordBaselines"]);
		expect(existsSync(join(paths.fixturesDir, "manifest.json"))).toBe(true);
	});

	test("a thrown build leaves no manifest for a later run to mistake", async () => {
		const root = seededDir("hl-build-throw-");
		const paths = loopPaths(root);
		const thrown = await runCli({ ...baseOptions(root), command: "run" }, {
			buildCorpusImpl: (): void => {
				throw new Error("boom");
			},
			proposer: fakeProposer("x"),
			evaluator: fakeEvaluator(0.5),
		}).catch((error: Error) => error.message);
		expect(thrown).toBe("boom");
		expect(existsSync(join(paths.fixturesDir, "manifest.json"))).toBe(false);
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

describe("the fix wave: budget flag, rollback record, traversal ids, and the pre-measure log", () => {
	test("--max-budget-usd parses, defaults, and reaches runLoop", async () => {
		expect(parseCliArgs(["run", "--max-budget-usd", "5"])).toMatchObject({ maxBudgetUsd: 5 });
		expect(parseCliArgs([])).toMatchObject({ maxBudgetUsd: MAX_BUDGET_USD });
		expect(typeof parseCliArgs(["run", "--max-budget-usd", "x"])).toBe("string");
		const root = seededDir("hl-budget-flag-");
		let seen: number | undefined;
		await runCli({ ...baseOptions(root), command: "run", maxBudgetUsd: 5 }, {
			proposer: fakeProposer("b"),
			evaluator: fakeEvaluator(0.5),
			runLoopImpl: (opts) => {
				seen = opts.maxBudgetUsd;
				return runLoop(opts);
			},
		});
		expect(seen).toBe(5);
	});

	test("--trials 0 is a usage error", () => {
		expect(typeof parseCliArgs(["run", "--trials", "0"])).toBe("string");
	});

	test("a traversal-shaped rollback id is an error line, not a crash", async () => {
		const root = seededDir("hl-rollback-trav-");
		for (const id of ["../x", "C:\\x", "/abs/x", "iter01-a/b"]) {
			expect(await runCli({ ...baseOptions(root), command: "rollback", rollbackId: id })).toContain("bad id");
		}
	});

	test("the rollback re-measurement is logged before it runs", async () => {
		const root = seededDir("hl-rollback-pre-");
		const paths = loopPaths(root);
		appendProvenance(paths, [{ id: "f7", trigger: "m", effect: "0 → 0.5", filesChanged: [], before: "0", after: "0.5", at: "2026-12-15T00:00:00.000Z" }]);
		mkdirSync(join(paths.frontierDir, "f7"), { recursive: true });
		const logged: string[] = [];
		await runCli({ ...baseOptions(root), command: "rollback", rollbackId: "f7", log: (line) => logged.push(line) }, { evaluator: halfPassEvaluator() });
		expect(logged.some((line) => line.includes("re-measuring"))).toBe(true);
	});

	test("a rollback appends a history record and status shows it", async () => {
		const root = seededDir("hl-rollback-log-");
		const paths = loopPaths(root);
		appendProvenance(paths, [{ id: "f7", trigger: "m", effect: "0 → 0.5", filesChanged: [], before: "0", after: "0.5", at: "2026-12-15T00:00:00.000Z" }]);
		mkdirSync(join(paths.frontierDir, "f7"), { recursive: true });
		await runCli({ ...baseOptions(root), command: "rollback", rollbackId: "f7" }, { evaluator: halfPassEvaluator() });
		const history = readHistory(paths);
		expect(history.at(-1)!.verdict).toBe("rollback");
		expect(await runCli({ ...baseOptions(root), command: "status" })).toContain("rollback f7");
	});

	test("a promotion's ADDED file is removed by a rollback --apply to an older frontier; modified files restore", async () => {
		const root = seededDir("hl-rollback-add-");
		mkdirSync(join(root, "skills", "x"), { recursive: true });
		writeFileSync(join(root, "skills", "x", "SKILL.md"), "v9\n");
		const adder = (name: string, version: string): Proposer => async (req) => {
			mkdirSync(join(req.candidateDir, "skills", "x"), { recursive: true });
			writeFileSync(join(req.candidateDir, "skills", "x", "SKILL.md"), `${version}\n`);
			mkdirSync(join(req.candidateDir, "skills", name), { recursive: true });
			writeFileSync(join(req.candidateDir, "skills", name, "SKILL.md"), "new\n");
			return { mechanism: `add ${name}`, changed: [], touched: [], cost: 0 };
		};
		const ev = queuedEvaluator([0, 0.5, 0.6]);
		await runCli({ ...baseOptions(root), command: "run", apply: true }, { proposer: adder("new", "v7"), evaluator: ev });
		await runCli({ ...baseOptions(root), command: "run", apply: true }, { proposer: adder("new2", "v8"), evaluator: ev });
		expect(readFileSync(join(root, "skills", "x", "SKILL.md"), "utf-8")).toBe("v8\n");
		const text = await runCli({ ...baseOptions(root), command: "rollback", rollbackId: "iter01-add-new", apply: true }, { evaluator: halfPassEvaluator() });
		expect(text).toContain("installed");
		expect(existsSync(join(root, "skills", "new2", "SKILL.md"))).toBe(false);
		expect(existsSync(join(root, "skills", "new", "SKILL.md"))).toBe(true);
		expect(readFileSync(join(root, "skills", "x", "SKILL.md"), "utf-8")).toBe("v7\n");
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