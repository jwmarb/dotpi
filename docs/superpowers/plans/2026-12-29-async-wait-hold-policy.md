# Consolidate Async-Wait / Run-Hold Handshake Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Consolidate the async-wait/run-hold handshake decision logic into one effects-injected sibling module without changing completion, cancellation, hold-expiry, notice, or pane-close behavior.

**Architecture:** Add `agent/extensions/subagent-herdr/run-hold-policy.ts` as a deep module over `rundir.ts` primitives. Parent consumers receive narrow `holdPolicy` slices; `child-done.ts` keeps `ChildDoneEffects` and delegates identity, liveness, and async-wait sync to the policy. `completionSignal`, lifecycle transitions, wake policy, and herdr transport stay where they are.

**Tech Stack:** TypeScript interpreted by Bun; `bun test`; `node:crypto` types only; extension-local `tsc`; `bash scripts/check.sh` as the repo gate.

**Spec:** The user-approved 2026-12-29 grilling decisions are the design authority; no separate spec file exists.

## Global Constraints

- Work in place on `master` at `c1f014f`; no worktree.
- Behavior unchanged: do not change completion, cancellation, hold expiry, notice, or pane-close behavior.
- Effects-object injection remains; no herdr/disk/clock ports or new adapters.
- `run-lifecycle.ts` and `release-ledger.ts` are explicitly reopened despite earlier exclusions.
- The run-hold disk marker remains the source of truth; `rundir.ts` owns its format, lock, and primitive reads/writes.
- `run-hold-policy.ts` must not import `child-done.ts`, `index.ts`, pi, or herdr.
- No root `package.json` or `tsconfig`; use explicit test paths only; edit only under `/home/joseph/.pi`.
- Long commands use `on_halt`; `bash scripts/check.sh` runs unpiped.

## Review Focus

- **Expired-but-present parent hold reads as absent.** Expected: a live done pane with a clean answer stays `running` until expiry cancellation. Test: Task 1 `isHeld`/`hasAnyHold` expired-but-present assertions and Task 2 “a held live done pane stays running until the hold clears or the sidecar arrives”.
- **Child stale async-wait hold masks a clear/write failure.** Expected: a stale hold does not turn a failed clear or rewrite into completion. Test: Task 1 `syncChildAsyncWaitHold` stale-hold assertions and Task 5 child-done pinning tests for false/throwing `writeHold` and `clearHold`.
- **Approve guard passes on an unknown live-watch snapshot.** Expected: `undefined` live-watch snapshot fails closed. Test: Task 1 `approveHoldRefusal` undefined-snapshot assertion and Task 4 wake approve-guard regression tests.
- **Reply-wait key rotation cancels a run with another live reply-wait.** Expected: only the sole live reply-wait cancels; another live wait survives. Test: Task 1 `evaluateExpiry` and `prepareReplyMessage` sole/non-sole assertions and Task 4 key-rotated message tests.
- **Terminal cleanup clears a foreign run’s hold or a clear failure alters a durable transition.** Expected: `clearOnTerminal` is owned-only and lifecycle clear failures never alter the transition. Test: Task 1 `clearOnTerminal` ownership assertions and Task 2 throwing/rejecting `clearOnTerminal` stubs.

## Files

- Create: `agent/extensions/subagent-herdr/run-hold-policy.ts` — parent and child hold-policy decisions over `rundir.ts` primitives.
- Create: `agent/extensions/subagent-herdr/run-hold-policy.test.ts` — unit tests for the new policy and child helpers.
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.ts` — replace `isHeld`/`clearHold` effects with a `holdPolicy` slice.
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.test.ts` — rewrite lifecycle stubs to the `holdPolicy` contract.
- Modify: `agent/extensions/subagent-herdr/release-ledger.ts` — replace `isHeld`/`isPlanReviewHeld` deps with a `holdPolicy` slice.
- Modify: `agent/extensions/subagent-herdr/release-ledger.test.ts` — rewrite ledger stubs to the `holdPolicy` contract.
- Modify: `agent/extensions/subagent-herdr/index.ts` — instantiate one `holdPolicy` and bind evidence, lifecycle, ledger, expiry, cleanup, pointer, message, and approve paths to it.
- Modify: `agent/extensions/subagent-herdr/child-done.ts` — delegate hold identity, liveness, and async-wait sync to `run-hold-policy.ts`; keep `ChildDoneEffects` unchanged.
- Modify: `agent/extensions/subagent-herdr/AGENTS.md` — document the new seam and updated bindings.
- Read-only reference only: `agent/extensions/subagent-herdr/rundir.ts`, `agent/extensions/subagent-herdr/run-evidence.ts`, `agent/extensions/subagent-herdr/child-done.test.ts`, `agent/extensions/subagent-herdr/wake.test.ts`, `agent/extensions/subagent-herdr/run-evidence.test.ts`, `agent/extensions/subagent-herdr/rundir.test.ts`, `agent/extensions/subagent-herdr/live-watches.test.ts`.

