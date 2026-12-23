# Pi-web architecture deepening — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> **Execution note:** Original draft retained for wave order only. The large revised planner output was discarded; use the approved design and the five seam corrections in the card briefs/ledger, not the draft’s pre-written code snippets.


**Goal:** Deepen pi-web modules so each rule has one owner, wire contracts stay explicit, and the no-build SPA loses duplicate decisions.

**Architecture:** Execute in the advisor’s dependency order: C5 → C3 → C6 → C2 → C1 → C7 → C4. Each card is one reviewable task with its own tests and commit boundary. Server contract changes land before daemon composition; client fixture guards land before paint extraction.

**Tech Stack:** Bun/TypeScript (`scripts/pi-web/*.ts`), plain browser ES modules (`scripts/pi-web/web/assets/*.js`), checked-in JSON fixtures, `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-23-pi-web-architecture-design.md`

## Global Constraints

- Preserve the no-build SPA: no generated asset build step; no TypeScript import from browser code.
- Preserve per-verb effects-object injection; do not add shared herdr/disk/clock port abstractions.
- Preserve existing herdr wire-contract tests and existing daemon call/subscription assertions.
- Do not restructure `layout.ts`, `run-lifecycle.ts`, `release-ledger.ts`, or introduce `lib/git.ts`.
- Do not touch pre-existing dirty `agent/agents/advisor.md`, `agent/agents/worker.md`, `agent/settings.json`.
- Work only on `refactor/pi-web-architecture-2026-12-23`.
- Cancelled Round 2 questionnaire answers are not approved requirements. C6 adds happy-path pins only; invalid-input coverage remains deferred. C3 test edits are limited to mechanical removal of counter assertions.
- No new listening ports or herdr wire contracts.
- Use TDD: observe a failing test/check before production implementation, then focused GREEN and broader suite; run the repository gate before final completion claims.

## Review Focus

Each input/condition below gets a test in the owning task:

1. **Exact `SessionRow` key set and orphan attribution** — C2 tests assert `role` on every row, `ownerPane` only on live-parented children, no `runId`, and missing role/owner stays orphan; no silent schema drift.
2. **C1 herdr wire retention** — C1 keeps every existing `daemon.test.ts` call/subscription assertion and the new controls composition test; moving code must not drop any `socket.call` or subscription.
3. **Queue lease expiry uses injected clock** — C1 adds a daemon test proving `seams.now` expires/controls queue leases without introducing a new clock port.
4. **C4 rebuild vs incremental paint** — C4 tests assert full rebuild closes cards/drops focus, while incremental append/repaint preserves open cards, focus, unchanged-node identity, and scroll stability.
5. **C7 fixtures work in both runtimes without browser build/fetch** — C7 tests read the same checked-in JSON from server and SPA test suites; no app code fetches or imports build-generated fixtures.

## Preflight Conflict Scan

Run before Task 1 and re-check before each commit:

- `git status --short` — confirm only expected tracked changes plus the three untouched pre-existing dirty files; abort if unrelated dirty files appear.
- `git branch --show-current` — must be `refactor/pi-web-architecture-2026-12-23`.
- **Shared file: `scripts/pi-web/daemon.ts`** — C2 changes `SessionRow`/`buildSessionsPayload`/`ownerMapFor` area; C1 later changes controls/constants/queue area. C2 must land first; C1 must preserve C2’s role/attribution code.
- **Shared file: `scripts/pi-web/daemon.test.ts`** — C2 changes row-contract tests; C1 adds controls/queue tests. Keep both; C1 must not overwrite C2 assertions.
- **Shared file: `scripts/pi-web/web/assets/view-model.js`** — C2 removes the duplicate classifier/cwd fallback and updates `groupSessions`; C4 imports remaining view-model exports. C4 must not depend on `classifyPane`/`runIdFromName`.
- **Shared test: `scripts/pi-web/view-model.test.ts`** — C2 updates `PARENT`/`childPane`/`SHELL` and grouping tests; C7 later adds fixture consumers. C7 must preserve C2 role fields.
- **Shared test: `scripts/pi-web/web-dom.test.ts`** — C2 adds `role` to `PANE`; C4 adds paint/focus tests. C2 precedes C4.
- **C3 preflight:** `grep -R "\.status()" scripts/pi-web --include="*.ts"` / `grep -R "status()" scripts/pi-web/daemon.ts` — confirm no production caller consumes `TranscriptCache.status()` before deletion.
- **C5 preflight:** verify `server.ts` duplicate is the two identical `/** A running server, plus the resolved bind for the daemon's log. */` lines before `RunningServer`; keep `PLACEHOLDER_INDEX` and `staticFile` fallback unchanged.
- **C1 interface preflight:** `controls.ts` consumes existing `branchOf`, `pendingOf`, `provenStatusOf`, `bridgeFor`, snapshot cache, `socket`, `queue`, `seams`, `log`; bridge eviction remains in `daemon.ts`.

