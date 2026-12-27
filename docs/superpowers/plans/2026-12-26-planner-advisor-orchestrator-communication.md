# Planner–Advisor–Orchestrator Communication Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the existing `subagent-herdr` hold, lifecycle, notice, and `subagent_tasks` seams so planners can submit plans for review, receive revisions in the same run, approve/close directly, delegate to advisors, and allow advisors to report to the root orchestrator with bounded reply waits.

**Architecture:** Extend `RunRecord`/run-dir contracts with a per-run `run-hold.json` marker holding `plan-review` and `reply-wait` entries. Integrate hold state into the one completion predicate and lifecycle transition writer; route all parent/child messages through the existing wake/notice and `subagent_tasks` paths. Parent-side ownership checks remain authoritative, and child-side handshake logic owns plan submission and reply release.

**Tech Stack:** TypeScript, Bun test, pi extension API, TypeBox tool schemas, herdr pane/run-dir conventions, existing `subagent-herdr` test harness.

**Spec:** `docs/superpowers/specs/2026-12-26-planner-advisor-orchestrator-communication-design.md`


## Global Constraints

- Reuse `RunRecord`, run-dir, pane, wake-notice, release-ledger, and `subagent_tasks` seams. Do not add a second registry, daemon session broker, mailbox, or messaging protocol.
- Scope is per-task review holds only. Every hold is bounded by `DEFER_MAX_MS` (75 minutes, defined in `agent/extensions/subagent-herdr/rundir.ts`).
- A hold timeout becomes `cancelled` with a diagnostic. It must never auto-approve a plan.
- Planner and advisor remain read-only. Add `subagent` and `subagent_tasks` to planner’s frontmatter; do not add file-writing tools to either agent.
- Only the owning pane may settle, cancel, interrupt, approve, time out, or clear a held run. The root orchestrator may read an adopted foreign advisor record and message it, but must not mutate its run directory, publish a lifecycle transition, close its pane, cancel it, interrupt it, or clear its hold.
- Direct approval closes the planner pane without another planner model turn and is refused while the planner pane is working, a reply-wait is active, a plan-review hold is absent, or unfinished child/staff spawns exist.
- Preserve all existing uncommitted user changes. In particular inspect `git diff -- <file>` before editing files already marked modified; never `git reset`, `git checkout`, `git clean`, stage, or commit anything. There are no commit steps in this plan; each task ends with a diff check and a test run.
- Every task is TDD: write the named failing test first, run the exact command, implement the named interface behavior, then run the same command to PASS.

## Review Focus

1. **Malformed or hostile `run-hold.json`** — a missing field, invalid `kind`/`target`, non-finite timestamp, or an overlong `timeoutAt` must never wedge a run or extend a hold past `createdAt + DEFER_MAX_MS`; malformed entries are ignored and the marker is normalized on read. Test in Task 1.
2. **Wrong-sender reply directives** — a planner message must not release an advisor’s root-directed `reply-wait`, a root message must not release a parent-directed wait, and arbitrary human/text input containing the reply prefix must not be swallowed or treated as a hold release. Test in Task 5 and Task 4.
3. **Revision/timeout/approval races** — a planner that is working, has a pending advisor/child spawn, still has a reply-wait, or has just timed out must not be approved or auto-completed; timeout must win as `cancelled` with a diagnostic. Test in Task 2 and Task 4.
4. **Foreign advisor notices and lifecycle calls** — an unsolicited advisor report or adopted foreign record must be displayed/messageable by the root but must not trigger `lifecycle.read`, settlement, health-check spawning, pane close, or `meta.json` mutation. Test in Task 3 and Task 4.
5. **Shutdown with mixed owned/foreign holds** — owner shutdown must clean up only own held runs and markers; the root must leave a planner-owned advisor record and its marker untouched during root shutdown. Test in Task 4.

## Execution adaptation (user-approved subagent-driven)

Implementation runs in `.worktrees/planner-advisor-orchestrator-communication` on branch `planner-advisor-orchestrator-communication`. Each checkpoint step means: inspect the named diff, stage only that task's files/hunks, and commit the task before review. These checkpoint steps supersede the plan's earlier no-commit wording for this isolated worktree only. The original checkout is not staged, committed, reset, cleaned, or checked out over.

## Assumptions

- One marker file, `run-hold.json`, stores `{ holds: RunHold[] }`; `plan-review` and `reply-wait` are separate entries so adding a clarification reply-wait does not erase an existing plan-review hold.
- `RunRecord.diagnostic?: string` is the persisted timeout/cleanup diagnostic field; absent on old records and ordinary cancellations.
- Reply authorization is carried as a strict `[subagent-reply] {json}` directive wrapped by `subagent_tasks(action: "message")` only when the target has an active `reply-wait`. Sender identity comes from the parent process’s `HERDR_PANE_ID`/`PI_SUBAGENT_RUN_ID`; no new broker is introduced. Ordinary messages remain byte-identical.
- `to: "orchestrator"` is available to any child that has `subagent_report` (planner needs it for clarification and advisor needs it for unsolicited root reports); `to` defaults to `"parent"`.
- Approval requires a `plan-review` hold and no active `reply-wait`, pending spawns, mid-revision pane, or foreign ownership; this prevents silently discarding an unanswered question during approval.
- The plan document is the only new implementation-adjacent file; no production file is newly created.