---

### Task 1: Create `run-hold-policy.ts` with parent and child hold decisions

**Files:**
- Create: `agent/extensions/subagent-herdr/run-hold-policy.ts`
- Create: `agent/extensions/subagent-herdr/run-hold-policy.test.ts`

**Interfaces:**
- Consumes: `RunHold`, `RunHoldState`, `RunRecord`, `PlanPointer`, `RunHoldKind`, `RunHoldTarget`, `RunHoldOwner`, `RunHoldTargetIdentity` from `./rundir.js`; `activeRunHolds`, `asyncWaitMatchesWatches`, `expiredRunHold`, `findActiveReplyWait`, `staleReplyWaitFor`, `wrapReplyForHold` from `./rundir.js`; `type KeyObject` from `node:crypto`.
- Produces: every type and function signature listed in Step 3, including `createRunHoldPolicy(effects: RunHoldPolicyEffects): RunHoldPolicy` and the child helpers `replyWaitKey`, `childAsyncWaitIdentity`, `isOwnedAsyncWaitHold`, `isOwnedPlanReviewHold`, `hasActiveChildReplyWait`, `hasDurableChildHold`, and `syncChildAsyncWaitHold`.

- [ ] **Step 1: Write the failing policy tests**

Write `agent/extensions/subagent-herdr/run-hold-policy.test.ts` first. Include at least these assertions:

```ts
import { describe, expect, test } from "bun:test";
import { createRunHoldPolicy, syncChildAsyncWaitHold } from "./run-hold-policy.js";
import { makeRunHold, type RunHold, type RunRecord } from "./rundir.js";

const rec = (runId: string): RunRecord =>
  ({ runId, agent: "worker", ownerPane: "w1:p1", paneId: "w1:p1", startedAt: 1_000 }) as RunRecord;

describe("createRunHoldPolicy", () => {
  test("isHeld counts an expired-but-present hold", () => {
    const expired = makeRunHold({
      kind: "plan-review",
      createdAt: 1_000,
      ownerPane: "w1:p1",
      target: "orchestrator",
      targetPane: "w1:pRoot",
    });
    const policy = createRunHoldPolicy({
      runDirOf: (id) => `/runs/${id}`,
      readHoldState: () => ({ holds: [expired] }),
      readLiveWatches: () => undefined,
      removeAllHolds: () => {},
      isOwned: () => true,
      now: () => expired.timeoutAt,
    });
    expect(policy.isHeld(rec("sub-0001"))).toBe(true);
    expect(policy.hasAnyHold("/runs/sub-0001")).toBe(true);
  });
});

describe("syncChildAsyncWaitHold", () => {
  test("a present clearHold returning false after watches clear is retry", () => {
    const identity = {
      ownerPane: "w1:p1",
      ownerRunId: "sub-0001",
      target: "parent" as const,
      targetPane: "w1:p1",
      targetRunId: "sub-0001",
    };
    const ownedAsyncWait: RunHold = makeRunHold({
      kind: "async-wait",
      createdAt: 1_000,
      ownerPane: "w1:p1",
      ownerRunId: "sub-0001",
      target: "parent",
      targetPane: "w1:p1",
      targetRunId: "sub-0001",
      watchIds: ["halt-1"],
    });
    const result = syncChildAsyncWaitHold(
      { readHolds: () => [ownedAsyncWait], clearHold: () => false },
      { runDir: "/runs/sub-0001", identity, watches: [], now: () => 2_000 },
    );
    expect(result).toBe("retry");
  });
});
```

