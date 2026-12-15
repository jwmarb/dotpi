# Pi Harness Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An on-demand meta-harness loop that evolves pi's agent tree (extensions, agents, skills, prompts, settings) around a frozen model, promoting a candidate only when a deterministic fixture gate is green, a live `pi -p` replay split beats the rescored incumbent by `min_delta`, and the frozen-path/leakage audit is clean.

**Architecture:** One pure core in `agent/extensions/lib/harness-loop.ts` (state types, scoring, promotion rule, frozen-path/leakage audit, snapshot/diff/rollback, persistent state), a deterministic fixture suite beside it that reuses the existing two-split gate, a replay module that turns real transcripts into replay specs and runs them headless with an LLM judge, and two drivers over the core — `scripts/harness-loop.ts` (CLI) and `agent/extensions/harness-loop.ts` (`/harness-loop`, orchestrator-only) — mirroring `scripts/analytics-report.ts` + `agent/extensions/analytics.ts`.

**Tech Stack:** TypeScript on bun (`bun test`), pi extension API (`registerCommand`, `ExtensionAPI` types only), `node:fs`, `node:child_process`, `node:crypto`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-14-pi-harness-loop-design.md`

## Global Constraints

- Loop state lives under `<agentDir>/analytics/meta-harness/` and is gitignored by the existing `/*/analytics/` rule — **no `.gitignore` change and no state committed**. Files: `loop_state.json`, `frontier.json`, `history.jsonl`, `provenance.jsonl`, `iterations/iterNN-<slug>/{candidate,proposer_sessions,results.json}`, `fixtures/{dev,held-out,manifest.json}`, `frontier/<id>/`.
- Paths handed to the frozen-path audit are **repo-relative POSIX** (`agent/extensions/lib/harness-loop.ts`, `scripts/harness-loop.ts`), so the spec's frozen list is copied verbatim.
- Frozen (a candidate may never edit): `agent/extensions/lib/harness-loop*.ts`, `agent/extensions/harness-loop.ts`, `agent/extensions/lib/analytics-gate.ts`, `scripts/harness-loop*`, the fixture manifest + baselines, loop state, **and model refs** — `settings.json`'s model keys and any `agents/*.md` frontmatter `model:` line.
- One parser per format: transcripts are read only through `lib/analytics.ts`'s `parseTranscript` / `segmentTasks` / `segmentTime` / `computeMetrics`; agent frontmatter only through `lib/agents.ts` (`frontmatterOf`, `parseAgentFile`); settings only through `lib/settings.ts` (`readSettingsKey`); the agent dir only through `lib/layout.ts` (`agentDir()`). The loop's gate stage is the existing `gate()` from `lib/analytics-gate.ts` — no second gate.
- Core in `agent/extensions/lib/` with a `*.test.ts` beside it; **no test file at `agent/extensions/` top level** (startup-fatal) — the `/harness-loop` command is tested from `agent/extensions/lib/harness-loop.test.ts` importing `../harness-loop.js` (the `analytics.test.ts` pattern).
- `/harness-loop` is orchestrator-only: registers nothing when `PI_SUBAGENT_RUN_ID` is set.
- `--apply` is opt-in and defaults to **off**: a promotion is recorded in state only; `--apply` installs the accepted diff into the live tree and the previous frontier snapshot stays restorable.
- Continue by default; `--restart` archives and re-numbers from iteration 1. A changed model ref refuses to continue and names `--restart`.
- Exact scoring values, verbatim: `score = pooled_criterion_rate + allpass_weight * all_pass_rate − cost_lambda * tokens / 1_000_000`, `allpass_weight = 0.5`, `cost_lambda = 0.005`, `min_delta = 0.01`, `trials = 3`.
- Headless children launch as `piExecutable()` with `-p`, `PI_CODING_AGENT_DIR=<candidateDir>`, an isolated temp workdir as `cwd`, and `...BE_BUN_ENV` (`lib/runtime.ts`); the prompt crosses as a staged **file** (`--  @promptPath`), never an argv string (`ralph-loop/gate.ts` ruling).
- Tests: `bun test <explicit path>`; every suite also runs under `./scripts/check.sh`. Commits: Conventional Commits, `<type>(harness-loop): <imperative lowercase, no period, <72 chars>`.

## Review Focus

1. **A candidate that edits the loop's own machinery** (a frozen path: the gate, the fixture baselines, the scoring weights, `settings.json`'s model key, an agent's frontmatter `model:`) → the audit rejects the iteration and the frontier and live tree are untouched. (Task 2)
2. **A proposer session that reached the held-out split** — a held-out fixture id or path appearing in `proposer_sessions/*.jsonl` → the leakage audit rejects before any live replay runs, so no tokens are spent on a tainted candidate. (Task 2)
3. **A headless replay child that times out, exits non-zero, or answers the judge with an unparseable reply** → that trial is `completed: false` with every rubric criterion failed and its tokens still charged; it never reads as a pass. (Task 7)
4. **A candidate module that fails to load** in a deterministic fixture (the proposer deleted/renamed a lib file) → the metric is `NaN`, which the gate reads as held-in unresolved / held-out regressed: rejected, not crashed. (Task 5)
5. **A resumed run** — state flushed per iteration continues numbering and frontier; a model ref that changed since `loop_state.json` refuses to compare scores; `--restart` archives the old history/state and re-numbers from 1. (Task 3, pinned end-to-end in Task 8)

## File Structure

- Create `agent/extensions/lib/harness-loop.ts` — pure core: state/candidate types, paths, scoring, promotion decision, frozen-path + leakage audit, snapshot/diff/apply/rollback, state/history/provenance I/O, `runLoop`, `renderProposerPrompt`, `summarizeLoop`.
- Create `agent/extensions/lib/harness-loop.test.ts` — core suite (also imports and tests `../harness-loop.ts`).
- Create `agent/extensions/lib/harness-loop-fixtures.ts` — the deterministic suite as `Fixture[]` over candidate code paths, consumed by `gate()`.
- Create `agent/extensions/lib/harness-loop-fixtures.test.ts`.
- Create `agent/extensions/lib/harness-loop-replay.ts` — replay spec builder (transcript → spec), corpus read/write + manifest, headless `pi -p` runner, judge parser, metrics adapter, `piProposer`, `piEvaluator`.
- Create `agent/extensions/lib/harness-loop-replay.test.ts`.
- Create `agent/extensions/harness-loop.ts` — `/harness-loop` orchestrator-only command.
- Create `scripts/harness-loop.ts` — CLI driver: `run | status | rollback | audit | fixtures`.
- Create `scripts/harness-loop.test.ts` — CLI integration suite (the `scripts/analytics-report.test.ts` pattern).
- Modify `agent/extensions/AGENTS.md` — inventory line for `harness-loop.ts`, plus `lib/` rows for the three new modules (the `module-graph.test.ts` consumer lists).
- Modify `AGENTS.md` (root) — the one line naming the meta-harness loop and its state dir.

## Tasks

### Task 1: Core types, paths, scoring, model-ref hash

**Files:**
- Create: `agent/extensions/lib/harness-loop.ts`
- Test: `agent/extensions/lib/harness-loop.test.ts`

**Interfaces:**
- Consumes: `agentDir()` (`lib/layout.ts`); `readSettingsKey` (`lib/settings.ts`); `frontmatterOf` (`lib/agents.ts`); `Split`, `Config`, `GateResult`, `ProvenanceEntry` (`lib/analytics-gate.ts`); `Opportunity`, `Task`, `Metrics` (`lib/analytics.ts`).
- Produces:
  - `const ALLPASS_WEIGHT = 0.5`, `const COST_LAMBDA = 0.005`, `const MIN_DELTA = 0.01`, `const TRIALS = 3`, `const MAX_WALL_MS = 600_000`, `const MAX_TURNS = 30`, `const MAX_BUDGET_USD = 20`
  - `interface Weights { allpassWeight: number; costLambda: number; minDelta: number }`, `const DEFAULT_WEIGHTS: Weights`
  - `interface CriterionOutcome { id: string; pass: boolean }`
  - `interface TrialResult { fixtureId: string; trial: number; criteria: readonly CriterionOutcome[]; tokens: number; cost: number; completed: boolean }`
  - `interface LiveScore { pooledCriterionRate: number; allPassRate: number; tokens: number; cost: number; score: number }`
  - `function scoreLive(trials: readonly TrialResult[], weights: Weights): LiveScore`
  - `interface LoopPaths { root: string; stateFile: string; frontierFile: string; historyFile: string; provenanceFile: string; iterationsDir: string; fixturesDir: string; frontierDir: string }`, `function loopPaths(agentDirPath: string): LoopPaths`
  - `function modelRefHash(agentDirPath: string): string`
  - `interface LoopState { iteration: number; frontierId: string; modelRefHash: string; weights: Weights; startedAt: string; frontierScore: number; frontierEvidence: readonly TrialResult[] }`
  - `interface FrontierRecord { id: string; iteration: number; candidateDir: string; score: number; createdAt: string }`

- [ ] **Step 1: Write the failing test** — in `harness-loop.test.ts`:

```ts
test("scoreLive: the spec's formula on the spec's constants", () => {
  const trials = [
    { fixtureId: "f1", trial: 1, criteria: [{ id: "c1", pass: true }, { id: "c2", pass: true }], tokens: 500_000, cost: 1, completed: true },
    { fixtureId: "f1", trial: 2, criteria: [{ id: "c1", pass: true }, { id: "c2", pass: false }], tokens: 500_000, cost: 1, completed: true },
  ];
  const s = scoreLive(trials, DEFAULT_WEIGHTS);
  expect(s.pooledCriterionRate).toBe(0.75);        // 3 of 4 criteria
  expect(s.allPassRate).toBe(0.5);                 // 1 of 2 trials all-pass
  expect(s.score).toBeCloseTo(0.75 + 0.5 * 0.5 - 0.005 * 1_000_000 / 1_000_000, 10);
  expect(s.tokens).toBe(1_000_000);
});
test("scoreLive: no trials → 0, never NaN", () => expect(scoreLive([], DEFAULT_WEIGHTS).score).toBe(0));
test("scoreLive: an incomplete trial with no criteria is excluded from the rates and charged for its cost", () => {
  const s = scoreLive([{ fixtureId: "f", trial: 1, criteria: [], tokens: 200_000, cost: 2, completed: false }], DEFAULT_WEIGHTS);
  expect(s.pooledCriterionRate).toBe(0);
  expect(s.allPassRate).toBe(0);
  expect(s.score).toBeCloseTo(-0.005 * 0.2, 10);
});
test("loopPaths: every path under <agentDir>/analytics/meta-harness", () => {
  expect(loopPaths("/tmp/agent").root.endsWith(join("analytics", "meta-harness"))).toBe(true);
  expect(loopPaths("/tmp/agent").stateFile.endsWith(join("analytics", "meta-harness", "loop_state.json"))).toBe(true);
});
test("modelRefHash: stable for the same settings, changes with the model key, changes with an agent's frontmatter model", () => { /* two tmp agent dirs: settings.json {"model":"m1"} vs {"model":"m2"} → different hashes; same content → equal; 64-hex */ });
```

- [ ] **Step 2: Run test to verify it fails** — `bun test agent/extensions/lib/harness-loop.test.ts` → FAIL: `scoreLive` is not defined.
- [ ] **Step 3: Implement** `scoreLive`, `loopPaths`, `modelRefHash`, `DEFAULT_WEIGHTS`, and the interfaces above in `agent/extensions/lib/harness-loop.ts`. `scoreLive`: pooled = Σpass / Σcriteria over completed trials carrying ≥1 criterion; allPassRate = completed all-pass trials / completed trials; a trial with `criteria.length === 0` contributes to no rate and its `tokens`/`cost` always sum; rates are 0 when nothing is measurable. `modelRefHash` = `sha1` over `JSON.stringify([readSettingsKey("model", dir), readSettingsKey("modelFallback", dir)])` plus, for each sorted `agents/*.md`, `basename + "\0" + (frontmatterOf(content)?.match(/^\s*model\s*:\s*(.*)$/m)?.[1] ?? "")` — no agent-dir writes.
- [ ] **Step 4: Run test to verify it passes** — `bun test agent/extensions/lib/harness-loop.test.ts`.
- [ ] **Step 5: Commit** — `git add agent/extensions/lib/harness-loop.ts agent/extensions/lib/harness-loop.test.ts && git commit -m "feat(harness-loop): add loop state paths and blended live score"`.

### Task 2: Frozen-path and leakage audit + promotion decision

**Files:**
- Modify: `agent/extensions/lib/harness-loop.ts`
- Test: `agent/extensions/lib/harness-loop.test.ts`

**Interfaces:**
- Consumes: `LiveScore`, `Weights`, `DEFAULT_WEIGHTS` (Task 1); `GateResult` (`lib/analytics-gate.ts`).
- Produces:
  - `const FROZEN_PATTERNS: readonly string[]` — exactly `["agent/extensions/lib/harness-loop.ts", "agent/extensions/lib/harness-loop-fixtures.ts", "agent/extensions/lib/harness-loop-replay.ts", "agent/extensions/lib/harness-loop*.ts", "agent/extensions/harness-loop.ts", "agent/extensions/lib/analytics-gate.ts", "agent/extensions/lib/analytics-fixtures.ts", "scripts/harness-loop*", "agent/analytics/meta-harness/**"]`
  - `function isFrozenPath(repoPath: string): boolean`
  - `function modelRefChanged(before: string, after: string): boolean` — compares the extracted `model:`/`modelFallback:` values of two `settings.json` or agent-frontmatter texts
  - `interface AuditInput { changed: readonly string[]; touched: readonly string[]; heldOutRefs: readonly string[]; modelRefBefore?: string; modelRefAfter?: string }` (`heldOutRefs` = every held-out fixture id **and** its corpus path)
  - `interface AuditResult { clean: boolean; violations: string[] }`
  - `function auditCandidate(input: AuditInput): AuditResult`
  - `interface PromotionInput { gate: GateResult; audit: AuditResult; candidate: LiveScore; incumbent: LiveScore; weights: Weights }`
  - `interface PromotionDecision { promote: boolean; reasons: string[] }`
  - `function decidePromotion(input: PromotionInput): PromotionDecision`

- [ ] **Step 1: Write the failing test** —

```ts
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
```

- [ ] **Step 2: Run test to verify it fails** — FAIL: `isFrozenPath` is not defined.
- [ ] **Step 3: Implement** — `isFrozenPath` uses a minimal matcher: `**` spans `/`, `*` stops at `/`, patterns matched against a normalized POSIX path (strip a leading `./`, collapse `\\`). `auditCandidate` reports (a) every `changed` path matching `isFrozenPath`, (b) a model-ref violation when a changed path is `agent/settings.json` or matches `agent/agents/*.md` and `modelRefChanged` is true, (c) a `leakage:` violation for each `heldOutRefs` entry appearing in any `touched` string. `decidePromotion` collects reasons in the order gate → min_delta → audit, `reasons: []` when promoting.
- [ ] **Step 4: Run test to verify it passes.**
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add frozen-path audit and promotion rule"`.

### Task 3: Persistent state, history, provenance, snapshots, rollback, restart

**Files:**
- Modify: `agent/extensions/lib/harness-loop.ts`
- Test: `agent/extensions/lib/harness-loop.test.ts`

**Interfaces:**
- Consumes: `LoopPaths`, `LoopState`, `FrontierRecord`, `Weights`, `TrialResult`, `modelRefHash` (Task 1); `ProvenanceEntry` (`lib/analytics-gate.ts`).
- Produces:
  - `const SNAPSHOT_INCLUDE: readonly string[] = ["agents", "skills", "extensions", "prompts", "settings.json", "mcp.json"]`
  - `const SNAPSHOT_EXCLUDE: readonly string[] = ["sessions", "analytics", "subagent-runs", "pi-blackhole", "cache", "crashes.json", ".env", ".session-env.json"]`
  - `function isSnapshotPath(relPath: string): boolean` — included and not excluded and not `isFrozenPath("agent/" + relPath)`
  - `function snapshotTree(srcAgentDir: string, destAgentDir: string): string[]` — returns the copied repo-relative paths, `mkdirs` as needed
  - `function diffTrees(aDir: string, bDir: string): string[]` — repo-relative (`agent/…`) added/changed/removed paths
  - `function applyToLiveTree(frontierSnapshot: string, liveAgentDir: string, files: readonly string[]): string[]` — installs only the named files; returns what it wrote
  - `interface IterationRecord { iteration: number; slug: string; mechanism: string; candidateDir: string; changed: readonly string[]; gateAccepted: boolean; audit: AuditResult; liveScore: LiveScore | null; incumbentScore: number; verdict: "promoted" | "rejected"; reasons: readonly string[]; cost: number; at: string }`
  - `interface PromotionProvenance { id: string; trigger: string; effect: string; filesChanged: readonly string[]; before: string; after: string; at: string }`
  - `function iterationSlug(iteration: number, mechanism: string): string` — `iterNN-<slugified mechanism ≤40 chars, [a-z0-9-]>`
  - `function iterationDir(paths: LoopPaths, iteration: number, mechanism: string): string`
  - `function readState(paths: LoopPaths): LoopState | null` (missing/corrupt → `null`, never throws)
  - `function writeState(paths: LoopPaths, state: LoopState): void` (atomic: `<file>.<pid>.tmp` + `renameSync`, mirrors `lib/settings.ts`)
  - `function appendHistory(paths: LoopPaths, record: IterationRecord): void` / `function readHistory(paths: LoopPaths): IterationRecord[]` (a malformed line is skipped)
  - `function appendProvenance(paths: LoopPaths, records: readonly PromotionProvenance[]): void` / `function readProvenance(paths: LoopPaths): PromotionProvenance[]`
  - `function archiveForRestart(paths: LoopPaths, at: Date): string` — moves `loop_state.json`, `frontier.json`, `history.jsonl`, `provenance.jsonl`, `iterations/`, `frontier/` into `archive/<ISO-stamp>/`, leaves `fixtures/` (a corpus is split metadata, reusable), returns the archive dir
  - `function rollbackProvenance(paths: LoopPaths, id: string, liveAgentDir?: string): { restored: string[]; frontierId: string }` — restores `frontier/<id>/` as the frontier and, when `liveAgentDir` is given, `applyToLiveTree`s its files

- [ ] **Step 1: Write the failing test** —

```ts
test("writeState → readState round-trips; a corrupt state file reads as null", () => { /* tmpdir paths; writeFileSync(garbage) → null */ });
test("appendHistory skips a malformed line and keeps order", () => { /* append 2 records, write "not json" into history.jsonl, readHistory().length === 2 */ });
test("iterationSlug pads and slugifies", () => {
  expect(iterationSlug(3, "Add a wake-grammar guard to the kanban reminder path!")).toBe("iter03-add-a-wake-grammar-guard-to-the-kanban");
});
test("isSnapshotPath keeps the harness surface and drops machine state and frozen paths", () => {
  for (const p of ["agents/worker.md", "skills/finance/fundamental-analysis/SKILL.md", "extensions/lib/analytics.ts", "settings.json"]) expect(isSnapshotPath(p)).toBe(true);
  for (const p of ["sessions/proj-a/s.jsonl", "analytics/meta-harness/loop_state.json", "subagent-runs/sub-1/exit", ".env", "crashes.json",
                   "extensions/lib/harness-loop.ts", "extensions/lib/analytics-gate.ts"]) expect(isSnapshotPath(p)).toBe(false);
});
test("snapshotTree copies the surface, skips state and frozen files; diffTrees sees a one-file edit", () => { /* two tmp trees */ });
test("archiveForRestart moves history and state, keeps fixtures, and a fresh readState is null", () => { /* Review Focus #5 */ });
test("rollbackProvenance restores that provenance id's snapshot and reports the files", () => { /* Review Focus #1: the live tree, including a frozen path, is never written by a promotion */ });
```

- [ ] **Step 2: Run test to verify it fails** — FAIL: `readState` is not defined.
- [ ] **Step 3: Implement** — file I/O with `node:fs` (`mkdirSync(recursive)`, `readdirSync` with `withFileTypes`, `copyFileSync` preserving relative layout, `statSync().size` + byte compare for `diffTrees`). `rollbackProvenance` throws `rollback: unknown id "<id>"` when the id is in no provenance record and `frontier/<id>/` is absent — a rollback never invents state.
- [ ] **Step 4: Run test to verify it passes.**
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add state, provenance, snapshots and rollback"`.

