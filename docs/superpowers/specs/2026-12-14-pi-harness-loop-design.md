# Pi Harness Loop — Design (2026-12-14)

## Intent and why

The analytics layer (2026-12-14-pi-analytics-design.md) already surfaces
opportunities — named-threshold rules over real session metrics — and has a
seed of an improvement loop: a pure two-split acceptance gate
(`agent/extensions/lib/analytics-gate.ts`) and a tiny fixture suite
(`agent/extensions/lib/analytics-fixtures.ts`) that validates one known
failure (the wake-grammar task-count distance) in code only.

What is missing is the *loop itself*, in the shape of Hugging Face's
Meta-Harness ("Don't Train the Model, Evolve the Harness"): hold the model
fixed, and let an automated proposer repeatedly rewrite only the harness
around it — read the run history and findings, copy the current frontier
harness and add one mechanism, evaluate the candidate, promote it only if
it beats the incumbent by a margin, log provenance, and keep a held-out
split that the proposer never touches.

For pi, the **harness** is the configuration tree around the frozen model:
agent definitions, skills, extension code, prompts and settings under the
agent directory. The loop's job is to make that tree measurably better on
real pi work, one promoted candidate at a time.

## Goals

1. An on-demand (not scheduled) loop driver: `/harness-loop` (orchestrator
   only) and `scripts/harness-loop.ts`, over one pure core library.
2. **Hybrid evaluation**:
   - every iteration is gated by cheap deterministic fixtures over harness
     code paths (fast, free, no model calls);
   - candidates that pass the deterministic gate are evaluated on a small
     **live replay split**: real session transcripts turned into replayable
     task specs, run headless (`pi -p`) in a sandbox against the candidate
     harness, graded by an LLM judge plus analytics metrics.
3. **Proposer is a pi subagent** (e.g. `worker`/`advisor`): reads the
   iteration history, findings, and recorded trajectories; copies the
   frontier harness into a candidate directory and applies one mechanism.
4. **Promotion gate** with a blended score and a minimum delta:
   `score = pooled_criterion_rate + allpass_weight * all_pass_rate
   - cost_lambda * cost_per_1M_tokens`; candidate must beat the incumbent
   (rescored under the current weights) by `min_delta` (default 1%).
5. **Two-split discipline**: dev fixtures are visible to proposer and
   evaluator; held-out fixtures are read only by the evaluator. A leakage
   audit rejects any iteration whose proposer session touched the held-out
   split.
6. **Provenance and rollback**: every iteration logged; every promotion has
   `{id, trigger, effect, filesChanged, before, after}` and can be rolled
   back by id.
7. Frontier/loop state persists across invocations (continue by default,
   `--restart` archives and re-numbers).

## Non-goals

- Changing model weights or model/agent model refs — the model is frozen.
- A benchmark created from scratch: fixtures are derived from real session
  transcripts already on disk, not synthetic tasks.
- Background/automatic triggering — the loop runs only when invoked.
- Broader refactors inside a candidate: one mechanism per iteration, small
  diffs, as the paper's proposals are.
- A general eval harness beyond this loop.

## Anti-goals

- Letting a candidate edit the loop's own machinery (gate, judge, fixture
  metadata, scoring weights, state files) to game promotion — frozen paths
  are rejected by the diff check.
- Promoting on a single noisy run: live scores average `trials` runs
  (default 3) and require `min_delta`.
- Rewriting the live agent tree without a frontier snapshot: promotion
  never destroys the state needed to roll back.

## Approaches

- **A — faithful sandboxed-replay loop (rejected).** Every iteration runs
  live replays against a candidate agent dir. Most faithful, but every
  iteration costs real model tokens and wall time.
- **B — deterministic replay only (rejected).** Replay transcripts through
  pure harness code paths only (no live model). Fast and free, but cannot
  measure prompt/skill/agent-text changes and most of the harness surface
  the video optimizes.
- **C — hybrid (chosen, 2026-12-14).** Deterministic fixtures gate every
  iteration; a small live `pi -p` replay split runs only for candidates
  that pass the deterministic gate, before promotion. Deterministic checks
  keep iterations cheap and safe while extension code evolves; live replay
  keeps the evaluation honest against real harness behaviour.

## What was decided (2026-12-14)

- Design/spec first, implementation after approval.
- Harness surface: extension code **and** the rest of the agent tree
  (agents, skills, prompts, settings) — except frozen paths.
- Evaluation: replay of real session transcripts (sampled from
  `sessions/`), with deterministic fixtures as the per-iteration pre-gate.
