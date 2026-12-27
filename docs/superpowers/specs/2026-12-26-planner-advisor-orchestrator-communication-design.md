# Planner–advisor–orchestrator communication design

**Status:** drafted for approval
**Date:** 2026-12-26

## Intent

A planner that submits a plan must remain in the same subagent session while the orchestrator reviews it. The orchestrator can reject the plan with feedback and receive a revised plan in that same session. A planner can ask the orchestrator for clarification and must consult the advisor when a plan becomes complicated across multiple systems or dependencies. The advisor can also initiate a message to the root orchestrator without waiting for the orchestrator to contact it first.

## Approved decisions

- Use the existing `subagent-herdr` run, pane, hold-open, notice, and `subagent_tasks` messaging seams. Do not add a parallel session/inbox broker.
- Scope is per-task review holds, not long-lived daemon sessions across unrelated user tasks.
- Plan approval uses a direct orchestrator `approve`/close action: clear the hold, settle the planner run as done, and close its pane without another planner model turn.
- Advisor-to-orchestrator messaging supports both fire-and-forget alerts and an explicit wait-for-orchestrator-reply mode.

## Goals

1. Submit a plan without closing the planner pane; keep the same planner run/context available for revisions.
2. Let the orchestrator approve, reject with feedback, ask questions, or cancel the held planner run.
3. Let the planner spawn and consult the advisor for multi-system/dependency complexity, and send questions back to the orchestrator while remaining reachable.
4. Let the advisor send an unsolicited message to the root orchestrator and optionally wait for a reply.
5. Reuse one planner run across revision rounds rather than creating duplicate runs.

## Non-goals and anti-goals

- No daemon planners/advisors that persist across unrelated user tasks.
- No arbitrary peer-to-peer mesh or new messaging protocol.
- No automatic plan approval and no planner implementation work; planner remains read-only.
- Never close a planner immediately after its submitted plan.
- Never create a fresh planner run for each revision.
- Never let the root orchestrator settle or close a foreign advisor pane owned by the planner.
- Never leave a held run without a timeout or owner-shutdown cleanup.

## Constraints

- Reuse existing `RunRecord`, pane, wake, and `subagent_tasks` paths; do not introduce a second registry or mailbox.
- Preserve existing wake delivery, cancellation, health-check, and orphan-cleanup behavior outside the new hold states.
- Planner and advisor remain read-only agents. Delegation and messaging do not grant file-writing tools.
- Holds are bounded per task and cleaned up on approval, cancellation, timeout, or owner session shutdown.
- Ownership remains authoritative: only the owning pane may settle a run; foreign notices may be read but must not trigger foreign lifecycle settlement.

## Approaches considered

### A. Extend `subagent-herdr` hold-open and notice routing — selected

Add a bounded review-hold marker alongside the existing enforcement-paused hold. Planner plan submission holds the existing run; orchestrator feedback arrives through `subagent_tasks(message)`; approval uses a direct close action. Planner can delegate to advisor, and advisor can use the existing root-directed report route.

### B. New persistent named-session/inbox broker — rejected

A separate registry and mailbox could support daemon sessions and arbitrary mesh messaging, but would duplicate pane launch, prompt readiness, wake steering, health checks, ownership, and orphan cleanup. It creates split-brain lifecycle risk and is unnecessary for the approved per-task scope.

### C. Prompt-only respawn per revision — rejected

Closing and relaunching the planner loses the same-session requirement and planner context. Prompt-only holds cannot override the existing clean-turn settlement in `child-done.ts` and `run-lifecycle.ts` without the hold seam.

## Design

### 1. Bounded hold state and planner entry

Add a per-run marker modeled on `enforcement-paused.json`, with a kind, creation/timeout, target, and ownership metadata:

- `plan-review`: a planner clean turn containing a plan `<result>`, or planner `subagent_done` with a plan, enters this hold automatically. The plan body is included in the report notice while the run remains `running`; no new terminal-only transcript extraction is required. Ordinary orchestrator messages deliver feedback without releasing the hold; a revised plan refreshes the same hold.
- `reply-wait`: `subagent_report(..., wait: true)` creates this hold for either a parent-directed planner question or an orchestrator-directed advisor message. The designated next reply releases the hold.

Integrate the marker with `completionSignal`, `run-evidence.ts`, and `child-done.ts:onAgentEnd` so a live held pane is not settled or closed. A dead pane still settles through the existing completion evidence path.