Also assert in the same file: `isPlanReviewHeld` is false for an expired plan-review hold; `clearOnTerminal` removes only owned runs; `evaluateExpiry` returns `reply-key-rotated` only for a sole stale reply-wait and falls through to expiry otherwise; `prepareReplyMessage` returns `plain` when `wrapReplyForHold` returns null; `approveHoldRefusal` returns `"an active async-wait is still waiting"` when `readLiveWatches` returns `undefined`; `matchesPlanPointerHold` requires exactly one exact tuple match; `syncChildAsyncWaitHold` uses ordered `asyncWaitMatchesWatches` checks, preserves foreign holds, and fails open on zero-watch clear only when `clearHold` is absent.

- [ ] **Step 2: Run the failing test**

Run: `bun test agent/extensions/subagent-herdr/run-hold-policy.test.ts`
Expected: FAIL because `agent/extensions/subagent-herdr/run-hold-policy.ts` does not exist.

- [ ] **Step 3: Implement `run-hold-policy.ts` with exactly these signatures**

```ts
export interface ReplySender {
  pane: string;
  runId: string;
}

export interface ReplySigningKeys {
  publicKey: string;
  privateKey: KeyObject;
}

export type RunHoldPolicyExpiryDecision =
  | { kind: "none" }
  | {
      kind: "cancel";
      cause: "reply-key-rotated" | "review-timeout" | "reply-timeout" | "cancelled";
      diagnostic: string;
    };

export type RunHoldPolicyReplyDecision =
  | { kind: "plain" }
  | { kind: "signed"; text: string }
  | { kind: "key-rotated"; soleLiveReplyWait: boolean };

export interface RunHoldPolicyEffects {
  runDirOf(runId: string): string;
  readHoldState(runDir: string): RunHoldState;
  readLiveWatches(runDir: string, runId: string): readonly string[] | undefined;
  removeAllHolds(runDir: string): void;
  isOwned(rec: RunRecord): boolean;
  now(): number;
}

export interface ParentRunHoldPolicy {
  isHeld(rec: RunRecord): boolean;
  isPlanReviewHeld(rec: RunRecord): boolean;
  clearOnTerminal(rec: RunRecord): void;
}

export interface RunHoldPolicy extends ParentRunHoldPolicy {
  hasAnyHold(runDir: string): boolean;
  evaluateExpiry(
    rec: RunRecord,
    sender: ReplySender,
    currentPublicKey: string,
    now?: number,
  ): RunHoldPolicyExpiryDecision;
  prepareReplyMessage(
    rec: RunRecord,
    sender: ReplySender,
    keys: ReplySigningKeys,
    text: string,
    now?: number,
  ): RunHoldPolicyReplyDecision;
  approveHoldRefusal(rec: RunRecord, now?: number): string | undefined;
  matchesPlanPointerHold(
    runDir: string,
    pointer: PlanPointer,
    recPaneId: string | undefined,
    targetPane: string | undefined,
    now?: number,
  ): boolean;
}

export function createRunHoldPolicy(effects: RunHoldPolicyEffects): RunHoldPolicy;

export type ChildHoldStore = {
  readHolds?: (runDir: string) => readonly RunHold[];
  writeHold?: (runDir: string, hold: RunHold) => boolean;
  clearHold?: (
    runDir: string,
    kind: RunHoldKind,
    target: RunHoldTarget,
    owner?: RunHoldOwner,
    targetIdentity?: RunHoldTargetIdentity,
  ) => boolean;
};

export interface ChildAsyncWaitIdentity {
  ownerPane: string;
  ownerRunId?: string;
  target: "parent";
  targetPane: string;
  targetRunId?: string;
}

export interface ChildPlanReviewHoldParams {
  ownerPane: string | undefined;
  ownerRunId: string | undefined;
  routePane: string;
  targetRunId: string | undefined;
  now: number;
}

export interface ChildDurableHoldParams {
  runDir: string | undefined;
  identity: ChildAsyncWaitIdentity | undefined;
  watches: readonly string[] | undefined;
  rootPane: string | undefined;
  ownerPane: string | undefined;
  ownerRunId: string | undefined;
  rootTargetRunId: string | undefined;
  now: number;
}

export interface ChildSyncAsyncWaitHoldParams {
  runDir: string | undefined;
  identity: ChildAsyncWaitIdentity | undefined;
  watches: readonly string[];
  buildHold: (now: number, watches: readonly string[]) => RunHold | undefined;
  now: () => number;
}

export function replyWaitKey(hold: RunHold): string;
export function childAsyncWaitIdentity(env: NodeJS.ProcessEnv): ChildAsyncWaitIdentity | undefined;
export function isOwnedAsyncWaitHold(h: RunHold, identity: ChildAsyncWaitIdentity): boolean;
export function isOwnedPlanReviewHold(h: RunHold, params: ChildPlanReviewHoldParams): boolean;
export function hasActiveChildReplyWait(
  store: ChildHoldStore,
  runDir: string | undefined,
  now: number,
  deliveredReplyWaits: ReadonlySet<string>,
): boolean;
export function hasDurableChildHold(store: ChildHoldStore, params: ChildDurableHoldParams): boolean;
export function syncChildAsyncWaitHold(
  store: ChildHoldStore,
  params: ChildSyncAsyncWaitHoldParams,
): "held" | "cleared" | "retry";
```

