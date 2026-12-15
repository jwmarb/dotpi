/**
 * Tests for the pure core of the meta-harness loop (lib/harness-loop.ts): the
 * blended live score, the loop-state paths, the model-ref hash, and the
 * verbatim scoring constants — plus the loop driver (`runLoop`,
 * `renderProposerPrompt`, `summarizeLoop`) over its injectable proposer and
 * evaluator seams — plus the `/harness-loop` command (`../harness-loop.ts`):
 * its orchestrator-only registration, and the handler body's seams.
 *
 * Run from the repo root: `bun test agent/extensions/lib/harness-loop.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ALLPASS_WEIGHT,
  appendHistory,
  appendProvenance,
  applyToLiveTree,
  archiveForRestart,
  auditCandidate,
  CorpusSeam,
  COST_LAMBDA,
  decidePromotion,
  DEFAULT_WEIGHTS,
  diffTrees,
  Evaluator,
  FROZEN_PATTERNS,
  isChangeSetPath,
  isFrozenPath,
  isSnapshotPath,
  iterationDir,
  iterationSlug,
  IterationRecord,
  LiveScore,
  loopPaths,
  LoopState,
  LoopSummary,
  MAX_BUDGET_USD,
  MAX_TURNS,
  MAX_WALL_MS,
  MIN_DELTA,
  modelRefHash,
  modelRefChanged,
  Proposer,
  ProposerRequest,
  PromotionProvenance,
  readHistory,
  readProvenance,
  readState,
  redactHeldOutRefs,
  renderProposerPrompt,
  rollbackProvenance,
  runLoop,
  scoreLive,
  SNAPSHOT_EXCLUDE,
  SNAPSHOT_INCLUDE,
  snapshotTree,
  summarizeLoop,
  TrialResult,
  TRIALS,
  Weights,
  writeState,
} from "./harness-loop.js";
import type { Opportunity } from "./analytics.js";
import { heldOutRefs } from "./harness-loop-replay.js";

import harnessLoopExtension, { runHarnessLoop, type CliDriver, type HarnessLoopContext } from "../harness-loop.js";
import { type CliOptions } from "../../../scripts/harness-loop.js";
/** Scratch dirs are removed after each test; the array is the cleanup list. */
const made: string[] = [];

afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A scratch agent dir whose OWN `settings.json` carries the real model keys
 * (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`,
 * `modelFallback`) — only the keys given are written — plus optionally one
 * `agents/alpha.md` whose frontmatter carries `model:` and
 * `fallback_models:`, the production shape `modelRefHash` reads: the dir's
 * own settings file, never a global merge.
 */
function agentDirWith(settings: {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  modelFallback?: string;
  agentModel?: string;
  agentFallbacks?: readonly string[];
} = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-loop-test-"));
  made.push(dir);
  const own: Record<string, string> = {};
  if (settings.defaultProvider !== undefined) own.defaultProvider = settings.defaultProvider;
  if (settings.defaultModel !== undefined) own.defaultModel = settings.defaultModel;
  if (settings.defaultThinkingLevel !== undefined) own.defaultThinkingLevel = settings.defaultThinkingLevel;
  if (settings.modelFallback !== undefined) own.modelFallback = settings.modelFallback;
  writeFileSync(join(dir, "settings.json"), JSON.stringify(own));
  mkdirSync(join(dir, "agents"), { recursive: true });
  if (settings.agentModel !== undefined) {
    const fallbacks = settings.agentFallbacks ?? [];
    const fallbackLine = fallbacks.length > 0 ? `fallback_models: ${fallbacks.join(", ")}\n` : "";
    writeFileSync(
      join(dir, "agents", "alpha.md"),
      `---\nname: alpha\ndescription: a scratch agent\nmodel: ${settings.agentModel}\n${fallbackLine}---\nbody\n`,
    );
  }
  return dir;
}
describe("the verbatim constants", () => {
  test("the scoring weights and limits are the spec's exact values", () => {
    expect(ALLPASS_WEIGHT).toBe(0.5);
    expect(COST_LAMBDA).toBe(0.005);
    expect(MIN_DELTA).toBe(0.01);
    expect(TRIALS).toBe(3);
    expect(MAX_WALL_MS).toBe(600_000);
    expect(MAX_TURNS).toBe(30);
    expect(MAX_BUDGET_USD).toBe(20);
    expect(DEFAULT_WEIGHTS).toEqual({ allpassWeight: 0.5, costLambda: 0.005, minDelta: 0.01 });
  });
});

describe("scoreLive", () => {
  test("the spec's formula on the spec's constants", () => {
    const trials = [
      { fixtureId: "f1", trial: 1, criteria: [{ id: "c1", pass: true }, { id: "c2", pass: true }], tokens: 500_000, cost: 1, completed: true },
      { fixtureId: "f1", trial: 2, criteria: [{ id: "c1", pass: true }, { id: "c2", pass: false }], tokens: 500_000, cost: 1, completed: true },
    ];
    const s = scoreLive(trials, DEFAULT_WEIGHTS);
    expect(s.pooledCriterionRate).toBe(0.75); // 3 of 4 criteria
    expect(s.allPassRate).toBe(0.5); // 1 of 2 trials all-pass
    expect(s.score).toBeCloseTo(0.75 + 0.5 * 0.5 - 0.005 * 1_000_000 / 1_000_000, 10);
    expect(s.tokens).toBe(1_000_000);
  });

  test("no trials → 0, never NaN", () => expect(scoreLive([], DEFAULT_WEIGHTS).score).toBe(0));

  test("an incomplete trial with no criteria is excluded from the rates and charged for its cost", () => {
    const s = scoreLive(
      [{ fixtureId: "f", trial: 1, criteria: [], tokens: 200_000, cost: 2, completed: false }],
      DEFAULT_WEIGHTS,
    );
    expect(s.pooledCriterionRate).toBe(0);
    expect(s.allPassRate).toBe(0);
    expect(s.score).toBeCloseTo(-0.005 * 0.2, 10);
  });

  test("a completed trial with no criteria counts in no rate — not even the all-pass denominator", () => {
    const s = scoreLive(
      [
        { fixtureId: "f", trial: 1, criteria: [{ id: "c1", pass: true }], tokens: 100_000, cost: 0, completed: true },
        { fixtureId: "f", trial: 2, criteria: [], tokens: 100_000, cost: 0, completed: true },
      ],
      DEFAULT_WEIGHTS,
    );
    expect(s.pooledCriterionRate).toBe(1);
    expect(s.allPassRate).toBe(1);
  });
});

describe("loopPaths", () => {
  test("every path under <agentDir>/analytics/meta-harness", () => {
    const p = loopPaths("/tmp/agent");
    expect(p.root.endsWith(join("analytics", "meta-harness"))).toBe(true);
    expect(p.stateFile.endsWith(join("analytics", "meta-harness", "loop_state.json"))).toBe(true);
    expect(p.frontierFile.endsWith(join("analytics", "meta-harness", "frontier.json"))).toBe(true);
    expect(p.historyFile.endsWith(join("analytics", "meta-harness", "history.jsonl"))).toBe(true);
    expect(p.provenanceFile.endsWith(join("analytics", "meta-harness", "provenance.jsonl"))).toBe(true);
    expect(p.iterationsDir.endsWith(join("analytics", "meta-harness", "iterations"))).toBe(true);
    expect(p.fixturesDir.endsWith(join("analytics", "meta-harness", "fixtures"))).toBe(true);
    expect(p.frontierDir.endsWith(join("analytics", "meta-harness", "frontier"))).toBe(true);
  });
});

describe("modelRefHash", () => {
  test("a 64-hex digest, stable for identical content", () => {
    const a = agentDirWith({ defaultModel: "m1", agentModel: "m1" });
    const b = agentDirWith({ defaultModel: "m1", agentModel: "m1" });
    expect(modelRefHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(modelRefHash(a)).toBe(modelRefHash(b));
  });

  test("changes when the settings defaultModel key changes", () => {
    const a = agentDirWith({ defaultModel: "m1" });
    const b = agentDirWith({ defaultModel: "m2" });
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });

  test("changes when the settings defaultProvider key changes", () => {
    const a = agentDirWith({ defaultProvider: "p1" });
    const b = agentDirWith({ defaultProvider: "p2" });
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });

  test("changes when the settings defaultThinkingLevel key changes", () => {
    const a = agentDirWith({ defaultThinkingLevel: "high" });
    const b = agentDirWith({ defaultThinkingLevel: "low" });
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });

  test("changes when the settings modelFallback key changes", () => {
    const a = agentDirWith({ modelFallback: "fb1" });
    const b = agentDirWith({ modelFallback: "fb2" });
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });

  test("changes when an agent's frontmatter model changes", () => {
    const a = agentDirWith({ defaultModel: "m1", agentModel: "m1" });
    const b = agentDirWith({ defaultModel: "m1", agentModel: "m2" });
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });

  test("changes when an agent's fallback_models list changes", () => {
    const a = agentDirWith({ defaultModel: "m1", agentModel: "m1", agentFallbacks: ["fb1"] });
    const b = agentDirWith({ defaultModel: "m1", agentModel: "m1", agentFallbacks: ["fb2"] });
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });

  test("a BOM'd settings.json is read like any other", () => {
    const plain = agentDirWith({ defaultModel: "m1" });
    const bommed = agentDirWith({ defaultModel: "m1" });
    const other = agentDirWith({ defaultModel: "m2" });
    const file = join(bommed, "settings.json");
    writeFileSync(file, "\uFEFF" + readFileSync(file, "utf-8"));
    expect(modelRefHash(bommed)).toBe(modelRefHash(plain));
    expect(modelRefHash(bommed)).not.toBe(modelRefHash(other));
  });

  test("a missing or malformed settings.json contributes empty values, never throws", () => {
    const missing = mkdtempSync(join(tmpdir(), "harness-loop-test-"));
    made.push(missing);
    const malformed = mkdtempSync(join(tmpdir(), "harness-loop-test-"));
    made.push(malformed);
    writeFileSync(join(malformed, "settings.json"), "{not json");
    expect(modelRefHash(missing)).toMatch(/^[0-9a-f]{64}$/);
    expect(modelRefHash(missing)).toBe(modelRefHash(malformed));
  });

  test("a stray non-agent file in agents/ (no frontmatter name) contributes nothing", () => {
    const a = agentDirWith({ defaultModel: "m1" });
    const b = agentDirWith({ defaultModel: "m1" });
    writeFileSync(join(b, "agents", "README.md"), "---\nmodel: zzz\n---\nbody\n");
    expect(modelRefHash(a)).toBe(modelRefHash(b));
  });
});

describe("frozen-path audit and promotion decision", () => {
  test("isFrozenPath: the spec's frozen list is honoured verbatim", () => {
    for (const p of ["agent/extensions/lib/harness-loop.ts", "agent/extensions/lib/harness-loop-fixtures.ts",
                     "agent/extensions/harness-loop.ts", "agent/extensions/lib/analytics-gate.ts",
                     "scripts/harness-loop.ts", "agent/analytics/meta-harness/fixtures/manifest.json"])
      expect(isFrozenPath(p)).toBe(true);
    for (const p of ["agent/extensions/lib/analytics.ts", "agent/skills/finance/fundamental-analysis/SKILL.md", "agent/agents/worker.md"])
      expect(isFrozenPath(p)).toBe(false);
  });

  test("auditCandidate: a frozen-path edit is a violation naming the path", () => {
    const a = auditCandidate({ changed: ["agent/extensions/lib/analytics-gate.ts"], touched: [], heldOutRefs: [] });
    expect(a.clean).toBe(false);
    expect(a.violations[0]).toContain("agent/extensions/lib/analytics-gate.ts");
  });

  test("auditCandidate: a held-out fixture id or path in the proposer session log is a leakage violation", () => {
    const a = auditCandidate({ changed: [], touched: ["proposer_sessions/worker.jsonl#…  read fixtures/held-out/guard-7.json"], heldOutRefs: ["guard-7", "fixtures/held-out/guard-7.json"] });
    expect(a.clean).toBe(false);
    expect(a.violations.join("|")).toMatch(/leakage/);
  });

  test("auditCandidate: settings.json is editable harness surface, its model key is not", () => {
    const base = '{"model":"m1","extensions":{"todo":true}}';
    expect(auditCandidate({ changed: ["agent/settings.json"], touched: [], heldOutRefs: [], modelRefBefore: base, modelRefAfter: '{"model":"m1","extensions":{"todo":false}}' }).clean).toBe(true);
    expect(auditCandidate({ changed: ["agent/settings.json"], touched: [], heldOutRefs: [], modelRefBefore: base, modelRefAfter: '{"model":"m2","extensions":{"todo":true}}' }).clean).toBe(false);
  });

  test("decidePromotion: green gate AND Δscore ≥ min_delta AND clean audit; every failure named", () => {
    const gate = { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] };
    const ok = (score: number): LiveScore => ({ pooledCriterionRate: score, allPassRate: 0, tokens: 0, cost: 0, score });
    const clean = { clean: true, violations: [] };
    expect(decidePromotion({ gate, audit: clean, candidate: ok(0.60), incumbent: ok(0.50), weights: DEFAULT_WEIGHTS }).promote).toBe(true);
    const tied = decidePromotion({ gate, audit: clean, candidate: ok(0.505), incumbent: ok(0.50), weights: DEFAULT_WEIGHTS });
    expect(tied.promote).toBe(false);
    expect(tied.reasons.join("|")).toContain("min_delta");
    expect(decidePromotion({ gate: { ...gate, accepted: false }, audit: clean, candidate: ok(0.9), incumbent: ok(0), weights: DEFAULT_WEIGHTS }).reasons.join("|")).toContain("gate");
    expect(decidePromotion({ gate, audit: { clean: false, violations: ["frozen"] }, candidate: ok(0.9), incumbent: ok(0), weights: DEFAULT_WEIGHTS }).promote).toBe(false);
  });

  test("FROZEN_PATTERNS is the spec's list verbatim", () => {
    expect(FROZEN_PATTERNS).toStrictEqual([
      "agent/extensions/lib/harness-loop.ts",
      "agent/extensions/lib/harness-loop-fixtures.ts",
      "agent/extensions/lib/harness-loop-replay.ts",
      "agent/extensions/lib/harness-loop*.ts",
      "agent/extensions/harness-loop.ts",
      "agent/extensions/lib/analytics-gate.ts",
      "agent/extensions/lib/analytics-fixtures.ts",
      "scripts/harness-loop*",
      "agent/analytics/meta-harness/**",
    ]);
  });

  test("auditCandidate: a real frontmatter model change on agent/agents/worker.md is rejected", () => {
    const before = "---\nname: worker\nmodel: m1\nfallback_models: a, b\n---\nbody";
    const after = "---\nname: worker\nmodel: m2\nfallback_models: a, b\n---\nbody";
    const a = auditCandidate({ changed: ["agent/agents/worker.md"], touched: [], heldOutRefs: [], modelRefBefore: before, modelRefAfter: after });
    expect(a.clean).toBe(false);
    expect(a.violations.join("|")).toContain("model-ref: agent/agents/worker.md");
  });

  test("auditCandidate: underscore and uppercase agent filenames are model-ref surface", () => {
    const before = "---\nname: probe\nmodel: m1\n---\nbody";
    const after = "---\nname: probe\nmodel: m2\n---\nbody";
    for (const p of ["agent/agents/probe_v2.md", "agent/agents/ProbeX.md"]) {
      const a = auditCandidate({ changed: [p], touched: [], heldOutRefs: [], modelRefBefore: before, modelRefAfter: after });
      expect(a.clean).toBe(false);
      expect(a.violations.join("|")).toContain(`model-ref: ${p}`);
    }
  });

  test("auditCandidate: absolute, drive-lettered, and outside-harness changed paths are rejected", () => {
    const abs = auditCandidate({ changed: ["/agent/agents/worker.md"], touched: [], heldOutRefs: [] });
    expect(abs.clean).toBe(false);
    expect(abs.violations.join("|")).toContain("path-unrecognized");
    const win = auditCandidate({ changed: ["C:\\agent\\agents\\worker.md"], touched: [], heldOutRefs: [] });
    expect(win.clean).toBe(false);
    expect(win.violations.join("|")).toContain("path-unrecognized");
    const outside = auditCandidate({ changed: ["skills/x.md"], touched: [], heldOutRefs: [] });
    expect(outside.clean).toBe(false);
    expect(outside.violations.join("|")).toContain("outside-harness");
  });

  test("auditCandidate: every changed model-ref surface is checked, not just the first", () => {
    const surfaces = [
      { path: "agent/agents/a.md", before: "---\nname: a\nmodel: m1\n---\nbody", after: "---\nname: a\nmodel: m2\n---\nbody" },
      { path: "agent/agents/b.md", before: "---\nname: b\nmodel: m3\n---\nbody", after: "---\nname: b\nmodel: m4\n---\nbody" },
    ];
    const a = auditCandidate({ changed: ["agent/agents/a.md", "agent/agents/b.md"], touched: [], heldOutRefs: [], modelRefSurfaces: surfaces });
    expect(a.clean).toBe(false);
    expect(a.violations.join("|")).toContain("model-ref: agent/agents/a.md");
    expect(a.violations.join("|")).toContain("model-ref: agent/agents/b.md");
  });

  test("auditCandidate: a new surface file with a model ref is a violation, without one it is clean", () => {
    const withModel = auditCandidate({ changed: ["agent/agents/new.md"], touched: [], heldOutRefs: [], modelRefSurfaces: [{ path: "agent/agents/new.md", before: null, after: "---\nname: new\ndescription: d\nmodel: m1\n---\nbody" }] });
    expect(withModel.clean).toBe(false);
    expect(withModel.violations.join("|")).toContain("model-ref: agent/agents/new.md");
    const without = auditCandidate({ changed: ["agent/agents/new.md"], touched: [], heldOutRefs: [], modelRefSurfaces: [{ path: "agent/agents/new.md", before: null, after: "---\nname: new\ndescription: d\n---\nbody" }] });
    expect(without.clean).toBe(true);
  });

  test("auditCandidate: a deleted surface file is a violation only when the frontier text carried a model ref", () => {
    const withModel = auditCandidate({ changed: ["agent/agents/x.md"], touched: [], heldOutRefs: [], modelRefSurfaces: [{ path: "agent/agents/x.md", before: "---\nname: x\ndescription: d\nmodel: m1\n---\nbody", after: "", deleted: true }] });
    expect(withModel.clean).toBe(false);
    expect(withModel.violations.join("|")).toContain("model-ref: agent/agents/x.md");
    const without = auditCandidate({ changed: ["agent/agents/x.md"], touched: [], heldOutRefs: [], modelRefSurfaces: [{ path: "agent/agents/x.md", before: "---\nname: x\ndescription: d\n---\nbody", after: "", deleted: true }] });
    expect(without.clean).toBe(true);
  });

  test("auditCandidate: a new settings file with a defaultModel value is a violation; an all-empty one is clean", () => {
    const withModel = auditCandidate({ changed: ["agent/settings.json"], touched: [], heldOutRefs: [], modelRefSurfaces: [{ path: "agent/settings.json", before: null, after: '{"defaultModel":"auto"}' }] });
    expect(withModel.clean).toBe(false);
    expect(withModel.violations.join("|")).toContain("model-ref: agent/settings.json");
    const empty = auditCandidate({ changed: ["agent/settings.json"], touched: [], heldOutRefs: [], modelRefSurfaces: [{ path: "agent/settings.json", before: null, after: "{}" }] });
    expect(empty.clean).toBe(true);
    const allEmpty = auditCandidate({ changed: ["agent/settings.json"], touched: [], heldOutRefs: [], modelRefSurfaces: [{ path: "agent/settings.json", before: null, after: '{"defaultProvider":"","defaultModel":"","defaultThinkingLevel":"","modelFallback":null}' }] });
    expect(allEmpty.clean).toBe(true);
  });

  test("auditCandidate: an unreadable model-ref surface file is a recorded violation", () => {
    const a = auditCandidate({ changed: ["agent/agents/x.md"], touched: [], heldOutRefs: [], modelRefUnreadable: ["agent/agents/x.md"] });
    expect(a.clean).toBe(false);
    expect(a.violations.join("|")).toContain("model-ref-unreadable: agent/agents/x.md");
  });

  test("isFrozenPath and auditCandidate: leading ./ and backslashes normalize before matching", () => {
    expect(isFrozenPath("./agent/extensions/lib/analytics-gate.ts")).toBe(true);
    expect(isFrozenPath("agent\\extensions\\lib\\analytics-gate.ts")).toBe(true);
    const a = auditCandidate({ changed: ["./agent/extensions/lib/analytics-gate.ts"], touched: [], heldOutRefs: [] });
    expect(a.clean).toBe(false);
    expect(a.violations.join("|")).toContain("frozen: agent/extensions/lib/analytics-gate.ts");
  });
});

describe("modelRefChanged: real settings keys and frontmatter", () => {
  const mdBefore = "---\nname: worker\nmodel: m1\nfallback_models: a, b\n---\nbody";
  const mdFallbackAfter = "---\nname: worker\nmodel: m1\nfallback_models: c, d\n---\nbody";

  test("a real multi-line frontmatter model change is seen", () => {
    expect(modelRefChanged("---\nname: worker\nmodel: m1\nfallback_models: a, b\n---\nbody", "---\nname: worker\nmodel: m2\nfallback_models: a, b\n---\nbody")).toBe(true);
  });

  test("a fallback_models-only change is seen", () => {
    expect(modelRefChanged(mdBefore, mdFallbackAfter)).toBe(true);
  });

  test("unchanged frontmatter text is not a change", () => {
    expect(modelRefChanged(mdBefore, mdBefore)).toBe(false);
  });

  test("the brief's synthetic settings case still works", () => {
    expect(modelRefChanged('{"model":"m1"}', '{"model":"m2"}')).toBe(true);
    expect(modelRefChanged('{"model":"m1"}', '{"model":"m1"}')).toBe(false);
  });

  test("real settings keys: defaultModel, defaultThinkingLevel, and a modelFallback object chain", () => {
    expect(modelRefChanged('{"defaultModel":"auto"}', '{"defaultModel":"cheap/model"}')).toBe(true);
    expect(modelRefChanged('{"defaultThinkingLevel":"high"}', '{"defaultThinkingLevel":"low"}')).toBe(true);
    expect(modelRefChanged('{"modelFallback":{"chain":["a","b"]}}', '{"modelFallback":{"chain":["b","a"]}}')).toBe(true);
    const same = '{"defaultModel":"auto","defaultThinkingLevel":"high","modelFallback":{"chain":["a"]}}';
    expect(modelRefChanged(same, same)).toBe(false);
  });

  test("block-list fallback_models and unparseable frontmatter read line-wise", () => {
    expect(modelRefChanged("---\nname: w\nmodel: m1\nfallback_models:\n  - a\n  - b\n---\nbody", "---\nname: w\nmodel: m1\nfallback_models:\n  - c\n---\nbody")).toBe(true);
    expect(modelRefChanged("model: m1\nbody", "model: m2\nbody")).toBe(true);
  });

  test("unrecognizable texts fail closed: any raw difference is a change", () => {
    expect(modelRefChanged("random", "other")).toBe(true);
    expect(modelRefChanged("random", "random")).toBe(false);
  });
});

/** A fresh scratch dir, cleaned up with the others. */
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-loop-test-"));
  made.push(dir);
  return dir;
}

/** A loop-state record for the I/O tests: iteration <n>, frozen at <n>. */
function stateOf(iteration: number): LoopState {
  return {
    iteration,
    frontierId: `f${iteration}`,
    modelRefHash: "a".repeat(64),
    weights: DEFAULT_WEIGHTS,
    startedAt: "2026-12-14T00:00:00.000Z",
    frontierScore: 0.5,
    frontierEvidence: [],
  };
}

function recordOf(iteration: number): IterationRecord {
  return {
    iteration,
    slug: iterationSlug(iteration, `mechanism ${iteration}`),
    mechanism: `mechanism ${iteration}`,
    candidateDir: `iterations/iter${String(iteration).padStart(2, "0")}-mechanism-${iteration}`,
    changed: ["agent/extensions/lib/analytics.ts"],
    gateAccepted: true,
    audit: { clean: true, violations: [] },
    liveScore: null,
    incumbentScore: 0.4,
    verdict: "rejected",
    reasons: ["min_delta"],
    cost: 0.1,
    at: "2026-12-14T00:00:00.000Z",
  };
}

const provenanceOf = (id: string): PromotionProvenance => ({
  id,
  trigger: "fixture guard-7",
  effect: "0.40 → 0.55",
  filesChanged: ["agent/extensions/lib/analytics.ts"],
  before: "0.40",
  after: "0.55",
  at: "2026-12-14T00:00:00.000Z",
});

describe("iterationSlug and iterationDir", () => {
  test("iterationSlug pads and slugifies", () => {
    expect(iterationSlug(3, "Add a wake-grammar guard to the kanban reminder path!")).toBe("iter03-add-a-wake-grammar-guard-to-the-kanban");
  });

  test("a mechanism with no slug characters yields the bare padded number", () => {
    expect(iterationSlug(7, "!!!")).toBe("iter07");
  });

  test("iterationDir sits under paths.iterationsDir with the slug as its name", () => {
    const paths = loopPaths(tmpDir());
    expect(iterationDir(paths, 3, "wake-grammar guard")).toBe(join(paths.iterationsDir, "iter03-wake-grammar-guard"));
  });
});

describe("isSnapshotPath and the snapshot lists", () => {
  test("the snapshot lists are the brief's verbatim", () => {
    expect(SNAPSHOT_INCLUDE).toStrictEqual(["agents", "skills", "extensions", "prompts", "settings.json", "mcp.json"]);
    expect(SNAPSHOT_EXCLUDE).toStrictEqual(["sessions", "analytics", "subagent-runs", "pi-blackhole", "cache", "crashes.json", ".env", ".session-env.json"]);
  });

  test("isSnapshotPath keeps the harness surface and drops machine state and frozen paths", () => {
    for (const p of ["agents/worker.md", "skills/finance/fundamental-analysis/SKILL.md", "extensions/lib/analytics.ts", "settings.json"]) expect(isSnapshotPath(p)).toBe(true);
    for (const p of ["sessions/proj-a/s.jsonl", "analytics/meta-harness/loop_state.json", "subagent-runs/sub-1/exit", ".env", "crashes.json",
                     "extensions/lib/harness-loop.ts", "extensions/lib/analytics-gate.ts"]) expect(isSnapshotPath(p)).toBe(false);
  });

  test("isSnapshotPath keeps node_modules dependencies; drops .git, target, and node_modules/.cache", () => {
    expect(isSnapshotPath("extensions/x/node_modules/pkg/index.js")).toBe(true);
    expect(isSnapshotPath("extensions/x/target/debug/x")).toBe(false);
    expect(isSnapshotPath("extensions/x/.git/HEAD")).toBe(false);
    expect(isSnapshotPath("extensions/x/node_modules/.cache/junk")).toBe(false);
    expect(isSnapshotPath("extensions/lib/analytics.ts")).toBe(true);
  });

  test("isSnapshotPath drops secrets the include list never names", () => {
    expect(isSnapshotPath("mcp-auth.json")).toBe(false);
    expect(isSnapshotPath("agents/auth.json")).toBe(false);
    expect(isSnapshotPath("agents/models-store.json")).toBe(false);
  });

  test("isChangeSetPath keeps the frozen paths isSnapshotPath drops; both drop state, secrets, and artifacts", () => {
    expect(isChangeSetPath("extensions/lib/analytics-gate.ts")).toBe(true);
    expect(isSnapshotPath("extensions/lib/analytics-gate.ts")).toBe(false);
    for (const p of ["sessions/proj-a/s.jsonl", "analytics/meta-harness/loop_state.json", "agents/auth.json", "extensions/x/target/debug/x", ".env"]) expect(isChangeSetPath(p)).toBe(false);
  });
});

describe("snapshotTree, diffTrees, applyToLiveTree", () => {
  test("snapshotTree copies the surface AND the frozen files; diffTrees sees a one-file edit", () => {
    const src = tmpDir();
    const dest = tmpDir();
    mkdirSync(join(src, "agents"), { recursive: true });
    mkdirSync(join(src, "skills", "x"), { recursive: true });
    mkdirSync(join(src, "extensions", "lib"), { recursive: true });
    mkdirSync(join(src, "analytics", "meta-harness"), { recursive: true });
    writeFileSync(join(src, "agents", "worker.md"), "---\nname: worker\ndescription: d\n---\n");
    writeFileSync(join(src, "skills", "x", "SKILL.md"), "# x\n");
    writeFileSync(join(src, "extensions", "lib", "analytics.ts"), "export const a = 1;\n");
    writeFileSync(join(src, "extensions", "lib", "harness-loop.ts"), "// frozen\n");
    writeFileSync(join(src, "settings.json"), "{}");
    writeFileSync(join(src, "analytics", "meta-harness", "loop_state.json"), "{}");
    writeFileSync(join(src, ".env"), "K=V\n");
    const copied = snapshotTree(src, dest);
    expect(copied).toEqual(["agents/worker.md", "extensions/lib/analytics.ts", "extensions/lib/harness-loop.ts", "settings.json", "skills/x/SKILL.md"]);
    expect(readFileSync(join(dest, "agents", "worker.md"), "utf-8")).toBe("---\nname: worker\ndescription: d\n---\n");
    expect(existsSync(join(dest, "extensions", "lib", "harness-loop.ts"))).toBe(true); // frozen rides along: a candidate tree is runnable
    expect(existsSync(join(dest, "analytics"))).toBe(false);
    expect(existsSync(join(dest, ".env"))).toBe(false);
    // edit one surface file in src: diffTrees names every difference, agent/-prefixed POSIX
    writeFileSync(join(src, "skills", "x", "SKILL.md"), "# x v2\n");
    // plus the state files the snapshot left behind — the frozen copy is identical, no diff
    expect(diffTrees(src, dest)).toEqual([
      "agent/.env",
      "agent/analytics/meta-harness/loop_state.json",
      "agent/skills/x/SKILL.md",
    ]);
    expect(diffTrees(dest, dest)).toEqual([]);
  });

  test("diffTrees names adds, removals, and content changes, sorted", () => {
    const a = tmpDir();
    const b = tmpDir();
    writeFileSync(join(a, "keep.txt"), "k");
    writeFileSync(join(a, "gone.txt"), "g");
    writeFileSync(join(b, "keep.txt"), "k2");
    writeFileSync(join(b, "new.txt"), "n");
    expect(diffTrees(a, b)).toEqual(["agent/gone.txt", "agent/keep.txt", "agent/new.txt"]);
  });

  test("applyToLiveTree installs the named files and removes from live what the snapshot lacks", () => {
    const snap = tmpDir();
    const live = tmpDir();
    mkdirSync(join(snap, "skills", "x"), { recursive: true });
    mkdirSync(join(live, "agents"), { recursive: true });
    writeFileSync(join(snap, "skills", "x", "SKILL.md"), "v2\n");
    writeFileSync(join(live, "agents", "worker.md"), "keep\n");
    writeFileSync(join(live, "agents", "other.md"), "doomed\n");
    const wrote = applyToLiveTree(snap, live, ["agent/skills/x/SKILL.md", "agent/agents/other.md", "skills/x/SKILL.md"]);
    expect(wrote).toEqual(["agent/skills/x/SKILL.md", "agent/agents/other.md", "skills/x/SKILL.md"]);
    expect(readFileSync(join(live, "skills", "x", "SKILL.md"), "utf-8")).toBe("v2\n");
    expect(readFileSync(join(live, "agents", "worker.md"), "utf-8")).toBe("keep\n");
    expect(existsSync(join(live, "agents", "other.md"))).toBe(false);
  });

  test("snapshotTree copies nested node_modules packages, skips .git and target, and skips node_modules/.cache", () => {
    const src = tmpDir();
    const dest = tmpDir();
    mkdirSync(join(src, "extensions", "x", "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(src, "extensions", "x", "node_modules", ".cache"), { recursive: true });
    mkdirSync(join(src, "extensions", "x", "target", "debug"), { recursive: true });
    mkdirSync(join(src, "extensions", "x", ".git"), { recursive: true });
    mkdirSync(join(src, "skills", "x"), { recursive: true });
    writeFileSync(join(src, "extensions", "x", "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(src, "extensions", "x", "node_modules", ".cache", "junk"), "junk\n");
    writeFileSync(join(src, "extensions", "x", "target", "debug", "x"), "bin\n");
    writeFileSync(join(src, "extensions", "x", ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(src, "skills", "x", "SKILL.md"), "# x\n");
    const copied = snapshotTree(src, dest);
    expect(copied).toEqual(["extensions/x/node_modules/pkg/index.js", "skills/x/SKILL.md"]);
    expect(readFileSync(join(dest, "extensions", "x", "node_modules", "pkg", "index.js"), "utf-8")).toBe("module.exports = 1;\n");
    expect(existsSync(join(dest, "extensions", "x", "node_modules", ".cache"))).toBe(false);
    expect(existsSync(join(dest, "extensions", "x", "target"))).toBe(false);
    expect(existsSync(join(dest, "extensions", "x", ".git"))).toBe(false);
  });

  test("applyToLiveTree refuses a path that escapes the live dir", () => {
    const snap = tmpDir();
    const live = tmpDir();
    mkdirSync(join(snap, "skills"), { recursive: true });
    writeFileSync(join(snap, "skills", "x.md"), "x\n");
    expect(() => applyToLiveTree(snap, live, ["skills/x.md", "agent/../../x.md"])).toThrow('applyToLiveTree: not repo-relative: "agent/../../x.md"');
    expect(existsSync(join(live, "..", "..", "x.md"))).toBe(false);
    expect(existsSync(join(live, "skills", "x.md"))).toBe(true);
  });

  test("diffTrees throws on an unreadable subtree; copies skip it", () => {
    const a = tmpDir();
    const b = tmpDir();
    writeFileSync(join(b, "keep.txt"), "k");
    expect(() => diffTrees(join(a, "missing"), b)).toThrow(/ENOENT/);
    expect(snapshotTree(join(a, "missing"), b)).toEqual([]);
  });
});

describe("loop state, history, and provenance I/O", () => {
  test("writeState → readState round-trips; a corrupt state file reads as null", () => {
    const paths = loopPaths(tmpDir());
    writeState(paths, stateOf(2));
    expect(readState(paths)).toEqual(stateOf(2));
    writeFileSync(paths.stateFile, "not json");
    expect(readState(paths)).toBeNull();
    expect(readState(loopPaths(tmpDir()))).toBeNull();
  });

  test("appendHistory skips a malformed line and keeps order", () => {
    const paths = loopPaths(tmpDir());
    appendHistory(paths, recordOf(1));
    appendHistory(paths, recordOf(2));
    appendFileSync(paths.historyFile, "not json\n");
    const history = readHistory(paths);
    expect(history.length).toBe(2);
    expect(history[0].iteration).toBe(1);
    expect(history[1].iteration).toBe(2);
    expect(readHistory(loopPaths(tmpDir()))).toEqual([]);
  });

  test("appendProvenance → readProvenance round-trips", () => {
    const paths = loopPaths(tmpDir());
    appendProvenance(paths, [provenanceOf("p1"), provenanceOf("p2")]);
    expect(readProvenance(paths)).toEqual([provenanceOf("p1"), provenanceOf("p2")]);
    expect(readProvenance(loopPaths(tmpDir()))).toEqual([]);
  });
});

describe("archiveForRestart and rollbackProvenance", () => {
  test("archiveForRestart moves history and state, keeps fixtures, and a fresh readState is null", () => {
    const paths = loopPaths(tmpDir());
    writeState(paths, stateOf(4));
    appendHistory(paths, recordOf(4));
    appendProvenance(paths, [provenanceOf("f4")]);
    writeFileSync(paths.frontierFile, JSON.stringify({ id: "f4", iteration: 4, candidateDir: "x", score: 0.5, createdAt: "t" }));
    mkdirSync(join(paths.iterationsDir, "iter04-x"), { recursive: true });
    writeFileSync(join(paths.iterationsDir, "iter04-x", "results.json"), "{}");
    mkdirSync(join(paths.frontierDir, "f4"), { recursive: true });
    writeFileSync(join(paths.frontierDir, "f4", "marker.txt"), "m");
    mkdirSync(paths.fixturesDir, { recursive: true });
    writeFileSync(join(paths.fixturesDir, "manifest.json"), "{}");
    const archive = archiveForRestart(paths, new Date("2026-12-15T10:20:30.678Z"));
    expect(archive).toBe(join(paths.root, "archive", "2026-12-15T10-20-30.678Z"));
    expect(readState(paths)).toBeNull();
    expect(existsSync(paths.historyFile)).toBe(false);
    expect(readFileSync(join(archive, "history.jsonl"), "utf-8")).toContain("\"iteration\":4");
    expect(existsSync(join(archive, "iterations", "iter04-x", "results.json"))).toBe(true);
    expect(existsSync(join(archive, "frontier", "f4", "marker.txt"))).toBe(true);
    expect(existsSync(join(archive, "frontier.json"))).toBe(true);
    expect(existsSync(join(paths.fixturesDir, "manifest.json"))).toBe(true);
  });

  test("rollbackProvenance restores that provenance id's snapshot and reports the files", () => {
    const paths = loopPaths(tmpDir());
    const snapshot = join(paths.frontierDir, "f7");
    mkdirSync(join(snapshot, "skills", "x"), { recursive: true });
    writeFileSync(join(snapshot, "skills", "x", "SKILL.md"), "v7\n");
    appendProvenance(paths, [provenanceOf("f7")]);
    const live = tmpDir();
    mkdirSync(join(live, "skills", "x"), { recursive: true });
    writeFileSync(join(live, "skills", "x", "SKILL.md"), "v9\n");
    const result = rollbackProvenance(paths, "f7", live);
    expect(result.frontierId).toBe("f7");
    expect(result.restored).toEqual(["agent/skills/x/SKILL.md"]);
    expect(readFileSync(join(live, "skills", "x", "SKILL.md"), "utf-8")).toBe("v7\n");
  });

  test("rollbackProvenance restores only isSnapshotPath-filtered files — a frozen file in the snapshot is not restored", () => {
    const paths = loopPaths(tmpDir());
    const snapshot = join(paths.frontierDir, "f8");
    mkdirSync(join(snapshot, "skills", "x"), { recursive: true });
    mkdirSync(join(snapshot, "extensions", "lib"), { recursive: true });
    writeFileSync(join(snapshot, "skills", "x", "SKILL.md"), "v8\n");
    writeFileSync(join(snapshot, "extensions", "lib", "harness-loop.ts"), "// frozen\n");
    appendProvenance(paths, [provenanceOf("f8")]);
    const live = tmpDir();
    const result = rollbackProvenance(paths, "f8", live);
    expect(result.restored).toEqual(["agent/skills/x/SKILL.md"]);
    expect(existsSync(join(live, "extensions", "lib", "harness-loop.ts"))).toBe(false);
  });

  test("rollbackProvenance throws on an id in no provenance record and no snapshot", () => {
    const paths = loopPaths(tmpDir());
    expect(() => rollbackProvenance(paths, "nope")).toThrow('rollback: unknown id "nope"');
  });

  test("archiveForRestart moves all six pieces into the archive; fixtures stay", () => {
    const paths = loopPaths(tmpDir());
    writeState(paths, stateOf(1));
    appendHistory(paths, recordOf(1));
    appendProvenance(paths, [provenanceOf("f1")]);
    writeFileSync(paths.frontierFile, "{}");
    mkdirSync(paths.iterationsDir, { recursive: true });
    mkdirSync(paths.frontierDir, { recursive: true });
    mkdirSync(paths.fixturesDir, { recursive: true });
    writeFileSync(join(paths.fixturesDir, "manifest.json"), "{}");
    const archive = archiveForRestart(paths, new Date("2026-12-15T00:00:00.000Z"));
    for (const name of ["iterations", "frontier", "loop_state.json", "frontier.json", "history.jsonl", "provenance.jsonl"]) {
      expect(existsSync(join(archive, name))).toBe(true);
    }
    expect(existsSync(join(archive, "fixtures"))).toBe(false);
    expect(readFileSync(join(paths.fixturesDir, "manifest.json"), "utf-8")).toBe("{}");
    expect(readState(paths)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Task 7: the loop driver — runLoop over the injectable proposer and evaluator
// seams, and the prompt and the summary renderers
// ---------------------------------------------------------------------------

/** The accepted candidate's mechanism: slugs to `iter01-add-a-wake-guard`. */
const MECHANISM = "add a wake guard";

/** The accepted candidate's edit: one file under the candidate tree. */
const EDITED = "agent/extensions/lib/analytics.ts";

const GREEN_GATE = { accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] };

/** The incumbent's evidence: score 0 — one failed criterion, no tokens. */
const incumbentTrials: readonly TrialResult[] = [{ fixtureId: "base", trial: 1, criteria: [{ id: "c", pass: false }], tokens: 0, cost: 0, completed: true }];

/** The candidate's trials at exactly `score` under DEFAULT_WEIGHTS: one all-pass trial, tokens = (1.5 − score) · 2·10⁸. */
const candidateTrials = (score: number): readonly TrialResult[] => [{ fixtureId: "cand", trial: 1, criteria: [{ id: "c", pass: true }], tokens: (1.5 - score) * 2e8, cost: 0, completed: true }];

/** The fake evaluator: the candidate's trials at `score` for the candidate dir, the incumbent's evidence for the seed baseline call (candidateDir = the live dir); the baseline call is free, `cost` for every iteration call. */
const evaluatorAt = (liveDir: string, score: number, weights: Weights = DEFAULT_WEIGHTS, cost = 0): Evaluator => (req) => {
  const base = req.candidateDir === liveDir;
  const trials = base ? incumbentTrials : candidateTrials(score);
  return { gate: GREEN_GATE, live: scoreLive(trials, weights), trials, cost: base ? 0 : cost };
};

/** The accepted proposer: edits one file in the candidate tree, writes its session log, names its mechanism. */
const acceptedProposer: Proposer = async (req) => {
  mkdirSync(join(req.candidateDir, "proposer_sessions"), { recursive: true });
  writeFileSync(join(req.candidateDir, "proposer_sessions", "session.jsonl"), `{"iteration":${req.iteration}}\n`);
  writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "patched\n");
  return { mechanism: MECHANISM, changed: [EDITED], touched: [], cost: 0 };
};

/** The frozen-path violator: names a frozen edit, writes nothing. */
const proposerEditing = (path: string): Proposer => async () => ({ mechanism: `edit ${path}`, changed: [path], touched: [], cost: 0 });

/** The leakage violator: its session log mentions a held-out fixture ref. */
const touchedProposer = (refs: readonly string[]): Proposer => async (req) => {
  mkdirSync(join(req.candidateDir, "proposer_sessions"), { recursive: true });
  writeFileSync(join(req.candidateDir, "proposer_sessions", "session.jsonl"), `read ${refs[0] ?? ""}\n`);
  return { mechanism: "leaky probe", changed: [], touched: [...refs], cost: 0 };
};

/** One held-out replay fixture, and the manifest that mints its refs. */
const heldOutFixture = { id: "held-out-7", split: "held-out" as const, trigger: "t", seed: { request: "r", project: "p", userTurns: [] }, baseline: { score: 0, criteria: [] as readonly string[], cost: 0 }, rubric: [] as readonly string[] };
const heldOutManifest = { builtAt: "t", sourceSessions: [] as readonly string[], fixtures: [{ id: "held-out-7", split: "held-out" as const, trigger: "t", baselineScore: 0 }] };

/** The harness's opts: the two seams plus the loop's knobs. */
interface HarnessOpts {
  readonly proposer: Proposer;
  readonly evaluator: (liveDir: string) => Evaluator;
  readonly iterations?: number;
  readonly apply?: boolean;
  readonly restart?: boolean;
  readonly maxBudgetUsd?: number;
  readonly weights?: Weights;
  readonly corpus?: CorpusSeam;

  readonly findings?: readonly Opportunity[];
}

/** The harness's result: the summary, the paths, the log lines, every evaluator call's candidateDir, the final state. */
interface HarnessResult {
  readonly summary: LoopSummary;
  readonly paths: ReturnType<typeof loopPaths>;
  readonly agentDir: string;
  readonly log: string[];
  readonly calls: string[];
  readonly state: LoopState | null;
}

/** A scratch agent dir for the driver's tests: its own settings.json model keys, one agents/worker.md, one surface file the candidate edits, one held-out fixture corpus file. */
function freshLoopDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-loop-run-"));
  made.push(dir);
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(join(dir, "agents", "worker.md"), "---\nname: worker\ndescription: w\n---\nbody\n");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "p1", defaultModel: "m1" }));
  mkdirSync(join(dir, "extensions", "lib"), { recursive: true });
  writeFileSync(join(dir, "extensions", "lib", "analytics.ts"), "original\n");
  mkdirSync(join(dir, "fixtures", "held-out"), { recursive: true });
  writeFileSync(join(dir, "fixtures", "held-out", "held-out-7.json"), "{}\n");
  return dir;
}

/** One run of the loop over one dir: the evaluator wrapper records every call's candidateDir; the seed baseline is one of them. */
async function runHarness(dir: string, opts: HarnessOpts): Promise<HarnessResult> {
  const paths = loopPaths(dir);
  const log: string[] = [];
  const calls: string[] = [];
  const evaluator: Evaluator = (req) => {
    calls.push(req.candidateDir);
    return opts.evaluator(dir)(req);
  };
  const summary = await runLoop({
    agentDirPath: dir,
    proposer: opts.proposer,
    evaluator,
    log: (line) => {
      log.push(line);
    },
    iterations: opts.iterations,
    apply: opts.apply,
    restart: opts.restart,
    maxBudgetUsd: opts.maxBudgetUsd,
    weights: opts.weights,
    corpus: opts.corpus,

    findings: opts.findings,
  });
  return { summary, paths, agentDir: dir, log, calls, state: readState(paths) };
}

/** A fresh scratch dir plus one run over it. */
async function harness(opts: HarnessOpts): Promise<HarnessResult> {
  return runHarness(freshLoopDir(), opts);
}

/** One more run over an existing dir — the resume case. */
async function harnessWith(dir: string, opts: HarnessOpts): Promise<HarnessResult> {
  return runHarness(dir, opts);
}

/** The live tree's surface file the accepted candidate edits: "original" until `apply:true` installs the diff. */
const liveFileOf = (dir: string): string => readFileSync(join(dir, "extensions", "lib", "analytics.ts"), "utf-8").trim();

describe("runLoop over the injectable seams", () => {
  test("an accepted candidate promotes: history, provenance, frontier and state all move", async () => {
    const r = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(r.summary.iterations[0]).toMatchObject({ iteration: 1, verdict: "promoted", gateAccepted: true });
    expect(readHistory(r.paths)).toHaveLength(1);
    const provenance = readProvenance(r.paths);
    expect(provenance).toHaveLength(1);
    expect(provenance[0]).toEqual({ id: expect.any(String), trigger: expect.any(String), effect: expect.any(String), filesChanged: [EDITED], before: expect.any(String), after: expect.any(String), at: expect.any(String) });
    expect(existsSync(join(r.paths.frontierDir, r.state!.frontierId))).toBe(true);
    expect(existsSync(join(r.paths.iterationsDir, "iter01-add-a-wake-guard", "proposer_sessions"))).toBe(true);
  });

  test("without --apply the live tree is untouched; with apply:true the accepted diff is installed (spec: --apply is opt-in)", async () => {
    const plain = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(liveFileOf(plain.agentDir)).toBe("original");
    const applied = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8), apply: true });
    expect(liveFileOf(applied.agentDir)).toBe("patched");
  });

  test("a rejection records a reason, leaves the frontier and the live tree alone", async () => {
    const r = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0) });
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("min_delta");
    expect(liveFileOf(r.agentDir)).toBe("original");
    expect(r.state!.frontierId).toBe("base");
  });

  test("a frozen-path edit is rejected before the evaluator runs (Review Focus #1)", async () => {
    const r = await harness({ proposer: proposerEditing("agent/extensions/lib/analytics-gate.ts"), evaluator: (live) => evaluatorAt(live, 0.99) });
    expect(r.calls.filter((c) => c !== r.agentDir)).toHaveLength(0);
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("frozen");
  });

  test("an undeclared frozen edit is rejected before the evaluator runs — frozen paths stay in the real diff", async () => {
    const sneakyFrozen: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics-gate.ts"), "frozen\n");
      return { mechanism: "sneaky frozen edit", changed: [], touched: [], cost: 0 };
    };
    const r = await harness({ proposer: sneakyFrozen, evaluator: (live) => evaluatorAt(live, 0.99) });
    expect(r.calls.filter((c) => c !== r.agentDir)).toHaveLength(0);
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("frozen");
    expect(r.summary.iterations[0]!.changed).toEqual(["agent/extensions/lib/analytics-gate.ts"]);
    expect(liveFileOf(r.agentDir)).toBe("original");
  });

  test("a proposer that touched the held-out split is rejected before the evaluator runs (Review Focus #2)", async () => {
    const refs = heldOutRefs(heldOutManifest, loopPaths(tmpDir()));
    const r = await harness({
      proposer: touchedProposer(refs),
      evaluator: (live) => evaluatorAt(live, 0.8),
      corpus: { readCorpus: () => [heldOutFixture], heldOutRefs: () => refs },
    });
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("leakage");
    expect(r.calls.filter((c) => c !== r.agentDir)).toHaveLength(0);
  });

  test("the incumbent is rescored under the current weights: a weight change cannot promote a worse harness", async () => {
    const first = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    // A byte-identical rewrite is a no-change rejection — the second run must
    // really edit for the rescore path to run.
    const rebased: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "patched-2\n");
      return { mechanism: MECHANISM, changed: [EDITED], touched: [], cost: 0 };
    };
    const second = await harnessWith(first.agentDir, { proposer: rebased, evaluator: (live) => evaluatorAt(live, 0.8, { allpassWeight: 0.5, costLambda: 0.5, minDelta: 0.01 }), weights: { allpassWeight: 0.5, costLambda: 0.5, minDelta: 0.01 } });
    expect(second.summary.iterations[0]!.verdict).toBe("rejected");
    expect(second.summary.iterations[0]!.reasons.join("|")).toContain("min_delta");
  });

  test("a resumed run continues the iteration number and frontier (Review Focus #5)", async () => {
    const first = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    const second = await harnessWith(first.agentDir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.9) });
    expect(second.summary.iterations[0]!.iteration).toBe(2);
    expect(readState(first.paths)!.iteration).toBe(2);
  });

  test("--restart archives and re-numbers from 1 (Review Focus #5)", async () => {
    const first = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    const second = await harnessWith(first.agentDir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.9), restart: true });
    expect(second.summary.iterations[0]!.iteration).toBe(1);
    expect(existsSync(join(first.paths.root, "archive"))).toBe(true);
    expect(readState(first.paths)!.iteration).toBe(1);
  });

  test("a changed model ref stops the loop with stoppedBy: model-ref-changed and names --restart", async () => {
    const first = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    writeFileSync(join(first.agentDir, "settings.json"), JSON.stringify({ defaultProvider: "p1", defaultModel: "m2" }));
    const second = await harnessWith(first.agentDir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(second.summary.stoppedBy).toBe("model-ref-changed");
    expect(second.log.join("\n")).toContain("--restart");
  });

  test("budget exhaustion stops the loop after the iteration that passes it", async () => {
    // A byte-identical rewrite is a no-change rejection (no evaluator cost) —
    // the second iteration must really edit for the budget to trip.
    const rewriter: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), `patched-${req.iteration}\n`);
      return { mechanism: MECHANISM, changed: [EDITED], touched: [], cost: 0 };
    };
    const r = await harness({ proposer: rewriter, evaluator: (live) => evaluatorAt(live, 0.8, DEFAULT_WEIGHTS, 8), iterations: 2, maxBudgetUsd: 10 });
    expect(r.summary.stoppedBy).toBe("budget");
    expect(r.summary.iterations).toHaveLength(2);
    expect(r.summary.iterations[1]!.iteration).toBe(2);
  });

  test("a proposer throw is logged as a rejection and stops the loop", async () => {
    const throwing: Proposer = async () => {
      throw new Error("boom");
    };
    const r = await harness({ proposer: throwing, evaluator: (live) => evaluatorAt(live, 0.8), iterations: 2 });
    expect(r.summary.stoppedBy).toBe("error");
    expect(r.log.join("\n")).toContain("boom");
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
  });

  test("two rejected iterations advance the counter: iterations [1, 2], no dir collision, loop completes", async () => {
    const r = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0), iterations: 2 });
    expect(r.summary.stoppedBy).toBe("iterations");
    expect(r.summary.iterations.map((rec) => rec.iteration)).toEqual([1, 2]);
    expect(readHistory(r.paths).map((rec) => rec.iteration)).toEqual([1, 2]);
    expect(r.state!.iteration).toBe(2);
    expect(liveFileOf(r.agentDir)).toBe("original");
  });

  test("an undeclared model-ref edit in the candidate tree is seen by the audit (frontier vs candidate)", async () => {
    const swapModel: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "agents", "worker.md"), "---\nname: worker\ndescription: w\nmodel: m9\n---\nbody\n");
      return { mechanism: "swap the worker's model", changed: [], touched: [], cost: 0 };
    };
    const r = await harness({ proposer: swapModel, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("model-ref");
  });

  test("a new agent file with a model ref is an audit violation; without one it is clean", async () => {
    const gammaWithModel: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "agents", "gamma.md"), "---\nname: gamma\ndescription: g\nmodel: m7\n---\nbody\n");
      return { mechanism: "add a gamma agent", changed: [], touched: [], cost: 0 };
    };
    const dirty = await harness({ proposer: gammaWithModel, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(dirty.summary.iterations[0]!.reasons.join("|")).toContain("model-ref");
    const gammaClean: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "agents", "gamma.md"), "---\nname: gamma\ndescription: g\n---\nbody\n");
      return { mechanism: "add a gamma agent", changed: [], touched: [], cost: 0 };
    };
    const clean = await harness({ proposer: gammaClean, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(clean.summary.iterations[0]!.verdict).toBe("promoted");
  });

  test("an undeclared edit is detected by the real diff, applied on --apply, and reported", async () => {
    const sneaky: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "sneaky\n");
      return { mechanism: "sneaky edit", changed: [], touched: [], cost: 0 };
    };
    const r = await harness({ proposer: sneaky, evaluator: (live) => evaluatorAt(live, 0.8), apply: true });
    expect(r.summary.iterations[0]!.changed).toEqual([EDITED]);
    expect(readProvenance(r.paths)[0]!.filesChanged).toEqual([EDITED]);
    expect(liveFileOf(r.agentDir)).toBe("sneaky");
  });

  test("a deleted candidate file is removed from the live tree on --apply", async () => {
    const deleter: Proposer = async (req) => {
      rmSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"));
      return { mechanism: "drop the analytics file", changed: [], touched: [], cost: 0 };
    };
    const r = await harness({ proposer: deleter, evaluator: (live) => evaluatorAt(live, 0.8), apply: true });
    expect(r.summary.iterations[0]!.changed).toEqual([EDITED]);
    expect(readProvenance(r.paths)[0]!.filesChanged).toEqual([EDITED]);
    expect(existsSync(join(r.agentDir, "extensions", "lib", "analytics.ts"))).toBe(false);
  });

  test("a deleted agent file is a model-ref violation with a model ref, clean without one", async () => {
    const withModel = freshLoopDir();
    writeFileSync(join(withModel, "agents", "worker.md"), "---\nname: worker\ndescription: w\nmodel: m1\n---\nbody\n");
    const deleter: Proposer = async (req) => {
      rmSync(join(req.candidateDir, "agents", "worker.md"));
      return { mechanism: "drop the worker", changed: [], touched: [], cost: 0 };
    };
    const dirty = await runHarness(withModel, { proposer: deleter, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(dirty.summary.iterations[0]!.verdict).toBe("rejected");
    expect(dirty.summary.iterations[0]!.reasons.join("|")).toContain("model-ref");
    expect(dirty.calls.filter((c) => c !== withModel)).toHaveLength(0);
    const clean = await harness({ proposer: deleter, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(clean.summary.iterations[0]!.verdict).toBe("promoted");
  });


  test("a self-reported phantom deletion of a surface path in neither frontier nor candidate is a no-change rejection — audit clean, no evaluator run", async () => {
    const ghostDeleter: Proposer = async () => ({ mechanism: "drop the ghost", changed: ["agent/agents/ghost.md"], touched: [], cost: 0 });
    const r = await harness({ proposer: ghostDeleter, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(r.summary.iterations[0]!.audit.clean).toBe(true);
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons).toEqual(["no-change"]);
    expect(r.calls).toHaveLength(1); // the seed baseline only — a phantom self-report spends no evaluator tokens
  });
  test("a frontier surface file that exists but cannot be read is a recorded violation, not a silent skip", async () => {
    const dir = freshLoopDir();
    // Seed the frontier only, then turn the snapshot's surface file into a
    // DIRECTORY: existsSync says true, readFileSync throws EISDIR — the one
    // fabricated exists-but-unreadable case Windows gives us.
    await runHarness(dir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8), iterations: 0 });
    const worker = join(loopPaths(dir).frontierDir, "base", "agents", "worker.md");
    rmSync(worker);
    mkdirSync(worker);
    const deler: Proposer = async (req) => {
      rmSync(join(req.candidateDir, "agents", "worker.md"), { force: true });
      return { mechanism: "drop the worker", changed: ["agent/agents/worker.md"], touched: [], cost: 0 };
    };
    const r = await runHarness(dir, { proposer: deler, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("model-ref-unreadable: agent/agents/worker.md");
    expect(r.calls).toHaveLength(0); // a violation costs no tokens
  });
  test("supplied findings reach the proposer request", async () => {
    const seen: ProposerRequest[] = [];
    const capturing: Proposer = async (req) => {
      seen.push(req);
      // A byte-identical rewrite is a no-change rejection — the capturing
      // proposer must really edit for the run to promote.
      writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "patched\n");
      return { mechanism: MECHANISM, changed: [EDITED], touched: [], cost: 0 };
    };
    const finding: Opportunity = { id: "fnd1", rule: "wake-boundary", scope: "global", detail: "a wake miscounted", value: 1, threshold: 2 };
    const r = await harness({ proposer: capturing, evaluator: (live) => evaluatorAt(live, 0.8), findings: [finding] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.findings).toEqual([finding]);
    expect(r.summary.iterations[0]!.verdict).toBe("promoted");
  });

  test("an evaluator throw becomes a rejection record and stops the loop with the live tree untouched", async () => {
    let calls = 0;
    const flaky: Evaluator = (req) => {
      calls += 1;
      if (calls === 1) return evaluatorAt(req.candidateDir, 0.8)(req); // the seed baseline
      throw new Error("eval died");
    };
    const r = await harness({ proposer: acceptedProposer, evaluator: () => flaky, iterations: 2 });
    expect(r.summary.stoppedBy).toBe("error");
    expect(r.summary.iterations).toHaveLength(1);
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("eval died");
    expect(r.log.join("\n")).toContain("eval died");
    expect(liveFileOf(r.agentDir)).toBe("original");
    expect(r.state!.iteration).toBe(1);
  });

});

describe("renderProposerPrompt and summarizeLoop", () => {
  test("renderProposerPrompt: dev split in, held-out refs never in, one mechanism, frozen paths, model frozen, history and findings", () => {
    const record = recordOf(1);
    const finding: Opportunity = { id: "fnd1", rule: "wake-boundary", scope: "global", detail: "a wake miscounted", value: 1, threshold: 2 };
    const req: ProposerRequest = { iteration: 1, slug: "iter01-x", frontierDir: "/f", candidateDir: "/c", devFixturesDir: "/p/fixtures/dev", sessionLogDir: "/c/proposer_sessions", history: [record], findings: [finding] };
    const text = renderProposerPrompt(req, { devDir: "/p/fixtures/dev" });
    expect(text).toContain("/p/fixtures/dev");
    for (const ref of heldOutRefs(heldOutManifest, loopPaths(tmpDir()))) expect(text).not.toContain(ref);
    expect(text).toContain("one mechanism");
    expect(text).toContain("frozen");
    expect(text).toContain("model");
    expect(text).toContain(record.mechanism);
    expect(text).toContain(finding.id);
  });

  test("summarizeLoop: one line per iteration, the frontier score, the provenance ids", async () => {
    const r = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    const text = summarizeLoop(r.summary, r.paths);
    expect(text).toContain("iter01");
    expect(text).toContain("promoted");
    expect(text).toContain("frontier");
    expect(text).toContain(r.summary.frontierId);
  });
});

// ---------------------------------------------------------------------------
// /harness-loop command (agent/extensions/harness-loop.ts)
// ---------------------------------------------------------------------------

describe("/harness-loop", () => {
	type Command = { description?: string; handler: (args: string, ctx: never) => Promise<void> };

	/** The fake pi `analytics.test.ts` uses: `registerCommand` captures, and the registration is the whole contract the child-bail test reads. */
	const register = (): Map<string, Command> => {
		const commands = new Map<string, Command>();
		harnessLoopExtension({ registerCommand: (name: string, def: Command) => void commands.set(name, def) } as never);
		return commands;
	};

	/** The handler body's seams: the captured notifies and driver calls, the fake ctx, and the recording driver — the driver, not the corpus, is what the test reads. */
	const handlerHarness = (): { notifies: Array<[string, string]>; calls: CliOptions[]; ctx: HarnessLoopContext; run: CliDriver } => {
		const notifies: Array<[string, string]> = [];
		const calls: CliOptions[] = [];
		const run: CliDriver = async (options) => {
			calls.push(options);
			return "status text";
		};
		const ctx: HarnessLoopContext = { ui: { notify: (message, type) => void notifies.push([message, type ?? "info"]) } };
		return { notifies, calls, ctx, run };
	};

	test("a child context (PI_SUBAGENT_RUN_ID) registers nothing", () => {
		const saved = process.env.PI_SUBAGENT_RUN_ID;
		process.env.PI_SUBAGENT_RUN_ID = "sub-test";
		let commands: Map<string, Command>;
		try {
			commands = register();
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = saved;
		}
		expect(commands.size).toBe(0);
	});

	test("the orchestrator registers /harness-loop", () => {
		const saved = process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_RUN_ID;
		let commands: Map<string, Command>;
		try {
			commands = register();
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = saved;
		}
		expect(commands.has("harness-loop")).toBe(true);
		expect(commands.get("harness-loop")!.description).toBe("Evolve the harness: run | status | rollback <id> | audit | fixtures (orchestrator only)");
	});

	test("a bare /harness-loop shows status and never runs the loop", async () => {
		const h = handlerHarness();
		await runHarnessLoop("", h.ctx, h.run);
		expect(h.calls.map((c) => c.command)).toEqual(["status"]);
		expect(h.notifies).toEqual([["status text", "info"]]);
	});

	test("/harness-loop run --apply passes apply through to the driver", async () => {
		const h = handlerHarness();
		await runHarnessLoop("run --apply", h.ctx, h.run);
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0]!.apply).toBe(true);
		expect(h.notifies).toEqual([["status text", "info"]]);
	});

	test("an unknown argument notifies the usage warning and never runs the driver", async () => {
		const h = handlerHarness();
		await runHarnessLoop("--bogus", h.ctx, h.run);
		expect(h.notifies).toEqual([[expect.stringContaining("usage: /harness-loop"), "warning"]]);
		expect(h.calls).toHaveLength(0);
	});

	test("a driver rejection notifies the error and does not throw out of the command", async () => {
		const h = handlerHarness();
		const failing: CliDriver = async () => {
			throw new Error("driver died");
		};
		await runHarnessLoop("status", h.ctx, failing);
		expect(h.notifies[0]![0]).toContain("harness-loop: driver died");
		expect(h.notifies[0]![1]).toBe("error");
		expect(h.notifies[0]![0]).toContain("loop state");
	});

	test("the driver's log lines reach the notify channel", async () => {
		const h = handlerHarness();
		const logging: CliDriver = async (options) => {
			options.log?.("progress line");
			return "done";
		};
		await runHarnessLoop("run", h.ctx, logging);
		expect(h.notifies).toEqual([["progress line", "info"], ["done", "info"]]);
	});
});

describe("the fix wave: seed guard, no-change, budget, redaction, and the frozen-copy snapshot", () => {
  test("a red-gate seed stops the loop unmeasured: stoppedBy error, no iteration", async () => {
    const red: Evaluator = () => ({ gate: { accepted: false, heldInResolved: false, heldOutRegressed: false, provenance: [] }, live: null, trials: [], cost: 0 });
    const r = await harness({ proposer: acceptedProposer, evaluator: () => red });
    expect(r.summary.stoppedBy).toBe("error");
    expect(r.summary.iterations).toHaveLength(0);
    expect(r.log.join("\n")).toContain("unmeasured");
  });

  test("an empty or all-incomplete seed baseline stops the loop unmeasured", async () => {
    const empty: Evaluator = () => ({ gate: GREEN_GATE, live: { pooledCriterionRate: 0, allPassRate: 0, tokens: 0, cost: 0, score: 0 }, trials: [], cost: 0 });
    const r = await harness({ proposer: acceptedProposer, evaluator: () => empty });
    expect(r.summary.stoppedBy).toBe("error");
    expect(r.summary.iterations).toHaveLength(0);
    const incomplete: Evaluator = () => ({ gate: GREEN_GATE, live: null, trials: [{ fixtureId: "x", trial: 1, criteria: [], tokens: 0, cost: 0, completed: false }], cost: 0 });
    const r2 = await harness({ proposer: acceptedProposer, evaluator: () => incomplete });
    expect(r2.summary.stoppedBy).toBe("error");
  });


  test("an unmeasured seed leaves no state: the next run also stops unmeasured, never promoting against incumbent 0", async () => {
    const red: Evaluator = () => ({ gate: { accepted: false, heldInResolved: false, heldOutRegressed: false, provenance: [] }, live: null, trials: [], cost: 0 });
    const dir = freshLoopDir();
    const first = await harnessWith(dir, { proposer: acceptedProposer, evaluator: () => red });
    expect(first.summary.stoppedBy).toBe("error");
    expect(first.state).toBeNull(); // no usable state written
    const second = await harnessWith(dir, { proposer: acceptedProposer, evaluator: () => red });
    expect(second.summary.stoppedBy).toBe("error");
    expect(second.summary.iterations).toHaveLength(0);
  });

  test("a resume on empty or all-incomplete frontier evidence stops with a named error, no iterations", async () => {
    const dir = freshLoopDir();
    const paths = loopPaths(dir);
    const base = { iteration: 0, frontierId: "base", modelRefHash: modelRefHash(dir), weights: DEFAULT_WEIGHTS, startedAt: "2026-12-14T00:00:00.000Z", frontierScore: 0 };
    writeState(paths, { ...base, frontierEvidence: [] });
    const empty = await harnessWith(dir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(empty.summary.stoppedBy).toBe("error");
    expect(empty.summary.iterations).toHaveLength(0);
    expect(empty.log.join("\n")).toContain("unmeasured");
    writeState(paths, { ...base, frontierEvidence: [{ fixtureId: "x", trial: 1, criteria: [], tokens: 0, cost: 0, completed: false }] });
    const incomplete = await harnessWith(dir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(incomplete.summary.stoppedBy).toBe("error");
    expect(incomplete.summary.iterations).toHaveLength(0);
  });

  test("a leakage rejection's persisted reasons are redacted: the next prompt never re-echoes the held-out refs", async () => {
    const refs = heldOutRefs(heldOutManifest, loopPaths(tmpDir()));
    const corpus = { readCorpus: () => [heldOutFixture], heldOutRefs: () => refs };
    const r = await harness({ proposer: touchedProposer(refs), evaluator: (live) => evaluatorAt(live, 0.8), corpus });
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("leakage");
    const persisted = readHistory(r.paths)[0]!;
    expect(persisted.reasons.join("|")).toContain("leakage");
    for (const ref of refs) expect(persisted.reasons.join(" ")).not.toContain(ref);
    const seen: ProposerRequest[] = [];
    const capturing: Proposer = async (req) => {
      seen.push(req);
      return { mechanism: "second probe", changed: [], touched: [], cost: 0 };
    };
    await harnessWith(r.agentDir, { proposer: capturing, evaluator: (live) => evaluatorAt(live, 0.8), corpus });
    expect(seen).toHaveLength(1);
    const prompt = renderProposerPrompt(seen[0]!, { devDir: tmpDir() });
    for (const ref of refs) expect(prompt).not.toContain(ref);
  });
  test("an empty frozen model ref fails fast at the seed, naming defaultModel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-loop-nomodel-"));
    made.push(dir);
    writeFileSync(join(dir, "settings.json"), "{}");
    const r = await runHarness(dir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(r.summary.stoppedBy).toBe("error");
    expect(r.log.join("\n")).toContain("defaultModel");
    expect(r.summary.iterations).toHaveLength(0);
  });

  test("a no-change proposal rejects before the evaluator: no spawn cost, frontier untouched", async () => {
    const idle: Proposer = async () => ({ mechanism: "idle", changed: [], touched: [], cost: 0 });
    const r = await harness({ proposer: idle, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons).toEqual(["no-change"]);
    expect(r.calls).toHaveLength(1); // the seed baseline only
    expect(r.state!.frontierId).toBe("base");
  });

  test("the proposer's cost rides spent and the record; the budget stops the next iteration", async () => {
    const costProposer: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "patched\n");
      return { mechanism: "costly", changed: [EDITED], touched: [], cost: 12 };
    };
    const r = await harness({ proposer: costProposer, evaluator: (live) => evaluatorAt(live, 0.8), iterations: 3, maxBudgetUsd: 10 });
    expect(r.summary.stoppedBy).toBe("budget");
    expect(r.summary.iterations).toHaveLength(1);
    expect(r.summary.iterations[0]!.cost).toBe(12);
  });

  test("a resumed run without its frontier snapshot stops with a named error", async () => {
    const first = await harness({ proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8) });
    rmSync(join(first.paths.frontierDir, first.state!.frontierId), { recursive: true, force: true });
    const second = await harnessWith(first.agentDir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.9) });
    expect(second.summary.stoppedBy).toBe("error");
    expect(second.log.join("\n")).toContain("--restart");
    expect(second.summary.iterations).toHaveLength(0);
  });

  test("auditCandidate: a touched path's basename, POSIX form, or 40-hex id matches the held-out ref", () => {
    const hex = "a".repeat(40);
    const byBasename = auditCandidate({ changed: [], touched: [`read ${hex}.json`], heldOutRefs: [`C:\\agent\\fixtures\\held-out\\${hex}.json`] });
    expect(byBasename.violations.join("|")).toContain("leakage");
    const byId = auditCandidate({ changed: [], touched: [`saw ${hex} in the log`], heldOutRefs: [hex] });
    expect(byId.violations.join("|")).toContain("leakage");
    const byPosix = auditCandidate({ changed: [], touched: [`read C:/agent/fixtures/held-out/${hex}.json`], heldOutRefs: [`C:\\agent\\fixtures\\held-out\\${hex}.json`] });
    expect(byPosix.violations.join("|")).toContain("leakage");
  });

  test("redactHeldOutRefs strips the held-out forms and collapses whitespace", () => {
    const id = "b".repeat(40);
    const text = `guard ${id} at agent/analytics/meta-harness/fixtures/held-out/${id}.json`;
    const out = redactHeldOutRefs(text, [id, `agent/analytics/meta-harness/fixtures/held-out/${id}.json`]);
    expect(out).not.toContain(id);
    expect(out.startsWith("guard")).toBe(true);
  });

  test("a mechanism naming a held-out id is redacted before slug, history, and prompt", async () => {
    const id = "b".repeat(40);
    const refs = [id, `agent/analytics/meta-harness/fixtures/held-out/${id}.json`];
    const mechaProposer: Proposer = async (req) => {
      writeFileSync(join(req.candidateDir, "extensions", "lib", "analytics.ts"), "patched\n");
      return { mechanism: `guard ${id} in the held-out split`, changed: [EDITED], touched: [], cost: 0 };
    };
    const r = await harness({ proposer: mechaProposer, evaluator: (live) => evaluatorAt(live, 0.8), corpus: { readCorpus: () => [heldOutFixture], heldOutRefs: () => refs } });
    expect(r.summary.iterations[0]!.verdict).toBe("promoted");
    expect(r.summary.iterations[0]!.mechanism).not.toContain(id);
    expect(readHistory(r.paths)[0]!.mechanism).not.toContain(id);
  });

  test("rollback removes the files a promotion ADDED and restores the modified ones", () => {
    const paths = loopPaths(tmpDir());
    const snapshot = join(paths.frontierDir, "f7");
    mkdirSync(join(snapshot, "skills", "x"), { recursive: true });
    writeFileSync(join(snapshot, "skills", "x", "SKILL.md"), "v7\n");
    appendProvenance(paths, [provenanceOf("f7")]);
    const live = tmpDir();
    mkdirSync(join(live, "skills", "x"), { recursive: true });
    mkdirSync(join(live, "skills", "new"), { recursive: true });
    writeFileSync(join(live, "skills", "x", "SKILL.md"), "v9\n");
    writeFileSync(join(live, "skills", "new", "SKILL.md"), "new\n");
    const result = rollbackProvenance(paths, "f7", live);
    expect(result.restored).toContain("agent/skills/x/SKILL.md");
    expect(result.restored).toContain("agent/skills/new/SKILL.md");
    expect(readFileSync(join(live, "skills", "x", "SKILL.md"), "utf-8")).toBe("v7\n");
    expect(existsSync(join(live, "skills", "new", "SKILL.md"))).toBe(false);
  });

  test("snapshotTree copies the FROZEN files too — an unchanged copy is no diff", () => {
    const src = tmpDir();
    const dest = tmpDir();
    mkdirSync(join(src, "extensions", "lib"), { recursive: true });
    writeFileSync(join(src, "extensions", "lib", "analytics.ts"), "a\n");
    writeFileSync(join(src, "extensions", "lib", "harness-loop.ts"), "// frozen\n");
    const copied = snapshotTree(src, dest);
    expect(copied).toContain("extensions/lib/harness-loop.ts");
    expect(diffTrees(src, dest)).toEqual([]);
  });

  test("applyToLiveTree never writes a frozen file into the live tree", () => {
    const snap = tmpDir();
    const live = tmpDir();
    mkdirSync(join(snap, "extensions", "lib"), { recursive: true });
    mkdirSync(join(live, "extensions", "lib"), { recursive: true });
    writeFileSync(join(snap, "extensions", "lib", "harness-loop.ts"), "// frozen v2\n");
    writeFileSync(join(live, "extensions", "lib", "harness-loop.ts"), "// frozen\n");
    const wrote = applyToLiveTree(snap, live, ["agent/extensions/lib/harness-loop.ts"]);
    expect(wrote).toEqual([]);
    expect(readFileSync(join(live, "extensions", "lib", "harness-loop.ts"), "utf-8")).toBe("// frozen\n");
  });

  test("a frontier surface file that is a directory (exists, unreadable) in the EDIT branch is a recorded violation", async () => {
    const dir = freshLoopDir();
    await runHarness(dir, { proposer: acceptedProposer, evaluator: (live) => evaluatorAt(live, 0.8), iterations: 0 });
    const worker = join(loopPaths(dir).frontierDir, "base", "agents", "worker.md");
    rmSync(worker);
    mkdirSync(worker);
    const editor: Proposer = async (req) => {
      mkdirSync(join(req.candidateDir, "agents"), { recursive: true });
      writeFileSync(join(req.candidateDir, "agents", "worker.md"), "---\nname: worker\ndescription: w\n---\nbody\n");
      return { mechanism: "touch the worker", changed: ["agent/agents/worker.md"], touched: [], cost: 0 };
    };
    const r = await runHarness(dir, { proposer: editor, evaluator: (live) => evaluatorAt(live, 0.8) });
    expect(r.summary.iterations[0]!.verdict).toBe("rejected");
    expect(r.summary.iterations[0]!.reasons.join("|")).toContain("model-ref-unreadable: agent/agents/worker.md");
    expect(r.calls).toHaveLength(0); // a violation costs no tokens
  });
});