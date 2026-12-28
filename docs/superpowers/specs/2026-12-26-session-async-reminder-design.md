# Session-owned async reminder suppression

**Status: approved — planning requested by user**

## Intent

When the current pi session has asynchronous work in the background, do not automatically remind the orchestrator that it owes attention. Specifically:

- suppress kanban's automatic `agent_before_settle` reminder;
- pause automatic continuations from both `/ralph-loop` and `/ulw-loop`;
- cover direct subagents, nested subagents, health-check subagents, and pending `on_halt` watches owned by that session;
- resume only after all such work for that session is finished, including when a completion wake was dropped.

This is a reminder/pause feature, not a cancellation or resource-management feature.

## Goals

1. Use one session-scoped activity decision for kanban and ralph/ulw-loop so their behavior cannot diverge.
2. Isolate sessions in the same herdr pane across `/new`, `/resume`, and `/fork`; unrelated legacy runs and watches must not block a new session.
3. Handle `/reload`, process restart, nested delegation, silent completion, and dropped wakes without leaving the loop paused forever.
4. Preserve explicit tool behavior and ordinary local operation when there is no session-owned async work.

## Non-goals

- Do not cancel subagents or `on_halt` processes, and do not change their wake delivery contract.
- Do not suppress reminders for foreign sessions or old records merely because they share a pane.
- Do not change the remote-resource-view work tracked separately on k24.
- Do not introduce a new remote tunnel or wire protocol.

## Current behavior and constraints

- `agent/extensions/lib/on-halt-watches.ts` is a process-wide `Set<string>` on `globalThis`; it has no session identity. `ralph-loop` snapshots it into `watchBaseline` and pauses only for ids outside that baseline.
- `subagent-runs/*/meta.json` has `ownerPane` and `parentRunId`, but no session id. A pane is reused across sessions, and nested runs are owned by their immediate parent's pane, so those fields cannot truthfully implement the requested session scope.
- `ralph-loop`'s baseline prevents one kind of lost-wake wedge but also violates the requested behavior when a loop starts while session-owned work is already pending. New nested/orphan/deferred completions can also finish without delivering a wake.
- A naive uncached scan of every run directory on every settle/footer/reconciler tick is too expensive. The probe needs session-keyed caching and active-candidate revalidation.
- A disk-only read can miss an in-flight launch before its metadata is written, and `.exit` can appear before the completion briefing is delivered.

## Approaches considered

1. **Process-wide live registry:** track subagent and watch transitions in one global registry. Small, but reload/restart restoration and session isolation require additional durable state.
2. **Disk probe over existing metadata only:** reuse run records and watches without schema changes. Rejected by architecture review: `ownerPane`/`parentRunId` and the process-wide watch set cannot identify the current session reliably.
3. **Hybrid live plus disk:** useful for in-flight launches, but a full hybrid without session tags still has the ownership flaw and adds more state.

## Chosen approach

Use a **session-tagged, disk-backed probe with a minimal in-flight overlay**, plus bounded reconciliation in ralph/ulw-loop. This retains existing run records as the durable source of truth while making ownership explicit and covering launches that have not reached disk yet.

Architecture review `sub-350e` selected Option A (pause for all pending session-owned work) and identified the session-tag requirement; this document incorporates that recommendation.

## Design

### 1. Add durable session ownership

- Add optional `rootSessionId?: string` to `RunRecord` in `subagent-herdr/rundir.ts`.
- At the root orchestrator, stamp the current pi session id from the extension context into each new run. Propagate it to direct and nested children through a process-stamped environment variable (for example `PI_SUBAGENT_ROOT_SESSION_ID`), through the existing child-environment/herdr delivery path, and to health-check runs. Nested descendants inherit the root id rather than replacing it with their immediate parent's id.
- Treat missing or malformed `rootSessionId` as legacy/absent at guarded readers. Existing records remain loadable, but are ignored by the session probe. Do not trust model-supplied values as ownership.
- Tag `on-halt` watch registry entries with the current session id. Preserve idempotent track/release behavior and provide a session-filtered view for the shared probe. Untagged legacy entries and entries for other sessions are not current-session work.
- Verify the actual session-id lifecycle for `/reload`, `/new`, `/resume`, and `/fork` before implementation; `/reload` must retain the same ownership identity, while a new session must not inherit the old one.