- Proposer: a pi subagent invoked by the loop driver.

## Architecture

```
agent/extensions/lib/
  harness-loop.ts          pure core: state types, scoring, promotion rule,
                           diff/frozen-path audit, fixture/replay contracts,
                           persistent state read/write, provenance/rollback log
  harness-loop-fixtures.ts deterministic fixture suite (code-path checks)
  harness-loop-replay.ts   replay spec builder (transcript → replayable task),
                           headless `pi -p` runner, judge scoring, metrics adapter
  analytics-gate.ts        existing two-split gate (reused for the deterministic stage)
agent/extensions/harness-loop.ts   `/harness-loop` orchestrator-only command
scripts/harness-loop.ts            CLI driver: run | status | rollback | audit
```

State lives under `<agentDir>/analytics/meta-harness/` (already gitignored by
`/*/analytics/`):

```
loop_state.json        { iteration, frontierId, modelRefHash, weights, startedAt }
frontier.json          { id, iteration, candidateDir, score, createdAt }
history.jsonl          one record per iteration (candidate, diff, gate results, score, verdict, cost)
provenance.jsonl       one record per promotion { id, trigger, effect, filesChanged, before, after }
iterations/iterNN-<slug>/
  candidate/           copy of frontier harness + proposed diff
  proposer_sessions/   logged subagent interaction (prompt, events, response)
  results.json         deterministic + live results, scores
fixtures/
  dev/  held-out/      replay specs + recorded baselines (born-ignored: derived from private transcripts)
  manifest.json        fixture ids, splits, triggers, seeds — the corpus metadata
frontier/<id>/         snapshot of the accepted harness tree (rollback source)
```

### Harness snapshot and candidate rule

- A frontier snapshot is a copy of the configurable agent tree: `agents/`,
  `skills/`, `extensions/` (code + manifests), prompt/config files, while
  **excluding** machine state (`sessions/`, `analytics/`, `subagent-runs/`,
  `*.jsonl`, secrets, auth stores, MCP auth) and frozen paths.
- Frozen paths (never editable by a candidate; diff audit rejects):
  `agent/extensions/lib/harness-loop*.ts`,
  `agent/extensions/harness-loop.ts`,
  `agent/extensions/lib/analytics-gate.ts`,
  `scripts/harness-loop*`, the fixture manifest and baselines,
  model-ref configuration (so the model stays fixed), and loop state.
- Every candidate is a copy of the current frontier snapshot plus the
  proposer's change; this makes wins compound and diffs reviewable.
- Proposer surface: the loop passes only the dev split path and the
  candidate dir. A post-session audit scans the proposer session log for
  held-out fixture ids/paths and for edits outside allowed/frozen paths;
  any hit rejects the iteration as a leakage/rule violation.

### Evaluation contracts

- **Deterministic fixture** (extends the existing `Fixture` shape in
  `analytics-gate.ts`):
  `{ id, split, trigger, baseline: { metric, resolvedIds }, evaluate(candidateDir) }`
  — `evaluate` dynamically imports the candidate module and runs a pure
  code-path check (wake-grammar task-count distance, shell-token/gate
  decisions, prompt-composition snapshots, …). `gate(fixtures, candidate)`
  accepts iff every held-in fixture resolves (matches baseline exactly) and
  no held-out fixture regresses. Cheap, runs every iteration.
