# Finished-run Notice Latency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut single finished-run delivery to ~50–200 ms and active fan-out delivery to ~250–400 ms by making `run-lifecycle.ts:readNow` check the `.exit` sidecar before probing herdr, flushing sole `done` notices immediately, capping fan-out coalescing at 300 ms, and folding only sidecar-proven siblings into a notice-driven flush.

**Architecture:** Three small changes across two pure modules. `run-lifecycle.ts` settles a `running` record from its `.exit` sidecar without a herdr probe and never closes a pane it has not observed; its `sweep` gains a `sidecarOnly` option that filters candidates by the existing `hasSidecar` effect. `release-ledger.ts` lowers `NOTICE_COALESCE_MS` to 300, returns a due-now deadline from `enqueue` when a `done` notice arrives with no other owned running record, and passes `sidecarOnly: true` on its notice-driven `sweep` call. No new module, no broker, no timer.

**Tech Stack:** TypeScript, `bun test`, `node:test`/`jest`-style fake timers already used by the suites, `tsc -p agent/extensions/subagent-herdr/tsconfig.json`.

**Spec:** `docs/superpowers/specs/2026-12-27-finished-run-latency-design.md`

## Global Constraints

- No new broker, socket subscription, or `fs.watch` layer.
- No `0 ms` bypass for all fan-out notices (only sole `done` notices flush immediately; fan-out still coalesces at 300 ms).
- No `rootNoticeRoute` for normal nested finished `done` notices.
- No auto-approval of `plan-review` or release of `reply-wait` holds: held runs have no `.exit` sidecar, so the sidecar fast path must never fire for them and `isHeld` must remain an input to `completionSignal` on live-pane reads and revival.
- Keep `LIVENESS_BACKSTOP_MS = 60_000` as the full reconciliation backstop; full pane-probing sweeps stay on the liveness tick.
- Foreign records remain display-only and never trigger lifecycle reads or closes.
- Preserve existing uncommitted work; commit only this feature's hunks.
- New tests must prove sidecar-first behavior even when herdr reports `working`/`idle`/`unreachable`, immediate sole `done`, shortened fan-out batching/dedupe, and no settlement/close for held runs.

## Review Focus

1. **A held run's `done` notice with no sidecar** — a `plan-review`/`reply-wait` held run whose notice arrives (record still `running`, no hold released) must stay `running`, close no pane, and not render a completion block; a later release still delivers the real verdict.
2. **A sidecar present while herdr still reports the pane `working`, `idle`, or `unreachable`** — `lifecycle.read` must transition the record to `done` (cause `sidecar-settle`) with zero probe calls, not report "still working" and wait for the 60 s tick.
3. **A sole `done` notice followed in the same tick by another notice (report/stalled)** — the due-now deadline must not be pushed back to `now + 300`; the batch flushes immediately and contains both.
4. **A sibling running record with no `.exit` sidecar during a notice-driven flush** — it must not be probed or settled by `flushBatch`; only the liveness tick's full sweep may probe it.
5. **A pane already gone when a record settles** — `finishDone` must not call `close` for a record whose pane observation was `gone` (or whose sidecar was read without a probe), so a reused pane id is never closed.

---

### Task 1: Sidecar-first `readNow` and no close without a pane observation

**Files:**
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.ts`
- Test: `agent/extensions/subagent-herdr/run-lifecycle.test.ts`

**Interfaces:**
- Consumes: `RunLifecycleEffects.hasSidecar(runDir: string, runId: string): boolean`, `effects.runDirOf(runId: string): string`, `extract(rec)`, `observe(rec, pane, transition?, extracted?)`, `finishDone(rec, cause)`.
- Produces: `readNow` settles a `running` record from `.exit` before any probe; `finishDone(rec: RunRecord, cause: LifecycleCause, close?: boolean): Promise<LifecycleTransition | undefined>` (default `close = true`); a sidecar-first transition has `cause: "sidecar-settle"` and `pane: { kind: "none" }`.

- [ ] **Step 1: Write the failing tests** in `run-lifecycle.test.ts` under `describe("run lifecycle: reading a running record")` (existing `world()` helper gives `w.sidecars`, `w.probes`, `w.results`, `w.held`, `w.count("probe")`, `w.count("close")`):

```ts
test("a sidecar settles done before probing a working pane", async () => {
  const w = world();
  w.probes.set("w1:p1", [live("working")]);
  w.sidecars.add("sub-0001");
  w.results.set("sub-0001", [CLEAN]);
  const r = rec();
  const o = await w.lifecycle.read(r);
  expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
  expect(o.pane).toEqual({ kind: "none" });
  expect(r.status).toBe("done");
  expect(w.count("probe")).toBe(0);
  expect(w.count("close")).toBe(0);
});

