# Session-owned async reminder suppression Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Suppress kanban automatic reminders and pause both `/ralph-loop` and `/ulw-loop` while the current root pi session owns pending asynchronous work, then resume safely after all such work finishes.

**Architecture:** Stamp a validated root session id into herdr records and the existing child-environment path, and tag `on_halt` watches with that same identity. Share one global, session-keyed cached disk probe with an in-flight launch overlay between kanban and ralph/ulw; ralph/ulw use one unref'd reconciliation timer with a 1,500 ms grace period, strictly longer than the existing 1,200 ms completion-coalesce window.

**Tech Stack:** TypeScript on Bun and pi `ExtensionAPI`, `ctx.sessionManager.getSessionId()`, herdr `meta.json` and `.exit` sidecars, `globalThis` with `Symbol.for`, synchronous `node:fs` readers, Bun tests, and `tsc`.

**Spec:** `/home/joseph/.pi/docs/superpowers/specs/2026-12-26-session-async-reminder-design.md`

## Global Constraints

- Do not cancel subagents or `on_halt` processes, and do not change their wake delivery contract.
- Do not suppress reminders for foreign sessions or old records merely because they share a pane.
- Do not change the remote-resource-view work tracked separately on k24.
- Do not introduce a new remote tunnel or wire protocol.
- Existing records remain loadable; missing or malformed `rootSessionId` values are legacy/absent and are ignored by the session probe.
- Ownership comes from pi session context and process-stamped environment, never from model-supplied spawn parameters.
- `/reload` retains ownership identity; `/new`, `/fork`, and a resume of a different session must not inherit the old session's ownership.
- Use the existing `DEFER_MAX_MS` defer window; do not use the six-minute terminal-revival window as a session pause.
- Use one outstanding reconciliation timer at any instant, schedule at most one successor, and call `unref()` on every reconciliation timer handle.
- Set `RECONCILE_POLL_MS = 500` and `RESUME_GRACE_MS = NOTICE_COALESCE_MS + 300` (1,500 ms); the grace must remain strictly greater than `NOTICE_COALESCE_MS` (1,200 ms).
- Preserve existing uncommitted changes: do not reset, clean, checkout over, or stage unrelated files. Tests must restore environment variables, global registries, timers, and module mocks.
- No Docker verification is required unless containerized launch behavior changes; this plan does not change it.

## Review Focus

1. **Session identity confusion across `/new`, `/resume`, `/fork`, and nested run ids** — Task 1 Step 1 asserts new ids for `/new` and `/fork`, preservation when reopening the same session, and the root/nested startup/reload/session-replacement rules; Task 5 tests `nested loop uses inherited root session rather than child run id`.
2. **Legacy, foreign, corrupt, symlinked, terminal, or expired records wedging a session** — Task 3 tests `foreign, legacy, malformed, terminal, and expired records are ignored`, `corrupt and unreadable metadata fails open and a later valid record is revalidated`, and `symlinked run entries are ignored`.
3. **Launch, sidecar, and dropped-wake races** — Task 3 tests `in-flight overlay covers missing metadata and is removed on launch failure` and `sidecar ends disk activity even before the briefing is delivered`; Task 5 tests `dropped wake resumes once after grace` and `normal wake is debounced without a duplicate continuation`.
4. **Kanban dedupe mutation while suppressed** — Task 4 Step 1 asserts zero `nudgeFor` calls, no reminder, and a normal reminder on the next settle after zero.
5. **Stale timers, queued messages, and duplicate dispatch** — Task 5 tests `agent start, stop, and shutdown cancel reconciliation`, `queued messages and stale epochs cannot dispatch`, and `only one unref'd reconciliation timer exists`.

## Assumptions and blockers

- **Actual pi lifecycle correction:** `SessionManager.newSession` and `createBranchedSession` mint new ids, but `_loadEntries` preserves the id when an existing session file is reopened. Therefore `/resume` preserves identity when reopening the same session and changes it only when resuming a different session. The plan keys ownership by the actual `getSessionId()` result and tests both cases; it does not assume every `/resume` is a new session.
- **Reload decision resolved by advisor sub-847c:** preserve ralph-loop's existing teardown on `/reload` and process restart; do not add loop-state restoration. Reload tests assert stale-timer cancellation and that a subsequently started same-session loop rediscovers durable activity. Only an explicit user requirement for an active loop to survive `/reload` would change this scope.