### Task 4: Deterministic fixture suite over candidate code paths

**Files:**
- Create: `agent/extensions/lib/harness-loop-fixtures.ts`
- Test: `agent/extensions/lib/harness-loop-fixtures.test.ts`

**Interfaces:**
- Consumes: `Fixture`, `Config`, `Split`, `gate` (`lib/analytics-gate.ts`); `FIXTURE_SPECS`, `FixtureSpec` (`lib/analytics-fixtures.ts`) — the wake-grammar specs are **reused, not re-derived**; `agentDir()` (`lib/layout.ts`).
- Produces:
  - `function harnessFixtureId(rule: string, scope: string): string` — `sha1(rule|scope)`, the opportunity-id shape
  - `const BASELINE_CONFIG: Config` — `{ candidateDir: agentDir() }`, i.e. the live tree is the baseline
  - `const HARNESS_FIXTURES: Fixture[]` — 1 held-in wake-grammar fixture, 2 held-in code-path fixtures, 4 held-out guards; every `evaluate(config)` reads `config["candidateDir"]` and returns `{ metric, resolvedIds: [] }`
  - `function loadCandidateModule<T>(candidateDir: string, relPath: string): T | null` — `createRequire(join(candidateDir, "x.js")).require(...)`; returns `null` on any load/shape failure
  - `function decisionDistance(actual: readonly boolean[], expected: readonly boolean[]): number`

