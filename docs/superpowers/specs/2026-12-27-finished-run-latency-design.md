# Finished-run notice latency design

**Status:** approved
**Date:** 2026-12-27

## Intent

Finished subagent runs currently take ~1.3–2.0 s to reach the orchestrator, with a hidden 60 s race in the worst case. Reduce single finished-run delivery to roughly 50–200 ms and active fan-out delivery to roughly 250–400 ms, without breaking batching, dedupe, health-check pairing, ownership, pane closure, or the approved `plan-review`/`reply-wait` hold semantics.

## Approved strategy

User selected the advisor's recommended patch with **250–300 ms fan-out coalescing** (planner/implementer uses a 300 ms case; sole finished runs flush immediately).

1. **Sidecar-first settlement (mandatory prerequisite).** In `run-lifecycle.ts:readNow`, check the `.exit` sidecar before probing herdr. A sidecar is an unconditional completion signal; skip `closeQuietly` when the pane is already gone. This closes the race where a notice arrives before `closePane` finishes and causes a spurious "still working" wake plus a 60 s liveness-tick stall.
2. **Smart coalescing.** In `release-ledger.ts`, flush `done` notices immediately when no other owned running records remain. During active fan-outs, cap the notice coalescing window at 300 ms (down from 1,200 ms) so siblings still batch.
3. **Sidecar-only piggyback sweep.** During notice-driven `flushBatch`, fold in only sibling records that already have `.exit` on disk; leave full pane probing to `LIVENESS_BACKSTOP_MS`.

## Goals

- Immediate wake for a single/last finished child.
- Short bounded batching during active fan-outs.
- Remove the 60 s worst-case race.
- Preserve health-check pairing, dedupe, ownership, pane-close ordering, and hold behavior.

## Non-goals and anti-goals

- No new broker, socket subscription, or `fs.watch` layer.
- No `0 ms` bypass for all fan-out notices.
- No `rootNoticeRoute` for normal nested finished runs.
- No auto-approval of `plan-review` or release of `reply-wait` holds: held runs have no `.exit` sidecar.

## Approaches considered

- **Sidecar-first + smart coalescing + sidecar-only sweep — selected.** Smallest safe change; reuses existing lifecycle and ledger seams.
- **Unconditional 0 ms bypass** — rejected: loses fan-out batching and can split sibling completions into idle turns.
- **fs.watch/persistent socket subscriptions** — rejected for now: cross-platform and reconnect complexity for marginal gain beyond the normal path.

## Constraints

- Keep `LIVENESS_BACKSTOP_MS` as the full reconciliation backstop.
- Foreign records remain display-only and never trigger lifecycle reads/closes.
- Preserve all existing uncommitted work and commit only this feature's hunks in its isolated worktree.
- New tests must prove sidecar-first behavior even when herdr still reports working/idle/unreachable, immediate sole `done`, shortened fan-out batching/dedupe, and no settlement/close for held runs.

## Verification

- Unit tests in `run-lifecycle.test.ts`, `release-ledger.test.ts`, and `wake.test.ts` for the race, sole-vs-fan-out timing, dedupe, sidecar piggybacking, and held runs.
- Full `agent/extensions/subagent-herdr/` suite and `tsc -p agent/extensions/subagent-herdr/tsconfig.json`.
- Optional end-to-end timing check comparing `.exit` timestamp against orchestrator wake timestamp.