### Task 1: Root session identity and herdr ownership

**Files:**
- Create: `agent/extensions/lib/session-identity.ts`
- Create: `agent/extensions/lib/session-identity.test.ts`
- Modify: `agent/extensions/subagent-herdr/rundir.ts`
- Modify: `agent/extensions/subagent-herdr/lib.ts`
- Modify: `agent/extensions/subagent-herdr/index.ts`
- Test: `agent/extensions/subagent-herdr/lib.test.ts`
- Test: `agent/extensions/subagent-herdr/wake.test.ts`
- Test: `agent/extensions/subagent-herdr/rundir.test.ts`
- Modify: `agent/extensions/AGENTS.md`

**Interfaces:**
- Consumes: `ctx.sessionManager.getSessionId()`, `getSessionFile()`, `SessionStartEvent.reason` and `previousSessionFile`, `process.env`, and the existing `buildChildEnv` → `createChildPane`/`splitPane` environment handoff.
- Produces:
  - `ROOT_SESSION_ENV = "PI_SUBAGENT_ROOT_SESSION_ID"`
  - `isSessionId(value: unknown): value is string`
  - `rootSessionIdForProcess(env: NodeJS.ProcessEnv, currentSessionId?: string): string | undefined`
  - `syncRootSessionForSessionStart(input: { env: NodeJS.ProcessEnv; reason: "startup" | "reload" | "new" | "resume" | "fork"; sessionId?: string; sessionFile?: string; previousSessionFile?: string }): void`
  - `RunRecord.rootSessionId?: string`
  - Trailing optional `rootSessionId` parameters on `buildChildEnv`, `launchAttempt`, and `launchRegisteredRun`, and trailing optional `fallbackSessionId` on `spawnRun(params, baseCwd, roots, fallbackSessionId?)`.

- [ ] **Step 1: Write the failing ownership tests.** In `session-identity.test.ts`, use a temporary real `SessionManager` to assert that `/new` and `/fork` produce different ids while reopening the same file preserves its id; assert the root/nested synchronization rules for startup, reload, same-file resume, different-file resume, new, and fork. In `lib.test.ts`, `wake.test.ts`, and `rundir.test.ts`, add tests named `herdr stamps direct, nested, and health-check records and child env without replacing nested root`, `legacy records and malformed inherited ids remain absent`, and `rootSessionId round-trips through meta.json`, asserting both persisted records and the environment delivered to herdr.

- [ ] **Step 2: Confirm the tests fail.** Run:
  ```sh
  bun test agent/extensions/lib/session-identity.test.ts agent/extensions/subagent-herdr/lib.test.ts agent/extensions/subagent-herdr/wake.test.ts agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/lib/module-graph.test.ts
  ```
  Expected: FAIL because `session-identity.js` and `rootSessionId` do not exist and the new module-graph row is missing.

- [ ] **Step 3: Implement `session-identity.ts`.** Mirror pi's `assertValidSessionId` grammar exactly in `isSessionId`. In `rootSessionIdForProcess`, a process with `PI_SUBAGENT_RUN_ID` uses only a valid inherited `PI_SUBAGENT_ROOT_SESSION_ID` and never substitutes its own run id; a root process prefers a valid current session id and uses the inherited value only when no current id is available. In `syncRootSessionForSessionStart`, a root process stamps the current valid id on startup/new/resume/fork and corrects a missing or different id on reload; a nested process retains its inherited id on startup, reload, and same-file resume, and stamps the new current id on new/fork/different-file resume. Invalid or missing current ids leave the environment unchanged.

- [ ] **Step 4: Propagate ownership through herdr.** Add `rootSessionId?: string` to `RunRecord` in `rundir.ts`. Pass the computed root id through `spawnRun` → `launchRegisteredRun` → `launchAttempt` → `buildChildEnv`, stamping it on every new direct, nested, and health-check record and forwarding `PI_SUBAGENT_ROOT_SESSION_ID` through the existing herdr `--env` path. Do not add a model-supplied ownership parameter and do not change remote-environment admission.