- [ ] **Step 1: Write the failing test** —

```ts
import { gate } from "./analytics-gate.js";
import { BASELINE_CONFIG, HARNESS_FIXTURES } from "./harness-loop-fixtures.js";

test("the suite has the wake-grammar fixture plus ≥2 new code-path fixtures", () => {
  const heldIn = HARNESS_FIXTURES.filter(f => f.split === "held-in");
  expect(heldIn.length).toBeGreaterThanOrEqual(3);
  expect(HARNESS_FIXTURES.some(f => f.split === "held-out")).toBe(true);
  expect(new Set(HARNESS_FIXTURES.map(f => f.id)).size).toBe(HARNESS_FIXTURES.length);
  expect(HARNESS_FIXTURES[0]!.id).toMatch(/^[0-9a-f]{40}$/);
});
test("gate(HARNESS_FIXTURES, BASELINE_CONFIG) accepts — the live tree reproduces every recorded baseline", () => {
  const r = gate(HARNESS_FIXTURES, BASELINE_CONFIG);
  expect(r).toMatchObject({ accepted: true, heldInResolved: true, heldOutRegressed: false });
});
test("a candidate that empties WAKE_PREFIXES fails held-in", () => { /* stubCandidate with extensions/lib/analytics.ts → WAKE_PREFIXES: [] */ });
test("a candidate that inverts a shell-guard decision fails held-in", () => { /* stubCandidate with extensions/lib/sleep-guard.ts returning !decision */ });
test("a candidate whose module will not load is rejected, not crashed (Review Focus #4)", () => {
  const r = gate(HARNESS_FIXTURES, { candidateDir: join(tmpdir(), "no-such-candidate-" + Date.now()) });
  expect(r.accepted).toBe(false);
  expect(r.heldInResolved).toBe(false);
  expect(r.heldOutRegressed).toBe(true);   // NaN counts as a regression, as the gate's rule says
});
test("gate: one evaluate call per fixture, the baseline objects untouched", () => { /* counter, mirrors analytics-gate.test.ts */ });
```

