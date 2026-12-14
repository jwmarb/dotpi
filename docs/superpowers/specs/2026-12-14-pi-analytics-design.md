# Pi Analytics — Design (2026-12-14)

## Intent and why

Analytics for the pi coding agent: assess how pi performs on real usage and
surface opportunities for improvement. The headline metric is
**time-to-complete-task** — wall-clock from a user request to the agent
going quiet on it. Pi does not choose the model; the user does (LiteLLM /
fallback chain), and pi must optimize for whatever model it is given. A task
can take a day even at 1000 tk/s decode, so the report must show where the day
goes and which parts of it pi controls. Cost, reliability, and usage patterns
are secondary axes that explain the headline.

## Goals

1. Read-only analysis of what is already on disk: session JSONL transcripts,
   subagent run dirs, `crashes.json`. No new instrumentation, no second store.
2. Define "task" (turn) and decompose its wall time into segments: model/API
   time, tool time, subagent wall time, compaction time, unattributed gaps.
3. Compare task time across models (and mid-session model switches), showing
   what model choice does and what pi-side factors inflate time regardless of
   model.
4. A report with an explicit opportunities section: findings that suggest action.
5. Two drivers over one engine: a one-off script generating an HTML report (A),
   and an `/analytics` extension command printing a compact in-session summary
   (B).
6. The improvement loop: a fixture set of representative tasks, a replay driver under matched budget, a two-split acceptance gate (held-in resolves the weakness, held-out regresses nothing), and provenance per improvement (trigger + measured effect, stable ID, rollback).

## Non-goals

- Acting on findings beyond the gate: the loop applies the smallest accepted edit; broader refactors are follow-ups.
- A trends dashboard — the sidecar and fixture set are the store; a trend view is a follow-up.
- Price accuracy beyond the cost blocks the transcripts already record.
- New telemetry fields in pi itself.

## Anti-goals

- A second parser of the session JSONL (one parser per format).
- Widgets that break `fitLines`/`visibleWidth`.
- Gating `session.settle` (nudge, not gate).
- Presenting a two-week sample as a baseline.

## Constraints

- Repo conventions: engine in `agent/extensions/lib/` with a `*.test.ts`,
  discovered by `scripts/check.sh`; parse errors startup-fatal;
  orchestrator-only extensions bail on `PI_SUBAGENT_RUN_ID`; generated
  artifacts gitignored ("deleting costs nothing but a re-run").
- Sample: 54 session transcripts, 328 subagent runs, 14 projects,
  2026-11-29 → 2026-12-14. The report states sample sizes.
- Data on disk: entry types `session`, `model_change`, `thinking_level_change`,
  `message`, `custom`, `custom_message`, `context_edit`, `compaction`; message
  roles `system`/`user`/`assistant`/`toolResult`/`bashExecution`; assistant
  messages carry `provider`, `model`, `usage{input,output,cacheRead,cost,
  durationMs}`, `stopReason`, `durationMs`; toolResult entries carry
  `durationMs`; subagent runs have `meta.json` + `.exit` sidecar
  `{"type":"done","at":<ms>}`; `crashes.json`; custom types include
  `pi.virtual-model-state` (fallback probe state) and `om.observations.*`
  (trade journal) — neither is a task signal.

## Approaches

- **A — analysis engine + generated report (chosen, first).** Pure engine in
  `agent/extensions/lib/analytics.ts` (transcript parser, turn segmenter,
  metrics), driver script → dated self-contained HTML report, opened via
  `display_file`. Cheap, testable, zero runtime cost. Snapshot only.
- **B — `/analytics` extension command (chosen, second).** The same engine
  behind a command that prints a compact in-session summary plus the report
  path. Reusable, idiomatic; pays off only once the engine exists, so it
  follows A.
- **C — event store + dashboard (rejected for now).** Duplicates what
  transcripts already record; two readers of one format is this repo's known
  failure. Revisit if history is ever wanted.

The user chose A and B together (2026-12-14).

## What they decided

- Time-to-complete-task is the headline; every other axis explains it.
- Pi cannot pick the model; it must optimize for the model given, and the
  report compares task time across models.