## Plan

### Task 1: Hold and reply-directive contract

**Files:**
- Modify: `agent/extensions/subagent-herdr/rundir.ts`
- Test: `agent/extensions/subagent-herdr/rundir.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const RUN_HOLD_FILE = "run-hold.json";
  export type RunHoldKind = "plan-review" | "reply-wait";
  export type RunHoldTarget = "orchestrator" | "parent";
  export interface RunHold {
    kind: RunHoldKind;
    createdAt: number;
    timeoutAt: number;
    ownerPane: string;
    ownerRunId?: string;
    target: RunHoldTarget;
    targetPane: string;
    targetRunId?: string;
  }
  export interface RunHoldState { holds: readonly RunHold[]; }
  export function runHoldPath(runDirPath: string): string;
  export function makeRunHold(input: Omit<RunHold, "timeoutAt">): RunHold;
  export function readRunHold(runDirPath: string): RunHoldState;
  export function writeRunHold(runDirPath: string, state: RunHoldState): void;
  export function upsertRunHold(runDirPath: string, hold: RunHold): RunHoldState;
  export function removeRunHold(runDirPath: string, kind: RunHoldKind, target?: RunHoldTarget): boolean;
  export function removeAllRunHolds(runDirPath: string): void;
  export function expiredRunHold(state: RunHoldState, now: number): RunHold | undefined;
  export interface ReplyDirective {
    targetRunId: string;
    fromRunId: string;
    fromPane: string;
    text: string;
  }
  export const REPLY_DIRECTIVE_PREFIX = "[subagent-reply]";
  export function formatReplyDirective(d: ReplyDirective): string;
  export function parseReplyDirective(text: string): ReplyDirective | undefined;
  ```
- Modify `RunRecord` in `rundir.ts` with optional `diagnostic?: string` and document it as the persisted lifecycle timeout/shutdown diagnostic.
- Consumes: existing `DEFER_MAX_MS`, run-id grammar, and the atomic temp/rename pattern in the enforcement-pause marker section of `rundir.ts`.

- [ ] **Step 1: Write failing tests in `rundir.test.ts`**

Add tests covering both hold kinds, normalization, timeout, cleanup, and directive parsing:
```ts
test("run-hold round-trips both kinds and preserves other kinds on upsert", () => {
  const dir = mkdtempSync(join(tmpdir(), "rundir-hold-"));
  const base = { createdAt: NOW, ownerPane: "w1:pParent", target: "orchestrator" as const, targetPane: "w1:pRoot" };
  upsertRunHold(dir, makeRunHold({ ...base, kind: "plan-review" }));
  upsertRunHold(dir, makeRunHold({ ...base, kind: "reply-wait" }));
  expect(readRunHold(dir).holds.map((h) => h.kind).sort()).toEqual(["plan-review", "reply-wait"]);
  expect(removeRunHold(dir, "reply-wait", "orchestrator")).toBe(true);
  expect(readRunHold(dir).holds.map((h) => h.kind)).toEqual(["plan-review"]);
  removeAllRunHolds(dir);
  expect(existsSync(runHoldPath(dir))).toBe(false);
});

test("malformed holds are ignored and timeoutAt is clamped to DEFER_MAX_MS", () => {
  const dir = mkdtempSync(join(tmpdir(), "rundir-hold-bad-"));
  writeFileSync(runHoldPath(dir), JSON.stringify({ holds: [
    { kind: "bogus" },
    { kind: "plan-review", createdAt: NOW, timeoutAt: NOW + DEFER_MAX_MS * 10, ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" },
  ] }));
  const state = readRunHold(dir);
  expect(state.holds).toHaveLength(1);
  expect(state.holds[0].timeoutAt).toBe(NOW + DEFER_MAX_MS);
  expect(expiredRunHold(state, NOW + DEFER_MAX_MS)).toEqual(state.holds[0]);
  expect(expiredRunHold(state, NOW + DEFER_MAX_MS - 1)).toBeUndefined();
});

test("reply directives round-trip multiline text and reject unrelated input", () => {
  const d = { targetRunId: "sub-9331", fromRunId: "", fromPane: "w1:p1", text: "line one\nline two" };
  expect(parseReplyDirective(formatReplyDirective(d))).toEqual(d);
  expect(parseReplyDirective("ordinary human input")).toBeUndefined();
  expect(parseReplyDirective("[subagent-reply] {not-json")).toBeUndefined();
});
```

- [ ] **Step 2: Run the failing test**

Run: `bun test agent/extensions/subagent-herdr/rundir.test.ts`
Expected: FAIL because the hold/directive exports do not exist.

- [ ] **Step 3: Implement the contract in `rundir.ts`**