- [ ] **Step 2: Run test to verify it fails** — `bun test agent/extensions/lib/harness-loop-fixtures.test.ts` → FAIL: cannot find module `./harness-loop-fixtures.js`.
- [ ] **Step 3: Implement `harness-loop-fixtures.ts`** — `evaluate` is synchronous (the gate calls it exactly once), so candidates are loaded with `createRequire`, not `import()`. Only **pi-import-free** modules are eligible (state this in the header). Each fixture is `{ id: harnessFixtureId(rule, scope), split, trigger, baseline: { metric: 0, resolvedIds: [] }, evaluate }`; the metric is a distance, 0 = reproduced:
  - `wake-grammar` / `injected-wake-boundary` (held-in) and the other `FIXTURE_SPECS` scopes (held-out): load the candidate's `extensions/lib/analytics.ts`, walk each reused spec with the candidate's `segmentTasks`, `metric = |count − spec.expected|`.
  - `shell-guard-decision` / `firecrawl-search-keyless` (held-in): a 6-command corpus with the baseline `guardFirecrawlSearch` decisions recorded as literals; `metric = decisionDistance(candidate decisions, baseline)`.
  - `shell-sleep-guard-decision` / `sleep-in-shell` (held-in): the same over `guardShellSleep` with a 6-command corpus.
  - `run-id-grammar` / `run-id-acceptance` (held-out) and `wake-grammar` guards (held-out): recorded accept/reject corpora over `extensions/lib/run-identity.ts`.
  Any load failure returns `{ metric: Number.NaN, resolvedIds: [] }` — the gate's NaN rule does the rest.
- [ ] **Step 4: Run test to verify it passes** — also `bun test agent/extensions/lib/analytics-fixtures.test.ts` to prove the reused specs are unchanged.
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add deterministic code-path fixture suite"`.

### Task 5: Replay spec builder, corpus files, manifest

**Files:**
- Create: `agent/extensions/lib/harness-loop-replay.ts`
- Test: `agent/extensions/lib/harness-loop-replay.test.ts`

**Interfaces:**
- Consumes: `parseTranscript`, `segmentTasks`, `Task`, `TranscriptEntry`, `Opportunity`, `Metrics`, `computeMetrics`, `Usage` (`lib/analytics.ts`); `Split` (`lib/analytics-gate.ts`); `harnessFixtureId` (Task 4); `LoopPaths` (Task 1).
- Produces:
  - `interface ReplaySeed { request: string; project: string; userTurns: readonly string[] }`
  - `interface ReplayFixture { id: string; split: Split; trigger: string; seed: ReplaySeed; baseline: { score: number; criteria: readonly string[]; cost: number }; rubric: readonly string[] }`
  - `interface CorpusManifest { builtAt: string; sourceSessions: readonly string[]; fixtures: { id: string; split: Split; trigger: string; baselineScore: number }[] }`
  - `function sessionsUnder(sessionsDir: string): string[]` — sorted `<sessionsDir>/*/*.jsonl`
  - `function selectTasks(bySession: readonly { sessionFile: string; tasks: Task[] }[], devCount: number, heldOutCount: number): { dev: Task[]; heldOut: Task[] }`
  - `function replaySpecFromTask(task: Task, split: Split, trigger: string): ReplayFixture`
  - `function buildReplaySpecs(options: { agentDirPath: string; devCount: number; heldOutCount: number; findings?: readonly Opportunity[] }): ReplayFixture[]`
  - `function writeCorpus(paths: LoopPaths, fixtures: readonly ReplayFixture[], sourceSessions: readonly string[]): CorpusManifest` — `fixtures/<split>/<id>.json` + `fixtures/manifest.json`
  - `function readCorpus(paths: LoopPaths): ReplayFixture[]`
  - `function heldOutRefs(manifest: CorpusManifest, paths: LoopPaths): string[]` — every held-out id **and** its corpus path, the audit's `heldOutRefs` input (Task 2)
  - `function baselineCriteria(seed: ReplaySeed): string[]` — the per-fixture rubric, 3–5 lines, derived from the seed's request text

- [ ] **Step 1: Write the failing test** —

```ts
test("buildReplaySpecs reads real transcripts through the analytics parser: seed.request is the task's first user message", () => { /* write 2 sessions under a tmp agentDir/sessions/proj-a using analytics.test.ts's record builders */ });
test("selectTasks: dev and held-out are disjoint, and a small corpus returns what exists (no padding)", () => {
  const { dev, heldOut } = selectTasks(bySession(3 tasks), 2, 2);
  expect(dev).toHaveLength(2); expect(heldOut).toHaveLength(1);
  expect(dev.filter(t => heldOut.includes(t))).toHaveLength(0);
});
test("replaySpecFromTask: id is sha1(replay|<task.id>), userTurns drops wakes", () => {
  const spec = replaySpecFromTask(taskWithWake, "dev", "replayed from s1");
  expect(spec.id).toMatch(/^[0-9a-f]{40}$/);
  expect(spec.seed.userTurns).toEqual([]);          // the [on_halt] wake is not a user turn
});
test("writeCorpus → readCorpus round-trips; manifest lists ids, splits, triggers, baseline scores", () => { /* tmp LoopPaths */ });
test("heldOutRefs names both the id and the corpus path of every held-out fixture", () => { /* Review Focus #2's audit input */ });
test("buildReplaySpecs on an empty sessions dir returns [] and does not throw", () => expect(buildReplaySpecs({ agentDirPath: emptyTmpDir, devCount: 4, heldOutCount: 2 })).toEqual([]));
```

- [ ] **Step 2: Run test to verify it fails** — `bun test agent/extensions/lib/harness-loop-replay.test.ts` → FAIL: cannot find module.
- [ ] **Step 3: Implement** — `selectTasks` rule: order by `(sessionFile asc, startTs asc)`; dev = the first `devCount` tasks that have ≥1 `toolCall` and a request ≥20 chars; held-out = the next `heldOutCount` tasks after the dev cut, so the sets are disjoint by construction. `buildReplaySpecs` walks `sessionsUnder` → `parseTranscript` → `segmentTasks` (no second JSONL parser) and seeds baselines with `baseline.score = 0` / `baseline.cost = 0` (Task 6's baseline recording fills them from the live harness).
- [ ] **Step 4: Run test to verify it passes.**
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): build replay specs from real session transcripts"`.

### Task 6: Headless `pi -p` runner, judge scoring, metrics adapter, baseline recording

**Files:**
- Modify: `agent/extensions/lib/harness-loop-replay.ts`
- Test: `agent/extensions/lib/harness-loop-replay.test.ts`