Behavior: `isHeld` and `hasAnyHold` use `holds.length > 0`, never `activeRunHolds`. `isPlanReviewHeld` uses `activeRunHolds(..., now()).some((h) => h.kind === "plan-review")`. `clearOnTerminal` removes only when `effects.isOwned(rec)` and swallows `removeAllHolds` throws. `evaluateExpiry` checks stale reply-wait first, cancels only when it is the sole live reply-wait, then maps `expiredRunHold` kind to `review-timeout` / `cancelled` / `reply-timeout`. `prepareReplyMessage` checks stale reply-wait first, then `findActiveReplyWait`, then `wrapReplyForHold`; a null wrap returns `plain`. `approveHoldRefusal` returns `"no active plan-review hold"`, then `"an active reply-wait is still waiting"`, then `"an active async-wait is still waiting"` only when live watches are `undefined` or an active async-wait matches. Child `syncChildAsyncWaitHold` uses `asyncWaitMatchesWatches` for both existing and post-write checks; absent `readHolds`/`writeHold`/`clearHold` preserves the current fail-closed/fail-open distinctions; present throwing or `false` effects return `"retry"`; foreign same-kind holds are never rewritten or cleared.

- [ ] **Step 4: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/run-hold-policy.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

Run:
```sh
git add agent/extensions/subagent-herdr/run-hold-policy.ts agent/extensions/subagent-herdr/run-hold-policy.test.ts
git commit -m "feat(subagent-herdr): add run-hold policy"
```

### Task 2: Migrate `run-lifecycle.ts` to the `holdPolicy` slice

**Files:**
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.ts`
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.test.ts`

**Interfaces:**
- Consumes: Task 1 `ParentRunHoldPolicy` and `Pick<ParentRunHoldPolicy, "isHeld" | "clearOnTerminal">`; all existing non-hold `RunLifecycleEffects` fields.
- Produces: `RunLifecycleEffects.holdPolicy?: Pick<ParentRunHoldPolicy, "isHeld" | "clearOnTerminal">`; `createRunLifecycle` reads holds and clears terminal holds only through that slice.

- [ ] **Step 1: Rewrite the lifecycle test stub to the new contract**

In `agent/extensions/subagent-herdr/run-lifecycle.test.ts`, replace the `isHeld`/`clearHold` effects with:

```ts
holdPolicy: {
  isHeld: (rec) => held.has(rec.runId),
  clearOnTerminal: (rec) => {
    log.push(`clear ${rec.runId}`);
    if (clearThrows) throw new Error("clear failed");
    if (clearRejects) return Promise.reject(new Error("clear failed"));
  },
}
```

Update direct overrides to `w.effects.holdPolicy!.isHeld` and `w.effects.holdPolicy!.clearOnTerminal`; the absent-effects test deletes `holdPolicy`, not `isHeld`/`clearHold`. Keep the existing assertions that a held live done pane stays running and that a throwing/rejecting clear does not alter a durable approval.