Add the marker next to the enforcement-pause marker helpers. `makeRunHold` sets `timeoutAt = createdAt + DEFER_MAX_MS`; `readRunHold` validates every field, ignores malformed entries, clamps a persisted `timeoutAt` to `createdAt + DEFER_MAX_MS`, and returns `{ holds: [] }` for missing/corrupt files. `writeRunHold` uses an atomic temp-file + rename, deletes the file when `holds` is empty, and cleans up temp files. `upsertRunHold` replaces an entry with the same `kind` while preserving the other kind. `expiredRunHold` returns the earliest hold with `now >= timeoutAt`. `formatReplyDirective` emits `[subagent-reply] <JSON>` with exactly `{targetRunId, fromRunId, fromPane, text}`; `parseReplyDirective` strictly validates the prefix, JSON shape, run-id fields, pane, and string text, returning `undefined` on any mismatch.

- [ ] **Step 4: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/rundir.test.ts`
Expected: PASS.

- [ ] **Step 5: Checkpoint without staging or committing**

Run: `git diff --check -- agent/extensions/subagent-herdr/rundir.ts agent/extensions/subagent-herdr/rundir.test.ts`
Expected: no output/exit 0. Inspect `git diff -- agent/extensions/subagent-herdr/rundir.ts` and confirm existing uncommitted hunks remain intact. Do not stage or commit.

### Task 2: Lifecycle hold, approval, timeout, and diagnostic primitives

**Files:**
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.ts`
- Modify: `agent/extensions/subagent-herdr/briefing.ts`
- Test: `agent/extensions/subagent-herdr/run-lifecycle.test.ts`
- Test: `agent/extensions/subagent-herdr/briefing.test.ts`

**Interfaces:**
- `completionSignal(hasSidecar: boolean, result: RunResult, hasPendingSpawns?: boolean, isEnforcementPaused?: boolean, isHeld?: boolean): boolean` — a clean answer is blocked when held; a sidecar still wins.
- `RunLifecycleEffects` adds `isHeld?(rec: RunRecord): boolean` and `clearHold?(rec: RunRecord): void`.
- `LifecycleCause` adds `"plan-approved" | "review-timeout" | "reply-timeout" | "owner-shutdown"` alongside existing causes.
- `RunLifecycle` adds:
  ```ts
  cancel(rec: RunRecord, opts?: { cause?: "cancelled" | "review-timeout" | "reply-timeout" | "owner-shutdown"; diagnostic?: string }): Promise<RunObservation>;
  approve(rec: RunRecord): Promise<RunObservation>;
  ```
- `formatResultHeader(rec)` in `briefing.ts` appends ` — ${rec.diagnostic}` before the closing ` ===` when `diagnostic` is a non-empty string.

- [ ] **Step 1: Write failing lifecycle tests in `run-lifecycle.test.ts`**

Extend the test `world()` with `const held = new Set<string>()`, `isHeld: (rec) => held.has(rec.runId)`, and a `clearHold` logger. Add tests:
```ts
test("completionSignal: a held clean answer is blocked but a sidecar still wins", () => {
  expect(completionSignal(false, CLEAN, false, false, true)).toBe(false);
  expect(completionSignal(false, CLEAN, false, false, false)).toBe(true);
  expect(completionSignal(true, NO_SESSION, false, false, true)).toBe(true);
});

test("a held live done pane stays running until the hold clears or the sidecar arrives", async () => {
  const w = world();
  w.setProbe(() => live("done"));
  w.results.set("sub-0001", [CLEAN]);
  w.held.add("sub-0001");
  const r = rec();
  expect((await w.lifecycle.read(r)).transition).toBeUndefined();
  expect(r.status).toBe("running");
  expect(w.count("save")).toBe(0);
  w.held.delete("sub-0001");
  expect((await w.lifecycle.read(r)).transition?.to).toBe("done");
});

test("approve mutates, saves, closes, and never extracts or probes", async () => {
  const w = world();
  const r = rec();
  const o = await w.lifecycle.approve(r);
  expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "plan-approved" });
  expect(w.log).toEqual(["save sub-0001 done", "close w1:p1", "clear sub-0001"]);
  expect(w.count("extract")).toBe(0);
  expect(w.count("probe")).toBe(0);
});

test("timeout cancellation stores its diagnostic and default cancel keeps cause cancelled", async () => {
  const w = world();
  const r = rec();
  await w.lifecycle.cancel(r, { cause: "review-timeout", diagnostic: "plan review timed out" });
  expect(r.status).toBe("cancelled");
  expect(r.diagnostic).toBe("plan review timed out");
  expect(w.saved[0]).toMatchObject({ status: "cancelled", diagnostic: "plan review timed out" });
});
```
Also add a test that `completedDead` ignores a hold (gone pane settles from clean answer), and that a held failed run is not revived while held.