**Interfaces:**
- Consumes: `ReplayFixture`, `CorpusManifest`, `writeCorpus` (Task 5); `TrialResult`, `MAX_WALL_MS`, `MAX_TURNS`, `TRIALS` (Task 1); `parseTranscript`, `segmentTasks`, `computeMetrics`, `isWake` (`lib/analytics.ts`); `piExecutable`, `BE_BUN_ENV` (`lib/runtime.ts`); `readSettingsKey` (`lib/settings.ts`).
- Produces:
  - `interface PiRunResult { stdout: string; stderr: string; code: number; killed: boolean }`
  - `type SpawnPi = (program: string, args: readonly string[], options: { cwd: string; env: Readonly<Record<string, string | undefined>>; timeoutMs: number }) => Promise<PiRunResult>`
  - `const defaultSpawn: SpawnPi` — `node:child_process` `spawn`, killed at `timeoutMs`, argv array (no shell)
  - `function replayArgs(spec: ReplayFixture, promptPath: string, modelRef: string, tools: readonly string[]): string[]`
  - `function parseJudgeReply(stdout: string, rubric: readonly string[]): CriterionOutcome[]`
  - `function tokensOfTranscript(entries: readonly TranscriptEntry[]): number`
  - `function metricsOfRun(transcriptPath: string, agentDirPath: string): { tokens: number; cost: number; taskCount: number }`
  - `function newestSessionFile(candidateDir: string, sinceMs: number): string | undefined`
  - `interface RunReplayOptions { trials: number; spawn: SpawnPi; modelRef: string; tools?: readonly string[]; maxWallMs?: number; maxTurns?: number; log?: (line: string) => void }`
  - `function runReplay(spec: ReplayFixture, candidateDir: string, options: RunReplayOptions): Promise<TrialResult[]>`
  - `function recordBaselines(paths: LoopPaths, fixtures: readonly ReplayFixture[], options: RunReplayOptions & { liveAgentDir: string }): Promise<CorpusManifest>`
  - `function frozenModelRef(agentDirPath: string): string` — `readSettingsKey("model", agentDirPath)` as a string, `""` when unset

- [ ] **Step 2 run first is Step 1's target; write the failing test:**

```ts
test("replayArgs: -p, the frozen model, the staged prompt file, never the prompt text on argv", () => {
  const args = replayArgs(spec, "/tmp/p/prompt.md", "m1", ["read", "bash"]);
  expect(args[0]).toBe("-p");
  expect(args).toEqual(expect.arrayContaining(["--model", "m1", "--tools", "read,bash"]));
  expect(args.at(-1)).toBe("@/tmp/p/prompt.md");
  expect(args.join(" ")).not.toContain("build the parser");   // the request crossed as a file
});
test("runReplay: trials runs, each isolated, scored into TrialResult", async () => {
  const spawns: { env: Record<string, string | undefined>; cwd: string }[] = [];
  const spawn: SpawnPi = async (_p, _a, o) => { spawns.push({ env: o.env as never, cwd: o.cwd }); stageTranscript(o.env.PI_CODING_AGENT_DIR!); return { stdout: JUDGE_OK, stderr: "", code: 0, killed: false }; };
  const trials = await runReplay(spec, "/tmp/cand", { trials: 3, spawn, modelRef: "m1" });
  expect(trials).toHaveLength(3);
  expect(new Set(spawns.map(s => s.cwd)).size).toBe(3);            // a fresh temp workdir per trial
  expect(spawns[0]!.env.PI_CODING_AGENT_DIR).toBe("/tmp/cand");    // the candidate harness, not the live tree
  expect(trials[0]!.criteria.every(c => c.pass)).toBe(true);
  expect(trials[0]!.completed).toBe(true);
});
test("a killed trial is completed:false with every criterion failed and its tokens charged (Review Focus #3)", async () => {
  const trials = await runReplay(spec, "/tmp/cand", { trials: 1, spawn: async () => ({ stdout: "", stderr: "", code: -1, killed: true }), modelRef: "m1" });
  expect(trials[0]).toMatchObject({ completed: false, tokens: 0, criteria: spec.rubric.map(id => ({ id, pass: false })) });
});
test("a non-zero exit and an unparseable judge reply fail closed, never a pass", async () => {
  const trials = await runReplay(spec, "/tmp/cand", { trials: 1, spawn: async () => ({ stdout: "the model rambled, no verdict json", stderr: "", code: 0, killed: false }), modelRef: "m1" });
  expect(trials[0]!.criteria.every(c => !c.pass)).toBe(true);
});
test("parseJudgeReply: a criterion the reply omits is a fail", () => expect(parseJudgeReply('{"c1":true}', ["c1", "c2"])).toEqual([{ id: "c1", pass: true }, { id: "c2", pass: false }]));
test("metricsOfRun sums tokens from usage and cost from computeMetrics, taskCount from segmentTasks", () => { /* transcript fixture as in analytics.test.ts */ expect(tokensOfTranscript(entries)).toBe(150); });
test("recordBaselines writes the manifest with each fixture's baseline score and cost", async () => { /* fake spawn → manifest.fixtures[0].baselineScore > 0 */ });
```

- [ ] **Step 2: Run test to verify it fails** — FAIL: `runReplay` is not defined.
- [ ] **Step 3: Implement** — per trial: `mkdtemp` a workdir, stage the prompt file (`seed.request` + `seed.userTurns` as numbered turns), spawn with env `{ ...process.env, ...BE_BUN_ENV, PI_CODING_AGENT_DIR: candidateDir, PI_SUBAGENT_RUN_ID: undefined }` and `cwd` = the workdir, `timeout: maxWallMs ?? MAX_WALL_MS`; then the judge is a **second** headless `pi -p` call (`--agent advisor`, read-only) given the rubric + the child's transcript path and asked for one JSON object `{"<criterion>": true|false}`; the transcript read is `newestSessionFile(candidateDir, startedAt)` → `metricsOfRun` (the session is kept inside the isolated candidate dir, so `--no-session` is deliberately **not** passed — there must be a transcript to measure). `frozenModelRef` reads the live settings so the model stays fixed across candidates.
- [ ] **Step 4: Run test to verify it passes.**
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add headless replay runner with judge scoring"`.

### Task 7: Loop driver with injectable seams

**Files:**
- Modify: `agent/extensions/lib/harness-loop.ts`
- Test: `agent/extensions/lib/harness-loop.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 1–3; `gate`, `Fixture`, `Config` (`lib/analytics-gate.ts`); `HARNESS_FIXTURES`, `harnessFixtureId` (Task 4); `readCorpus`, `heldOutRefs`, `ReplayFixture` (Task 5); `LiveScore`, `PromotionProvenance`, `IterationRecord`, `LoopState`, `FrontierRecord` (Tasks 1, 3).
- Produces:
  - `interface ProposerRequest { iteration: number; slug: string; frontierDir: string; candidateDir: string; devFixturesDir: string; sessionLogDir: string; history: readonly IterationRecord[]; findings: readonly Opportunity[] }`
  - `interface ProposerResult { mechanism: string; changed: readonly string[]; touched: readonly string[] }`
  - `type Proposer = (req: ProposerRequest) => Promise<ProposerResult>`
  - `interface EvaluatorRequest { candidateDir: string; fixtures: readonly ReplayFixture[]; trials: number; deterministic: readonly Fixture[] }`
  - `interface EvaluatorResult { gate: GateResult; live: LiveScore | null; trials: readonly TrialResult[]; cost: number }`
  - `type Evaluator = (req: EvaluatorRequest) => Promise<EvaluatorResult>`
  - `interface RunLoopOptions { agentDirPath?: string; liveAgentDir?: string; iterations?: number; trials?: number; weights?: Weights; apply?: boolean; restart?: boolean; maxBudgetUsd?: number; proposer: Proposer; evaluator: Evaluator; log?: (line: string) => void }`
  - `interface LoopSummary { startedAt: string; stoppedBy: "iterations" | "budget" | "model-ref-changed" | "error"; frontierId: string; frontierScore: number; iterations: IterationRecord[]; promoted: string[] }`
  - `async function runLoop(options: RunLoopOptions): Promise<LoopSummary>`
  - `function renderProposerPrompt(req: ProposerRequest, corpusPaths: { devDir: string }): string`
  - `function summarizeLoop(summary: LoopSummary, paths: LoopPaths): string`

- [ ] **Step 1: Write the failing test** — a temp agent dir (with `settings.json`, one `agents/worker.md`, one fixture corpus) plus a fake proposer and fake evaluator:

```ts
const harness = (opts: { proposer: Proposer; evaluator: Evaluator; restart?: boolean; iterations?: number }) => { /* tmp agentDir, loopPaths, runLoop over it, returns {summary, paths, states[]} */ };