- [ ] **Step 5: Wire session-start synchronization.** Call `syncRootSessionForSessionStart` at the beginning of the existing `session_start` handler in `subagent-herdr/index.ts`, guarded so legacy test contexts cannot throw. Preserve the existing trust-notice behavior and child early return. Add the `session-identity.ts` row to `agent/extensions/AGENTS.md` with `subagent-herdr` as its consumer.

- [ ] **Step 6: Verify the task.** Run the Step 2 command again. Expected: PASS for the new identity, propagation, metadata, and module-graph tests.

### Task 2: Session-tagged `on_halt` watches

**Files:**
- Modify: `agent/extensions/lib/on-halt-watches.ts`
- Modify: `agent/extensions/on-halt.ts`
- Test: `agent/extensions/lib/on-halt-watches.test.ts`
- Test: `agent/extensions/lib/on-halt.test.ts`
- Modify: `agent/extensions/AGENTS.md`

**Interfaces:**
- Consumes: `rootSessionIdForProcess`, `ctx.sessionManager.getSessionId()`, and the existing `HaltEffects.onWatch`/`onSettle` hooks.
- Produces:
  - `trackWatch(id: string, rootSessionId?: string): void`
  - `pendingWatchIdsForSession(rootSessionId: string): string[]`
  - `Watchdog.watch(input: { command: string; cwd: string; timeoutMs: number; rootSessionId?: string })`
  - `HaltEffects.onWatch?: (id: string, rootSessionId?: string) => void`
- Keep `pendingWatchIds()` and idempotent `releaseWatch(id)` compatible with existing callers.

- [ ] **Step 1: Write the failing watch tests.** Add `tagged watches are filtered by root session and legacy or foreign entries are ignored`, `track and release remain idempotent with session tags and insertion order`, and `legacy Set registry entries remain readable but untagged` to `on-halt-watches.test.ts`. Add `on_halt tags local and remote watches with inherited root session`, `root orchestrator watch falls back to current session id`, and `nested watch without root metadata stays untagged` to `on-halt.test.ts`, asserting the id and root id seen by the watch hooks.

- [ ] **Step 2: Confirm the tests fail.** Run:
  ```sh
  bun test agent/extensions/lib/on-halt-watches.test.ts agent/extensions/lib/on-halt.test.ts
  ```
  Expected: FAIL because the session-filtered view and root-id watch input do not exist.

- [ ] **Step 3: Implement the tagged registry.** Keep `Symbol.for("dotpi.on-halt.watches")`, but store a map from watch id to optional root session id. Normalize an old `Set` into untagged entries so legacy ids remain readable but cannot match a session probe. Duplicate tracking must not replace an existing valid owner; release by id remains idempotent. `pendingWatchIdsForSession` returns only exact, valid root-session matches. Use `isSessionId` from `session-identity.ts` for validation and include that import in the module-graph update.

- [ ] **Step 4: Propagate the root id through `on_halt`.** Extend `HaltToolContext` with the optional session manager, compute the root id with `rootSessionIdForProcess(process.env, ctx.sessionManager?.getSessionId())`, and pass it in `watchdog.watch`. Forward it through `onWatchSafe` to `trackWatch` for both local and remote watchdogs. Preserve the existing track-before-settle and release-before-wake ordering.

- [ ] **Step 5: Update the module graph and verify.** Add `on-halt` to the `session-identity.ts` consumer row and describe the tagged registry in its existing row. Run:
  ```sh
  bun test agent/extensions/lib/on-halt-watches.test.ts agent/extensions/lib/on-halt.test.ts agent/extensions/lib/module-graph.test.ts
  ```
  Expected: PASS.

### Task 3: Shared session activity probe and launch overlay