- [ ] **Step 2: Run the failing test**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts`
Expected: FAIL on the new hold/approve/cancel assertions.

- [ ] **Step 3: Write the failing briefing diagnostic test**

In `briefing.test.ts` add:
```ts
expect(
  formatResultHeader(rec({ runId: "sub-aaaa", status: "cancelled", diagnostic: "plan review timed out" })),
).toBe("=== sub-aaaa (worker) — cancelled [12s] — plan review timed out ===");
```
Run: `bun test agent/extensions/subagent-herdr/briefing.test.ts`
Expected: FAIL because the header does not include `diagnostic`.

- [ ] **Step 4: Implement lifecycle and header changes**

In `run-lifecycle.ts`, add the fifth completion-signal input, pass `effects.isHeld?.(rec)` from `completed`, and leave `completedDead` pinned to sidecar/clean answer only. Invoke `effects.clearHold?.(rec)` after a successful terminal transition, wrapped so a cleanup failure cannot alter the durable transition. Extend `cancel` to accept the optional cause/diagnostic, set `rec.diagnostic` when provided, and preserve existing mutation → save → close order. Add `approve` using the same serialized queue, transitioning only `running → done` with cause `plan-approved`, saving, closing, and clearing the hold without extraction or a new turn. Update `formatResultHeader` for the diagnostic suffix.

- [ ] **Step 5: Run the passing tests**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts agent/extensions/subagent-herdr/briefing.test.ts`
Expected: PASS.

- [ ] **Step 6: Checkpoint without staging or committing**

Run: `git diff --check -- agent/extensions/subagent-herdr/run-lifecycle.ts agent/extensions/subagent-herdr/briefing.ts agent/extensions/subagent-herdr/run-lifecycle.test.ts agent/extensions/subagent-herdr/briefing.test.ts`
Expected: exit 0. Preserve existing changes; do not stage or commit.

### Task 3: Evidence-path holds and release-ledger foreign settlement guard

**Files:**
- Modify: `agent/extensions/subagent-herdr/run-evidence.ts`
- Modify: `agent/extensions/subagent-herdr/release-ledger.ts`
- Test: `agent/extensions/subagent-herdr/run-evidence.test.ts`
- Test: `agent/extensions/subagent-herdr/release-ledger.test.ts`

**Interfaces:**
- `RunEvidenceDeps` adds `isHeld(runDirPath: string, runId: string): boolean`.
- `EvidenceReader.completionEvidence` passes `held` as the fifth `completionSignal` input; the memo key/comparison includes `held` so releasing a hold re-proves.
- `createReleaseLedger`’s `compose` must not call `deps.lifecycle.read` for a record where `isOwned(rec)` is false. Foreign records render from existing extracted/reported data only and never trigger health-check spawning, transitions, saves, pane closes, or hold cleanup.

- [ ] **Step 1: Write failing evidence tests**

Extend the test `world()` in `run-evidence.test.ts` with `state.held`, a `counts.held` counter, and `isHeld: () => { counts.held++; return state.held; }`. Add:
```ts
test("an active hold holds a clean answer and releasing it re-proves", async () => {
  const { counts, state, reader } = world();
  state.answer = answer();
  state.held = true;
  expect(await reader.completionEvidence(DIR_A, RUN, "pane-1")).toEqual({ finished: false });
  state.held = false;
  const released = await reader.completionEvidence(DIR_A, RUN, "pane-1");
  expect(released).toEqual({ finished: true, from: "answer", result: state.answer });
  expect(counts.extract).toBe(2);
});

test("the sidecar short-circuits before the hold read", async () => {
  const { counts, state, reader } = world();
  state.sidecar = true;
  state.held = true;
  expect(await reader.completionEvidence(DIR_A, RUN)).toEqual({ finished: true, from: "sidecar" });
  expect(counts.held).toBe(0);
});
```

- [ ] **Step 2: Write failing release-ledger test**

In `release-ledger.test.ts` add:
```ts
test("a foreign advisor report is display-only and never calls lifecycle.read", async () => {
  const w = world([rec({ runId: "sub-9331", agent: "advisor", ownerPane: FOREIGN, status: "running" })]);
  const text = await w.deliver({ runId: "sub-9331", agent: "advisor", kind: "report", text: "need a decision" });
  expect(text).toContain("need a decision");
  expect(w.log.some((line) => line === "read sub-9331")).toBe(false);
  expect(w.find("sub-9331").status).toBe("running");
  expect(w.count("close")).toBe(0);
});
```

- [ ] **Step 3: Run failing tests**

Run: `bun test agent/extensions/subagent-herdr/run-evidence.test.ts agent/extensions/subagent-herdr/release-ledger.test.ts`
Expected: FAIL on missing `isHeld` behavior and the foreign read assertion.

- [ ] **Step 4: Implement evidence and release-ledger guards**

In `run-evidence.ts`, read `held` after the sidecar short-circuit, include it in the memo comparison key, and pass it to `completionSignal`; preserve the existing pause behavior and negative memoization. In `release-ledger.ts` `compose`, branch before `deps.lifecycle.read(rec)`: for a non-owned record, use only `deps.extractRunResult(rec)` / notice text to render a display-only block, never call lifecycle read/sweep, never spawn a health check, never save meta, and never close a pane. Keep owned records on the existing path.

- [ ] **Step 5: Run passing tests**

Run: `bun test agent/extensions/subagent-herdr/run-evidence.test.ts agent/extensions/subagent-herdr/release-ledger.test.ts`
Expected: PASS.

- [ ] **Step 6: Checkpoint without staging or committing**

Run: `git diff --check -- agent/extensions/subagent-herdr/run-evidence.ts agent/extensions/subagent-herdr/release-ledger.ts agent/extensions/subagent-herdr/run-evidence.test.ts agent/extensions/subagent-herdr/release-ledger.test.ts`
Expected: exit 0; preserve uncommitted hunks.