test("an accepted candidate promotes: history, provenance, frontier and state all move", async () => {
  const { summary, paths } = await harness({ proposer: acceptedProposer, evaluator: greenEvaluator(0.8) });
  expect(summary.iterations[0]).toMatchObject({ iteration: 1, verdict: "promoted", gateAccepted: true });
  expect(readHistory(paths)).toHaveLength(1);
  expect(readProvenance(paths)).toHaveLength(1);
  expect(readProvenance(paths)[0]).toEqual({ id: expect.any(String), trigger: expect.any(String), effect: expect.any(String), filesChanged: ["agent/extensions/lib/analytics.ts"], before: expect.any(String), after: expect.any(String), at: expect.any(String) });
  expect(existsSync(join(paths.frontierDir, readState(paths)!.frontierId))).toBe(true);
  expect(existsSync(join(paths.iterationsDir, "iter01-add-a-wake-guard", "proposer_sessions"))).toBe(true);
});
test("without --apply the live tree is untouched; with apply:true the accepted diff is installed (spec: --apply is opt-in)", async () => {
  expect((await harness({ proposer: acceptedProposer, evaluator: greenEvaluator(0.8) })).liveFile()).toBe("original");
  expect((await harness({ proposer: acceptedProposer, evaluator: greenEvaluator(0.8), apply: true })).liveFile()).toBe("patched");
});
test("a rejection records a reason, leaves the frontier and the live tree alone", async () => { /* evaluator returns a score below incumbent+min_delta */ });
test("a frozen-path edit is rejected before the evaluator runs (Review Focus #1)", async () => {
  const { calls, summary } = await harness({ proposer: proposerEditing("agent/extensions/lib/analytics-gate.ts"), evaluator: greenEvaluator(0.99) });
  expect(calls).toHaveLength(0);                                    // no tokens spent on a rule violation
  expect(summary.iterations[0]!.verdict).toBe("rejected");
  expect(summary.iterations[0]!.reasons.join("|")).toContain("frozen");
});
test("a proposer that touched the held-out split is rejected before the evaluator runs (Review Focus #2)", async () => { /* proposerTouched(heldOutIds[0]) */ });
test("the incumbent is rescored under the current weights: a weight change cannot promote a worse harness", async () => { /* state weights costLambda 0.005, run with 0.5, candidate that won before now loses */ });
test("a resumed run continues the iteration number and frontier (Review Focus #5)", async () => {
  const first = await harness({ proposer: acceptedProposer, evaluator: greenEvaluator(0.8) });
  const second = await harnessWith(first.paths, { proposer: acceptedProposer, evaluator: greenEvaluator(0.9) });
  expect(second.summary.iterations[0]!.iteration).toBe(2);
  expect(readState(first.paths)!.iteration).toBe(2);
});
test("--restart archives and re-numbers from 1 (Review Focus #5)", async () => { /* restart:true after a promoted run → iteration 1, archive/ non-empty */ });
test("a changed model ref stops the loop with stoppedBy: model-ref-changed and names --restart", async () => {
  const { summary, log } = await harnessWithChangedModel({ proposer: acceptedProposer, evaluator: greenEvaluator(0.99) });
  expect(summary.stoppedBy).toBe("model-ref-changed");
  expect(log.join("\n")).toContain("--restart");
});
test("budget exhaustion stops the loop after the iteration that passes it", async () => { /* costs 8,8 → maxBudgetUsd 10 → stoppedBy "budget", iteration 2 present */ });
test("renderProposerPrompt: dev split path in, held-out ids and paths never in, the frozen + model-frozen rules stated", () => {
  const text = renderProposerPrompt(req, { devDir: "/p/fixtures/dev" });
  expect(text).toContain("/p/fixtures/dev");
  for (const ref of heldOutRefs) expect(text).not.toContain(ref);
  expect(text).toContain("one mechanism");
  expect(text).toContain("model");                       // the model-ref freeze is announced
});
test("summarizeLoop: one line per iteration, the frontier score, the provenance ids", () => { /* contains "iter01", "promoted", "frontier" */ });
```

- [ ] **Step 2: Run test to verify it fails** — FAIL: `runLoop` is not defined.
- [ ] **Step 3: Implement `runLoop`** — the spec's seven steps, in order: (1) `archiveForRestart` when `restart`; load state, else seed it with `frontierId = "base"`, `modelRefHash`, `weights`, and snapshot the live tree to `frontier/base/`, recording the incumbent's live evidence through `options.evaluator`; (2) refuse to continue when `modelRefHash` differs (`log` names `--restart`, `stoppedBy: "model-ref-changed"`); (3) per iteration `iterationSlug` → candidate = `snapshotTree(frontier/<id>, iterations/iterNN-<slug>/candidate)` → `proposer` → `auditCandidate` (with `heldOutRefs` from the manifest); a violation rejects before the evaluator runs → `evaluator({ candidateDir, fixtures, trials, deterministic: HARNESS_FIXTURES })` (the evaluator runs the deterministic gate first and returns `live: null` with no live spawns when it is red) → `decidePromotion` (`scoreLive(trials, weights)` vs `scoreLive(state.frontierEvidence, weights)` — the incumbent is always **rescored under the current weights**) → promote (snapshot to `frontier/<id>`, append provenance, `applyToLiveTree` only when `apply`) → `appendHistory` + `writeState` **before** the next iteration, so an interrupted loop resumes; (4) stop on the iteration cap, `maxBudgetUsd`, or a thrown error (a throw is logged as a rejection with the error message and stops the loop).
- [ ] **Step 4: Run test to verify it passes.**
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add the loop driver with proposer and evaluator seams"`.

### Task 8: Real proposer and evaluator (pi subagent + `pi -p` replay)

**Files:**
- Modify: `agent/extensions/lib/harness-loop-replay.ts`
- Test: `agent/extensions/lib/harness-loop-replay.test.ts`

**Interfaces:**
- Consumes: `Proposer`, `ProposerRequest`, `ProposerResult`, `Evaluator`, `EvaluatorRequest`, `EvaluatorResult`, `LiveScore` (Task 7); `renderProposerPrompt` (Task 7); `runReplay`, `parseJudgeReply`, `SpawnPi`, `defaultSpawn`, `frozenModelRef`, `metricsOfRun`, `newestSessionFile`, `ReplayFixture` (Tasks 5–6); `HARNESS_FIXTURES` (Task 4); `gate` (`lib/analytics-gate.ts`); `scoreLive`, `MAX_TURNS`, `TRIALS` (Task 1); `piExecutable`, `BE_BUN_ENV` (`lib/runtime.ts`).
- Produces:
  - `function piProposer(options: { spawn?: SpawnPi; agent?: string; tools?: readonly string[] }): Proposer` — the loop's pi subagent (`worker` by default), launched headless with `PI_CODING_AGENT_DIR` **left at the live tree** (the proposer edits the candidate copy on disk), its session log written into `req.sessionLogDir` as `proposer.jsonl` (prompt, events, final reply) and `touched` extracted from that log
  - `function pathsTouchedInLog(logText: string): string[]` — repo-relative paths appearing in the log's tool calls, `agent/`-prefixed
  - `function piEvaluator(options: { spawn?: SpawnPi; trials?: number; modelRef?: string }): Evaluator` — the deterministic `gate` stage first (free), the live `runReplay` split second, returning `{ gate, live, trials, cost }`
  - `const REPLAY_TOOLS: readonly string[] = ["read", "grep", "find", "ls", "bash", "edit", "write"]`

- [ ] **Step 1: Write the failing test** — every assertion runs against a **fake `SpawnPi`**, so the suite makes no live model calls:

