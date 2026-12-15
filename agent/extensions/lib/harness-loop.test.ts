/**
 * Tests for the pure core of the meta-harness loop (lib/harness-loop.ts): the
 * blended live score, the loop-state paths, the model-ref hash, and the
 * verbatim scoring constants. The command-level suite (`../harness-loop.ts`)
 * comes with the later tasks; this one is the core's.
 *
 * Run from the repo root: `bun test agent/extensions/lib/harness-loop.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ALLPASS_WEIGHT,
  auditCandidate,
  COST_LAMBDA,
  decidePromotion,
  DEFAULT_WEIGHTS,
  FROZEN_PATTERNS,
  isFrozenPath,
  LiveScore,
  loopPaths,
  MAX_BUDGET_USD,
  MAX_TURNS,
  MAX_WALL_MS,
  MIN_DELTA,
  modelRefHash,
  modelRefChanged,
  scoreLive,
  TRIALS,
} from "./harness-loop.js";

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