### Task 4: Parent orchestration seams — wiring, timeouts, approval, ownership, and reply envelopes

**Files:**
- Modify: `agent/extensions/subagent-herdr/index.ts`
- Test: `agent/extensions/subagent-herdr/wake.test.ts`

**Interfaces:**
- `index.ts` wiring:
  - `createEvidenceReader({ ..., isHeld: (dir) => readRunHold(dir).holds.length > 0 })`
  - `createRunLifecycle({ ..., isHeld: (rec) => readRunHold(dirFor(rec.runId)).holds.length > 0, clearHold: (rec) => { if (isOwnedBy(rec, ownerPane)) removeAllRunHolds(dirFor(rec.runId)); } })`
- `subagent_tasks` action union adds `Type.Literal("approve")`; `dispatchTasks` action type adds `"approve"`.
- `dispatchTasks` ownership rule: `cancel`, `interrupt`, and `approve` refuse when `!isOwnedBy(rec, ownerPane)`; `message` remains allowed for adopted foreign records.
- `message` arm wraps delivered text with `formatReplyDirective` only when `readRunHold(dirFor(rec.runId)).holds` contains `kind: "reply-wait"`; sender fields are the current process’s `ownerPane` and `PI_SUBAGENT_RUN_ID ?? ""`; otherwise deliver exact original text.
- Factory helpers:
  - `expireOwnedHolds(now): Promise<void>` scans owned running records, reads `readRunHold`, and when `expiredRunHold` returns a hold maps `plan-review` to cause `review-timeout` with diagnostic `plan review timed out` and `reply-wait` to cause `reply-timeout` with diagnostic `reply wait timed out`, then calls `lifecycle.cancel(rec, { cause, diagnostic })`.
  - `cleanupOwnedHeldRuns(cause): Promise<void>` scans owned running records with holds and cancels them with cause `owner-shutdown` and diagnostic `owner session shut down while held`, then removes only owned markers.

- [ ] **Step 1: Write failing wake tests**

Add tests using the existing `freshExtensionWithDir`, `writeMetaAfterLoad`, `stubPi`, `herdrState`, `flushWindow`, and `livenessInterval` helpers:
1. `"plan-review hold blocks clean settlement and expires as cancelled with a diagnostic"` — fixture planner `ownerPane: TEST_OWN_PANE`, `status: "running"`, live pane `live("done")`, clean `<result>` transcript, and a `run-hold.json` with `timeoutAt: Date.now()`; run a liveness tick; assert `meta.status === "cancelled"`, `meta.diagnostic` contains `"plan review timed out"`, pane close was called once, marker is gone, and the run never became `done`.
2. `"reply-wait hold expires as cancelled with its reply diagnostic"` — same fixture with `reply-wait`; assert `meta.status === "cancelled"`, diagnostic contains `"reply wait timed out"`, no auto-approval.
3. `"owner shutdown cleans owned holds and leaves foreign holds untouched"` — root process has an owned planner held record and a foreign advisor held record; call `getShutdownHandler()()` (await it if it returns a promise), assert planner cancelled/closed/marker removed while advisor remains `running`, marker still exists, and no foreign close occurred.
4. `"approve directly closes an idle held planner without a planner turn"` — plan-review hold, live pane `live("idle")`, call `subagent_tasks({action:"approve", ids:[plannerId]})`; assert response includes approved, `meta.status === "done"`, `closePane` called once, `sendPrompt` not called; add refusals for `live("working")`, pending spawn record (`parentRunId: plannerId`), no plan-review hold, and foreign owner.
5. `"plan-review feedback reaches the same held run without releasing it"` — plan-review hold; call `subagent_tasks({action:"message", ids:[plannerId], text:"revise §2"})`; assert `herdrState.sendPrompt` received `"revise §2"` (no reply directive), only one planner id exists, status remains `running`, and no new run was created.
6. `"root can message a foreign advisor but cannot settle, cancel, or interrupt it"` — foreign advisor record with a hold; call `message` and assert delivered; call `cancel` and `interrupt` and assert refusal text contains `"not owned"`, no `sendKeys`, no `closePane`, and `meta.json` byte-identical; feed a report notice through the input hook and assert briefing contains the report while no lifecycle read/settle/close occurs.
7. `"message to a reply-wait target is wrapped and plain messages are unchanged"` — record with `reply-wait`; capture `sendPrompt` arg and assert it starts with `[subagent-reply]` and parses with `parseReplyDirective`; a record without a hold must receive exact original text.

- [ ] **Step 2: Run the failing test**

Run: `bun test agent/extensions/subagent-herdr/wake.test.ts`
Expected: FAIL on new hold/approve/ownership cases.

- [ ] **Step 3: Implement the index wiring and dispatch changes**