```ts
test("piProposer: the prompt crosses as a file, the session log lands in the iteration dir", async () => {
  const captured: { args: readonly string[]; env: Record<string, string | undefined> }[] = [];
  const spawn: SpawnPi = async (_p, args, o) => { captured.push({ args, env: o.env as never }); return { stdout: "MECHANISM: added a wake guard\n", stderr: "", code: 0, killed: false }; };
  const res = await piProposer({ spawn })(req);
  expect(captured[0]!.args[0]).toBe("-p");
  expect(captured[0]!.args.at(-1)).toMatch(/proposer_prompt\.md$/);
  expect(existsSync(join(req.sessionLogDir, "proposer.jsonl"))).toBe(true);
  expect(res.mechanism).toBe("added a wake guard");
});
test("piProposer: changed = diffTrees(frontier, candidate); a proposer that changed nothing reports []", async () => { /* MECHANISM with no file edits → changed: [] */ });
test("piProposer: a killed child reports mechanism '' and one violation-shaped touched entry, not a throw", async () => { /* killed → resolves, never rejects */ });
test("pathsTouchedInLog prefixes agent/ and dedupes", () => expect(pathsTouchedInLog('read agent/extensions/lib/analytics.ts\nedit extensions/lib/analytics.ts')).toEqual(["agent/extensions/lib/analytics.ts"]));
test("piEvaluator: a red deterministic gate skips the live split and spends no tokens", async () => {
  const calls: string[] = [];
  const evalr = await piEvaluator({ spawn: killSpawn(calls) })({ candidateDir: brokenCandidate, fixtures: [spec], trials: 3, deterministic: HARNESS_FIXTURES });
  expect(evalr.gate.accepted).toBe(false);
  expect(evalr.live).toBeNull();
  expect(calls).toHaveLength(0);
});
test("piEvaluator: a green gate runs trials runs per fixture and scores them", async () => { /* 1 fixture, trials 3, staged transcripts */ expect(evaluatorResult.trials).toHaveLength(3); expect(evaluatorResult.live!.score).toBeGreaterThan(0); });
test("piEvaluator: the frozen model ref is the live settings' model, for every spawn", async () => { /* every captured spawn args contains ["--model", "m1"] */ });
```

- [ ] **Step 2: Run test to verify it fails** — FAIL: `piProposer` is not defined.
- [ ] **Step 3: Implement** — `piProposer` prompt = `renderProposerPrompt(req, { devDir })` staged at `<candidateDir>/.harness/proposer_prompt.md`; `mechanism` = the reply's `MECHANISM:` line (first line, trimmed, `""` when absent). `piEvaluator` returns `{ gate, live: null, trials: [], cost: 0 }` the moment the gate is red (spec: the live split runs only for candidates that pass it), and `scoreLive(all trials, weights)` otherwise.
- [ ] **Step 4: Run test to verify it passes.**
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add pi subagent proposer and replay evaluator"`.

### Task 9: CLI driver `scripts/harness-loop.ts`

**Files:**
- Create: `scripts/harness-loop.ts`
- Test: `scripts/harness-loop.test.ts`

**Interfaces:**
- Consumes: `runLoop`, `summarizeLoop`, `loopPaths`, `readState`, `readHistory`, `readProvenance`, `rollbackProvenance`, `DEFAULT_WEIGHTS`, `TRIALS`, `Weights` (`../agent/extensions/lib/harness-loop.js`); `HARNESS_FIXTURES` (`.../harness-loop-fixtures.js`); `buildReplaySpecs`, `writeCorpus`, `readCorpus`, `piProposer`, `piEvaluator`, `frozenModelRef` (`.../harness-loop-replay.js`); `agentDir()` (`.../lib/layout.js`); `gate` (`.../lib/analytics-gate.js`).
- Produces:
  - `interface CliOptions { command: "run" | "status" | "rollback" | "audit" | "fixtures"; iterations: number; trials: number; weights: Weights; apply: boolean; restart: boolean; devCount: number; heldOutCount: number; rollbackId?: string; agentDirPath: string; log?: (line: string) => void }`
  - `function parseCliArgs(argv: readonly string[]): CliOptions | string` — the usage string on any bad invocation
  - `const USAGE: string`
  - `interface CliDeps { proposer?: Proposer; evaluator?: Evaluator; runLoopImpl?: typeof runLoop }`
  - `function statusText(paths: LoopPaths): string`
  - `function fixturesText(manifest: CorpusManifest): string`
  - `function auditText(paths: LoopPaths): string`
  - `async function runCli(options: CliOptions, deps?: CliDeps): Promise<string>` — the text the entry point prints; it never writes outside `<agentDir>/analytics/`
  - `if (import.meta.main)` block writing the text to stdout, usage + `process.exit(2)` on a bad invocation (the `analytics-report.ts` entry-point shape)

- [ ] **Step 1: Write the failing test** —

```ts
test("parseCliArgs: every flag, with the spec's defaults", () => {
  const o = parseCliArgs(["run", "--iterations", "2", "--trials", "1", "--min-delta", "0.02", "--apply", "--restart", "--dev", "3", "--held-out", "2"]);
  expect(o).toMatchObject({ command: "run", iterations: 2, trials: 1, apply: true, restart: true, devCount: 3, heldOutCount: 2, weights: { allpassWeight: 0.5, costLambda: 0.005, minDelta: 0.02 } });
  expect(parseCliArgs([])).toMatchObject({ command: "status", trials: 3, apply: false, restart: false, weights: DEFAULT_WEIGHTS });
});
test("parseCliArgs: an unknown flag, a non-numeric count, a missing rollback id → the usage string", () => {
  for (const argv of [["--bogus"], ["run", "--iterations", "x"], ["rollback"]]) expect(typeof parseCliArgs(argv)).toBe("string");
});
test("runCli run: drives the loop through the injected seams and prints the summary", async () => { /* tmp agent dir, injected fake seams, no model calls */ });
test("runCli fixtures: the manifest's ids, splits, triggers, baseline scores", async () => { /* expect text contains "dev", "held-out", a 40-hex id */ });
test("runCli audit: the frozen list, the state layout, the leakage verdicts", async () => { });
test("runCli rollback <id>: restores the frontier named in provenance; an unknown id is an error line, not a crash", async () => { });
test("the CLI writes only under <agentDir>/analytics/meta-harness", async () => { /* snapshot the tmp tree's file list before/after a fake run and diff */ });
```

- [ ] **Step 2: Run test to verify it fails** — `bun test scripts/harness-loop.test.ts` → FAIL: cannot find module `./harness-loop.js`.
- [ ] **Step 3: Implement** — `USAGE = "usage: bun scripts/harness-loop.ts [run [--iterations N] [--trials 3] [--min-delta 0.01] [--apply] [--restart] [--dev N] [--held-out N] | status | rollback <id> | audit | fixtures]"`. `run` with no corpus builds one (`buildReplaySpecs` + `writeCorpus`, then `recordBaselines`) before the loop; `runCli` defaults `proposer`/`evaluator` to `piProposer()`/`piEvaluator()` and is the only place the real seams are wired.
- [ ] **Step 4: Run test to verify it passes.**
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add the run/status/rollback/audit/fixtures CLI"`.

### Task 10: `/harness-loop` command and docs

**Files:**
- Create: `agent/extensions/harness-loop.ts`
- Modify: `agent/extensions/AGENTS.md`
- Modify: `AGENTS.md`
- Test: `agent/extensions/lib/harness-loop.test.ts`

**Interfaces:**
- Consumes: `runCli`, `parseCliArgs`, `statusText`, `CliOptions` (`../../scripts/harness-loop.js`) — the same cross-directory import `agent/extensions/analytics.ts` already makes; `LoopSummary`, `summarizeLoop`, `loopPaths`, `agentDir()` (`./lib/harness-loop.js`).
- Produces:
  - `interface HarnessLoopContext { ui: { notify: (message: string, type?: "info" | "warning" | "error") => void } }`
  - `type CliDriver = (options: CliOptions) => Promise<string>`
  - `async function runHarnessLoop(arg: string, ctx: HarnessLoopContext, run: CliDriver): Promise<void>` — exported for the test, the `runAnalytics` pattern
  - `export default function (pi: ExtensionAPI)` registering `harness-loop`