**Files:**
- Create: `agent/extensions/lib/session-async.ts`
- Create: `agent/extensions/lib/session-async.test.ts`
- Modify: `agent/extensions/subagent-herdr/rundir.ts`
- Modify: `agent/extensions/subagent-herdr/index.ts`
- Test: `agent/extensions/subagent-herdr/rundir.test.ts`
- Test: `agent/extensions/subagent-herdr/wake.test.ts`
- Modify: `agent/extensions/AGENTS.md`

**Interfaces:**
- Consumes: `pendingWatchIdsForSession`, `isSessionId`, `listRunCandidateDirs`, `readRunRecordFromDisk`, `hasExitSidecar`, `deferWithin`, `DEFER_MAX_MS`, and `agentDir()`.
- Produces:
  ```ts
  interface SessionAsyncActivity {
    pending: boolean;
    count: number;
  }
  interface SessionAsyncProbeOptions {
    runsDir?: string;
    now?: number;
    listDirs?: typeof listRunCandidateDirs;
    readRecord?: typeof readRunRecordFromDisk;
    hasSidecar?: typeof hasExitSidecar;
  }
  probeSessionAsync(sessionId: string, options?: SessionAsyncProbeOptions): SessionAsyncActivity;
  beginSessionAsyncLaunch(input: {
    runId: string;
    rootSessionId?: string;
    dir: string;
    startedAt: number;
  }): symbol;
  endSessionAsyncLaunch(token: symbol): void;
  invalidateSessionAsyncRun(runId: string): void;
  resetSessionAsyncForTesting(): void;
  listRunCandidateDirs(bases: readonly string[]): Array<{ runId: string; dir: string }>;
  ```
- `listRunCandidates` must retain its existing return shape and behavior by reading records from `listRunCandidateDirs`.

- [ ] **Step 1: Write the failing probe tests.** In `session-async.test.ts`, add tests named:
  - `matching running records and tagged watches produce one session activity decision`
  - `direct and nested descendants stay pending after the parent finishes`
  - `health-check records are included only with the same root id`
  - `foreign, legacy, malformed, terminal, and expired records are ignored`
  - `corrupt and unreadable metadata fails open and a later valid record is revalidated`
  - `symlinked run entries are ignored`
  - `sidecar ends disk activity even before the briefing is delivered`
  - `in-flight overlay covers missing metadata and is removed on launch failure`
  - `watch and run ids with the same text count as distinct activity kinds`
  - `cache revalidates active and new candidates without rereading settled foreign or legacy records`
  - `cache is keyed by session and runs dir and cold restart rediscovers durable records`
  
  Assert exact pending counts and read counts: the first scan reads each candidate once; an immediate second probe rereads only active candidates; settled/foreign/legacy entries are not reread at the discovery interval; a new candidate is read once; an active status or sidecar change is visible on the next probe.

- [ ] **Step 2: Confirm the tests fail.** Run:
  ```sh
  bun test agent/extensions/lib/session-async.test.ts agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/subagent-herdr/wake.test.ts agent/extensions/lib/module-graph.test.ts
  ```
  Expected: FAIL because `session-async.js` and `listRunCandidateDirs` do not exist and the module-graph row is missing.

- [ ] **Step 3: Add the incremental run-directory reader.** In `rundir.ts`, export the existing `isRealDirectory` guard and add `listRunCandidateDirs`, using the existing `RUN_ID_PATTERN`, real-directory check, and first-base dedupe rule without reading metadata. Refactor `listRunCandidates` to call it and then `readRunRecordFromDisk`. Add tests proving real directories are admitted while symlinks and plain files are rejected and duplicate ids retain first-base behavior.

- [ ] **Step 4: Implement the shared cached probe.** Keep all state lazy under `Symbol.for("dotpi.session-async.probe")`; perform no filesystem work at module load. Key caches by `(sessionId, runsDir)`, so session changes cannot reuse another session's decision. Cache disk classifications as active, settled, foreign, legacy, or invalid/new. Revalidate active candidates on every probe through the real-directory check, record reader, sidecar reader, exact root-id match, `status === "running"`, and `deferWithin`. At most every 250 ms, enumerate directory names and read only unseen or invalid/new candidates; do not reread settled, foreign, or legacy records. Include live tagged watches and overlay entries on every call, with `watch:`, `run:`, and `launch:` keys so equal ids cannot collide and overlay/disk copies of one run deduplicate. Catch filesystem and metadata errors and return only the live watch/overlay activity rather than throwing or wedging.