Add `readRunHold`, `expiredRunHold`, `removeAllRunHolds`, and `formatReplyDirective` imports from `rundir.ts`. Wire `isHeld`/`clearHold` into the evidence and lifecycle construction points. Add `approve` to the tool description, schema, and `dispatchTasks` action union. In `approve`, require owned, `running`, active `plan-review`, no active `reply-wait`, no `pendingSpawnsOf`, a recorded pane, and a probe with status `idle` or `done`; on success call `lifecycle.approve(rec)` and return a concise result/details block. Guard `cancel` and `interrupt` before any abort/key/pane operation. Wrap only reply-wait messages as `formatReplyDirective`; preserve plain messages. Add expire and shutdown cleanup helpers and call expiry at the start of `runLivenessTick` before the ledger tick; call owner-shutdown cleanup from the async `session_shutdown` handler after clearing timers/ledger, with explicit ownership filtering.

- [ ] **Step 4: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/wake.test.ts`
Expected: PASS.

- [ ] **Step 5: Checkpoint without staging or committing**

Run: `git diff --check -- agent/extensions/subagent-herdr/index.ts agent/extensions/subagent-herdr/wake.test.ts`
Expected: exit 0. Inspect existing modified hunks in `index.ts` and preserve them; do not stage or commit.

### Task 5: Child-side plan review, reply-wait, report options, and reply release

**Files:**
- Modify: `agent/extensions/subagent-herdr/child-done.ts`
- Test: `agent/extensions/subagent-herdr/child-done.test.ts`

**Interfaces:**
- Extend `ChildDoneEffects`:
  ```ts
  readHolds?(runDir: string): readonly RunHold[];
  writeHold?(runDir: string, hold: RunHold): boolean;
  clearHold?(runDir: string, kind: RunHoldKind, target: RunHoldTarget): boolean;
  ```
- Extend outcomes:
  ```ts
  export type ChildDoneOutcome =
    | { kind: "no-session-file" }
    | { kind: "write-failed"; sessionFile: string }
    | { kind: "no-answer"; guidance: string; attemptsLeft?: number }
    | { kind: "completed"; sessionFile: string }
    | { kind: "held"; guidance: string; hold: RunHoldKind };

  export type ChildReportOutcome =
    | { kind: "no-run-dir" }
    | { kind: "recorded-no-parent"; held?: boolean }
    | { kind: "delivered"; held?: boolean }
    | { kind: "hold-write-failed"; guidance: string };
  ```
- `report(message, runDir, opts?: { directToRoot?: boolean; to?: RunHoldTarget; wait?: boolean }): ChildReportOutcome`.
- Add `onInput(text: string): { handled: false } | { handled: true; text: string }` to the returned handshake object.
- `subagent_report` schema adds optional `to: Type.Union([Type.Literal("parent"), Type.Literal("orchestrator")])` and `wait: Type.Boolean()`; default behavior remains parent/fire-and-forget.
- Planner plan detection uses `env.PI_SUBAGENT_AGENT === "planner"` and a complete visible `<result>...</result>` in the current answer; plan submission writes/upserts a `plan-review` hold, sends a `report` notice containing the plan body, and never writes the `.exit` sidecar or closes the pane.

- [ ] **Step 1: Write failing child-done tests**

Extend `makeRecordingEffects` defaults with `readHolds: () => []`, `writeHold`, and `clearHold` recorders. Add tests:
```ts
test("planner plan submission holds the run and sends the plan without sidecar or close", () => {
  const written: RunHold[] = [];
  const { effects, calls } = makeRecordingEffects({
    readHolds: () => [],
    writeHold: (_dir, h) => { written.push(h); return true; },
    clearHold: () => true,
  });
  const env = { ...BASE_ENV, PI_SUBAGENT_AGENT: "planner", PI_SUBAGENT_RUN_DIR: "/tmp/run" };
  const handshake = createChildDoneHandshake(effects, env);
  const outcome = handshake.complete("/tmp/s.jsonl", () => {}, {
    messages: [withText("<result>\n# Plan\nstep one\n</result>", "stop")],
    systemPrompt: RESULT_PROMPT,
  });
  expect(outcome.kind).toBe("held");
  expect(written[0]).toMatchObject({ kind: "plan-review", target: "orchestrator" });
  expect(calls.some((c) => c.name === "sendNotice")).toBe(true);
  expect(calls.some((c) => c.name === "writeExitSidecar")).toBe(false);
  expect(calls.some((c) => c.name === "closePane")).toBe(false);
});
```

Also add tests: a changed revised plan refreshes the same marker and sends a new notice while an unchanged plan does not duplicate; `onAgentEnd` with a plan performs the same hold path with no nudge/sidecar; `report(..., {to:"orchestrator", wait:true})` upserts a `reply-wait` targeting the root pane and appends/sends; `to:"orchestrator"` without `wait` creates no marker; a hold write failure returns `hold-write-failed` and sends nothing; `complete`/`onAgentEnd` while held perform no side effect; `onInput` with a root-signed directive releases an orchestrator-target hold and returns the original text; a planner-signed directive does not release a root-target hold; a parent-target hold is released only by the parent-signed directive; plain/malformed text returns `{handled:false}`; clearing reply-wait preserves plan-review.

- [ ] **Step 2: Run the failing test**

Run: `bun test agent/extensions/subagent-herdr/child-done.test.ts`
Expected: FAIL on missing hold outcomes, report options, and `onInput`.

- [ ] **Step 3: Implement child-side hold behavior**

In `child-done.ts`, add hold helpers over `ChildDoneEffects`. `planReview` extracts the newest complete visible `<result>...</result>` from `AnswerContext.messages` when the agent is `planner`; `holdPlan` builds a `plan-review` hold via `makeRunHold` with the root route pane and parent ownership metadata, calls `writeHold` before `appendReport`/`sendNotice`, remembers the last plan text to avoid duplicate notices, and returns `{kind:"held"}`. Put plan detection before normal answer/completion handling in both `complete` and `onAgentEnd`, after the existing paused/pending-spawn checks. Make `report` derive the route from `to`/existing `directToRoot`, upsert a `reply-wait` marker when `wait` is true, and return `hold-write-failed` on a failed marker write. Add `onInput` parsing `parseReplyDirective`, matching `targetRunId` to `PI_SUBAGENT_RUN_ID`, finding an active `reply-wait`, verifying the sender against `rootNoticeRoute`/ancestry for orchestrator or the verified parent entry for parent, clearing only the authorized reply-wait, and returning the original text; unauthorized valid directives still return the original text without clearing. In the default extension register `pi.on("input")`, forward handled text with `pi.sendUserMessage(text, { deliverAs: "steer" })`, and return `handled`; otherwise return `continue`. Implement node effects with `readRunHold`/`upsertRunHold`/`removeRunHold`; update `subagent_done` and `subagent_report` outcome switches and schemas/guidelines.

- [ ] **Step 4: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/child-done.test.ts`
Expected: PASS.