test("a sidecar settles done when herdr is unreachable", async () => {
  const w = world();
  w.probes.set("w1:p1", [{ kind: "unreachable", error: "herdr exited 1" }]);
  w.sidecars.add("sub-0001");
  w.results.set("sub-0001", [CLEAN]);
  const o = await w.lifecycle.read(rec());
  expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
  expect(w.count("probe")).toBe(0);
});

test("a sidecar settles done with no close even when the pane would be gone", async () => {
  const w = world();
  w.sidecars.add("sub-0001");
  w.results.set("sub-0001", [CLEAN]);
  const o = await w.lifecycle.read(rec());
  expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
  expect(w.count("probe")).toBe(0);
  expect(w.count("close")).toBe(0);
});

test("a gone pane with a signal closes nothing", async () => {
  const w = world();
  w.results.set("sub-0001", [CLEAN]); // no sidecar: gone arm runs, signal is the clean answer
  const o = await w.lifecycle.read(rec());
  expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
  expect(w.count("close")).toBe(0);
});

test("a sidecar still wins over a hold", async () => {
  const w = world();
  w.held.add("sub-0001");
  w.sidecars.add("sub-0001");
  w.results.set("sub-0001", [CLEAN]);
  const o = await w.lifecycle.read(rec());
  expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
});