- [ ] **Step 2: Run the failing test**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts`
Expected: FAIL because `createRunLifecycle` still ignores `effects.holdPolicy`.

- [ ] **Step 3: Implement the lifecycle binding**

Change `RunLifecycleEffects` to:

```ts
export interface RunLifecycleEffects {
  // Existing non-hold effects unchanged.
  holdPolicy?: Pick<ParentRunHoldPolicy, "isHeld" | "clearOnTerminal">;
}
```

Then: `completed` reads the fifth input as `effects.holdPolicy?.isHeld(rec) ?? false`; `reviveNow` reads the pre-extraction key and post-extraction snapshot from `effects.holdPolicy?.isHeld(rec) ?? false`, preserving key order `[stamp, held, pending, paused]`; `clearHoldQuietly` calls `effects.holdPolicy?.clearOnTerminal(rec)` inside the existing sync `try/catch` and `Promise.resolve(...).catch(() => {})` guard. Do not change `completionSignal`, `completedDead`, `transition`, `approve`, or `settleFromSidecar`.

- [ ] **Step 4: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

Run:
```sh
git add agent/extensions/subagent-herdr/run-lifecycle.ts agent/extensions/subagent-herdr/run-lifecycle.test.ts
git commit -m "refactor(subagent-herdr): use holdPolicy in run lifecycle"
```

### Task 3: Migrate `release-ledger.ts` to the `holdPolicy` slice

**Files:**
- Modify: `agent/extensions/subagent-herdr/release-ledger.ts`
- Modify: `agent/extensions/subagent-herdr/release-ledger.test.ts`

**Interfaces:**
- Consumes: Task 1 `ParentRunHoldPolicy` and `Pick<ParentRunHoldPolicy, "isHeld"> & Partial<Pick<ParentRunHoldPolicy, "isPlanReviewHeld">>`; all existing non-hold `ReleaseLedgerDeps` fields.
- Produces: `ReleaseLedgerDeps.holdPolicy` as the only hold-read contract for the foreign stale-running verdict and briefing tail.

- [ ] **Step 1: Rewrite the ledger test stub to the new contract**

In `agent/extensions/subagent-herdr/release-ledger.test.ts`, replace `isHeld`/`isPlanReviewHeld` with:

```ts
holdPolicy: {
  isHeld: (r) => heldRuns.has(r.runId),
  isPlanReviewHeld: (r) => {
    planReviewHeldChecks.set(r.runId, (planReviewHeldChecks.get(r.runId) ?? 0) + 1);
    return planReviewHeld.has(r.runId);
  },
}
```

Keep the assertions that a held foreign stale-running answer is not briefed and that the plan-review tail evaluates the predicate once per record.

- [ ] **Step 2: Run the failing test**

Run: `bun test agent/extensions/subagent-herdr/release-ledger.test.ts`
Expected: FAIL because `createReleaseLedger` still reads `deps.isHeld` / `deps.isPlanReviewHeld`.

- [ ] **Step 3: Implement the ledger binding**

Change `ReleaseLedgerDeps` to:

```ts
export interface ReleaseLedgerDeps {
  // Existing non-hold deps unchanged.
  holdPolicy: Pick<ParentRunHoldPolicy, "isHeld"> & Partial<Pick<ParentRunHoldPolicy, "isPlanReviewHeld">>;
}
```

Then: the foreign stale-running `done` verdict uses `deps.holdPolicy.isHeld(rec)` after extraction; the briefing tail uses `deps.holdPolicy.isPlanReviewHeld?.(r) === true`. Do not change coalescing, dedup, health-check pairing, reroute handling, or degraded-release bounds.

- [ ] **Step 4: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/release-ledger.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

Run:
```sh
git add agent/extensions/subagent-herdr/release-ledger.ts agent/extensions/subagent-herdr/release-ledger.test.ts
git commit -m "refactor(subagent-herdr): use holdPolicy in release ledger"
```

### Task 4: Wire `index.ts` through one `holdPolicy`

**Files:**
- Modify: `agent/extensions/subagent-herdr/index.ts`

**Interfaces:**
- Consumes: Task 1 `createRunHoldPolicy`, `RunHoldPolicy`, `RunHoldPolicyEffects`; Task 2 `RunLifecycleEffects.holdPolicy`; Task 3 `ReleaseLedgerDeps.holdPolicy`; existing `dirFor`, `readRunHold`, `readLiveWatchSnapshot`, `removeAllRunHolds`, `isOwnedBy`, `replyKeyPair`, and `lifecycle`.
- Produces: one module-scoped `holdPolicy: RunHoldPolicy` used by evidence, lifecycle, ledger, expiry, cleanup, plan-pointer input, message, and approve paths.

- [ ] **Step 1: Observe the red state**

Run: `cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json`
Expected: FAIL at the `index.ts` lifecycle and ledger bindings, which still pass removed `isHeld`/`clearHold` fields.

Run: `bun test agent/extensions/subagent-herdr/wake.test.ts`
Expected: FAIL on hold-expiry, cleanup, key-rotated, and approve cases because the new lifecycle and ledger ignore the old `index.ts` bindings. The existing async-wait expiry assertion is:

```ts
expect(meta.status).toBe("cancelled");
expect(String(meta.diagnostic)).toContain("async wait timed out");
expect(existsSync(join(runDirOf(dir, "sub-3333"), "run-hold.json"))).toBe(false);
```

- [ ] **Step 2: Implement the single `index.ts` binding**

Instantiate the policy after `dirFor` and before `evidence`:

```ts
const holdPolicy = createRunHoldPolicy({
  runDirOf: dirFor,
  readHoldState: readRunHold,
  readLiveWatches: (dir, runId) => readLiveWatchSnapshot(dir, runId),
  removeAllHolds: removeAllRunHolds,
  isOwned: (rec) => isOwnedBy(rec, process.env.HERDR_PANE_ID),
  now: () => Date.now(),
});
```

Then bind exactly: evidence `isHeld: (dir: string) => holdPolicy.hasAnyHold(dir)`; lifecycle `holdPolicy`; ledger `holdPolicy`; `expireOwnedHolds` calls `holdPolicy.evaluateExpiry(rec, sender, replyKeyPair.publicKey, now)` and cancels only on `kind: "cancel"`; `cleanupOwnedHeldRuns` guards with `if (!holdPolicy.isHeld(rec)) continue;` and after `lifecycle.cancel` calls `holdPolicy.clearOnTerminal(rec)` under the existing `isOwnedBy(rec, ownerPane)` re-check; plan-pointer input calls `holdPolicy.matchesPlanPointerHold(dir, pointer, rec.paneId, process.env.HERDR_PANE_ID)`; message calls `holdPolicy.prepareReplyMessage(rec, sender, { publicKey: replyKeyPair.publicKey, privateKey: replyKeyPair.privateKey }, text, now)`; approve guard calls `holdPolicy.approveHoldRefusal(candidate)` before `invalidateRunScan()` and the pending-spawn check. Remove `rundir` imports only after a grep confirms no remaining references.

- [ ] **Step 3: Run the passing typecheck and targeted suites**

Run: `cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json`
Expected: PASS.

Run: `bun test agent/extensions/subagent-herdr/run-hold-policy.test.ts agent/extensions/subagent-herdr/run-lifecycle.test.ts agent/extensions/subagent-herdr/release-ledger.test.ts agent/extensions/subagent-herdr/run-evidence.test.ts agent/extensions/subagent-herdr/wake.test.ts agent/extensions/subagent-herdr/rundir.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