- [ ] **Step 5: Wire the in-flight overlay.** At the start of `spawnRun`, before its first `await` and before `meta.json` is written, allocate the run id and call `beginSessionAsyncLaunch` with the computed root id, directory, and `startedAt`. Keep the token through the whole launch and call `endSessionAsyncLaunch(token)` in `finally`; a stale token must not remove a newer launch. Invalidate that run's cached classification on begin/end and from `saveMeta` so a newly stamped or transitioned record is re-read. An overlay entry is pending only for its matching valid root, within the defer window, and without a completion sidecar; launch failure must leave no stale overlay.

- [ ] **Step 6: Update the module graph and verify.** Add `session-async.ts` to `agent/extensions/AGENTS.md` with `subagent-herdr` as its initial consumer and describe the global carrier/cache/overlay. Run the Step 2 command again. Expected: PASS, including the symlink, cache, restart, and herdr wake tests.

### Task 4: Kanban early suppression

**Files:**
- Modify: `agent/extensions/kanban/index.ts`
- Create: `agent/extensions/kanban/async-suppression.test.ts`
- Modify: `agent/extensions/AGENTS.md`

**Interfaces:**
- Consumes: `rootSessionIdForProcess`, `probeSessionAsync`, and the current `ExtensionContext.sessionManager`.
- Produces: the existing kanban settle result only when `probeSessionAsync(...).pending` is false; no new public API.

- [ ] **Step 1: Write the failing kanban test.** In `async-suppression.test.ts`, create one actionable card and a watch tagged for the current root session. Spy on `nudgeFor` and invoke `agent_before_settle` while it is pending: assert no `nudgeFor` call, no returned entries, and no continuation. Release the watch and invoke the same settle again: assert the normal `kanban-reminder` and `continue: true`, proving the first return did not consume the `nudged` signature. Include a zero-activity control proving ordinary reminder behavior remains unchanged.

- [ ] **Step 2: Confirm the test fails.** Run:
  ```sh
  bun test agent/extensions/kanban/async-suppression.test.ts agent/extensions/kanban/gate.test.ts
  ```
  Expected: FAIL because the pending settle currently calls `nudgeFor` and emits/mutates the reminder state.

- [ ] **Step 3: Add the early probe.** Change the `agent_before_settle` handler in `kanban/index.ts` to accept `ctx` and, at its start, compute `rootSessionIdForProcess(process.env, ctx?.sessionManager?.getSessionId?.())` and call `probeSessionAsync`. Return immediately when it is pending, before the outcome check, `runInfos()`, `nudgeFor`, and `nudged.add`. Missing or invalid session context fails open to the existing behavior rather than throwing.

- [ ] **Step 4: Update the module graph and verify.** Add `kanban` to the `session-async.ts` consumer row. Run:
  ```sh
  bun test agent/extensions/kanban/async-suppression.test.ts agent/extensions/kanban/gate.test.ts agent/extensions/lib/module-graph.test.ts
  ```
  Expected: PASS.

### Task 5: Ralph/ulw pause and reconciliation

**Files:**
- Modify: `agent/extensions/ralph-loop/lib.ts`
- Modify: `agent/extensions/ralph-loop/index.ts`
- Test: `agent/extensions/ralph-loop/lib.test.ts`
- Create: `agent/extensions/ralph-loop/reconciliation.ts`
- Create: `agent/extensions/ralph-loop/reconciliation.test.ts`
- Create: `agent/extensions/ralph-loop/index.test.ts`
- Modify: `agent/extensions/AGENTS.md`
- Modify: `agent/extensions/ralph-loop/tsconfig.json`