- **Replay fixture**:
  `{ id, split, trigger, seed: { request, project, userTurns }, baseline: { score, criteria, cost }, rubric }`
  — derived by `harness-loop-replay.ts` from a sampled real session
  transcript (dev split: a handful of representative tasks covering the
  findings' failure modes; held-out: guard tasks never shown to proposer).
  `runReplay(fixture, candidateDir)` launches headless `pi -p` with
  `PI_CODING_AGENT_DIR=<candidateDir>`, an isolated temp workdir and
  session dir, budget caps (max wall time, tokens, turns), `trials` runs;
  scores each run with a judge subagent against the fixture's rubric plus
  the analytics engine's per-task metrics; aggregates the blended score.

### Scoring and promotion

```
score = pooled_criterion_rate
      + allpass_weight * all_pass_rate    (default 0.5)
      - cost_lambda * tokens / 1_000_000  (default 0.005)
```

- Candidate is **accepted** iff:
  1. deterministic gate passes (held-in resolves, held-out no regression); and
  2. live blended score (average of `trials`) ≥ incumbent's live score
     rescored under the same weights + `min_delta` (default 0.01); and
  3. frozen-path/leakage audit clean.
- Rejected candidates are logged with reason and never touch the frontier.
- On acceptance: the candidate snapshot becomes the new frontier
  (`frontier/<id>/`), the provenance record is appended, and — with
  `--apply` (or the command's apply mode) — the diff is installed into the
  live agent tree; the previous frontier stays available for rollback.
  Without `--apply` the promotion is recorded in state only.
- Incumbent is rescored under the current weights on every comparison so
  changing weights cannot promote a worse harness at a weight boundary.
- `loop_state.json` continues by default; `--restart` archives the old
  frontier/history/candidate results and re-numbers from iteration 1 (a
  different model/subset requires `--restart`, as in the paper).

### Loop driver

`runLoop({ iterations, maxBudget, apply, restart, log })`:

1. Load/create state and frontier (initial frontier = current live tree
   snapshot; baseline deterministic + live scores recorded on first run).
2. For each iteration:
   a. Build proposer prompt from frontier, recent history, open findings
      (opportunities), and recorded trajectories;
   b. Invoke a pi subagent as proposer (logged under
      `iterations/iterNN-<slug>/proposer_sessions/`) to produce a candidate
      copy;
   c. Run the leakage + frozen-path diff audit;
   d. Run the deterministic gate;
   e. If green and budget allows, run the live replay split (trials);
   f. Score, compare with incumbent, promote or reject, append history and
      provenance, update state;
   g. Stop on budget exhaustion, iteration cap, or error (state is flushed
      per iteration so an interrupted loop resumes cleanly).
3. Return a compact summary of the run (per-iteration verdicts, frontier
   score, provenance ids).

### Command surface

- `scripts/harness-loop.ts run [--iterations N] [--trials 3]
  [--min-delta 0.01] [--apply] [--restart] [--dev N] [--held-out N]`
  — the CLI driver; prints iteration summary lines and the frontier score.
- `/harness-loop [run [flags] | status | rollback <id> | audit | fixtures]`
  — orchestrator-only extension command (bails on `PI_SUBAGENT_RUN_ID`),
  calling the driver and notifying the compact summary, mirroring
  `/analytics`.
- `rollback <id>` restores the frontier snapshot recorded in provenance
  (and, with `--apply`, the live tree) and logs the rollback.
- `status` prints loop state, frontier score, iteration count, last
  verdicts.
- `fixtures` lists the manifest (ids, splits, triggers, baseline scores).

### Fixture derivation

`harness-loop-replay.ts` samples real sessions from
`<agentDir>/sessions/` (the existing transcript format, parsed by the
analytics engine's `parseTranscript` — no second parser), selects tasks
covering the open findings' failure modes for dev and a disjoint guard set
for held-out, and writes replay specs + recorded baselines under
`fixtures/`. Baselines come from running the live harness (frozen model,
current config) on each replay spec at corpus-build time; fixture ids use
the existing opportunity-id shape (`sha1(rule|scope)` style) so provenance
and findings line up.

## Constraints and limitations

- Live replay costs real tokens; the dev split stays small (representative
  coverage, not raw count) and budget caps apply. As the paper notes, a
  small dev split bounds what can be discovered — a larger dev set widens
  reach at proportional cost.
- Judge scoring is an LLM judge (rubric per fixture) and averages `trials`
  runs; single-run noise stays under `min_delta`.
- Non-deterministic replay: baselines are recorded per run environment and
  compared as scores, not transcript equality.
- Repo conventions apply: core in `agent/extensions/lib/` with `*.test.ts`,
  no startup-fatal parse errors, orchestrator-only command bails on
  `PI_SUBAGENT_RUN_ID`, machine state under the gitignored `analytics/` dir.
- One parser per format: replay/corpus code must reuse
  `parseTranscript`/`segmentTasks`/segment-time from the analytics engine.

## Acceptance criteria

1. `gate(FIXTURES, BASELINE)` accepts; a broken candidate fails held-in;
   held-out regression rejects — deterministic suite covers the existing
   wake-grammar fixture plus at least two more code-path fixtures.
2. Loop driver runs a full iteration end-to-end against a fake proposer and
   fake evaluator in tests: state, history, provenance, promotion,
   rejection, leakage rejection, frozen-path rejection, and rollback.
3. Live replay driver executes headless `pi -p` against a candidate agent
   dir in an isolated temp environment and produces a scored result (tested
   with a stub/limited replay).
4. `/harness-loop` and `scripts/harness-loop.ts` expose run/status/
   rollback/audit; command is orchestrator-only.
5. A resumed run continues iteration numbering and frontier; `--restart`
   archives and resets.