Run:
```sh
git add agent/extensions/subagent-herdr/index.ts
git commit -m "refactor(subagent-herdr): bind parent holds through holdPolicy"
```

### Task 5: Delegate `child-done.ts` hold logic to `run-hold-policy.ts`

**Files:**
- Modify: `agent/extensions/subagent-herdr/child-done.ts`

**Interfaces:**
- Consumes: Task 1 `ChildHoldStore`, `ChildAsyncWaitIdentity`, `replyWaitKey`, `childAsyncWaitIdentity`, `isOwnedAsyncWaitHold`, `isOwnedPlanReviewHold`, `hasActiveChildReplyWait`, `hasDurableChildHold`, `syncChildAsyncWaitHold`; existing `ChildDoneEffects`, `buildHold`, `verifiedRootEntry`, `rootTargetRunId`, `nowFn`, `deliveredReplyWaits`, and `asyncWaitContinuations`.
- Produces: unchanged `ChildDoneEffects` and `createChildDoneHandshake` public contracts, with internal hold identity, liveness, and async-wait sync delegated to the policy.

- [ ] **Step 1: Establish the regression baseline**

Run: `bun test agent/extensions/subagent-herdr/child-done.test.ts agent/extensions/subagent-herdr/live-watches.test.ts agent/extensions/subagent-herdr/run-hold-policy.test.ts`
Expected: PASS before delegation. The shared helper red/green cycle was already completed in Task 1; the child-done suite is the regression gate here.

Keep the existing pinning assertions: pending watches hold as `async-wait` with no sidecar, notice, or close; a false or throwing `writeHold` with pending watches holds without completion effects; a false or throwing `clearHold` after watches clear suppresses completion; a foreign same-kind hold is never rewritten or cleared; and `clearHold` for an async-wait clear carries the exact target identity.

