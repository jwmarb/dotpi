# Pi Analytics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only analytics layer over pi's own transcripts — a pure engine, an HTML report, an `/analytics` command — plus a fixture-driven improvement loop that gates harness changes on held-out deltas.

**Architecture:** One pure engine in `agent/extensions/lib/analytics.ts` (transcript parser → task segmenter → interval-union segmenter → metrics → opportunities), a pure HTML renderer beside it, a bun driver script and an `/analytics` extension command as its two drivers, and a two-split gate over a fixture suite that validates config changes with provenance in an `analytics.json` sidecar.

**Tech Stack:** TypeScript, bun (`bun test`), pi extension API, `node:fs`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-14-pi-analytics-design.md`

## Global Constraints

- Engine and tests live in `agent/extensions/lib/`, discovered by `scripts/check.sh`; top-level `agent/extensions/*.ts` auto-load at startup; a parse error at load is startup-fatal.
- One parser per format: the analytics lib owns the session-JSONL reader; run dirs are read through `subagent-herdr/rundir.ts`, never re-parsed.
- Generated artifacts (report HTML, sidecar) are gitignored.
- Sample = everything on disk, rolling (no baked window); remote-tagged sessions included with a note; the analytics run's own session excluded.
- No RHAE in the headline: time and cost reported side by side.
- Report is self-contained offline HTML; inline SVG charts; two-to-three color palette; a visible source note per chart.

## Review Focus

- Malformed or truncated JSONL lines (crash tails) → the parser records an `unknown` entry and continues; it never throws. (Task 1)
- A session with no user messages → zero tasks, no NaN in any aggregate. (Task 2)
- A child run whose `.exit` sidecar is missing (killed/crashed) → its subagent interval caps at the task end. (Task 3)
- A genuine new user request mid-delegation starts a new task; the wake grammar must not swallow it. (Task 2)
- A first run with no prior sidecar → every opportunity is `new`, no crash. (Task 5)

## File Structure

- Create `agent/extensions/lib/analytics.ts` — engine: parser, segmenters, metrics, opportunities.
- Create `agent/extensions/lib/analytics.test.ts` — unit tests for the engine.
- Create `agent/extensions/lib/analytics-report.ts` — pure HTML renderer (metrics + opportunities + diff → HTML string).
- Create `agent/extensions/lib/analytics-report.test.ts` — renderer tests.
- Create `agent/extensions/lib/analytics-gate.ts` — two-split gate over the fixture suite.
- Create `agent/extensions/lib/analytics-gate.test.ts` — gate tests.
- Create `agent/extensions/lib/analytics-fixtures.ts` — the fixture suite (held-in + held-out task specs and expected segment outcomes under the baseline config).
- Create `agent/extensions/analytics.ts` — `/analytics` command; bails on `PI_SUBAGENT_RUN_ID`.
- Create `scripts/analytics-report.ts` — bun driver: engine + renderer → HTML + sidecar.
- Modify `agent/extensions/AGENTS.md` — one inventory line for the new extension.

## Tasks

### Task 1: Transcript parser

**Files:**
- Create: `agent/extensions/lib/analytics.ts`
- Test: `agent/extensions/lib/analytics.test.ts`

**Interfaces:**
- Produces: `parseTranscript(path: string): TranscriptEntry[]` — typed entries: `SessionHeader{ts}`, `ModelChange{ts, provider, modelId}`, `Message{ts, role, provider?, model?, usage?{input,output,cacheRead,cost,durationMs}, durationMs?, stopReason?}`, `ToolResult{ts, durationMs}`, `Compaction{ts}`, `Custom{ts, customType}`, `Unknown{line}`. Malformed lines become `Unknown`, never a throw.

- [ ] **Step 1: Write the failing test** — synthetic JSONL string covering a session header, an assistant message with `usage`, a toolResult, a compaction entry, and one malformed line; assert entry types and that the malformed line yields `Unknown`.
- [ ] **Step 2: Run it to verify it fails** — `bun test agent/extensions/lib/analytics.test.ts` — FAIL: `parseTranscript` not defined.
- [ ] **Step 3: Implement `parseTranscript`** — one pass per line, `JSON.parse` in a try/catch mapping to the union above.
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit** — `git add agent/extensions/lib/analytics.ts agent/extensions/lib/analytics.test.ts && git commit -m "feat(analytics): transcript parser"`.

### Task 2: Task segmenter

**Files:**
- Modify: `agent/extensions/lib/analytics.ts`
- Test: `agent/extensions/lib/analytics.test.ts`

**Interfaces:**
- Consumes: `parseTranscript` (Task 1).
- Produces: `WAKE_PREFIXES: readonly string[]` (the injected-message grammar: `"[subagent update"`, `"[on_halt]"`, ralph-loop and kanban injection prefixes) and `segmentTasks(entries: TranscriptEntry[]): Task[]` where `Task = {id: string, projectId: string, startTs: number, endTs: number, thinkTimeMs: number, entries: TranscriptEntry[]}`. A user message not matching `WAKE_PREFIXES` starts a new task; a task ends at the next non-wake user message or session end; `thinkTimeMs` = gap to the next task's start. Zero user messages → `[]`.

- [ ] **Step 1: Write the failing test** — one session: a user request, two injected wakes, and a genuine second user request mid-delegation; assert two tasks, correct boundaries, and `thinkTimeMs` on the gap. Second case: session with only injected messages → `[]`.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement `segmentTasks`** — walk entries, split on non-wake user messages.
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**

### Task 3: Interval-union segmenter

**Files:**
- Modify: `agent/extensions/lib/analytics.ts`
- Test: `agent/extensions/lib/analytics.test.ts`

**Interfaces:**
- Consumes: `Task` (Task 2).
- Produces: `segmentTime(task: Task): Segments` where `Segments = {modelMs, toolMs, subagentMs, compactionMs, gapMs}`. Intervals: model = assistant-message `durationMs` spans; tool = toolResult `durationMs` spans; subagent = the `subagent` tool-call ts → child `.exit` ts, **capped at the task end when the sidecar is missing**; compaction = compaction-entry ts deltas. Union of intervals with precedence subagent > model > tool on overlap; `gapMs` = task wall time − union.

- [ ] **Step 1: Write the failing test** — overlapping model/tool/subagent intervals (sums exceed wall time) → union ≤ wall time, precedence honored; a subagent run with no `.exit` sidecar → interval capped at task end.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement `segmentTime`** — interval collection, precedence-ordered merge.
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**

### Task 4: Metrics and opportunities

**Files:**
- Modify: `agent/extensions/lib/analytics.ts`
- Test: `agent/extensions/lib/analytics.test.ts`

**Interfaces:**
- Consumes: `Task`, `Segments` (Tasks 2–3); subagent runs via `subagent-herdr/rundir.ts`.
- Produces: `computeMetrics(tasks: Task[], runs: SubagentRun[]): Metrics` — per-task totals with child time/cost rolled into the parent, model-comparison rows attributing child segments to the child's model, cost, cacheRead share, per-project rows, sample sizes; and `opportunities(metrics: Metrics): Opportunity[]` with stable IDs (sha1 of rule + scope — the sample window rides on the row as sidecar data, so a rolling sample's endTs does not rotate every id) and named threshold constants (`GAP_SHARE_MAX`, `TOOL_SHARE_MAX`, `CACHE_READ_MIN`, …).

- [ ] **Step 1: Write the failing test** — fixture tasks/runs → expected metric values (child rollup, model attribution) and expected opportunity IDs; second run with identical input → same IDs (stability).
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement `computeMetrics` and `opportunities`.**
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**

### Task 5: Sidecar read/write/diff

**Files:**
- Modify: `agent/extensions/lib/analytics.ts`
- Test: `agent/extensions/lib/analytics.test.ts`

**Interfaces:**
- Produces: `readPriorSidecar(path): PriorReport | null` (null when absent), `writeSidecar(path, metrics, opportunities): void`, `diffOpportunities(prior, current): {open: Opportunity[], closed: Opportunity[], fresh: Opportunity[]}[]` keyed by stable ID.

- [ ] **Step 1: Write the failing test** — missing file → `null` and all-`fresh` diff; a prior with one ID absent now → `closed`; a new ID → `fresh`.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**

### Task 6: HTML renderer

**Files:**
- Create: `agent/extensions/lib/analytics-report.ts`
- Test: `agent/extensions/lib/analytics-report.test.ts`

**Interfaces:**
- Consumes: `Metrics`, `Opportunity[]`, diff (Tasks 4–5).
- Produces: `renderReport(metrics: Metrics, opportunities: Opportunity[], diff: Diff): string` — self-contained HTML per the research report template: header with sample sizes, key findings, one section per axis, inline SVG bar charts with source notes, opportunities section showing open/closed/fresh, merged source list.

- [ ] **Step 1: Write the failing test** — render fixture metrics; assert `<h1>`, meta line with sample counts, `rect` count ≥ number of charts, a source note per chart, and open/closed/fresh labels.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement `renderReport`.**
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**

### Task 7: Driver script

**Files:**
- Create: `scripts/analytics-report.ts`
- Modify: `.gitignore` — ignore the generated report dir.

**Interfaces:**
- Consumes: Tasks 1–6 (engine + renderer + sidecar).
- Produces: `bun scripts/analytics-report.ts [--corpus DIR] [--out DIR]` — reads the corpus (sessions, subagent-runs, crashes), excludes the run's own session, writes `<out>/report-<date>.html` + `<out>/analytics.json`, prints both paths.

- [ ] **Step 1: Write the failing integration test** — run the driver against a fixture corpus in a tmp dir; assert both files exist, the HTML parses as HTML (contains `<h1>`), and the sidecar parses as JSON with a `tasks` array.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement the driver.**
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**

### Task 8: `/analytics` command

**Files:**
- Create: `agent/extensions/analytics.ts`
- Modify: `agent/extensions/AGENTS.md`
- Test: `agent/extensions/lib/analytics.test.ts` (command-registration test beside the engine)

**Interfaces:**
- Consumes: Tasks 1–7.
- Produces: `/analytics` — prints a compact summary (top segments, top opportunities, report path); `--report` runs the driver. Bails on `PI_SUBAGENT_RUN_ID` (orchestrator-only). One AGENTS.md inventory line.

- [ ] **Step 1: Write the failing test** — summary string built from fixture metrics contains the top segment and opportunity count; child context (`PI_SUBAGENT_RUN_ID` set) registers nothing.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement the extension.**
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit** — include the AGENTS.md line.

### Task 9: Two-split gate

**Files:**
- Create: `agent/extensions/lib/analytics-gate.ts`
- Test: `agent/extensions/lib/analytics-gate.test.ts`

**Interfaces:**
- Consumes: the fixture suite (Task 10), `Opportunity` IDs (Task 4).
- Produces: `gate(fixtures: Fixture[], candidate: Config): GateResult` where `GateResult = {accepted: boolean, heldInResolved: boolean, heldOutRegressed: boolean, provenance: {id, trigger, effect, rollback}[]}` — accepted only when held-in resolves AND held-out shows no regression; rejected candidates logged, baseline unchanged.

- [ ] **Step 1: Write the failing test** — candidate that resolves held-in but regresses held-out → `accepted: false`; candidate that resolves held-in with no regression → `accepted: true` with provenance.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement `gate`.**
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**

### Task 10: Fixture suite and loop wiring

**Files:**
- Create: `agent/extensions/lib/analytics-fixtures.ts`
- Modify: `agent/extensions/analytics.ts` (opportunities section reads the sidecar diff)

**Interfaces:**
- Consumes: Tasks 4, 5, 9.
- Produces: `FIXTURES: Fixture[]` — held-in cases targeting one known failure (the wake-grammar boundary: an injected wake miscounted as a task start) and held-out cases covering the other segment behaviors, each with its expected task count under the baseline config (v1's gate metric is the wake-grammar distance — the task count; `segmentTime`'s segments are carried by the spec, not measured); the report's opportunities section shows open/closed/fresh from the sidecar diff.

- [ ] **Step 1: Write the failing test** — `gate(FIXTURES, BASELINE)` accepts (baseline matches expectations); a candidate breaking the wake grammar fails held-in.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement the fixture suite and wire the diff into the report.**
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Commit.**