- [ ] **Step 1: Write the failing test** (appended to `agent/extensions/lib/harness-loop.test.ts`, mirroring the `/analytics` block in `analytics.test.ts`):

```ts
test("a child context (PI_SUBAGENT_RUN_ID) registers nothing", () => { /* the analytics.test.ts env-capture/restore shape; expect(commands.size).toBe(0) */ });
test("the orchestrator registers /harness-loop", () => expect(commands.has("harness-loop")).toBe(true));
test("a bare /harness-loop shows status and never runs the loop", async () => {
  const calls: CliOptions[] = [];
  await runHarnessLoop("", ctx, async o => { calls.push(o); return "status text"; });
  expect(calls.map(c => c.command)).toEqual(["status"]);
  expect(notifies[0][0]).toBe("status text");
});
test("/harness-loop run --apply passes apply through to the driver", async () => { /* calls[0].apply === true */ });
test("an unknown argument notifies the usage warning and never runs the driver", async () => {
  await runHarnessLoop("--bogus", ctx, run);
  expect(notifies).toEqual([[expect.stringContaining("usage: /harness-loop"), "warning"]]);
});
test("a driver rejection notifies the error and does not throw out of the command", async () => { /* run throws → notify type "error" */ });
```

- [ ] **Step 2: Run test to verify it fails** — `bun test agent/extensions/lib/harness-loop.test.ts` → FAIL: cannot find module `../harness-loop.js`.
- [ ] **Step 3: Implement `agent/extensions/harness-loop.ts`** — `if (process.env.PI_SUBAGENT_RUN_ID) return;` (orchestrator-only, the inverse of `todo.ts`); `description: "Evolve the harness: run | status | rollback <id> | audit | fixtures (orchestrator only)"`; the handler maps the arg through `parseCliArgs`, notifies the usage string on the `string` return, else notifies `await run(parsed)` inside a try/catch (the default driver is `runCli`; the arg string is split on whitespace into argv) that notifies `harness-loop: <message>` as `"error"`. Then the docs: one `agent/extensions/AGENTS.md` table row for `harness-loop.ts` (naming the orchestrator-only bail and the `/harness-loop` verbs) and three `lib/` rows for `harness-loop.ts`, `harness-loop-fixtures.ts`, `harness-loop-replay.ts` with their consumer lists (`module-graph.test.ts` re-derives them from the tree); one root `AGENTS.md` line naming the loop, its state dir `<agentDir>/analytics/meta-harness/` (gitignored by `/*/analytics/`), and the frozen-model rule.
- [ ] **Step 4: Run test to verify it passes** — `bun test agent/extensions/lib/harness-loop.test.ts agent/extensions/lib/harness-loop-fixtures.test.ts agent/extensions/lib/harness-loop-replay.test.ts scripts/harness-loop.test.ts`.
- [ ] **Step 5: Commit** — `git commit -m "feat(harness-loop): add the /harness-loop command and document it"` (docs changes ride in this commit).

## New Files

- `agent/extensions/lib/harness-loop.ts` — pure core: state/candidate types, paths, scoring, promotion, frozen-path/leakage audit, snapshot/diff/apply/rollback, state/history/provenance I/O, `runLoop`, proposer-prompt renderer, summary.
- `agent/extensions/lib/harness-loop.test.ts` — core suite; also tests the `/harness-loop` command imported from `../harness-loop.js`.
- `agent/extensions/lib/harness-loop-fixtures.ts` — the deterministic suite as `Fixture[]` over candidate code paths, consumed by the existing `gate()`.
- `agent/extensions/lib/harness-loop-fixtures.test.ts` — its suite.
- `agent/extensions/lib/harness-loop-replay.ts` — replay spec builder, corpus/manifest I/O, headless `pi -p` runner, judge parser, metrics adapter, baseline recording, `piProposer`, `piEvaluator`.
- `agent/extensions/lib/harness-loop-replay.test.ts` — its suite (fake `SpawnPi` throughout).
- `agent/extensions/harness-loop.ts` — the `/harness-loop` orchestrator-only command.
- `scripts/harness-loop.ts` — the CLI driver.
- `scripts/harness-loop.test.ts` — the CLI integration suite.

## Verification

- Per task: `bun test agent/extensions/lib/harness-loop.test.ts`, `bun test agent/extensions/lib/harness-loop-fixtures.test.ts`, `bun test agent/extensions/lib/harness-loop-replay.test.ts`, `bun test scripts/harness-loop.test.ts` (always by explicit path — a bare `bun test` sweeps the vendored suites).
- Whole feature: `./scripts/check.sh` — every `*.test.ts` discovered, every `tsconfig` scope typechecked, every top-level extension imported (this is what proves `agent/extensions/harness-loop.ts` is not startup-fatal).
- Spec acceptance criteria, checked by named tests: (1) `gate(HARNESS_FIXTURES, BASELINE_CONFIG)` accepts, a broken candidate fails held-in, a held-out regression rejects, ≥3 held-in fixtures covering the wake-grammar case + 2 code paths → Task 4; (2) a full iteration end-to-end with a fake proposer/evaluator covering state, history, provenance, promotion, rejection, leakage rejection, frozen rejection, rollback → Tasks 3, 7; (3) the headless runner against a candidate agent dir in a temp env, with a stubbed replay → Task 6; (4) `/harness-loop` + `scripts/harness-loop.ts` expose run/status/rollback/audit and the command is orchestrator-only → Tasks 9, 10; (5) resume continues numbering/frontier, `--restart` archives and resets → Tasks 3, 7.
- Manual smoke (post-merge, costs real tokens, opt-in): `bun scripts/harness-loop.ts fixtures` → inspect the manifest; `bun scripts/harness-loop.ts run --iterations 1 --trials 1` → one iteration summary; then `bun scripts/harness-loop.ts rollback <id>` and confirm the live tree is byte-identical to its pre-run state (`git status --porcelain` clean under `agent/`).

## Risks

- **Candidate module loading is synchronous** (`createRequire`, because `Fixture.evaluate` is sync per the existing gate contract). Required `.ts` is transpiled by bun; a candidate module that imports `@earendil-works/pi-*` will not resolve outside pi's alias map, so the fixture suite is restricted to pi-import-free modules (documented in the fixture file header). Adding a pi-importing module to the suite needs a sync-load shim — out of scope here.
- **Replay keeps the session** (deliberately not `--no-session`, unlike `ralph-loop/gate.ts`) so per-task analytics can be read back. The isolation is `PI_CODING_AGENT_DIR=<candidateDir>` + a temp `cwd`, so the live tree's `sessions/` is untouched; if pi's session layout changes, `newestSessionFile` is the single place to fix.
- **Judge noise.** `trials = 3` and `min_delta = 0.01` are the spec's chosen guards; a single noisy run cannot promote, but a run whose trials are all incomplete yields rates 0 and a negative cost term — it will be rejected, never promoted.
- **`--apply` writes the live agent tree** (only the named `filesChanged`, only after a promotion). It is opt-in, and `rollback <id>` is the documented way back; the previous frontier snapshot is never deleted. Recommend running the loop without `--apply` first.
- **Frozen paths are frozen by audit, not by filesystem permissions** — a candidate that edits `agent/extensions/lib/analytics-gate.ts` is rejected, and the live tree is untouched, but the candidate dir itself keeps the edit. Freezing is a promotion rule, not a sandbox.
- **Cost.** Every live iteration spends real tokens (`trials × fixtures` headless runs plus a judge each). The corpus stays small (`--dev`/`--held-out`), the deterministic gate short-circuits red candidates for free, and `maxBudgetUsd` stops the loop mid-run.