### 2. One session async probe

Create a shared extension-layer probe (with any required module-graph documentation updates) that returns pending session-owned async activity for the current session:

- include matching, tagged pending `on_halt` watches;
- include run records with a matching valid `rootSessionId`, `status === "running"`, no completion sidecar, and a finite `startedAt` within the existing defer window;
- include the minimal process-local in-flight launch overlay so a spawn not yet persisted cannot be missed;
- ignore foreign/legacy records, malformed or symlinked entries, terminal records, and expired defer records. Do not use the six-minute terminal-revival window as a session pause;
- fail open on corrupt/unreadable metadata rather than allowing a planted record to wedge the session;
- cache settled, foreign, and legacy results per session and revalidate only active/new candidates, avoiding an uncached full corpus scan on every tick.

The probe must distinguish activity kinds internally if needed to avoid collisions between watch ids and run ids, while exposing one boolean/pending-count decision to both consumers.

### 3. Kanban suppression

At the start of kanban's `agent_before_settle` handling, evaluate the same probe. If session-owned work is pending, return without calling `nudgeFor` and without mutating the nudge/dedupe state. Once activity reaches zero, the next settle may produce the normal unaccounted-card reminder.

### 4. Ralph/ulw-loop pause and reconciliation

- Remove the `watchBaseline` bypass from the pause decision: any pending session-owned async activity pauses, including work already running when the loop starts.
- While paused, maintain one bounded, unref'd reconciliation timer. Poll the shared probe and, after activity transitions to zero, wait a short grace debounce strictly longer than the subagent completion-coalesce window before resuming through the normal continuation path.
- Cancel the timer on `agent_start`, stop, and `session_shutdown`; check the pause epoch and queued messages before dispatching so a real wake cannot cause a double prompt.
- The timer is the fallback for dropped/silent wakes, not a replacement for normal wakes. Resume only after rechecking that no session-owned work remains.

### 5. Reload, restart, and stale state

- `/reload` with the same session id keeps tagged watches and records eligible; reconciliation handles a wake lost by the invalidated extension runtime.
- `/new`, `/resume`, and `/fork` use a new session id, so old watches and runs do not pause or suppress the new session.
- A process restart resuming the same session can still discover matching durable running records; missing global watch state must not cause a false resume while those records remain active.
- Completion sidecars, terminal status, malformed records, symlinks, and defer expiry must not leave stale pending activity.

## Verification required

Add focused tests for:

- pre-existing session-owned watches and subagents pausing at loop start;
- direct and nested descendants, including a parent finishing while a grandchild remains;
- foreign-session and legacy records/watches being ignored;
- `/new`, `/resume`, `/fork`, `/reload`, and same-session process restoration semantics;
- dropped-wake reconciliation and normal-wake debounce without duplicate continuations;
- kanban returning early without nudging or mutating `nudged` while pending, then reminding after zero;
- in-flight launches, `.exit` before briefing, corrupt metadata, symlinks, terminal records, and defer expiry;
- cached probe behavior avoiding repeated full-corpus scans.

Run the relevant focused Bun suites and typechecks, then the project check gate; attribute any pre-existing failures separately. No Docker verification is required unless the implementation changes containerized launch behavior.

## Open implementation details for the planner

- Exact session-id accessor and propagation points in the installed pi/extension APIs.
- The shared probe's file/module placement and consumer graph documentation.
- The existing completion-coalesce constant and safe poll/grace intervals.
- Backwards-compatible watch-registry API shape and cache invalidation across session changes.

These are implementation details to verify in a file-specific plan, not reasons to weaken the session-isolation or dropped-wake requirements.
