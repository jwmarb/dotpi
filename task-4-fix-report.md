# Task 4 fix report — k40 (on top of 19492e0)

Fixes the spec-review CRITICAL (non-atomic approve) and WARNING
(disk-only pending-spawn guard) from sub-8c78.

## Receipt

- files:
  - `/home/joseph/.pi/.worktrees/communication-task4-parent/agent/extensions/subagent-herdr/index.ts`
  - `/home/joseph/.pi/.worktrees/communication-task4-parent/agent/extensions/subagent-herdr/run-lifecycle.ts`
  - `/home/joseph/.pi/.worktrees/communication-task4-parent/agent/extensions/subagent-herdr/wake.test.ts`
  - `/home/joseph/.pi/.worktrees/communication-task4-parent/agent/extensions/subagent-herdr/run-lifecycle.test.ts`
  - `/home/joseph/.pi/.worktrees/communication-task4-parent/task-4-fix-report.md` (this receipt)
- checks:
  - `PI_CODING_AGENT_DIR="$PWD/agent" bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts agent/extensions/subagent-herdr/wake.test.ts` -> exit 0, 183 pass, 0 fail, 957 expect() calls (84 lifecycle + 99 wake, including 9 new lifecycle guard tests and 5 new wake race/visibility tests; all new tests were run red first: 9 lifecycle failures and 5 wake failures on the pre-fix code).
  - `PI_CODING_AGENT_DIR="$PWD/agent" agent/extensions/subagent-herdr/node_modules/.bin/tsc -p agent/extensions/subagent-herdr/tsconfig.json` -> exit 0.
  - `PI_CODING_AGENT_DIR="$PWD/agent" agent/extensions/subagent-herdr/node_modules/.bin/tsc -p agent/extensions/tsconfig.json` -> exit 0.
  - Ad-hoc typecheck of the two test files against the herdr tsconfig (tests are excluded from both repo tsconfigs) still reports only pre-existing error classes (`bun:test` untyped, herdr mock shadowing, `herdrState` inferred signatures); no errors in the new lifecycle-test lines, and the one wake-test error class hit by a new test is the same assignment pattern used throughout the existing suite.
- graded: none

## CRITICAL — approve guards now atomic with the serialized transition

- `run-lifecycle.ts`: `approve(rec, guard?)` gained an optional synchronous
  guard returning a refusal reason or `undefined`. Inside `serialize`, for a
  guarded approve: status/pane checks, a fast-path guard evaluation, the pane
  probe, and then an authoritative guard re-evaluation — with no `await`
  between the last evaluation and `finishDone`. A refusal, a non-idle/done
  probe, or a failed probe leaves the record unchanged and reports the reason
  on the new `RunObservation.refusal`. Concurrent cancels queue through the
  same `serialize` chain, so the approve either wins first or re-checks
  against the already-cancelled record. Unguarded `approve(rec)` keeps its
  historical running-only, no-probe behaviour (existing lifecycle tests pass
  unchanged).
- `index.ts` approve arm: all guards (ownership, running, pane, active
  plan-review, no reply-wait, no pending spawns) are now a single guard
  passed to `lifecycle.approve`, reading fresh disk state on every call and
  forcing a fresh run-candidate scan (`invalidateRunScan`) for the
  pending-spawn check. The dispatch reports `approved: true` only when
  `observation.transition` is `running -> done`; otherwise it refuses with
  `observation.refusal` and `approved: false`.

## WARNING — in-flight spawns visible to pending checks

- Persisting early was rejected: an existing test pins that a launching
  record has no `meta.json` until launch settles. Instead
  `allRunCandidates()` now appends this process's `launchingRunIds` records
  from the in-memory registry (deduped against the scan, live set, not the
  memo), so `pendingSpawnsOf` — via the lifecycle `hasPendingSpawns` effect,
  the evidence reader, and the approve guard — sees an in-flight child with
  its `parentRunId` stamp before any `meta.json` exists. No early `saveMeta`,
  no behaviour change for settled records.

## Assumptions

- The report path was given as `... task-4-fix-report.md`; placed at the
  worktree root and committed with the fix.
- The guard's fast-path pre-probe evaluation is advisory only; the
  post-probe evaluation is authoritative, matching the requirement that a
  change during `await probeAgent` is caught.
- `graded: none` — no reviewer/verifier was spawned per instructions.

## Noticed (not touched)

- `allRunCandidates`' memo can still go stale for meta.json writes by other
  processes between scans, except in the approve guard (which forces a
  fresh scan). The lifecycle `hasPendingSpawns` effect relies on the
  memo/saveMeta-invalidation behaviour as before.