- [ ] **Step 2: Implement the delegation**

Replace the inline helpers with policy calls and keep `ChildDoneEffects` unchanged:

```ts
// hasActiveReplyWait -> hasActiveChildReplyWait(effects, env.PI_SUBAGENT_RUN_DIR, nowFn(), deliveredReplyWaits)
// asyncWaitIdentity -> childAsyncWaitIdentity(env)
// isOwnedAsyncWait -> isOwnedAsyncWaitHold(h, identity)
// hasActiveOwnedPlanReviewHold(routePane) -> effects.readHolds(runDir).some((h) =>
//   isOwnedPlanReviewHold(h, { ownerPane: env.HERDR_PANE_ID, ownerRunId: stampedOwnerRunId(), routePane, targetRunId: rootTargetRunId(env), now: nowFn() }))
// hasDurableOwnedHold(watches) -> hasDurableChildHold(effects, {
//   runDir, identity, watches,
//   rootPane: verifiedRootEntry(env)?.pane,
//   ownerPane: env.HERDR_PANE_ID,
//   ownerRunId: stampedOwnerRunId(),
//   rootTargetRunId: rootTargetRunId(env),
//   now: nowFn(),
// })
// syncAsyncWaitHold(watches) -> syncChildAsyncWaitHold(effects, {
//   runDir, identity, watches,
//   buildHold: (now, nextWatches) => buildHold(env, "async-wait", "parent", identity.targetPane, env.PI_SUBAGENT_RUN_ID, now, nextWatches),
//   now: nowFn,
// }) and reset asyncWaitContinuations only when the result is not "retry"
```

Do not change `attemptHoldPlan`, `onInput` steer-before-clear ordering, `deliveredReplyWaits` memo population, or `onAgentEnd`/`complete` ordering.

- [ ] **Step 3: Run the passing test**

Run: `bun test agent/extensions/subagent-herdr/child-done.test.ts agent/extensions/subagent-herdr/live-watches.test.ts agent/extensions/subagent-herdr/run-hold-policy.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

Run:
```sh
git add agent/extensions/subagent-herdr/child-done.ts
git commit -m "refactor(subagent-herdr): delegate child holds to run-hold policy"
```

### Task 6: Sync `AGENTS.md`

**Files:**
- Modify: `agent/extensions/subagent-herdr/AGENTS.md`

**Interfaces:**
- Consumes: the final code from Tasks 1–5.
- Produces: updated knowledge-base rows naming `run-hold-policy.ts` and the `holdPolicy` binding contracts.

- [ ] **Step 1: Update the knowledge-base rows**

Add a `run-hold-policy.ts` row and update the `run-lifecycle.ts`, `release-ledger.ts`, `index.ts`, and `child-done.ts` rows to name `holdPolicy` / the child policy helpers instead of the old per-site `isHeld`/`isPlanReviewHeld` bindings.

- [ ] **Step 2: Verify the documentation update**

Run: `grep -n "run-hold-policy" agent/extensions/subagent-herdr/AGENTS.md`
Expected: the new module and updated rows are present.

Run: `git diff --check`
Expected: no output.

- [ ] **Step 3: Commit**

Run:
```sh
git add agent/extensions/subagent-herdr/AGENTS.md
git commit -m "docs(subagent-herdr): document run-hold policy seam"
```

## Verification

- Run the explicit affected suites via `on_halt`, not blocking bash:
  ```sh
  bun test agent/extensions/subagent-herdr/run-hold-policy.test.ts agent/extensions/subagent-herdr/child-done.test.ts agent/extensions/subagent-herdr/run-lifecycle.test.ts agent/extensions/subagent-herdr/release-ledger.test.ts agent/extensions/subagent-herdr/run-evidence.test.ts agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/subagent-herdr/live-watches.test.ts agent/extensions/subagent-herdr/wake.test.ts
  ```
  Wait for the `[on_halt]` wake and confirm exit 0.
- Typecheck:
  ```sh
  cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json
  ```
- Run `git diff --check`.
  Expected: no output.
- Run the repo gate unpiped via `on_halt`:
  ```sh
  bash scripts/check.sh
  ```
  Wait for the `[on_halt]` wake and confirm exit 0.