- [ ] **Step 5: Checkpoint without staging or committing**

Run: `git diff --check -- agent/extensions/subagent-herdr/child-done.ts agent/extensions/subagent-herdr/child-done.test.ts`
Expected: exit 0. Preserve existing uncommitted changes; do not stage or commit.

### Task 6: Planner and advisor frontmatter and instructions

**Files:**
- Modify: `agent/agents/planner.md`
- Modify: `agent/agents/advisor.md`
- Test: `agent/extensions/subagent-herdr/lib.test.ts`

**Interfaces:**
- `agent/agents/planner.md` frontmatter tools becomes:
  `tools: read, ffgrep, fffind, grep, find, ls, read_skill, subagent, subagent_tasks`
- `agent/agents/advisor.md` frontmatter `callable_by` becomes:
  `callable_by: orchestrator, planner`
- Planner body must mention `subagent(agent: "advisor", ...)` and the review/revision/report workflow; advisor body must mention root reports with `subagent_report(..., to: "orchestrator")`, optional `wait: true`, and that planner messages do not release a root-directed wait.
- `lib.test.ts` `EXPECTED.advisor` becomes `["orchestrator", "planner"]`; add assertions that planner’s tools include `subagent`/`subagent_tasks`, advisor lists planner, and `roster(["planner"])` includes `"advisor"`.

- [ ] **Step 1: Write failing frontmatter tests in `lib.test.ts`**

Update the `EXPECTED` table and add inside the fleet delegation-graph describe:
```ts
test("planner can delegate to advisor and both instruction edges are body-backed", async () => {
  const agents = await discoverAgents(agentsDir());
  const planner = agents.find((a) => a.name === "planner")!;
  const advisor = agents.find((a) => a.name === "advisor")!;
  expect(planner.tools).toEqual(expect.arrayContaining(["subagent", "subagent_tasks"]));
  expect(advisor.callableBy).toEqual(["orchestrator", "planner"]);
  expect((planner as { promptBody?: string }).promptBody ?? "").toContain('subagent(agent: "advisor"');
  expect(roster(["planner"])).toEqual(["advisor"]);
});
```
Run: `bun test agent/extensions/subagent-herdr/lib.test.ts`
Expected: FAIL until the frontmatter and body instruction are updated.

- [ ] **Step 2: Update `planner.md`**

Add `subagent, subagent_tasks` to `tools`. Replace the “You run non-interactively…” paragraph with instructions that: a submitted plan holds the same planner run/pane for review; submit with a visible `<result>…</result>` then `subagent_done`; feedback arrives as a normal message in this session; revise and submit again in the same run; ask the orchestrator with `subagent_report(..., to: "orchestrator", wait: true)` when clarification is required and end the turn; consult the advisor with `subagent(agent: "advisor", task: "<self-contained question>")` when the plan spans multiple systems or dependency/ordering risk; never write files or implement. Include the literal body-backed call example so the fleet graph test finds the edge.

- [ ] **Step 3: Update `advisor.md`**

Change `callable_by: orchestrator` to `callable_by: orchestrator, planner`. Replace the non-interactive paragraph with instructions that advisor may be called by orchestrator or planner, remains read-only, and can send unsolicited root messages with `subagent_report(..., to: "orchestrator")` (fire-and-forget by default) or `wait: true` when a reply is required; when waiting, end the turn and do not call `subagent_done`; only a root orchestrator reply releases a root-directed wait, while a planner message must not; keep the existing research/librarian instruction.