---

## Task 1 — C5: remove duplicated server JSDoc line

**Files:**
- Modify: `scripts/pi-web/server.ts` — remove the duplicated JSDoc line immediately above `export interface RunningServer`.

**Interfaces:**
- Consumes: none.
- Produces: unchanged `PLACEHOLDER_INDEX`, `ServeOptions`, `RunningServer`, `startServer`, `staticFile`.

- [ ] **Step 1: RED check (comment-only task)**
  Run:
  ```bash
  grep -c "A running server, plus the resolved bind for the daemon's log" scripts/pi-web/server.ts
  ```
  Expected before: `2` (fails a one-occurrence check). C5 is comment-only, so no behavioral RED test is meaningful; this count is the failing check.

- [ ] **Step 2: Minimal implementation**
  Delete the second identical `/** A running server, plus the resolved bind for the daemon's log. */` line above `export interface RunningServer`. Do not alter `PLACEHOLDER_INDEX`, the `staticFile` fallback, or any bind guard.

- [ ] **Step 3: GREEN check**
  Run:
  ```bash
  grep -c "A running server, plus the resolved bind for the daemon's log" scripts/pi-web/server.ts
  bun test scripts/pi-web/server.test.ts
  ```
  Expected: count `1`; server tests PASS, including placeholder-index fallback tests.