test("a held run with no sidecar and a clean answer stays running", async () => {
  const w = world();
  w.held.add("sub-0001");
  w.probes.set("w1:p1", [live("done")]);
  w.results.set("sub-0001", [CLEAN]);
  const r = rec();
  const o = await w.lifecycle.read(r);
  expect(o.transition).toBeUndefined();
  expect(r.status).toBe("running");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts -t "sidecar"`
Expected: FAIL — the sidecar tests see a probe / `still running` or the wrong `cause`; `a gone pane with a signal closes nothing` fails with a `close` count of 1.

- [ ] **Step 3: Update the existing unreachable test** at `run-lifecycle.test.ts` (~line 375, "unreachable stays running, writes nothing, closes nothing, and keeps its error"): delete the line `w.sidecars.add("sub-0001");`. Under the new contract a sidecar means done regardless of `unreachable`. Leave its assertions unchanged.

- [ ] **Step 4: Implement in `run-lifecycle.ts`**

In `createRunLifecycle`, change `finishDone` to:

```ts
const finishDone = async (
  rec: RunRecord,
  cause: LifecycleCause,
  close = true,
): Promise<LifecycleTransition | undefined> => {
  const t = transition(rec, "done", cause);
  if (!t) return undefined;
  effects.saveMeta(rec);
  if (close) await closeQuietly(rec.paneId);
  clearHoldQuietly(rec);
  return t;
};
```

In `settle(rec, pane, fallback)`, call `finishDone(rec, "completion-signal", pane.kind !== "gone")` on the signal branch — a `gone` pane is skipped, `no-pane` (`kind: "none"`, no `paneId`) already no-ops.

In `readNow`, immediately after the `isLaunching` early return and **before** the `!rec.paneId` settle branch and before `effects.probe`, add the sidecar-first arm:

```ts
// Sidecar-first: the child's own completion write is unconditional evidence
// and outranks whatever the pane reports. No probe, and no close: the pane
// was not observed, and a pane id outlives its run.
if (effects.hasSidecar(effects.runDirOf(rec.runId), rec.runId)) {
  const result = await extract(rec);
  const t = await finishDone(rec, "sidecar-settle", false);
  return observe(rec, { kind: "none" }, t, result);
}
```

Keep the existing `probe` → `gone` → `unreachable`/!`done` → `done` arms below it unchanged.

- [ ] **Step 5: Run the suite to verify it passes**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts`
Expected: PASS. If any pre-existing test still asserts that a sidecar-present record stays `running` or gets its pane closed, adjust that specific expectation to the new contract (sidecar settles `done`, cause `sidecar-settle`, no probe, no close) and note it in the commit message.

- [ ] **Step 6: Commit**

```bash
git add agent/extensions/subagent-herdr/run-lifecycle.ts agent/extensions/subagent-herdr/run-lifecycle.test.ts
git commit -m "run-lifecycle: settle from .exit sidecar before probing herdr"
```

---

### Task 2: `sidecarOnly` option on `RunLifecycle.sweep`

**Files:**
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.ts`
- Test: `agent/extensions/subagent-herdr/run-lifecycle.test.ts`

**Interfaces:**
- Consumes: `effects.hasSidecar`, `effects.runDirOf`, `revivable(rec, now)` inside `createRunLifecycle`.
- Produces: `sweep(recs: readonly RunRecord[], opts?: { exclude?: ReadonlySet<string>; sidecarOnly?: boolean }): Promise<SweepResult>` — when `sidecarOnly` is true, a `running` record without a `.exit` sidecar is excluded; revival candidates are unchanged (they never probe).

- [ ] **Step 1: Write the failing tests** in `run-lifecycle.test.ts` under `describe("run lifecycle: sweep")`:

```ts
test("a sidecarOnly sweep skips running records without a sidecar and probes nothing", async () => {
  const w = world();
  const a = rec({ runId: "sub-0d01" }); // running, no sidecar
  const b = rec({ runId: "sub-0d02" }); // running, sidecar on disk
  w.sidecars.add("sub-0d02");
  w.results.set("sub-0d02", [CLEAN]);
  const res = await w.lifecycle.sweep([a, b], { sidecarOnly: true });
  expect(res.finished.map((o) => o.run.runId)).toEqual(["sub-0d02"]);
  expect(res.finished[0].transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
  expect(a.status).toBe("running");
  expect(w.count("probe")).toBe(0);
});

test("a sidecarOnly sweep still examines revivable failed records", async () => {
  const w = world();
  const f = rec({ runId: "sub-0d03", status: "failed", finishedAt: NOW - 1_000 });
  w.results.set("sub-0d03", [CLEAN]);
  const res = await w.lifecycle.sweep([f], { sidecarOnly: true });
  expect(res.finished.map((o) => o.run.runId)).toEqual(["sub-0d03"]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts -t "sidecarOnly"`
Expected: FAIL — the first test probes/settles `sub-0d01` (no sidecar) or the option is ignored.

- [ ] **Step 3: Implement in `run-lifecycle.ts`**

Widen the `RunLifecycle.sweep` interface signature to the `sidecarOnly` shape above, and change the `candidates` filter in `sweep`:

```ts
const candidates = recs.filter((rec) => {
  if (exclude.has(rec.runId)) return false;
  if (rec.status === "running") {
    if (opts?.sidecarOnly && !effects.hasSidecar(effects.runDirOf(rec.runId), rec.runId)) return false;
    return true;
  }
  return revivable(rec, now);
});
```

No other change to `sweep`'s body; a `sidecarOnly` running candidate is settled by `read(rec)` via Task 1's sidecar-first `readNow`, which issues no probe.

- [ ] **Step 4: Run the suite to verify it passes**

Run: `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/extensions/subagent-herdr/run-lifecycle.ts agent/extensions/subagent-herdr/run-lifecycle.test.ts
git commit -m "run-lifecycle: add sidecarOnly sweep for notice-driven piggyback"
```

---

### Task 3: 300 ms coalescing and immediate sole-`done` flush

**Files:**
- Modify: `agent/extensions/subagent-herdr/release-ledger.ts`
- Test: `agent/extensions/subagent-herdr/release-ledger.test.ts`

**Interfaces:**
- Consumes: `isOwnedBy(rec, deps.ownerPane)` via the ledger's existing `isOwned` helper, `deps.records()`, `deadline`, `pending`.
- Produces: `NOTICE_COALESCE_MS = 300`; `enqueue(notice: Notice, now: number): number | undefined` returns `now` (due-now deadline) for a `done` notice when no *other* owned record is `running`, and returns the sliding `now + NOTICE_COALESCE_MS` deadline otherwise; a later notice arriving while the deadline is already due (`deadline <= now`) does not push it back.

- [ ] **Step 1: Write the failing tests** in `release-ledger.test.ts` under `describe("release ledger: coalescing")` (the `world()` helper exposes `w.ledger`, `w.finishes`, `w.results`, `w.sidecars`; set `w.finishes.set("sub-0a01", "done")` so the lifecycle read settles it):

```ts
test("a sole done notice flushes immediately when no other owned run is running", async () => {
  const w = world([rec({ runId: "sub-0a01" })]);
  w.results.set("sub-0a01", answer("A"));
  w.finishes.set("sub-0a01", "done");
  const d = w.ledger.enqueue(done("sub-0a01"), NOW);
  expect(d).toBe(NOW);
  const text = await w.ledger.flush(NOW);
  expect(text).toContain("=== sub-0a01 A");
});

test("a fan-out done notice coalesces for 300 ms behind a running sibling", async () => {
  const w = world([rec({ runId: "sub-0a01" }), rec({ runId: "sub-0a02" })]);
  w.results.set("sub-0a01", answer("A"));
  w.finishes.set("sub-0a01", "done");
  expect(NOTICE_COALESCE_MS).toBe(300);
  const d = w.ledger.enqueue(done("sub-0a01"), NOW);
  expect(d).toBe(NOW + 300);
});

test("a foreign or terminal record does not block the immediate sole done", async () => {
  const foreign = rec({ runId: "sub-0a03", ownerPane: "other-pane" });
  const w = world([rec({ runId: "sub-0a01" }), foreign]);
  w.results.set("sub-0a01", answer("A"));
  w.finishes.set("sub-0a01", "done");
  expect(w.ledger.enqueue(done("sub-0a01"), NOW)).toBe(NOW);
});

test("a later notice in the same tick does not push a due-now deadline back", async () => {
  const w = world([rec({ runId: "sub-0a01" })]);
  w.results.set("sub-0a01", answer("A"));
  w.finishes.set("sub-0a01", "done");
  expect(w.ledger.enqueue(done("sub-0a01"), NOW)).toBe(NOW);
  expect(w.ledger.enqueue({ runId: "sub-0a01", agent: "worker", kind: "report", text: "mid" }, NOW)).toBe(NOW);
});
```

- [ ] **Step 2: Update the existing window test** at `release-ledger.test.ts` (~line 268, "sliding coalescing: every enqueue re-arms the deadline to now + 1200"): rename it to `now + 300`, and change `expect(NOTICE_COALESCE_MS).toBe(1_200)` to `toBe(300)`, `NOW + 1_200` to `NOW + 300`, and the two arithmetic uses to `300`.

- [ ] **Step 3: Run to verify failure**

Run: `bun test agent/extensions/subagent-herdr/release-ledger.test.ts -t "coalescing"`
Expected: FAIL — `NOTICE_COALESCE_MS` is 1200 and the sole-done deadline is `NOW + 1200`.

- [ ] **Step 4: Implement in `release-ledger.ts`**

Change `export const NOTICE_COALESCE_MS = 1_200;` to `300` and update its docstring comment to say it is the active fan-out cap while a sole `done` notice flushes immediately.

In `createReleaseLedger`, replace `enqueue` with:

```ts
const soleDone = (notice: Notice): boolean =>
  notice.kind === "done" &&
  !deps.records().some(
    (r) => r.status === "running" && isOwned(r) && r.runId !== notice.runId,
  );

const enqueue = (notice: Notice, now: number): number | undefined => {
  if (shutDown) return undefined;
  pending.push(notice);
  const dueNow = deadline !== undefined && deadline <= now;
  if (soleDone(notice)) {
    // Immediate wake for a single/last finished child.
    deadline = now;
  } else if (!dueNow) {
    // Sliding, and never backwards: a tick that started before a direct
    // notice arrived must not pull the window in under it.
    deadline = Math.max(deadline ?? Number.NEGATIVE_INFINITY, now + NOTICE_COALESCE_MS);
  }
  return deadline;
};
```

Update the `ReleaseLedger.enqueue` docstring in the interface to describe both deadlines (`now` for a sole `done`, `now + NOTICE_COALESCE_MS` otherwise). Optionally update the module header "Coalescing" bullet and the `index.ts` header comment at ~lines 60–67 ("Near-simultaneous notices are coalesced ... 300 ms, a lone finished child flushes at once").

- [ ] **Step 5: Run the suite to verify it passes**

Run: `bun test agent/extensions/subagent-herdr/release-ledger.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add agent/extensions/subagent-herdr/release-ledger.ts agent/extensions/subagent-herdr/release-ledger.test.ts
git commit -m "release-ledger: flush sole done immediately, cap fan-out window at 300 ms"
```

---

### Task 4: Sidecar-only piggyback sweep in `flushBatch`

**Files:**
- Modify: `agent/extensions/subagent-herdr/release-ledger.ts`
- Test: `agent/extensions/subagent-herdr/release-ledger.test.ts`

**Interfaces:**
- Consumes: `RunLifecycle.sweep(recs, { exclude?, sidecarOnly? })` from Task 2.
- Produces: `flushBatch` calls `deps.lifecycle.sweep(deps.records().filter(isOwned), { exclude, sidecarOnly: true })`; `tickBody` keeps its full sweep without `sidecarOnly`.

- [ ] **Step 1: Write the failing test** in `release-ledger.test.ts` under `describe("release ledger: sweep fold")`, after extending the `world()` stub's `lifecycle.sweep` so it honors `sidecarOnly` (skip a `running` record not in `sidecars`) and records the option:

```ts
// in world(), inside lifecycle.sweep:
if (opts?.sidecarOnly) {
  for (const r of recs) {
    if (r.status === "running" && !sidecars.has(r.runId)) {
      // skipped, as run-lifecycle.sweep now does
    }
  }
}
```

Make the stub filter `recs` accordingly and add `sweepOpts: (opts ?? {})[]` (push one entry per sweep call), then:

```ts
test("a notice-driven flush folds only sidecar-proven siblings, not a running sibling without one", async () => {
  const w = world([rec({ runId: "sub-0c01" }), rec({ runId: "sub-0c02" })]);
  w.results.set("sub-0c01", answer("result A"));
  w.results.set("sub-0c02", answer("result B"));
  w.sidecars.add("sub-0c01");
  const text = await w.deliver(done("sub-0c01"));
  expect(text).toContain("result A");
  expect(text).not.toContain("result B");
  expect(w.ledger.briefedRunIds.has("sub-0c02")).toBe(false);
  expect(w.sweepOpts[0]).toEqual({ exclude: expect.any(Set), sidecarOnly: true });
});
```

And update the existing "sweep fold" test (sub-0c02 with no notice): add `w.sidecars.add("sub-0c02")` so the finished sibling is still eligible under `sidecarOnly`, keeping its assertions.

- [ ] **Step 2: Run to verify failure**

Run: `bun test agent/extensions/subagent-herdr/release-ledger.test.ts -t "sweep fold"`
Expected: FAIL — the flush currently sweeps unconditionally, so `result B` is folded in and `sweepOpts[0].sidecarOnly` is undefined.

- [ ] **Step 3: Implement in `release-ledger.ts`**

In `flushBatch`, change the sweep call to:

```ts
const sweep = await deps.lifecycle.sweep(deps.records().filter(isOwned), {
  exclude,
  sidecarOnly: true,
});
```

Leave `tickBody`'s `deps.lifecycle.sweep(owned, { exclude })` untouched so full pane probing stays on the 60 s liveness tick. Update the `flushBatch` comment ("Fold in other owned runs that finished since the last wake") to say only sidecar-proven siblings are folded on a notice-driven flush and full probing remains on the liveness tick.

- [ ] **Step 4: Run the suite to verify it passes**

Run: `bun test agent/extensions/subagent-herdr/release-ledger.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/extensions/subagent-herdr/release-ledger.ts agent/extensions/subagent-herdr/release-ledger.test.ts
git commit -m "release-ledger: sidecar-only piggyback sweep on notice-driven flush"
```

---

### Task 5: Factory wake-path tests and documentation

**Files:**
- Modify: `agent/extensions/subagent-herdr/wake.test.ts`
- Modify: `agent/extensions/subagent-herdr/AGENTS.md`

**Interfaces:**
- Consumes: `index.ts`'s `armFlush` / `enqueueNotice` (unchanged — a returned `deadline` of `Date.now()` arms a `setTimeout` of ~0 ms) and the `freshExtension`, `stubPi`, `advance`, `NOTICE_COALESCE_MS` helpers already in `wake.test.ts`.
- Produces: end-to-end tests for immediate sole `done`, fan-out coalescing, sidecar-with-unreachable-herdr, and a held run; `AGENTS.md` rows updated to the new constants/behavior.

- [ ] **Step 1: Add the failing wake-path tests** in `wake.test.ts` under `describe("wake path (extension factory)")`:

```ts
test("a sole done notice delivers without waiting out the coalesce window", async () => {
  const createExtension = await freshExtension([
    { runId: "sub-cccc", agent: "worker", answer: "solo done", hasSession: true, hasSidecar: true },
  ]);
  const { pi, sent, getInputHandler, getShutdownHandler } = stubPi();
  createExtension(pi);
  getInputHandler()({ text: formatNotice("sub-cccc", "worker", "done") });
  await advance(0); // the due-now timer, not NOTICE_COALESCE_MS
  expect(sent.length).toBe(1);
  expect(sent[0].options?.deliverAs).toBe("steer");
  expect(sent[0].text).toContain("solo done");
  getShutdownHandler()();
});

test("a sole done notice with herdr unreachable still settles from the sidecar and wakes", async () => {
  // herdrState.probeAgent already returns GONE in beforeEach; set an unreachable
  // variant if the suite exposes one, and give the run hasSidecar: true.
});

test("a two-child fan-out still coalesces into one briefing within 300 ms", async () => {
  // Same shape as "coalesces two done notices into one steering briefing",
  // but assert NOTICE_COALESCE_MS is 300 and no send before the final advance(1).
});

test("a held run's done notice settles nothing and wakes with no completion block", async () => {
  // Fixture: a run with an active run-hold.json (use the same hold setup the
  // existing held-run wake tests use) and hasSidecar: false; send its done
  // notice; after advance(0) and flushWindow() the record stays running and
  // nothing was closed.
});
```

Fill the two placeholders concretely against the existing `freshExtension` / `herdrState` / hold fixtures in `wake.test.ts`: for the unreachable case set `herdrState.probeAgent = async () => ({ kind: "unreachable", error: "herdr exited 1" })` (or the helper the suite already uses for unreachable probes); for the held case create the run's `run-hold.json` the way the existing `plan-review`/`reply-wait` wake tests do and assert `sent` is empty and the run's `meta.json` status is still `running`.

- [ ] **Step 2: Run to verify failure**

Run: `bun test agent/extensions/subagent-herdr/wake.test.ts`
Expected: the sole-done test fails today (no send after `advance(0)`); the fan-out constant assertion fails with 1200.

- [ ] **Step 3: Fix any existing wake tests whose fixture assumed the 1200 ms window or a sole done waiting.** Run the suite and, for each failure, adjust the timer advance to use `NOTICE_COALESCE_MS`/`advance(0)` rather than hard-coded 1200, or add a second running fixture record where the test's intent is "fan-out batching". Do not weaken any assertion about dedupe, health-check pairing, ownership, pane closure, or holds.

- [ ] **Step 4: Update documentation** in `agent/extensions/subagent-herdr/AGENTS.md`:
  - In the `release-ledger.ts` row, change `coalescing (NOTICE_COALESCE_MS 1.2 s :153)` to `NOTICE_COALESCE_MS 300 (:153), immediate flush for a sole done notice (no other owned running record), sidecar-only piggyback sweep on notice flushes; full probing stays on the liveness tick`.
  - In the `run-lifecycle.ts` row, add `readNow checks the .exit sidecar before any probe (cause sidecar-settle, never closes an unprobed pane) and sweep accepts sidecarOnly`.
  - In the `index.ts` header comment near lines 60–67, replace the "coalesced into one turn" sentence's window description with the 300 ms fan-out window plus immediate sole-done flush.

- [ ] **Step 5: Run the suite to verify it passes**

Run: `bun test agent/extensions/subagent-herdr/wake.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add agent/extensions/subagent-herdr/wake.test.ts agent/extensions/subagent-herdr/AGENTS.md agent/extensions/subagent-herdr/index.ts
git commit -m "wake: pin sidecar-first immediate done delivery and 300 ms fan-out coalescing"
```

---

### Task 6: Full verification

**Files:**
- Verify only: `agent/extensions/subagent-herdr/` (no source change).

- [ ] **Step 1: Run every suite in the scope**

Run: `bun test agent/extensions/subagent-herdr/`
Expected: all suites pass (lib, parent-proof, child-done, run-lifecycle, release-ledger, rundir, settle-stuck, wake, briefing, run-evidence, endpoint, herdr-socket, rundir-win-rename).

- [ ] **Step 2: Typecheck the runtime modules**

Run: `cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json`
Expected: no errors. (`sweep`'s new option and `finishDone`'s optional parameter must not break any other caller — the only caller of `sweep` with the extra option is `release-ledger.ts`.)

- [ ] **Step 3: Confirm the constraints by inspection**

Run: `git diff --stat` and `git diff` for the feature branch.
Expected: no new file in `agent/extensions/subagent-herdr/`; no `rootNoticeRoute` call added; `LIVENESS_BACKSTOP_MS` still `60_000` in `release-ledger.ts`; `completionSignal`'s `isHeld` argument still present in `run-lifecycle.ts`; `tickBody`'s sweep call has no `sidecarOnly`; only this feature's hunks staged/committed (existing uncommitted work preserved).

- [ ] **Step 4 (optional) End-to-end timing check:** compare a finished run's `.exit` sidecar `at`/mtime against the orchestrator's wake timestamp (`sent` time in a live session) to confirm ~50–200 ms for a sole child and ~250–400 ms for a two-child fan-out.

## New Files

- `docs/superpowers/plans/2026-12-27-finished-run-latency.md` — this plan document (records the decisions above for the executor and reviewer).

## Verification

- `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts` — sidecar-first `done` with zero probes under working/unreachable/gone panes, `cause: "sidecar-settle"`, no close for unprobed or gone panes, hold does not override a sidecar and a held run without one stays running, `sidecarOnly` sweep skips non-sidecar running records and probes nothing.
- `bun test agent/extensions/subagent-herdr/release-ledger.test.ts` — `NOTICE_COALESCE_MS === 300`, sole `done` deadline is `NOW`, fan-out deadline is `NOW + 300`, a later notice does not push a due-now deadline back, notice-driven flush passes `sidecarOnly: true` and does not fold a running sibling without a sidecar.
- `bun test agent/extensions/subagent-herdr/wake.test.ts` — sole `done` delivers after `advance(0)` as a `steer` briefing, a held run's `done` notice settles nothing and wakes with no completion block, a two-child fan-out still coalesces within 300 ms.
- `bun test agent/extensions/subagent-herdr/` and `./node_modules/.bin/tsc -p tsconfig.json` in that directory — full suite and typecheck.

## Risks

- **Existing tests assume the old contract.** `run-lifecycle.test.ts`'s unreachable test seeds a sidecar and expects "stays running"; the coalescing test hard-codes 1200 ms; the sweep-fold ledger test relies on the stub folding a running record with no sidecar. Each is updated in its task rather than special-cased in code.
- **Fan-out split.** Siblings finishing 400–1,100 ms apart now land in separate idle-turn wakes instead of one 1.2 s batch; this is the accepted cost of the 300 ms cap.
- **Sole `done` close semantics.** A sidecar-first settlement no longer calls `closePane` for a pane it did not probe; the child shuts itself down after writing the sidecar, and `settleFromSidecar` already follows the same "pane ids outlive runs" rule. If a lingering pane is observed in practice, the remedy belongs in the child's exit path, not in `readNow`.
- **Immediate-deadline ordering.** `enqueue` keeping a `deadline <= now` prevents a same-tick notice from delaying a due-now flush; if a tick's returned `deadline` is read after another enqueue, `tickBody` already returns the current `deadline`, which remains correct.
