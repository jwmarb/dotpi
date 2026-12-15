/**
 * Tests for the pure core of the meta-harness loop (lib/harness-loop.ts): the
 * blended live score, the loop-state paths, the model-ref hash, and the
 * verbatim scoring constants. The command-level suite (`../harness-loop.ts`)
 * comes with the later tasks; this one is the core's.
 *
 * Run from the repo root: `bun test agent/extensions/lib/harness-loop.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ALLPASS_WEIGHT,
  COST_LAMBDA,
  DEFAULT_WEIGHTS,
  loopPaths,
  MAX_BUDGET_USD,
  MAX_TURNS,
  MAX_WALL_MS,
  MIN_DELTA,
  modelRefHash,
  scoreLive,
  TRIALS,
} from "./harness-loop.js";

/** Scratch dirs are removed after each test; the array is the cleanup list. */
const made: string[] = [];

afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A scratch agent dir with a settings `model` key, plus optionally one
 * `agents/alpha.md` whose frontmatter carries a `model:` value. The settings
 * key is written under `.pi/` because `readSettingsKey(key, dir)` reads the
 * merged view — global `<agentDir>/settings.json` overlaid by the project
 * `<dir>/.pi/settings.json` — and the scratch dir must be the one that wins.
 */
function agentDirWith(model: string, agentModel?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-loop-test-"));
  made.push(dir);
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ model }));
  mkdirSync(join(dir, "agents"), { recursive: true });
  if (agentModel !== undefined) {
    writeFileSync(
      join(dir, "agents", "alpha.md"),
      `---\nname: alpha\ndescription: a scratch agent\nmodel: ${agentModel}\n---\nbody\n`,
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
    const a = agentDirWith("m1", "m1");
    const b = agentDirWith("m1", "m1");
    expect(modelRefHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(modelRefHash(a)).toBe(modelRefHash(b));
  });

  test("changes when the settings model key changes", () => {
    const a = agentDirWith("m1");
    const b = agentDirWith("m2");
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });

  test("changes when an agent's frontmatter model changes", () => {
    const a = agentDirWith("m1", "m1");
    const b = agentDirWith("m1", "m2");
    expect(modelRefHash(a)).not.toBe(modelRefHash(b));
  });
});