- v1 includes the full improvement loop — fixture set, replay driver, matched-budget baseline, two-split acceptance gate, provenance with IDs and rollback (2026-12-14).

## What I decided (my calls — a builder may revisit)

- **Task = turn.** A turn starts at a user message and ends at the next user
  message or session end. Agent-side time = first user ts → last agent-entry ts
  in the turn. User think-time (gap between turns) is reported separately as a
  usage signal.
- **Segments.** Model/API: sum `durationMs` of assistant messages. Tool: sum
  `durationMs` of toolResult/bashExecution entries. Subagent: wall time from
  the `subagent` tool call to the child's `.exit`, capped at turn end (a child
  outliving the turn counts up to the wake). Compaction: ts deltas of
  `compaction` entries. Gap: turn time minus attributed. The report ranks
  segments by share.
- **Opportunities rules (initial, named constants).** High gap share → idle /
  waiting; high tool share → tool latency or retries; error/aborted
  `stopReason` rate; low cache-read share → prompt-cache config; cross-model
  task-time deltas; per-project cost outliers; high compaction counts.
- **Model attribution.** Group by assistant-message `provider`/`model`;
  `model_change` entries mark mid-session switches (73 across the corpus) —
  noted, not dropped.
- **Report.** Self-contained HTML with inline charts, generated to a gitignored
- **Task = a genuine user request, merged across the wakes it causes** (subagent updates, `[on_halt]`, ralph/kanban injections; prefix-matched; the grammar lives in the analytics lib, one parser). The headline is the task's day, not dispatch latency.
- **Segments = wall-clock interval union with precedence** (subagent > model > tool), not additive sums; Gap = unattributed wall time.
- **Child time and cost roll up into the parent task**; the model-comparison chart attributes child segments to the child's model.
- **No RHAE in the headline** — no human baseline on disk; time and cost side by side.
- **`/analytics` runs the engine live** (seconds), prints summary + report path.
- **Sample = everything on disk, rolling**; remote-tagged sessions included with a note; the run's own session excluded.
- **`analytics.json` sidecar** (per-task table) next to the HTML — the provenance store and the diff input.
  directory, opened via `display_file`. `/analytics` prints a text summary
  (top segments, top opportunities, report path).

## Research findings folded in (2026-12-14)

From four librarian investigations (full report: `~/reports/self-improving-harnesses.html`):

- **Time-to-complete-task is a weak improvement detector on its own.** Terminal-Bench 2.1, matched budget: automatic harness evolution lost to plain parallel sampling (69.7 vs 82.0 pass@1) and generalized flat (+0.0 held-out) (Wang et al., arXiv 2607.12227). The improvement signal is a **held-out delta against a matched-budget baseline**, never an absolute score — the analytics layer adds a re-run-and-diff.
- **Two axes, measured separately** (Lin et al. via Lil'Log): harness-updating (can the agent write a good edit?) vs harness-benefit (can it use one?). pi's failure mode is a knowledge base / skills that grow while task success stays flat — an absolute-time metric would not reveal it.
- **Per-component attribution** (AHE's 7 components): pi's equivalents are extensions (tools/middleware), skills, subagent config, prompts/KB. A single aggregate "pi" metric attributes nothing.
- **Provenance for every improvement** (Prime Agent's `/refine`): record trigger + measured effect per opportunity; smallest edit; rollback by ID; no numeric self-score is their gap — pi's opportunities section fills it.
- **Cost-normalize the headline**: RHAE = min(1.15, (a_human/a_agent)²) rewards cheap completion — the sharpest published analogue to time-to-complete-task (arXiv 2607.12227).
- **Acceptance gate**: two-split — a candidate change is accepted only if it resolves the weakness (held-in) and regresses nothing else (held-out).
- **Variance caveat**: two-run averages, gaps within run-to-run variance — repeats before deltas mean anything.


## Left to the builder

- Driver mechanism: `scripts/` wrapper vs a top-level extension with a
  `--report` flag vs a bun one-liner (auto-load takes only top-level `*.ts`;
  `lib/` is import-only).
- Chart and visual choices in the HTML.
- Threshold constants for the opportunities rules.
- Test strategy beyond unit tests of the parser/segmenter.