Use the existing `DEFER_MAX_MS` bound as the hold TTL. A `plan-review` timeout becomes `cancelled` with a review-timeout diagnostic; it must never auto-approve the plan. A `reply-wait` timeout becomes `cancelled` with a reply-timeout diagnostic. The owning pane performs timeout and `session_shutdown` cleanup for its own held runs. The root orchestrator does not mutate a foreign advisor hold during its own shutdown.

### 2. Orchestrator ↔ planner

The planner's submitted plan is delivered through the existing report/wake path while its run remains `running` and its pane open. The orchestrator can:

- send revision feedback or questions with `subagent_tasks(action: "message")`;
- approve with a new direct `subagent_tasks(action: "approve")` operation for held planner runs;
- cancel with the existing cancellation operation.

Approval is refused while the planner pane is mid-revision or has unfinished advisor/child spawns; it succeeds only when the planner is idle with no pending spawns. The planner remains in one run across revision rounds. Its agent instructions must be updated from the current one-shot/non-interactive assumption to support review feedback and planner-to-orchestrator questions through `subagent_report`.

### 3. Planner → advisor consultation

Grant planner the existing `subagent` and `subagent_tasks` tools and allow `planner` in advisor's `callable_by`. The planner must consult advisor when the plan spans multiple systems or has dependency/ordering risk. Advisor remains read-only and normally answers through the existing parent notice path. A consultation is a normal nested run, not a daemon session; the planner can message a still-running advisor when back-and-forth is needed.

### 4. Advisor → root orchestrator

Extend `subagent_report` with optional destination and wait options:

- default: send to the parent, preserving current behavior;
- `to: "orchestrator"`: use the existing root-directed notice route so an advisor can message the root orchestrator unsolicited;
- `wait: true`: create a `reply-wait` hold for the selected destination.

For an orchestrator-directed reply-wait, only the root orchestrator's reply releases the hold: the root sends the normal `subagent_tasks(message)`, and the advisor clears its own marker when it receives that reply. The root does not mutate the foreign run directory. A message from the advisor's owning planner does not release a root-directed reply-wait.

The root orchestrator adopts the advisor run record from the notice and may reply with `subagent_tasks(message)`. It must not settle or close the foreign advisor pane; the advisor's owning planner remains its lifecycle owner.

### 5. Ownership and duplicate prevention

Guard `release-ledger.ts` foreign-record lifecycle reads/settlement so an unsolicited advisor report cannot close the advisor pane out from under the planner. Apply the same ownership guard to foreign `subagent_tasks(cancel)` and `subagent_tasks(interrupt)`: the root may inspect and message an adopted foreign advisor but may not cancel or interrupt it; only its owning planner may do that.

Reuse the existing planner run for all revisions and the existing advisor run for a consultation; no new run is created for a message or approval.

## Affected areas

- `agent/extensions/subagent-herdr/child-done.ts`
- `agent/extensions/subagent-herdr/run-lifecycle.ts`
- `agent/extensions/subagent-herdr/run-evidence.ts`
- `agent/extensions/subagent-herdr/release-ledger.ts`
- `agent/extensions/subagent-herdr/rundir.ts`
- `agent/extensions/subagent-herdr/index.ts`
- `agent/agents/planner.md`
- `agent/agents/advisor.md`
- Focused herdr lifecycle, routing, ownership, and agent-frontmatter tests

## Verification required before implementation approval

1. Planner submits a plan: no `.exit` sidecar, pane remains open, orchestrator receives the plan notice.
2. Orchestrator sends revision feedback: same planner run receives it and can submit a revised plan without duplication.
3. Direct approval: planner becomes done and its pane closes without another planner turn; approval is refused while revision or child spawns are active.
4. Planner spawns advisor; advisor can report to planner and to root orchestrator.
5. Advisor default root message is fire-and-forget; `wait: true` holds it until the root orchestrator reply, not a planner message.
6. Root orchestrator can message but cannot settle, cancel, or interrupt the foreign advisor pane.
7. Timeout becomes cancelled with a diagnostic; owner shutdown cleans up owned held runs without mutating foreign holds.
8. Focused herdr tests and `tsc -p agent/extensions/subagent-herdr/tsconfig.json` pass.

## Builder decisions left for the implementation plan

- Exact marker schema and hold/TTL helper placement.
- Exact `subagent_report` and `subagent_tasks` schema additions and validation.
- Test fixtures and the smallest safe patch sequence.