**Interfaces:**
- Replace `SettleObservations.pendingWatchIds` with `pendingAsyncCount: number`; remove `LoopState.watchBaseline` and `armedWatchCount`. `settlePlan` returns `{ kind: "pause" }` whenever `pendingAsyncCount > 0`, before progress or completion handling. `statusLine(state, pendingAsync?)` uses a generic `⏸ async×N` marker so subagent-only pauses are not mislabeled as watches.
- Produce a testable reconciler:
  ```ts
  createAsyncReconciler(deps: {
    probe: () => SessionAsyncActivity;
    resume: () => void;
    hasPendingMessages: () => boolean;
    now: () => number;
    setTimer: (callback: () => void, delayMs: number) => { unref(): void };
    clearTimer: (handle: unknown) => void;
  }): {
    pause(epoch: number, activity: SessionAsyncActivity): void;
    settled(epoch: number, activity: SessionAsyncActivity): void;
    agentStart(epoch: number): void;
    cancel(epoch: number): void;
    isPaused(epoch: number): boolean;
  }
  ```
- Export `RECONCILE_POLL_MS = 500` and `RESUME_GRACE_MS = NOTICE_COALESCE_MS + 300`.

- [ ] **Step 1: Write the failing loop tests.** Update `lib.test.ts` to remove every `watchBaseline` fixture and the `armedWatchCount` suite; assert that pre-existing `pendingAsyncCount > 0` pauses even when present at loop start, zero continues, and completion does not bypass the pause. In `reconciliation.test.ts`, add `dropped wake resumes once after grace`, `normal wake is debounced without a duplicate continuation`, `activity reappearing during grace cancels resume`, `sidecar zero still waits for the completion-coalesce grace`, `agent start, stop, and shutdown cancel reconciliation`, `queued messages and stale epochs cannot dispatch`, and `only one unref'd reconciliation timer exists`. In `index.test.ts`, drive both `/ralph-loop` and `/ulw-loop` with pre-existing watches and runs, plus `nested loop uses inherited root session rather than child run id`, `reload cancels stale reconciliation and same-session restart rediscovers durable activity`, and `/new`, different-session `/resume`, and `/fork` isolation.

- [ ] **Step 2: Confirm the tests fail.** Run:
  ```sh
  bun test agent/extensions/ralph-loop/lib.test.ts agent/extensions/ralph-loop/reconciliation.test.ts agent/extensions/ralph-loop/index.test.ts
  ```
  Expected: FAIL because the new observation shape and reconciliation modules do not exist and the old baseline tests still describe the removed behavior.

- [ ] **Step 3: Implement the pure settle change.** In `ralph-loop/lib.ts`, remove `watchBaseline`, `armedWatchCount`, and `pendingWatchIds`; add `pendingAsyncCount` to `SettleObservations` and make the pause check use it. Update `statusLine` and its tests to the generic async marker while preserving iteration, stall, and verification formatting.

- [ ] **Step 4: Implement `reconciliation.ts`.** Import `NOTICE_COALESCE_MS` from `../subagent-herdr/release-ledger.js` for `RESUME_GRACE_MS`. Maintain one timer handle and one generation/epoch. While activity is pending, schedule the next 500 ms poll. On the first zero observation, record `zeroSince` once and schedule only the remaining grace through `RESUME_GRACE_MS`; do not extend the grace on every wake. At expiry, recheck the probe: pending work resumes polling, while zero work with no queued messages calls `resume` exactly once and deactivates the reconciler. `agentStart` and `cancel` clear the handle and invalidate the generation; stale callbacks do nothing. Call `unref()` on every handle and contain callback exceptions.

- [ ] **Step 5: Wire the loop without a second continuation path.** In `ralph-loop/index.ts`, remove `pendingWatchIds` and the `watchBaseline` initialization. Compute the active root id with `rootSessionIdForProcess(process.env, ctx.sessionManager.getSessionId())`, and add a loop epoch. Extract the existing settle body into `evaluateSettle(ctx, mode: "event" | "reconciler")`: event mode pauses on pending activity and, while already paused, calls `settled` and returns on zero; reconciler mode rechecks the probe and then applies the ordinary `settlePlan` side effects. The reconciler's `resume` callback invokes reconciler mode only after its epoch, queued-message, and zero-activity checks. `agent_start` cancels reconciliation and any stale queued continuation; stop, `session_shutdown`, and session replacement cancel and increment the epoch. `dispatchPrompt` must capture and check the epoch/session and recheck queued messages immediately before `pi.sendUserMessage`. Preserve the current reload teardown described in the assumptions rather than adding loop persistence.