- [ ] **Step 4: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/lib.test.ts`
Expected: PASS.

- [ ] **Step 5: Checkpoint without staging or committing**

Run: `git diff --check -- agent/agents/planner.md agent/agents/advisor.md agent/extensions/subagent-herdr/lib.test.ts`
Expected: exit 0. Do not stage or commit.

### Task 7: Focused acceptance coverage and final verification

**Files:**
- Test only: `agent/extensions/subagent-herdr/wake.test.ts` if a cross-process acceptance test is needed beyond Tasks 4–6; otherwise add no production file.
- Verify: all suites named below.

**Interfaces:**
- Consumes Task 1–6 interfaces without adding a new runtime module.
- Acceptance matrix: plan notice without sidecar/pane close; same-run revision feedback; direct approval and refusals; planner→advisor roster; advisor→root fire-and-forget and wait-for-reply; wrong-sender reply does not release; foreign advisor read/message-only; timeout diagnostic; mixed owned/foreign shutdown cleanup.

- [ ] **Step 1: Add only missing cross-suite assertions**

If Task 4/5 tests do not already pin the planner same-run revision path end-to-end, add one wake-level test using the existing `freshExtensionWithDir` helper: create an owned planner record with a `plan-review` hold and clean plan transcript, send `subagent_tasks(message)` feedback, assert the same planner id receives the exact feedback, no new run is registered, and the record remains `running`; then submit a revised plan through the child handshake test path and assert one refreshed plan notice. Do not duplicate tests already owned by Tasks 1–6.

- [ ] **Step 2: Run the focused suites**

Run:
```sh
bun test agent/extensions/subagent-herdr/rundir.test.ts
bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts
bun test agent/extensions/subagent-herdr/run-evidence.test.ts
bun test agent/extensions/subagent-herdr/release-ledger.test.ts
bun test agent/extensions/subagent-herdr/briefing.test.ts
bun test agent/extensions/subagent-herdr/child-done.test.ts
bun test agent/extensions/subagent-herdr/lib.test.ts
bun test agent/extensions/subagent-herdr/wake.test.ts
```
Expected: every suite PASS.

- [ ] **Step 3: Run the complete herdr suite and typecheck**

Run:
```sh
bun test agent/extensions/subagent-herdr/
cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json
```
Expected: all tests PASS and `tsc` exits 0 with no diagnostics.

- [ ] **Step 4: Verify the whole extension gate**

Run:
```sh
cd /home/joseph/.pi && ./scripts/check.sh
```
Expected: exit 0. If the environment cannot run the full gate, run every `subagent-herdr` test and the `tsc -p agent/extensions/subagent-herdr/tsconfig.json` command above and report the exact output; do not claim full-gate success without it.

- [ ] **Step 5: Verify preservation of user changes**

Run:
```sh
git diff --check
git status --short
```
Expected: no new whitespace errors; the pre-existing modified files remain modified and no files were staged or reverted. Do not run `git reset`, `git checkout`, `git clean`, `git add`, or `git commit`.

## New Files

- `docs/superpowers/plans/2026-12-26-planner-advisor-orchestrator-communication.md` — this plan document when the orchestrator saves it. No new production modules or test files are required; all implementation changes belong in the existing `subagent-herdr` modules and suites.

## Verification

- Task-level TDD commands in each task must fail before implementation and pass afterward.
- Focused suites: `rundir.test.ts`, `run-lifecycle.test.ts`, `run-evidence.test.ts`, `release-ledger.test.ts`, `briefing.test.ts`, `child-done.test.ts`, `lib.test.ts`, `wake.test.ts`.
- Full herdr verification: `bun test agent/extensions/subagent-herdr/` and `cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json`.
- Whole-extension gate: `cd /home/joseph/.pi && ./scripts/check.sh`.
- Behavior proof to cover before completion: planner plan submission leaves no `.exit` and no closed pane; revision feedback reaches the same run; direct approval closes without a planner turn and refuses working/pending-hold cases; planner can spawn advisor and advisor can report to planner and root; advisor root report without wait is fire-and-forget while `wait:true` is released only by root; foreign advisor reports cannot settle/close/cancel/interrupt; timeout produces `cancelled` with a diagnostic; owner shutdown removes owned holds only; `tsc` and focused tests pass; existing uncommitted changes remain intact and unstaged.

## Risks

- The marker’s world-writable run directory is untrusted input; malformed JSON and impossible timeout values must be tolerated/clamped, and no hold may be created longer than `DEFER_MAX_MS`.
- A reply directive is carried as prompt text to preserve the existing `subagent_tasks(message)` seam; the child must strip/deliver valid directives without swallowing ordinary user text or accepting the wrong sender.
- `release-ledger.ts` currently calls `lifecycle.read` in its compose path for direct notices; missing the foreign guard would let an advisor notice settle and close a planner-owned pane.
- `index.ts`, `rundir.ts`, and several tests already have uncommitted user changes; rebasing edits by lines or reverting files would destroy them. Inspect diffs and edit only the named functions/tests.
- `run-lifecycle.ts` and `run-evidence.ts` are intentionally pi-free; keep marker reads/writes behind injected effects and keep `rundir.ts` as the single path/schema/grammar owner.
- If the approved design meant mutually exclusive holds, the array-with-two-kinds decision can be simplified, but dropping `plan-review` when adding a `reply-wait` would allow a planner to finish without approval after a clarification; do not do that without an explicit design change.