- [ ] **Step 4: Broader suite**
  Run: `bun test scripts/pi-web/cli.test.ts scripts/pi-web/server.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit boundary**
  Commit only `scripts/pi-web/server.ts`:
  ```bash
  git add scripts/pi-web/server.ts
  git commit -m "chore(pi-web): remove duplicate server JSDoc line"
  ```

---

## Task 2 — C3: remove `TranscriptCache.status()` and unused counters

**Files:**
- Modify: `scripts/pi-web/transcript-cache.ts` — remove `status` from `TranscriptCache` interface and returned object; remove `parsed`, `servedFromCache`, `reparseFailures`, and their increments.
- Modify: `scripts/pi-web/transcript-cache.test.ts` — mechanically remove only counter assertions at the current `status()` call sites (servedFromCache, reparseFailures, watched); preserve all behavioral assertions.

**Interfaces:**
- Consumes: existing `TranscriptCacheEffects`, `TranscriptGrowth`.
- Produces:
  ```ts
  export interface TranscriptCache {
    branch(path: string): readonly TranscriptEntry[];
    poll(): void;
    prune(paths: readonly string[]): number;
    stop(): void;
  }
  ```

- [ ] **Step 1: RED/type-contract check**
  Because C3 forbids adding new tests, use the type contract as the failing check: remove `status()` from the `TranscriptCache` interface in `transcript-cache.ts` first, then run:
  ```bash
  bunx tsc --noEmit -p scripts/pi-web/tsconfig.json
  ```
  Expected: FAIL with `Property 'status' does not exist on type 'TranscriptCache'` at the remaining `h.cache.status()` calls in `transcript-cache.test.ts`.

- [ ] **Step 2: Mechanically edit tests**
  Remove only counter assertions:
  - servedFromCache assertion in “a quiet transcript parses ONCE”
  - both reparseFailures assertions in “a missing transcript is ‘no transcript yet’”
  - watched assertions in “prune follows the snapshot; stop drops the tailers”

  Preserve behavioral assertions: parse counts, branch lengths, growth events, prune return values, teardown count, re-watch baseline behavior, idempotent `stop()`.

- [ ] **Step 3: Minimal implementation**
  In `transcript-cache.ts`, remove the three counters, their increments in `branch()` catch/reparse/cache-hit paths, and the `status()` method from the returned cache object. Keep `branch`, `poll`, `prune`, `stop`, tailer start/teardown, and `onGrowth` error isolation unchanged.

- [ ] **Step 4: GREEN**
  Run:
  ```bash
  bunx tsc --noEmit -p scripts/pi-web/tsconfig.json
  bun test scripts/pi-web/transcript-cache.test.ts
  ```
  Expected: typecheck PASS; transcript-cache tests PASS.

- [ ] **Step 5: Broader suite**
  Run: `bun test scripts/pi-web/tailer.test.ts scripts/pi-web/branch.test.ts scripts/pi-web/transcript-cache.test.ts scripts/pi-web/daemon.test.ts`
  Expected: PASS.

- [ ] **Step 6: Commit boundary**
  ```bash
  git add scripts/pi-web/transcript-cache.ts scripts/pi-web/transcript-cache.test.ts
  git commit -m "refactor(pi-web): remove transcript cache status counters"
  ```

**Ambiguity flag:** A true behavioral RED test cannot be added without violating the C3 rule restricting test edits to mechanical counter-assertion removal. This plan intentionally uses the TypeScript contract failure as RED.

---

## Task 3 — C6: add happy-path argv pins for all 11 `cliArgsFor` verbs

**Files:**
- Modify: `scripts/pi-web/herdr-socket.test.ts` — extend `cliArgsFor` describe fixtures and add happy-path assertions for the five currently unpinned verbs: `agent.list`, `pane.list`, `tab.list`, `pane.get`, `pane.close`. Leave existing invalid-input test untouched.

**Interfaces:**
- Consumes: `cliArgsFor(method: string, params: Record<string, unknown>): string[] | null` in `herdr-socket.ts`.
- Produces: no production interface change.

- [ ] **Step 1: RED characterization (test-only card)**
  Add fixture entries and assertions under `describe("cliArgsFor — the verb surface...")`:
  ```ts
  // Add P: agentList {}, paneList {}, tabList { workspace_id: "w5" },
  //        paneGet { pane_id: "w5:p1" }, paneClose { pane_id: "w5:p5" }
  expect(cliArgsFor("agent.list", P.agentList!)).toEqual(["agent", "list"]);
  expect(cliArgsFor("pane.list", P.paneList!)).toEqual(["pane", "list"]);
  expect(cliArgsFor("tab.list", P.tabList!)).toEqual(["tab", "list", "--workspace", "w5"]);
  expect(cliArgsFor("pane.get", P.paneGet!)).toEqual(["pane", "get", "w5:p1"]);
  expect(cliArgsFor("pane.close", P.paneClose!)).toEqual(["pane", "close", "w5:p5"]);
  ```
  Run focused test before any production change. Expected: PASS (there is no production change for C6; current `cliArgsFor` already implements these verbs). Do not add or expand invalid-input assertions; the existing invalid-input test stays as-is.

- [ ] **Step 2: Confirm all 11 verbs are pinned**
  The describe block must now cover: `session.snapshot`, `agent.list`, `pane.list`, `tab.list`, `agent.get`, `pane.get`, `pane.send_text`, `pane.send_keys`, `pane.close`, `tab.create`, `agent.start`.

- [ ] **Step 3: GREEN**
  Run:
  ```bash
  bun test scripts/pi-web/herdr-socket.test.ts
  ```
  Expected: PASS.

- [ ] **Step 4: Broader suite**
  Run: `bun test scripts/pi-web/herdr-socket.test.ts scripts/pi-web/daemon.test.ts`
  Expected: PASS; no wire-contract assertion removed or changed.

- [ ] **Step 5: Commit boundary**
  ```bash
  git add scripts/pi-web/herdr-socket.test.ts
  git commit -m "test(pi-web): pin happy-path argv for all cliArgsFor verbs"
  ```

**Ambiguity flag:** C6 is test-only; no production code fails before it. The expected outcome of the first run is PASS, not a RED failure.

---

## Task 4 — C2: emit `SessionRow.role` and remove SPA duplicate classifier

**Files:**
- Modify: `scripts/pi-web/daemon.ts` — `SessionRow`, `buildSessionsPayload`.
- Modify: `scripts/pi-web/daemon.test.ts` — row-key contract and orphan/role assertions.
- Modify: `scripts/pi-web/web/assets/view-model.js` — remove duplicate classifier and cwd fallback; `groupSessions` consumes `role`/`ownerPane`.
- Modify: `scripts/pi-web/view-model.test.ts` — update pane fixtures with `role`; update `groupSessions` tests; remove now-invalid duplicate-classifier tests.
- Modify: `scripts/pi-web/web-dom.test.ts` — add `role: "parent"` to `PANE` fixture if needed.

**Interfaces:**
- Consumes: `classify(panes, metaFor): Tree` and `SessionRole = "parent" | "child" | "none"` from `sessions.ts`.
- Produces:
  ```ts
  export interface SessionRow {
    pane: string;
    status: AgentStatus;
    role: SessionRole;
    label: string;
    name: string;
    cwd: string;
    sessionPath: string;
    pending: boolean;
    modalDisabled: boolean;
    busy: BusyInfo;
    controls: ControlMatrix;
    ownerPane?: string; // live-parented children only; never runId
  }
  ```
  SPA `groupSessions(panes)` consumes `pane.role` and optional `pane.ownerPane` only; no cwd matching and no local classifier.

- [ ] **Step 1: RED tests**
  In `daemon.test.ts`:
  - Add `"role"` to `CONTRACT_FIELDS`.
  - Assert parent row `role === "parent"`, Kanban row `role === "none"`, child row `role === "child"` plus `ownerPane === "w5:p1"`.
  - Assert child with non-live/no-record owner has `role === "child"` and no `ownerPane` key.
  - Keep exact key-set assertions: parent/kanban `[...CONTRACT_FIELDS]`, child `[...CONTRACT_FIELDS, "ownerPane"]`; assert `"runId" in row === false` on all rows.

  In `view-model.test.ts`:
  - Give `PARENT`/`childPane`/`SHELL` fixtures explicit `role` (`parent`/`child`/`none`).
  - Replace cwd-attribution tests with a test that a child carrying a matching cwd but no `ownerPane` is an orphan (proves cwd fallback removed).
  - Add a test that missing/unknown `role` is treated as an orphan, never promoted to parent, and `role: "none"` appears in neither group.
  - Remove/retarget tests that directly import `classifyPane`/`runIdFromName` from `view-model.js`; those rules are owned/tested by `sessions.ts`.

  Run:
  ```bash
  bun test scripts/pi-web/daemon.test.ts scripts/pi-web/view-model.test.ts
  ```
  Expected RED: row tests fail expecting `role` but rows lack it; groupSessions still nests by cwd/classify or missing-role test fails against current SPA fallback.

- [ ] **Step 2: Minimal daemon implementation**
  In `daemon.ts` `buildSessionsPayload`:
  - Call `classify(panes, effects.metaFor)` once.
  - Build paneId → role for parents/children/orphans, paneId → live owner for `childrenByOwnerPane`, and default unclassified panes to `"none"`.
  - Emit `role` on every row; emit `ownerPane` only for live-parented children; never emit `runId`.
  - Pass the same owner map to `rolledUpObservations`; keep `ownerMapFor` for the daemon observe pass (or derive from the same classify path without a second classification inside the payload).

- [ ] **Step 3: Minimal SPA implementation**
  In `web/assets/view-model.js`:
  - Remove `PARENT_MARKER`, `CHILD_MARKER`, `RUN_ID_TAIL`, `norm`, `runIdFromName`, `classifyPane`.
  - Update module comments to state the server owns classification.
  - Rewrite `groupSessions` to use only `pane.role` and `pane.ownerPane`: `parent` rows become parents; `none` rows appear nowhere; child or missing/unknown-role rows nest only under an explicit live parent `ownerPane`; everything else goes to `orphans`. Remove `parentsByCwd`/cwd matching.

- [ ] **Step 4: GREEN**
  Run:
  ```bash
  bun test scripts/pi-web/daemon.test.ts scripts/pi-web/view-model.test.ts scripts/pi-web/web-dom.test.ts scripts/pi-web/sessions.test.ts
  ```
  Expected: PASS.

- [ ] **Step 5: Broader suite**
  Run: `bun test scripts/pi-web/`
  Expected: PASS.

- [ ] **Step 6: Commit boundary**
  ```bash
  git add scripts/pi-web/daemon.ts scripts/pi-web/daemon.test.ts \
    scripts/pi-web/web/assets/view-model.js scripts/pi-web/view-model.test.ts \
    scripts/pi-web/web-dom.test.ts
  git commit -m "refactor(pi-web): put session role on rows and drop SPA classifier"
  ```

**Ambiguity flags:**
- Design says “missing role/owner attribution is an orphan”; plan treats `role: "child"` without a valid live `ownerPane`, plus missing/unknown `role`, as orphans, while `role: "none"` is ignored entirely.
- Plan removes `classifyPane`/`runIdFromName` exports from `view-model.js`; preflight must confirm no production browser code imports them.

---

## Task 5 — C1: extract `createControls` composition module and use injected queue clock

**Files:**
- Create: `scripts/pi-web/controls.ts` — `createControls` composition for the eight control closures and shared helpers including `verifiedSwitch`, proof constants, `thinkingLevelOf`.
- Create: `scripts/pi-web/controls.test.ts` — composition seam contract test.
- Modify: `scripts/pi-web/daemon.ts` — import `createControls`; create queue with `seams.now ?? Date.now`; pass collaborators; remove moved closures/constants/helpers; re-export public constants if needed for compatibility.
- Modify: `scripts/pi-web/daemon.test.ts` — add injected-clock queue lease expiry test; retain all existing herdr call/subscription assertions.

**Interfaces:**
- Consumes (unchanged per-verb effects interfaces): `deliverPrompt`/`PromptEffects`, `createQuestionnaireBridge`/`QuestionnaireBridge`, `abortRun`/`AbortEffects`, `startSession`/`StartEffects`, `stopSession`/`StopEffects`, `createInjectQueue`/`PaneInjectQueue`.
- Produces:
  ```ts
  export interface ControlsDeps {
    socket: Pick<HerdrSocket, "call">;
    queue: PaneInjectQueue;
    seams: { cliCall?: typeof defaultCliCall; now(): number; sleep(ms: number): Promise<void> };
    log(message: string): void;
    branchOf(paneId: string): Promise<readonly TranscriptEntry[]>;
    pendingOf(paneId: string): Promise<boolean>;
    provenStatusOf(paneId: string): Promise<AgentStatus | "not_found">;
    bridgeFor(paneId: string): Promise<QuestionnaireBridge | null>;
    fetchSnapshot(): Promise<boolean>;
    paneById(paneId: string): SnapshotPane | undefined;
    focusedWorkspaceId(): string | null;
    random(): number;
  }
  export function createControls(deps: ControlsDeps): Controls;
  ```
  `Controls` remains the existing 8-method interface in `http.ts`: `prompt`, `answer`, `cancel`, `abort`, `setModel`, `setThinking`, `startSession`, `stopSession`.

- [ ] **Step 1: RED tests**
  1. Add `scripts/pi-web/controls.test.ts` importing `createControls` from `./controls.js`; assert it returns exactly the eight `Controls` functions and that `answer`/`cancel` without a bridge return the existing `no-questionnaire` refusal without touching the socket. Run:
     ```bash
     bun test scripts/pi-web/controls.test.ts
     ```
     Expected RED: module not found.

  2. Add a `daemon.test.ts` W6 test with a controllable clock:
     ```ts
     let clock = 0;
     const clockSeams = { now: () => clock, sleep: async (ms: number) => { clock += ms; } };
     ```
     Start a prompt, verify an abort is `lease-held` at the current clock, advance `clock` beyond `LEASE_TTL_MS`, then assert the queue treats the lease as expired per `seams.now` (no new port). Expected RED against current code because `createInjectQueue` receives `Date.now`, so advancing seam time does not expire the lease.

- [ ] **Step 2: Minimal implementation — new module**
  Move from `serve()` into `scripts/pi-web/controls.ts`: `verifiedSwitch`, `thinkingLevelOf`, `SWITCH_PROOF_MS`, `SWITCH_PROOF_POLL_MS`, `READY_POLL_MS`, and the eight control closures. Keep each closure constructing its verb-specific effects object (`deliverPrompt`, `abortRun`, `startSession`, `stopSession`, bridge `answer`/`cancel`); do not replace them with one shared effects bag.

- [ ] **Step 3: Minimal implementation — daemon wiring**
  In `daemon.ts`:
  - Create the queue with `now: seams.now ?? Date.now`.
  - Keep socket lifecycle, SSE/ring, snapshot/transcript caches, `branchOf`/`pendingOf`/`pendingQuestionnaireOf`/`provenStatusOf`, bridge map and eviction (`registerBridge`/`bridgeFor`), webhook, token/enroll handling, and `startServer` binding in `daemon.ts`.
  - Build `ControlsDeps` from those existing collaborators and call `createControls(...)` to obtain `controls` for `AppDeps`.
  - Preserve existing call sites, queue ordering, proof timing, and herdr methods; re-export `SWITCH_PROOF_MS`, `SWITCH_PROOF_POLL_MS`, `READY_POLL_MS` from `daemon.ts` if any external import expects them.

- [ ] **Step 4: GREEN**
  Run:
  ```bash
  bun test scripts/pi-web/controls.test.ts scripts/pi-web/daemon.test.ts
  ```
  Expected: PASS, including all pre-existing daemon herdr call/subscription assertions and the new clock-expiry test.

- [ ] **Step 5: Broader suite**
  Run: `bun test scripts/pi-web/`
  Expected: PASS.

- [ ] **Step 6: Commit boundary**
  ```bash
  git add scripts/pi-web/controls.ts scripts/pi-web/controls.test.ts \
    scripts/pi-web/daemon.ts scripts/pi-web/daemon.test.ts
  git commit -m "refactor(pi-web): extract controls composition and inject queue clock"
  ```

**Ambiguity flags:**
- Exact `ControlsDeps` field list is fixed here because the design names the seam but not its shape; it intentionally passes existing collaborators, not a new port abstraction.
- Moving proof constants may change their export module; plan re-exports from `daemon.ts` to avoid breaking callers.

---

## Task 6 — C7: add checked-in JSON fixtures for questionnaire, key, and branch cases

**Files:**
- Create: `scripts/pi-web/fixtures/questionnaire.json`
- Create: `scripts/pi-web/fixtures/keys.json`
- Create: `scripts/pi-web/fixtures/branch.json`
- Modify: `scripts/pi-web/questionnaire.test.ts`, `scripts/pi-web/keys.test.ts`, `scripts/pi-web/branch.test.ts` — load shared fixtures via existing filesystem test runtime.
- Modify: `scripts/pi-web/view-model.test.ts` — consume the same three fixtures for SPA-side parsers/validators/branch boundary behavior.

**Interfaces:**
- Consumes: existing `questionnaire.ts`, `keys.ts`, `branch.ts`, and browser `view-model.js` pure functions.
- Produces: checked-in JSON fixtures only; no generated build step, no runtime fetch, no TypeScript import in browser code.

Fixture schemas chosen by this plan:
- `fixtures/questionnaire.json`: `{ "_source": string, "questionsArgs": { questions: [...] }, "pendingEntries": [...], "answeredEntries": [...], "answers": [...] }` — valid `TranscriptEntry` shapes with `questionnaire` toolCall/toolResult.
- `fixtures/keys.json`: `{ "_source": string, "cases": [{ "name": "single-option", "questions": KeymapQuestion[], "answers": AnswerTarget[], "expectedKeys": string[] }, { "name": "multi", ... }, { "name": "allow-other", ... }] }`.
- `fixtures/branch.json`: `{ "_source": string, "entries": TranscriptEntry[], "leafId": string, "expectedActiveIds": string[], "expectedCompactionIndex": number, "cap": number, "expectedCappedIds": string[] }`.

- [ ] **Step 1: RED tests**
  Add fixture-reading tests using `readFileSync(join(import.meta.dir, "fixtures", "<name>.json"), "utf8")`:
  - `questionnaire.test.ts`: `pendingQuestionnaire(fixture.pendingEntries)`, `parseQuestions(fixture.questionsArgs)`; answered entries close pending.
  - `view-model.test.ts`: `findPendingQuestionnaire(fixture.pendingEntries)` and `parseQuestions(fixture.questionsArgs)` agree on toolCallId/questions; `validateAnswers`/`answerPayload` consume `keys.json`; `boundaryFor`/branch assertions consume `branch.json`.
  - `keys.test.ts`: `keyProgramFor` produces `expectedKeys` for each `keys.json` case; validation accepts fixture answers.
  - `branch.test.ts`: `activeBranch(entries, leafId)` yields `expectedActiveIds`, `compactionBoundaryIndex` yields fixture value, `capTail` yields capped ids.

  Run:
  ```bash
  bun test scripts/pi-web/questionnaire.test.ts scripts/pi-web/keys.test.ts \
    scripts/pi-web/branch.test.ts scripts/pi-web/view-model.test.ts
  ```
  Expected RED: `ENOENT` / missing fixture JSON files. Keep existing edge-case tests that are not duplicated by fixtures.

- [ ] **Step 2: Add fixtures**
  Create the three JSON files with deterministic data matching existing test shapes. Keep all values plain JSON; include `_source` documenting they are shared test fixtures, not generated artifacts.

- [ ] **Step 3: GREEN**
  Run the same focused command. Expected: PASS; both server and SPA suites read the same files.

- [ ] **Step 4: Drift/no-runtime check**
  Verify no production JS imports fixtures and no build step is added:
  ```bash
  grep -R "fixtures/" scripts/pi-web/web/assets scripts/pi-web/*.ts | grep -v "\.test\.ts"
  ```
  Expected: no output (only tests reference fixtures). Run:
  ```bash
  bun test scripts/pi-web/questionnaire.test.ts scripts/pi-web/keys.test.ts \
    scripts/pi-web/branch.test.ts scripts/pi-web/view-model.test.ts
  ```
  Expected: PASS.

- [ ] **Step 5: Broader suite**
  Run: `bun test scripts/pi-web/`
  Expected: PASS.

- [ ] **Step 6: Commit boundary**
  ```bash
  git add scripts/pi-web/fixtures/questionnaire.json \
    scripts/pi-web/fixtures/keys.json scripts/pi-web/fixtures/branch.json \
    scripts/pi-web/questionnaire.test.ts scripts/pi-web/keys.test.ts \
    scripts/pi-web/branch.test.ts scripts/pi-web/view-model.test.ts
  git commit -m "test(pi-web): share questionnaire key and branch fixtures across suites"
  ```

**Ambiguity flags:**
- Design names “questionnaire, key, and branch cases” but not schemas or filenames; this plan fixes the three filenames/schemas above.
- Assumption: “key” means the questionnaire keymap cases in `keys.ts`, not API/auth keys.

---

## Task 7 — C4: extract paint/node-cache state into `transcript-view.js`

**Files:**
- Create: `scripts/pi-web/web/assets/transcript-view.js` — plain browser ES module exporting `createTranscriptView`.
- Modify: `scripts/pi-web/web/assets/app.js` — import and call `createTranscriptView`; remove paint/node-cache state and transcript DOM builders; keep fetch/SSE/timers and state lines in `app.js`.
- Modify: `scripts/pi-web/web-dom.test.ts` — add full-rebuild reset and incremental preserve/repaint tests; retain existing first-paint/append assertions.
- No change to `scripts/pi-web/web/index.html` required; static `/assets/*` already serves the new sibling module.

**Interfaces:**
- Consumes: `view-model.js` pure exports used by transcript paint (`describeEntry`, `boundaryFor`, `initialWindow`, `earlierStart`, `pairToolResults`, `transcriptAppend`, `splitDiffLines`, `safeUrl`, markdown/token helpers, etc.).
- Produces:
  ```js
  export function createTranscriptView(effects = {}) {
    // effects: { document?: Document, requestAnimationFrame?: (fn: () => void) => unknown }
    return {
      paint(box, transcript, options): { start: number, keepScroll: number | undefined, mode: "append" | "rebuild" },
      reset(): void,
      clearShown(): void
    };
  }
  ```
  `paint` receives `options` including `pane`, `start`, `keepScroll`, `atBottom`, and `onLoadEarlier(nextStart)`. All node caches, cache scope, shown-entry guard, transcript node builders, full/append paint, in-place paired-card repaint, open-card and focus restore helpers live in this module. No TypeScript imports.

- [ ] **Step 1: RED test**
  In `web-dom.test.ts` (after existing shim setup), add a test that dynamically imports `./web/assets/transcript-view.js` and drives the factory:
  - Paint a transcript containing a tool card; set that card `open = true` and put focus inside it.
  - Call `paint` with a non-tail-extending transcript (forces rebuild). Assert the rebuilt card is closed (`open === false`) and focus is not preserved inside the box.
  - Call `paint` with a pure tail extension (append path) and a result for the paired card. Assert the open card stays open, focus is restored on the repainted entry’s first control, and unchanged nodes keep identity.
  Extend the test shim minimally to track `document.activeElement` and `El.focus()`/detachment so focus preservation/reset is observable.
  Run:
  ```bash
  bun test scripts/pi-web/web-dom.test.ts
  ```
  Expected RED: cannot resolve `./web/assets/transcript-view.js`.

- [ ] **Step 2: Minimal module implementation**
  Create `transcript-view.js` with DOM builder/helpers needed for transcript paint only. Move from `app.js`: `inlineSpans`, table/prose/markdown/code/thinking/diff/tool-card/meta/entry node builders, `transcriptNodeKey`, `appendEntryNode`, `repaintPairedCard`, `toolCardsUnder`, `restoreOpenCards`, `containsActive`, `focusFirstControl`, and the node-cache/shown state. Ensure:
  - Append path repaints paired cards in place and preserves open cards/focus/unchanged node identity/scroll behavior.
  - Full rebuild clears node caches, replaces children with fresh nodes (closed cards), and drops/prunes focus inside the box.
  - No timers, fetch, or SSE in this module.

- [ ] **Step 3: Minimal app wiring**
  In `app.js`:
  - Import `createTranscriptView` from `./transcript-view.js`; instantiate one view.
  - Remove `ui.transcriptNodes`, `transcriptNodesScope`, `transcriptEntryNodes`, `transcriptEntryKeys`, `transcriptShown`, and moved DOM builders.
  - `renderTranscript` keeps state-line branches in `app.js`, calls `clearShown()` when replacing with a state line, and delegates real painting to `view.paint(...)`, updating `ui.transcriptStart`/`ui.keepScroll` from the result.
  - `selectPane` calls `view.reset()` instead of clearing moved cache fields.
  - Keep fetch, SSE, timers, theme, tree, modal, composer, and controls in `app.js`.

- [ ] **Step 4: GREEN**
  Run:
  ```bash
  bun test scripts/pi-web/web-dom.test.ts
  ```
  Expected: PASS, including existing first paint, append repaint, multi-result per entry, node identity, scroll stability, and new rebuild/focus assertions.

- [ ] **Step 5: Broader suite**
  Run:
  ```bash
  bun test scripts/pi-web/view-model.test.ts scripts/pi-web/web-dom.test.ts scripts/pi-web/server.test.ts
  bun test scripts/pi-web/
  ```
  Expected: PASS; no-build static serving remains unchanged.

- [ ] **Step 6: Commit boundary**
  ```bash
  git add scripts/pi-web/web/assets/transcript-view.js \
    scripts/pi-web/web/assets/app.js scripts/pi-web/web-dom.test.ts
  git commit -m "refactor(pi-web): extract transcript paint and node cache module"
  ```

**Ambiguity flags:**
- Design specifies “behind a factory/paint seam” but not the exact factory signature; this plan fixes `createTranscriptView({ document, requestAnimationFrame })` returning `{ paint, reset, clearShown }`.
- Scrolling/requestAnimationFrame remains with paint via injected raf; fetch/SSE/timers stay in `app.js`.

---

## Final Verification

After Task 7:

```bash
git status --short
bun test scripts/pi-web/
bash scripts/check.sh
```

Expected:
- Only intended files changed; the pre-existing dirty `agent/agents/advisor.md`, `agent/agents/worker.md`, `agent/settings.json` remain untouched.
- Full pi-web suite PASS.
- Repository gate (`scripts/check.sh`) PASS before any completion claim.

## Assumption / Ambiguity Summary

- **C5:** “duplicated JSDoc line” resolves to the two identical `RunningServer` JSDoc lines in `server.ts`; `PLACEHOLDER_INDEX` and fallback stay.
- **C3:** no new test allowed; RED is the TypeScript contract failure after removing the interface member.
- **C6:** test-only card; first run is expected PASS, no production RED.
- **C2:** `role: "none"` is ignored by grouping; missing/unknown role and child without live owner are orphans; duplicate browser classifier exports are removed.
- **C1:** `ControlsDeps` shape and constants re-export are fixed by this plan; bridge eviction and caches remain in `daemon.ts`; queue clock uses `seams.now ?? Date.now`.
- **C7:** fixture filenames/schemas are defined here; “key” assumed to mean questionnaire keymap cases; fixtures are test-only JSON.
- **C4:** factory/paint API is defined here; full rebuild discards node cache and resets cards/focus; incremental path preserves them.