- [ ] **Step 6: Update the module graph and verify.** Add `ralph-loop` to the `session-async.ts` consumer row and remove `ralph-loop` from the `on-halt-watches.ts` consumer row because the loop now uses the shared probe. Run:
  ```sh
  bun test agent/extensions/ralph-loop/lib.test.ts agent/extensions/ralph-loop/reconciliation.test.ts agent/extensions/ralph-loop/index.test.ts agent/extensions/lib/module-graph.test.ts
  ```
  Expected: PASS, including both loop commands, dropped and normal wakes, nested ownership, and session lifecycle cases.
- [ ] **Step 7: Include the reconciler in the typecheck scope.** Add `reconciliation.ts` to `agent/extensions/ralph-loop/tsconfig.json`'s explicit `include` list and update the ralph-loop file/import inventory. Run:
  ```sh
  cd agent/extensions/ralph-loop && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
  ```
  Expected: PASS.

### Task 6: Documentation and module-graph consistency

**Files:**
- Modify: `AGENTS.md`
- Modify: `agent/extensions/ralph-loop/AGENTS.md`
- Modify: `agent/extensions/subagent-herdr/AGENTS.md`
- Modify: `agent/extensions/kanban/AGENTS.md`
- Modify: `agent/extensions/AGENTS.md`

**Interfaces:**
- Consumes: the implemented module graph and the exact behavior introduced in Tasks 1–5; no runtime interface changes.

- [ ] **Step 1: Update the owning documentation.** In root `AGENTS.md`, replace the old start-baseline watch description with session-tagged watches and the shared probe. In `agent/extensions/AGENTS.md`, re-derive and update every row for `session-identity.ts`, `on-halt-watches.ts`, and `session-async.ts`, including consumers `subagent-herdr`, `on-halt`, `kanban`, and `ralph-loop`, and remove stale `ralph-loop`/`on-halt-watches` edges. In `ralph-loop/AGENTS.md`, update the settle-handler order, remove `watchBaseline`/`armedWatchCount`, document `pendingAsyncCount`, the 500 ms poll, 1,500 ms grace, epoch/cancellation rules, the reload teardown decision, and the new `session-identity`, `session-async`, and `release-ledger` imports/file inventory. In `subagent-herdr/AGENTS.md`, document `RunRecord.rootSessionId`, `PI_SUBAGENT_ROOT_SESSION_ID`, direct/nested/health-check propagation, the launch overlay, and cache invalidation. In `kanban/AGENTS.md`, document the early probe return before `nudgeFor` and `nudged` mutation. Do not change k24 or remote-resource-view documentation.

- [ ] **Step 2: Verify documentation and removal of the baseline.** Run:
  ```sh
  grep -R "watchBaseline" agent/extensions/ralph-loop
  bun test agent/extensions/lib/module-graph.test.ts
  ```
  Expected: no `watchBaseline` matches and PASS for the live-tree module-graph test.

## Final verification

Run all focused suites, then each affected typecheck scope, then the project gate:

```sh
bun test agent/extensions/lib/session-identity.test.ts agent/extensions/lib/on-halt-watches.test.ts agent/extensions/lib/on-halt.test.ts agent/extensions/lib/session-async.test.ts agent/extensions/lib/module-graph.test.ts
bun test agent/extensions/subagent-herdr/
bun test agent/extensions/kanban/lib.test.ts agent/extensions/kanban/gate.test.ts agent/extensions/kanban/async-suppression.test.ts
bun test agent/extensions/kanban/publish.test.ts
bun test agent/extensions/ralph-loop/
```

```sh
cd agent/extensions && subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/ralph-loop && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/kanban && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
```

```sh
./scripts/check.sh
```

Expected: all focused tests and all four typechecks pass. `scripts/check.sh` is also required; if it retains unrelated clean-HEAD failures (including the piProposer T8 assertion and the `isAgentPromptReady` export error), report them separately and do not claim a fully green project gate. Do not run Docker verification because no containerized launch behavior changes.
