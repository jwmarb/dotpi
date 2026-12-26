# pi-web React Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace pi-web's vanilla SPA with a responsive, streaming React workspace shell while preserving herdr control, security, transcript semantics, and daemon lifetime.

**Architecture:** Keep the existing daemon endpoints and add authenticated API extensions for workspace, files, terminals, catalogs, and Kanban. Reuse existing snapshot, transcript, queue, remote, LiteLLM, skill, and Kanban seams; build the React Router/Vite/shadcn UI under `scripts/pi-web/web/src` and serve generated `web/dist` from Bun.

**Tech Stack:** Bun/TypeScript daemon, React, React Router, Vite, TypeScript, shadcn/ui, xterm.js, Vitest/jsdom, Playwright, existing herdr socket/CLI and extension libraries.

**Spec:** `docs/superpowers/specs/2026-12-23-pi-web-react-workspace-design.md`


## Global Constraints

- The owner explicitly supersedes the earlier no-build constraint: use a Vite-generated static frontend. The production daemon remains Bun-based and serves built static assets; no Node server runtime is introduced.
- Keep the existing token/cookie enrollment flow, including `#enroll=` bootstrap and hash removal, authentication on every `/api/*` route, and the existing security model.
- Preserve the existing D10 control matrix, per-pane input queue/lease, stop/abort behavior, active-branch transcript semantics, and questionnaire proof requirements.
- herdr remains the source of workspace/tab/pane identity and session control. Existing socket/CLI contracts and their tests must not be silently reinvented.
- Reuse existing remote path policy, tunnel state, session-environment tags, skill/agent grammars, and Kanban projection. Do not create a second parser or second write path.
- Active chat streams and terminal buffers must survive workspace/tab navigation and the Kanban overlay. Bound off-screen terminals with a finite keep-alive/LRU policy.
- Use the form `/w/:workspaceId/t/:tabId/p/:paneId`; unknown or stale identifiers show an actionable empty state, never a blank screen or fallback to a parent.
- The top bar shows workspace tabs; the secondary tab strip appears only when the active workspace has multiple tabs. Mobile uses one workspace/tab pane-switcher sheet.
- The left rail is workspace-scoped with herdr-tab sections, separate **Pi Sessions** and **Terminals** groups, and preserved orphan grouping. Selecting a child routes to its actual tab/pane; an orphan routes to its own pane.
- A Pi pane renders streaming chat; a non-Pi pane renders only a minimal terminal header and terminal canvas, with no chat chrome, model picker, thinking control, or Pi composer.
- The utility sidebar is Pi-session-scoped, collapsible/resizable, Files | Terminal below 1600px, optional vertical split at wider sizes; Files are read-only and rooted at the session cwd.
- The sidebar terminal attaches to an existing non-Pi herdr terminal in the same workspace/cwd/host, or is created through herdr `tab.create`, never a second daemon-owned shell. It uses the same per-pane queue/lease and remains mounted while hidden.
- Kanban is query-controlled (`?kanban=open`) over the current workspace route, not a route tab. It consumes the read-only projection/pane through a narrow adapter and never owns board mutations.
- Keep the existing pending-questionnaire bell dropdown and opt-in webhook; the new attention badge hides zero and only appears for actual pending work.
- LiteLLM credentials never reach browser JavaScript; the root-equivalent access token never appears in a route URL.
- Preserve existing `/api/sessions`, `/api/transcript`, and `/api/events` contracts; new workspace/file/terminal/catalog APIs are additive.
- Preserve the parent-only daemon lifetime; pure-terminal and orphan views do not extend daemon lifetime.
- Use existing theme tokens and preserve the existing contrast gate. Respect reduced motion.
- Mobile uses `100dvh` and `visualViewport` handling; inputs are at least 16px and touch targets at least 44px. Provide a documented way to leave an xterm region, visible focus, semantic landmarks, and keyboard-operable widgets.
- TDD is required for behavior changes: focused failing tests before implementation, relevant existing suites afterward, frontend typecheck/build, and the repository gate updated for the new frontend scope.
- Browser screenshots and computed-layout checks are required at 1440x900, 1280x800, 1920x1080, and 390x844, including chat, pure terminal, Files/Terminal sidebar, Kanban overlay, LiteLLM picker, slash completion, toast, and virtual-keyboard states.
- Keep daemon/server changes under `scripts/pi-web/`; do not change the gated launcher's startup/import contract unless a test proves it necessary.
- Do not include unrelated dirty files in any commit.

## Review Focus

1. **Stale workspace/tab/pane identifiers** — `/w/w9/t/w9:t1/p/w9:p1` must show an actionable empty state and must not redirect to a parent or first pane. Owned by Task 9 (`paneRoute`/`routeState` tests).
2. **Non-Pi pane purity** — selecting a terminal-kind pane must render no ChatPane, ModelCombobox, thinking control, or Pi composer. Owned by Task 12 (`PaneStage` test).
3. **Streaming continuity and bounded buffers** — duplicate/replayed transcript deltas must be idempotent; navigation and Kanban open/close must not lose streams or grow terminal retention without bound. Owned by Tasks 4 and 12 (`applyTranscriptDelta` and `createTerminalStore` tests).
4. **Remote path/tunnel refusal** — files outside the session cwd, stale tunnel state, or an unmapped remote host must fail loudly and must never fall back to local files. Owned by Task 6 (`files`, `remote-files`, `remote-status` tests).
5. **Keyboard/mobile/accessibility collisions** — at 390x844, the composer must remain visible with `visualViewport` changes, popovers must not clip, touch targets must be >=44px, toasts must not overlap the composer, the zero badge must be absent, and no per-token `aria-live` announcements may occur. Owned by Task 13 (`workspace.spec.ts`).

## Assumptions

- Legacy `web/assets/*`, `web-dom.test.ts`, and `view-model.test.ts` remain in the tree as unreferenced regression fixtures for this change; only
  `web/index.html` is replaced. This avoids silently deleting existing coverage. Flagged for owner correction.
- `web/dist/**` is generated build output and is ignored by git. The build command is documented and run before daemon verification; the gated launcher remains unchanged and a missing build uses the existing placeholder rather than changing startup gates.
- Normalized API DTOs in this plan are plan-owned interfaces, not claims about undocumented herdr or Pi wire formats. The spike gate below owns every unresolved wire fact.
- The terminal keep-alive capacity is **4** retained panes; the file-read response cap is `MAX_SINGLE_FRAME_BYTES` (currently 786,336 bytes). Both are explicit plan decisions, flagged for correction.
- Kanban uses the read-only projection file if the spike confirms discoverability; otherwise it uses the verified pane-output seam. Neither path may mutate canonical board state.
- Vitest/jsdom/Testing Library for component tests and Playwright for physical-layout tests are implementation choices; dependency versions and component composition remain builder decisions per the spec.

## File Structure

**Backend create:** `scripts/pi-web/additional-api.ts`, `workspace.ts`, `transcript-delta.ts`, `terminal.ts`, `terminal-output.ts`, `files.ts`, `remote-files.ts`, `remote-status.ts`, `catalog.ts`, `completion-catalog.ts`, `kanban.ts`, and their named tests below.

**Backend modify:** `scripts/pi-web/http.ts`, `snapshot.ts`, `start.ts`, `controls.ts`, `daemon.ts`, `server.ts`, `herdr-socket.ts`, plus the named existing tests.

**Spike artifacts:** modify `docs/pi-web-spikes.md`; create `scripts/pi-web/fixtures/terminal-spike.json`, `remote-files-spike.json`, `completion-spike.json`, `kanban-spike.json`.

**Frontend create:** `scripts/pi-web/web/package.json`, `bun.lock`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `playwright.config.ts`; `src/main.tsx`, `App.tsx`, `api.ts`, `types.ts`, `workspace.ts`, `stream.ts`, `terminal-store.ts`, `completion.ts`, `styles.css`; `src/components/{WorkspaceShell,EnrollmentGate,PaneStage,ChatPane,Transcript,Composer,Questionnaire,ModelCombobox,SlashCompletion,TerminalPane,UtilitySidebar,FileTree,KanbanOverlay,ToastRegion}.tsx`; `src/components/ui/{button,sheet,tabs,combobox}.tsx`; `src/lib/utils.ts`; `src/test/setup.ts`; `src/**/*.test.ts(x)` and `tests/workspace.spec.ts`.

**Frontend/delivery modify:** `scripts/pi-web/web/index.html`, `scripts/check.sh`, `scripts/setup-deps.sh`, `scripts/setup-deps.ps1`, `.gitignore`, `docs/pi-web.md`, and `docs/superpowers/specs/2026-12-23-pi-web-react-workspace-design.md` (status/build-command record only).

**Unchanged intentionally:** `scripts/pi-web/web/assets/*`, `scripts/pi-web/web-dom.test.ts`, `scripts/pi-web/view-model.test.ts`, existing herdr wire-contract behavior, enrollment/bind guards, and the existing lifecycle/watchdog rules.

### Task 0: Run and approve the protocol spike gate (before Tasks 5–8)

- [ ] **Step 1: Capture the existing protocol evidence.** Run the known non-invasive probes from the repo root: `herdr api schema --json`, `herdr --skill`, `bun scripts/pi-web-probe-events.ts`, and `bun scripts/pi-web-probe-pipe.ts`. Record only observed output; do not infer undocumented methods or event names.
- [ ] **Step 2: Measure the unresolved terminal facts.** Using a disposable herdr pane, verify: `pane.read` socket reply shape for `visible|recent|recent-unwrapped|detection`; exact CLI `pane read` argv and plain-text output; whether any push event beyond the known `pane.output_matched` carries incremental terminal output; the exact output-event name/payload/replay behavior if one exists; shell Enter behavior for `pane.send_text` versus `pane.send_keys`/CLI; and whether terminal input can refresh the observed human lease without treating output as human activity. Record results and fixture captures in `docs/pi-web-spikes.md`, `fixtures/terminal-spike.json`, and `fixtures/remote-files-spike.json`.
- [ ] **Step 3: Measure the unresolved integration facts.** Verify the concrete Pi command metadata source and exact slash/skill insertion grammar; whether the daemon can see Pi's resolved/package skill set or only `discoverSkills`; how to discover and select the correct read-only Kanban projection for a workspace/session without another writer; the exact immediate-child remote directory operation supported by `RemoteOps`; and how a session's `pi-session-env` host/tag and cwd map to `opsFor(host)` without a second mapper. Record in `docs/pi-web-spikes.md`, `fixtures/completion-spike.json`, and `fixtures/kanban-spike.json`.
- [ ] **Step 4: Approval gate.** The owner or designated reviewer must approve the recorded facts before implementing Tasks 5–8. If a fact cannot be established, mark that capability inconclusive and stop rather than inventing a wire contract. Known facts that must not be re-invented: protocol 22; one-shot RPC versus push-only subscriptions; `tab.create` `focus:false` with `workspace_id/cwd/label`; `pane.send_text` has no Enter; the existing snapshot fixture's `workspaces`/`tabs` shape; existing queue lease rules; existing `TranscriptCache` growth; existing `remote-config`, `remote-tunnel`, `session-env`, `tunnel-states`, `parseProjection`, and LiteLLM parsers.

---

## Plan

### Task 1: Add the authenticated API extension seam

**Files:**
- Modify: `scripts/pi-web/http.ts`
- Modify: `scripts/pi-web/http.test.ts`

**Interfaces:**
- Produces: `export interface ApiExtension { route(req: Request, url: URL, path: string): Promise<Response | undefined>; }` and `AppDeps.extensions?: readonly ApiExtension[]`. Reuse the existing exported `json`, `badRequest`, and `conflict` helpers.
- Consumes: existing authentication middleware, `CONTROL_ROUTES`, and `AppHandler`.

- [ ] **Step 1: Write the failing test.** Add an `http.test.ts` test with a fake extension returning `json(200,{extension:true})` for `/api/test`; assert no-token `GET /api/test` is `401` with `routeCalls === 0`, bearer `GET /api/test` is `200` with `{extension:true}`, and `GET /api/sessions` still returns the existing `{panes:[...]}` body.
- [ ] **Step 2: Run it and verify RED.** `bun test scripts/pi-web/http.test.ts` — expected FAIL: `extensions` is not part of `AppDeps` and `/api/test` is `404`.
- [ ] **Step 3: Implement the minimal seam.** In `http.ts`, add `extensions?: readonly ApiExtension[]` to `AppDeps`; in `routeApiInner` after the existing `CONTROL_ROUTES` branch and before the final `404`, iterate extensions and return the first non-`undefined` response through the existing CORS wrapper. Reuse the existing response helpers; do not change route order, authentication, control matrix, or existing response shapes.
- [ ] **Step 4: Run GREEN and compatibility.** `bun test scripts/pi-web/http.test.ts scripts/pi-web/server.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Add only the two listed files and commit: `feat(pi-web): add authenticated API extension seam`.

### Task 2: Project herdr workspaces and expose the additive workspace API

**Files:**
- Modify: `scripts/pi-web/snapshot.ts`, `scripts/pi-web/snapshot.test.ts`
- Create: `scripts/pi-web/workspace.ts`, `scripts/pi-web/workspace.test.ts`
- Create: `scripts/pi-web/additional-api.ts`, `scripts/pi-web/additional-api.test.ts`
- Modify: `scripts/pi-web/daemon.ts`, `scripts/pi-web/daemon.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface SnapshotWorkspace { workspaceId: string; number?: number; label?: string; focused: boolean; paneCount?: number; activeTabId?: string; }
  export interface SnapshotTab { tabId: string; workspaceId: string; number?: number; label?: string; focused: boolean; paneCount?: number; }
  export type WorkspaceKind = "pi" | "terminal" | "unknown";
  export interface WorkspacePane extends SessionRow { workspaceId: string; tabId: string; terminalId?: string; agentKind?: string; kind: WorkspaceKind; }
  export type WorkspacePayload = Omit<Snapshot, "panes"> & { panes: WorkspacePane[] };
  export function classifyWorkspacePane(pane: SnapshotPane, row: SessionRow): WorkspaceKind;
  export function projectWorkspace(snapshot: Snapshot, rows: readonly SessionRow[]): WorkspacePayload;
  export interface AdditionalApiDeps { workspace(): Promise<WorkspacePayload>; }
  export function createAdditionalApi(deps: AdditionalApiDeps): ApiExtension;
  ```
- Consumes: existing `buildSessionsPayload`, `Snapshot`, `SessionRow`, and `ApiExtension`; add optional `workspaces?: SnapshotWorkspace[]` and `tabs?: SnapshotTab[]` to `Snapshot`.

- [ ] **Step 1: Write the failing tests.** Assert `readSnapshot(fixture)` yields workspace `{workspaceId:"w5",number:1,label:".pi",focused:true,paneCount:3,activeTabId:"w5:t57"}` and tab `w5:t57` label `"worker sub-b545"`; `projectWorkspace` keeps every existing `SessionRow` field and adds `workspaceId:"w5"`, `tabId:"w5:t1"` for `w5:p1`, `tabId:"w5:t57"` for `w5:p65`, and `kind:"terminal"` for the role-`none` side pane; malformed workspace/tab entries are skipped, never thrown. Add `additional-api.test.ts`: no-token `GET /api/workspaces` is `401`, bearer is `200`, `POST /api/workspaces` is `404`, and `/api/sessions` retains its exact old row key set.

- [ ] **Step 1b: Add snapshot-race and unroutable-row regression tests.** During an awaited per-pane read, replace the global snapshot; assert rows and workspace metadata come from one generation. Assert rows with no matching pane or empty `workspaceId`/`tabId` are omitted from `WorkspacePayload`, while `/api/sessions` remains unchanged.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/snapshot.test.ts scripts/pi-web/workspace.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts` — expected FAIL: missing `workspace.ts`/`additional-api.ts`, missing workspace/tab fields.
- [ ] **Step 3: Implement the projection.** Extend `snapshot.ts` with `readWorkspace`/`readTab`-style total parsers using the existing fixture field names; never throw on malformed entries. In `workspace.ts`, classify as `pi` when `(row.role !== "none" || pane.agentKind === "pi") && pane.sessionPath`; as `terminal` when `pane.agentKind` is present and not `"pi"`, or `row.role === "none"` with no `sessionPath`; otherwise `unknown`. `projectWorkspace` returns snapshot metadata plus rows augmented from their matching `SnapshotPane`, preserving row order. In `additional-api.ts`, implement only `GET /api/workspaces`; in `daemon.ts`, extract the existing sessions payload build into one local helper used by both `/api/sessions` and `/api/workspaces`, preserving the old endpoint exactly.

- [ ] **Step 3b: Make projection generation-consistent and omit unroutable rows.** Capture the snapshot generation after refresh and thread that same generation through all awaited row, questionnaire, and branch reads; do not read the mutable global after an await. Filter missing-pane or empty-ID rows instead of emitting empty route IDs.

- [ ] **Step 3c: Keep generation reads from leaking lifecycle state.** Old-generation transcript reads must not create or retain cache/tailer entries for paths outside the newly adopted snapshot. Persistent questionnaire bridges must resolve their branch dynamically or rebind when the generation/session path changes. Add deterministic tests with distinct session paths and deferred reads for both cases.

- [ ] **Step 3d: Make stale generations side-effect-free and tests lifecycle-driven.** A stale-generation payload must never delete or replace a bridge installed by a newer generation. A same-`toolCallId` path change may rebind the branch, but must preserve an already-disabled questionnaire latch so no blind retry becomes possible. Regression tests must use explicit deferred branch-read/adoption conditions (not fixed yields or timers), assert the stale read occurred after pruning, assert no cache/tailer resurrection, and assert the current bridge/latch survives.
- [ ] **Step 4: Run GREEN.** `bun test scripts/pi-web/snapshot.test.ts scripts/pi-web/workspace.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts scripts/pi-web/http.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Add only the listed files and commit: `feat(pi-web): add additive workspace projection API`.

### Task 3: Return workspace/tab IDs from Start Session

**Files:**
- Modify: `scripts/pi-web/start.ts`, `scripts/pi-web/start.test.ts`
- Modify: `scripts/pi-web/controls.ts`, `scripts/pi-web/controls.test.ts`
- Modify: `scripts/pi-web/http.ts`, `scripts/pi-web/http.test.ts`
- Modify: `scripts/pi-web/daemon.test.ts`

**Interfaces:**
- Produces: `workspaceIdFrom(reply: SocketReply): string | undefined`; `StartOutcome` success adds `workspaceId?: string`; `Controls.startSession` returns the existing `ControlResult` shape with `pane`, `name`, and optional `tabId`/`workspaceId` fields.
- Consumes: existing `tab.create` reply shape `result.tab.tab_id`/`workspace_id` and `result.root_pane.pane_id`; existing focused-workspace behavior.

- [ ] **Step 1: Write the failing tests.** Use a `tab.create` reply `{tab:{tab_id:"w5:t9",workspace_id:"w5"},root_pane:{pane_id:"w5:p9"}}` and assert `startSession` returns `workspaceId:"w5"`, `tabId:"w5:t9"`, `paneId:"w5:p9"`; assert the `/api/session/start` control result preserves those fields; retain the existing test that `tab.create` still sends `workspace_id:"w5"`, `focus:false`, and `cwd`.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/start.test.ts scripts/pi-web/controls.test.ts scripts/pi-web/http.test.ts scripts/pi-web/daemon.test.ts` — expected FAIL: returned outcomes lack workspace/tab IDs.
- [ ] **Step 3: Implement additive propagation.** Add `workspaceIdFrom` beside `tabIdFrom` in `start.ts`; include the created workspace ID or the already-read focused workspace ID in successful outcomes without changing failure cleanup. In `controls.ts`, return `{ok:true,pane:outcome.paneId,name:outcome.name,...(outcome.tabId?{tabId:outcome.tabId}:{}),...(outcome.workspaceId?{workspaceId:outcome.workspaceId}:{})}` and preserve failures; in `http.ts`, pass the result unchanged. Do not alter `tab.create` parameters, readiness polling, prompt delivery, or stop behavior.
- [ ] **Step 4: Run GREEN.** `bun test scripts/pi-web/start.test.ts scripts/pi-web/controls.test.ts scripts/pi-web/http.test.ts scripts/pi-web/daemon.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): return workspace tab pane IDs from start session`.

### Task 4: Stream incremental transcript deltas over the existing authenticated SSE channel

**Files:**
- Create: `scripts/pi-web/transcript-delta.ts`, `scripts/pi-web/transcript-delta.test.ts`
- Modify: `scripts/pi-web/daemon.ts`, `scripts/pi-web/daemon.test.ts`
- Modify: `scripts/pi-web/http.test.ts`
- Modify: `scripts/pi-web/transcript-cache.ts`, `scripts/pi-web/transcript-cache.test.ts`, `scripts/pi-web/tailer.ts`, `scripts/pi-web/tailer.test.ts` (minimal lifecycle guards required by Step 3b)

**Interfaces:**
- Produces:
  ```ts
  export interface TranscriptDelta { path: string; kind: "append" | "rewrite"; entries: TranscriptEntry[]; reset: boolean; }
  export function branchDelta(previous: readonly TranscriptEntry[], next: readonly TranscriptEntry[]): { entries: TranscriptEntry[]; reset: boolean };
  export interface TranscriptDeltaTracker { prime(path: string, served: readonly TranscriptEntry[]): void; prune(paths: readonly string[]): void; onGrowth(growth: TranscriptGrowth): TranscriptDelta | undefined; }
  export function createTranscriptDeltaTracker(branchOf: (path: string) => readonly TranscriptEntry[]): TranscriptDeltaTracker;
  ```
- Consumes: existing `TranscriptCache`/`TranscriptGrowth`/`TranscriptEntry`, active-branch semantics, and `/api/events` `ReplayRing`.

- [ ] **Step 1: Write the failing tests.** Assert `branchDelta([a,b],[a,b,c])` returns `{entries:[c],reset:false}`; `[a,b]` to `[a,c]` returns `{entries:[],reset:true}`; compaction/branch-switch/missing-ID cases reset. Assert `prime(path)` emits no delta, a repeated growth with unchanged branch emits no duplicate, and a rewrite emits `reset:true`. In `daemon.test.ts`, assert growth publishes `transcript.delta` with `{pane:"w5:p1",kind:"append",entries:[...],reset:false}` while the legacy `append` metadata event still fires; in `http.test.ts`, assert `Last-Event-ID` replay carries the new event unchanged.

- [ ] **Step 1b: Add the review’s edge-case tests.** Appended compaction resets; identical rewrite/missing-ID growth emits nothing (idempotent); unmapped growth does not advance a client-invisible baseline; snapshot pruning drops stale baselines; prime uses the exact capped branch served by `/api/transcript`; a delta-tracking exception still publishes legacy `append`; allow only the tested behavior.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/transcript-delta.test.ts scripts/pi-web/daemon.test.ts scripts/pi-web/http.test.ts` — expected FAIL: missing module/event.
- [ ] **Step 3: Implement without a second parser.** Implement common-prefix comparison by stable `id` and `parentId`; any non-prefix change, missing stable ID, or rewrite is a reset with no suffix entries. Track one baseline per path; `prime` records what `/api/transcript` just served. In `daemon.ts`, prime inside the existing `transcript` closure before returning `transcriptPayload`, and in the existing growth callback call the tracker before publishing legacy `append`; map paths to pane IDs using the existing snapshot. Publish the new event only on the existing authenticated `/api/events`; do not change `/api/transcript` or `createTranscriptCache` semantics.

- [ ] **Step 3b: Make delta lifecycle safe and failure-isolated.** Detect compaction in an appended suffix and reset; suppress no-op growth even for rewrite/missing-ID branches; do not update baselines for unmapped panes; prune tracker baselines with snapshot adoption; prime only from the exact served/capped branch without re-reading; publish legacy `append` in a finally/isolated path so delta failures cannot suppress it; stale growth callbacks must not resurrect pruned transcript-cache state.

- [ ] **Step 3c: Compare full entry payloads and make response/prime atomic.** No-op detection must compare the complete entry payload, not just id/parentId/kind; changed payloads with stable ids or changed missing-ID entries must reset, while exact repeats stay idempotent. The transcript response and baseline must be atomic: derive `pending` from the same captured branch used for the response, prime from that exact capped slice, and perform no await or branch re-read after priming. Add regression tests for changed-payload rewrites/missing-ID entries and for growth during response construction leaving the served baseline intact for subsequent deltas.
- [ ] **Step 4: Run GREEN.** `bun test scripts/pi-web/transcript-delta.test.ts scripts/pi-web/daemon.test.ts scripts/pi-web/http.test.ts scripts/pi-web/transcript-cache.test.ts scripts/pi-web/tailer.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): stream incremental transcript deltas`.

### Task 5: Add terminal input, pane creation/read, and spike-gated output streaming

**Files:**
- Create: `scripts/pi-web/terminal.ts`, `scripts/pi-web/terminal.test.ts`
- Create: `scripts/pi-web/terminal-output.ts`, `scripts/pi-web/terminal-output.test.ts`
- Modify: `scripts/pi-web/herdr-socket.ts`, `scripts/pi-web/herdr-socket.test.ts`
- Modify: `scripts/pi-web/additional-api.ts`, `scripts/pi-web/additional-api.test.ts`
- Modify: `scripts/pi-web/daemon.ts`, `scripts/pi-web/daemon.test.ts`
- Modify: `docs/pi-web-spikes.md`; use approved `scripts/pi-web/fixtures/terminal-spike.json`

**Interfaces:**
- Produces:
  ```ts
  export type TerminalReadSource = "visible" | "recent" | "recent_unwrapped" | "detection";
  export interface TerminalRead { text: string; source: TerminalReadSource; revision?: number; truncated: boolean; }
  export type TerminalInputBody = { pane: string; text: string; keys?: never } | { pane: string; keys: readonly string[]; text?: never };
  export function selectTerminalTarget(panes: readonly WorkspacePane[], target: { workspaceId: string; cwd: string; host?: string }): WorkspacePane | undefined;
  export function createTerminalPane(call: Call, options: { workspaceId?: string; cwd: string; label: string }): Promise<{ workspaceId: string; tabId: string; paneId: string }>;
  export function injectTerminalInput(pane: string, body: TerminalInputBody, deps: { call: Call; queue: PaneInjectQueue; now(): number; id(): string }): Promise<ControlResult>;
  export function readTerminalPane(call: Call, paneId: string, source: TerminalReadSource): Promise<TerminalRead>;
  export interface TerminalOutputDelta { pane: string; text: string; reset: boolean; }
  export interface TerminalOutputSource { readRecent(paneId: string): Promise<TerminalRead>; }
  export function createTerminalOutputTracker(source: TerminalOutputSource, publish: (delta: TerminalOutputDelta) => void): { attach(paneId: string): Promise<void>; detach(paneId: string): void };
  ```
- Consumes: existing `PaneInjectQueue.acquire/release`, existing socket calls `pane.send_text`/`pane.send_keys`, approved terminal spike, and existing `/api/events` replay ring.
- Spike-gated facts: socket `recent_unwrapped` versus CLI `recent-unwrapped`, `result.read.text` shape, snapshot-only `pane.output_matched`, observed `revision: 0` (not a usable delta key), no input-specific event, and shell Enter behavior. Do not add `pane.output_chunked`; it is not a subscribable variant.

- [ ] **Step 1: Write the failing tests.** Assert target selection matches only the same workspace/cwd/host and never matches a parent/orphan across workspace; no match calls `tab.create` with `{workspace_id:"w5",cwd:"C:\\x",label:"term",focus:false}` and no `agent.start`; it returns response IDs or a structured malformed reply. Assert a held queue returns `lease-held` with zero socket calls; text sends exactly `pane.send_text {pane_id,text}` with no implicit Enter; keys send exactly `pane.send_keys {pane_id,keys}` and always release a lease. Using `terminal-spike.json`, assert the recorded `result.read` request/reply extraction, `recent_unwrapped` socket spelling, and malformed-reply refusal. Using a fake `TerminalOutputSource`, assert the exact snapshot rule: prefix append, strict-suffix truncation replacement, longest suffix/prefix overlap append, idempotence, and non-overlap reset; assert the chained probe fails on regression and `detach` stops polling. Assert explicit browser terminal input calls `observeTerminalActivity` once, output/text snapshots never call it, and all new routes require auth.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/terminal.test.ts scripts/pi-web/terminal-output.test.ts scripts/pi-web/herdr-socket.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts` — expected FAIL: missing modules/routes and unsupported read arm.
- [ ] **Step 3: Implement only measured transport.** Implement selection/create/input with the existing queue `acquire`/`release` path (no fire-and-forget loss); return structured refusals, never a fake shell. Implement `readTerminalPane` and any `herdr-socket.ts` CLI mapping strictly from the approved spike. Implement `terminal-output.ts` as a 500 ms text-snapshot polled `pane.read` tracker per attached pane using the exact rule: if the next text starts with the accumulated text, append the remainder; if it is a strict suffix of the accumulated text, replace with that truncated snapshot; otherwise compute the longest suffix/prefix overlap and append only the non-overlapping remainder; if there is no overlap, reset to the snapshot. Do not rely on `revision`, which remained `0` in the spike. Do not depend on `pane.output_matched` for continuous output and do not treat output/text snapshots as human activity. For explicit browser terminal input only, call `queue.observeTerminalActivity(paneId)` before the normal queued injection; direct-TUI input cannot refresh the lease because protocol 22 exposes no input event, and this limitation is documented. Add routes `POST /api/terminal/input`, `POST /api/terminal/create`, `GET /api/terminal/read`; publish normalized `terminal.output` on existing `/api/events`. Do not route non-Pi input through the Pi D10 matrix.
- [ ] **Step 4: Run GREEN.** `bun test scripts/pi-web/terminal.test.ts scripts/pi-web/terminal-output.test.ts scripts/pi-web/herdr-socket.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts scripts/pi-web/queue.test.ts scripts/pi-web/http.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): add verified terminal transport`.


### Task 5 fix-round addendum — review sub-9f7a

- Additional files: `scripts/pi-web/queue.ts` and `scripts/pi-web/queue.test.ts` are in scope for the request-owner lease handoff; `agent/extensions/subagent-herdr/herdr.ts` and `agent/extensions/subagent-herdr/lib.test.ts` are in scope for preserving raw CLI stdout through the existing herdr seam.
- CLI reads must preserve raw stdout and normalize the measured plain-text `pane read` result without JSON parsing or a second CLI parser. Structured socket replies must match the requested pane/source and carry boolean `truncated`; raw CLI text has no truncation metadata, so return it with conservative `truncated:true` and document that choice rather than silently claiming `false`.
- Terminal input must reject malformed two-arm bodies at both boundaries and only pure role-`none`, session-less, non-Pi terminal panes. Use a per-request owner through observe/acquire/release, with an additive queue seam if needed, preserving one injector at a time and human preemption; output never observes activity.
- Creation must use explicit workspace or focused workspace consistently for selection and `tab.create`, accept both established reply shapes, and never silently ignore an unsupported remote host.
- Read replies must match the requested pane/source. Output attachment is only for `recent_unwrapped`, the tracker's source; other one-shot sources do not start it.
- Target matching must exclude parent/child/orphan/session panes and known remote hosts when local/unspecified; unknown host evidence fails closed.
- Output diffing must remember the last raw snapshot for idempotence, check state identity after every await, and detach/prune stale or closed/remapped attachments with a bounded four-pane retention policy without losing a just-created pane before observation.

### Task 6: Add read-only file APIs and remote status using existing policy seams

**Files:**
- Create: `scripts/pi-web/files.ts`, `scripts/pi-web/files.test.ts`
- Create: `scripts/pi-web/remote-files.ts`, `scripts/pi-web/remote-files.test.ts`
- Create: `scripts/pi-web/remote-status.ts`, `scripts/pi-web/remote-status.test.ts`
- Modify: `scripts/pi-web/workspace.ts`, `scripts/pi-web/workspace.test.ts`
- Modify: `scripts/pi-web/additional-api.ts`, `scripts/pi-web/additional-api.test.ts`
- Modify: `scripts/pi-web/daemon.ts`, `scripts/pi-web/daemon.test.ts`
- Use approved `scripts/pi-web/fixtures/remote-files-spike.json`

**Interfaces:**
- Produces:
  ```ts
  export interface FileEntry { name: string; path: string; isDirectory: boolean; }
  export interface FileListResponse { root: string; entries: FileEntry[]; }
  export interface FileReadResponse { path: string; text: string; truncated: boolean; }
  export interface FileAdapter { list(pane: WorkspacePane, relative: string): Promise<FileListResponse>; read(pane: WorkspacePane, relative: string): Promise<FileReadResponse>; }
  export type RemoteStatus =
    | { kind: "local"; legacy?: boolean }
    | { kind: "remote"; host: string; state: TunnelStateName; cwd?: string; detail?: string; version?: string; liveSessions: number; here: boolean }
    | { kind: "unknown"; reason: "unrecoverable" | "host-not-live" };
  export function remoteStatusFor(sessionPath: string, statesDir?: string): RemoteStatus;
  export function createRemoteFileAdapter(host: string, opsForHost: (host: string) => RemoteOps): FileAdapter;
  ```
- Changes `WorkspacePane` to add `remote?: RemoteStatus`; changes `projectWorkspace(snapshot, rows, remoteStatusFor?: (pane: SnapshotPane) => RemoteStatus | undefined)` and `AdditionalApiDeps` to add `files: FileAdapter`.
- Consumes: existing `mapPath`/`opsFor`, `readMergedTunnelStates`, `recoverTagFromSessionFile`, `MAX_SINGLE_FRAME_BYTES`, and approved remote-file spike.

- [ ] **Step 1: Write the failing tests.** Local: list immediate children sorted by name; read `hello` exactly; `../outside`, `/etc/passwd`, `C:\\outside`, and symlink escapes return `403 path-outside-root` with no file read; non-Pi returns `404 not-pi-pane`; a file over `MAX_SINGLE_FRAME_BYTES` returns `truncated:true`; no write route exists. Remote: a `pi-session-env` tag for host `eagle` plus a merged `ready` state returns `{kind:"remote",host:"eagle",state:"ready",...}`; a `down` state stays remote/down; undefined recovery for an absent tag, read failure, or out-of-tail tag returns `{kind:"unknown",reason:"unrecoverable"}` and remote operations refuse without a local fallback; only an explicit `env:"local"` tag is local/legacy; an unknown host returns `{kind:"unknown",reason:"host-not-live"}`. Remote adapter uses the approved `RemoteOps` sequence, passes every path through `opsFor`, and propagates out-of-root errors without a local read. Assert `workspace` rows show remote status only when applicable and all routes require auth.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/files.test.ts scripts/pi-web/remote-files.test.ts scripts/pi-web/remote-status.test.ts scripts/pi-web/workspace.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts` — expected FAIL: missing modules/fields.
- [ ] **Step 3: Implement via existing seams.** Implement local `FileAdapter` with `path.resolve` containment plus realpath/symlink refusal, read-only operations, and the wire-size cap. Implement `remoteStatusFor` with `recoverTagFromSessionFile` and `readMergedTunnelStates`; never synthesize a local status for undefined recovery — return unknown and refuse remote operations rather than falling back to local files. Implement `createRemoteFileAdapter` only with the spike-recorded operation sequence; no second path mapper, no silent local fallback. Add `GET /api/files/list` and `GET /api/files/read`; wire `remote` into workspace projection and daemon wiring.
- [ ] **Step 4: Run GREEN.** `bun test scripts/pi-web/files.test.ts scripts/pi-web/remote-files.test.ts scripts/pi-web/remote-status.test.ts scripts/pi-web/workspace.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts scripts/pi-web/http.test.ts agent/extensions/lib/remote-config.test.ts agent/extensions/lib/tunnel-states.test.ts agent/extensions/lib/session-env.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): add read-only files and remote status`.


### Task 6 fix-round addendum — review sub-48cc

- Additional shared files: `agent/extensions/lib/remote-config.ts` and `remote-config.test.ts` are in scope for segment-aware `..` containment; `agent/extensions/lib/remote-tunnel.ts` and `remote-tunnel.test.ts` are in scope for preserving exec wire error codes.
- Local directory enumeration must use verified directory handles (`opendirSync`/`Dir.readSync` or equivalent), followed by canonical containment and identity rechecks before returning; entry flags need the same race-safe validation. A post-enumeration mismatch must refuse the result.
- Remote capped reads must use a bounded gated mechanism (for example, `head -c cap+1` with the candidate directory as exec cwd and a relative basename) rather than materializing the full `ops.readFile` payload. If no bounded mechanism is available, report a blocker instead of silently accepting the full-payload warning.
- Preserve all compliant authentication, non-Pi, no-write, remote-status, workspace-generation, and terminal behavior.


- Remote exec stream separation: add optional `onStderr` to `RemoteOps.exec` and route `DataFrame.stream` in `remote-tunnel.ts`/`localExec`; `agent/extensions/lib/remote-protocol.ts` and its tests are in scope alongside the existing remote-tunnel files. Collect stdout/stderr separately and normalize failures without changing the wire protocol.
- Local residual-risk ruling: `node:fs` cannot guarantee full Windows ABA race freedom. Use bigint identity and non-zero-inode checks plus post-enumeration canonical rechecks, do not follow symlink entries during `list()`, and document the same-user Windows ABA/point-in-time residual risk. Windows FFI or a native helper is required only for an untrusted local writer threat model.

### Task 7: Add authenticated LiteLLM and completion catalogs

**Files:**
- Create: `scripts/pi-web/catalog.ts`, `scripts/pi-web/catalog.test.ts`
- Create: `scripts/pi-web/completion-catalog.ts`, `scripts/pi-web/completion-catalog.test.ts`
- Modify: `scripts/pi-web/additional-api.ts`, `scripts/pi-web/additional-api.test.ts`
- Modify: `scripts/pi-web/daemon.ts`, `scripts/pi-web/daemon.test.ts`
- Use approved `scripts/pi-web/fixtures/completion-spike.json`

**Interfaces:**
- Produces:
  ```ts
  export interface ModelCatalogItem { id: string; name: string; reasoning: boolean; input: readonly ("text" | "image")[]; cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }; contextWindow: number; maxTokens?: number; servedBy?: string; }
  export interface ModelCatalogResponse { items: ModelCatalogItem[]; error?: "catalog-unavailable"; }
  export interface CatalogEffects { config(): { baseUrl: string; apiKey: string } | undefined; fetchJson(url: string, apiKey: string): Promise<unknown>; buildModels: typeof buildModels; }
  export async function readModelCatalog(effects: CatalogEffects): Promise<ModelCatalogResponse>;
  export interface CompletionItem { kind: "command" | "skill"; name: string; description: string; parameterHint?: string; insertText: string; }
  export interface CompletionCatalogResponse { commands: CompletionItem[]; skills: CompletionItem[]; }
  export interface CompletionSources { commands(): Promise<readonly CompletionItem[]>; skills(): Promise<readonly CompletionItem[]>; }
  export async function readCompletionCatalog(sources: CompletionSources): Promise<CompletionCatalogResponse>;
  ```
- Changes `AdditionalApiDeps` to add `models(): Promise<ModelCatalogResponse>` and `completions(): Promise<CompletionCatalogResponse>`.
- Consumes: existing `agent/extensions/lib/dotenv.ts` `parseEnv`/`envFilePath` and `agent/extensions/litellm.ts` `buildModels`, existing skill/agent grammar and approved command metadata spike; `.env` remains server-side and is never loaded into the scrubbed daemon environment.

- [ ] **Step 1: Write the failing tests.** Model catalog: fixture proxy responses produce whitelisted model items, `null`/rejected fetch returns `{items:[],error:"catalog-unavailable"}`, and the response JSON contains none of `apiKey`, `apiKey:`, `LITELLM_API_KEY`, `LITELLM_BASE_URL`, or `Authorization`. Completion catalog: the approved fixture returns commands and skills with exact `insertText` and descriptions, malformed source entries are skipped, and the browser receives no parser/source code. Assert both routes return `401` without a token and preserve existing `/api/sessions`.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/catalog.test.ts scripts/pi-web/completion-catalog.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts` — expected FAIL: missing modules/routes.
- [ ] **Step 3: Implement catalog adapters.** Build `ModelCatalogItem` from existing `buildModels` output using a strict field whitelist; never return provider config. Read LiteLLM settings with the existing dotenv parser into an in-memory config, fetch `/model_group/info` and `/model/info` with that config, and never call `loadDotenv` or mutate `process.env`. In `completion-catalog.ts`, implement the `CompletionSources` adapter using the existing skill/agent grammar and only the approved Pi command metadata source from the spike; if the spike did not identify a metadata source, stop rather than hardcoding a divergent command list. Add `GET /api/catalog/models` and `GET /api/catalog/completions`; preserve env scrubbing and expose no credentials.
- [ ] **Step 4: Run GREEN.** `bun test scripts/pi-web/catalog.test.ts scripts/pi-web/completion-catalog.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts scripts/pi-web/env-scrub.test.ts agent/extensions/lib/litellm.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): add model and completion catalogs`.

### Task 8: Consume the read-only Kanban projection through a narrow adapter

**Files:**
- Create: `scripts/pi-web/kanban.ts`, `scripts/pi-web/kanban.test.ts`
- Modify: `scripts/pi-web/additional-api.ts`, `scripts/pi-web/additional-api.test.ts`
- Modify: `scripts/pi-web/daemon.ts`, `scripts/pi-web/daemon.test.ts`
- Use approved `scripts/pi-web/fixtures/kanban-spike.json`

**Interfaces:**
- Produces:
  ```ts
  export function readKanbanProjection(filePath: string): KanbanProjection | undefined;
  export interface KanbanReader { read(workspaceId: string): Promise<KanbanProjection | undefined>; }
  export function createKanbanReader(discover: (workspaceId: string) => Promise<string | undefined>, parse: typeof readKanbanProjection): KanbanReader;
  ```
- Changes `AdditionalApiDeps` to add `kanban(workspaceId: string): Promise<KanbanProjection | undefined>`.
- Consumes: existing `agent/extensions/kanban/lib.ts` `parseProjection` and `KanbanProjection`; approved discovery rule.

- [ ] **Step 1: Write the failing tests.** Read a valid approved projection fixture and assert the exact card/column/state fields survive; malformed or missing JSON returns `undefined`, not a thrown 500; discovery selects the approved workspace/owner projection and not another session's board; `/api/kanban?workspace=w5` is authenticated and read-only; no write/mutation method or file write is called.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/kanban.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts` — expected FAIL: missing adapter/route.
- [ ] **Step 3: Implement read-only consumption.** `readKanbanProjection` must call the existing `parseProjection`; do not add a second projection parser. Implement only the spike-approved discovery/selection rule; never scan arbitrary temp directories or expose another owner's board. Add `GET /api/kanban?workspace=`; do not add any POST/PATCH/DELETE route or canonical state writer.
- [ ] **Step 4: Run GREEN.** `bun test scripts/pi-web/kanban.test.ts scripts/pi-web/additional-api.test.ts scripts/pi-web/daemon.test.ts`; then run existing Kanban suites: `bun test agent/extensions/kanban/lib.test.ts agent/extensions/kanban/gate.test.ts` and `bun test agent/extensions/kanban/publish.test.ts` alone (its `node:fs` mock is process-wide, per `check.sh`). Expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): add read-only Kanban adapter`.


### Task 8 fix-round addendum — review sub-5e52

- Dependency/startup ruling: replace the static runtime import of `agent/extensions/kanban/lib.js` with a lazy dynamic import inside `readKanbanProjection`; make the reader/discoverer asynchronous and await it. Do not duplicate the parser. If the optional pi-tui dependency is unavailable, return `undefined`/empty for Kanban without preventing daemon startup or other APIs; document that degradation.
- Discovery ruling: use the existing `projectWorkspace` Pi classification and try every Pi pane rather than the first session/cwd-bearing pane. Use logical-OR/nonempty handling for empty cwd fallback, and read only a bounded first line of the session JSONL rather than materializing the whole transcript.

### Task 9: Build the Vite/React Router workspace shell, routing, and enrollment

**Files:**
- Create: `scripts/pi-web/web/package.json`, `scripts/pi-web/web/bun.lock`, `scripts/pi-web/web/tsconfig.json`, `scripts/pi-web/web/vite.config.ts`, `scripts/pi-web/web/vitest.config.ts`
- Create: `scripts/pi-web/web/src/test/setup.ts`, `scripts/pi-web/web/src/main.tsx`, `App.tsx`, `api.ts`, `types.ts`, `workspace.ts`, `styles.css`
- Create: `scripts/pi-web/web/src/components/WorkspaceShell.tsx`, `EnrollmentGate.tsx`, `PaneStage.tsx`
- Create: `scripts/pi-web/web/src/components/ui/button.tsx`, `sheet.tsx`, `tabs.tsx`, `combobox.tsx`, `src/lib/utils.ts`
- Modify: `scripts/pi-web/web/index.html`
- Create tests: `scripts/pi-web/web/src/workspace.test.ts`, `App.test.tsx`, `api.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface WorkspaceRoute { workspaceId: string; tabId: string; paneId: string; }
  export function paneRoute(route: WorkspaceRoute): string;
  export function selectInitialRoute(payload: WorkspacePayload): string | undefined;
  export function routeState(payload: WorkspacePayload, route: WorkspaceRoute): { pane?: WorkspacePane; error?: "stale-workspace" | "stale-tab" | "stale-pane" };
  export async function api<T>(path: string, init?: RequestInit): Promise<T>;
  export function openEventStream(handlers: Record<string, (data: unknown) => void>, onUnauthorized: () => void): EventSource;
  ```
- Consumes: additive `GET /api/workspaces` and existing enrollment/session endpoints; existing `themes.css` tokens by importing `../assets/themes.css` from `styles.css`.

- [ ] **Step 1: Set up the frontend test/build scope and write the failing tests.** Add package scripts `dev`, `build` (`tsc --noEmit && vite build`), `typecheck`, `test`; run `cd scripts/pi-web/web && bun install`. Write tests asserting `paneRoute({workspaceId:"w5",tabId:"w5:t1",paneId:"w5:p1"}) === "/w/w5/t/w5:t1/p/w5:p1"`; `/` selects the first available pane; stale workspace/tab/pane returns the matching error and never redirects to a parent; a child route selects its actual tab and an orphan selects its own pane; desktop workspace tabs appear with secondary tabs only when multiple exist; mobile has one switcher sheet; `#enroll=CODE` is stripped with `history.replaceState` before `POST /api/enroll` body `{code:"CODE"}`, failure opens the gate, and no token appears in JavaScript state or URL.
- [ ] **Step 2: Run RED.** `cd scripts/pi-web/web && bunx vitest run src/workspace.test.ts src/App.test.tsx src/api.test.ts` — expected FAIL: missing source/config modules.
- [ ] **Step 3: Implement the shell.** Configure Vite with `build.outDir: "dist"` and Vitest with jsdom. Implement typed same-origin fetch with `credentials:"same-origin"` and `EventSource("/api/events", {withCredentials:true})`; no token in URLs. Implement React Router routes `/` redirect and `/w/:workspaceId/t/:tabId/p/:paneId`, stale empty states, desktop workspace/tab bars, mobile switcher, workspace-scoped rail with tab sections, Pi Sessions/Terminals/orphan groups, status text/icon, cwd basename, and remote chip only when remote. `EnrollmentGate` preserves the existing `#enroll=` flow and auth boundary. `PaneStage` renders only a minimal placeholder until Tasks 10–12 supply chat/terminal components.
- [ ] **Step 4: Run GREEN.** `cd scripts/pi-web/web && bunx vitest run src/workspace.test.ts src/App.test.tsx src/api.test.ts`; `cd ../../.. && bun test scripts/pi-web/themes-contrast.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): add React workspace shell and routing`.

### Task 10: Render the streaming active-branch transcript

**Files:**
- Create: `scripts/pi-web/web/src/stream.ts`, `stream.test.ts`
- Create: `scripts/pi-web/web/src/components/ChatPane.tsx`, `Transcript.tsx`, `Transcript.test.tsx`, `ChatPane.test.tsx`
- Modify: `scripts/pi-web/web/src/components/PaneStage.tsx`

**Interfaces:**
- Produces:
  ```ts
  export interface TranscriptState { pane: string; entries: TranscriptEntry[]; follow: boolean; needsSnapshot: boolean; lifecycle: "idle" | "streaming" | "error"; }
  export function applyTranscriptDelta(state: TranscriptState, delta: { pane: string; kind: "append" | "rewrite"; entries: TranscriptEntry[]; reset: boolean }): TranscriptState;
  ```
- Consumes: existing `/api/transcript` active branch and new `transcript.delta`; no browser JSONL parser.

- [ ] **Step 1: Write the failing tests.** Assert applying the same append delta twice is idempotent; `reset:true` clears entries and sets `needsSnapshot`; upward scrolling sets `follow:false`, reveals **Jump to latest**, and clicking it re-enables follow; only coarse lifecycle changes increment the live-region text, not each token/delta. Render transcript tests for pending-to-done tool cards, grouped consecutive tool activity, pending/error states, safe markdown (no `<img>`, no `javascript:` links), lazy code highlighting, and actionable empty/error states. Assert `ChatPane` contains no transcript parser and consumes server entries only.
- [ ] **Step 2: Run RED.** `cd scripts/pi-web/web && bunx vitest run src/stream.test.ts src/components/Transcript.test.tsx src/components/ChatPane.test.tsx` — expected FAIL: missing reducer/components.
- [ ] **Step 3: Implement.** Add the pure reducer with deduplication by stable entry ID, reset/snapshot handling, sticky-bottom state, and coarse live-region state. Render a centered reading column with grouped tool activity, clear pending/error states, lazy syntax highlighting, and safe text/link handling. Wire `PaneStage` to render `ChatPane` only for Pi-kind rows and preserve existing questionnaire/tool-result semantics by consuming server fields. Keep `PaneStage` terminal branch as a placeholder for Task 12.
- [ ] **Step 4: Run GREEN.** `cd scripts/pi-web/web && bunx vitest run src/stream.test.ts src/components/Transcript.test.tsx src/components/ChatPane.test.tsx`; `cd ../../.. && bun test scripts/pi-web/web-dom.test.ts scripts/pi-web/view-model.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): render streaming active-branch transcript`.

### Task 11: Build the composer, model picker, slash completion, and questionnaire controls

**Files:**
- Create: `scripts/pi-web/web/src/completion.ts`, `completion.test.ts`
- Create: `scripts/pi-web/web/src/components/Composer.tsx`, `ModelCombobox.tsx`, `SlashCompletion.tsx`, `Questionnaire.tsx`, and their `*.test.tsx`
- Modify: `scripts/pi-web/web/src/components/ChatPane.tsx`

**Interfaces:**
- Produces:
  ```ts
  export function composerAction(row: WorkspacePane, text: string): { kind: "send" | "abort" | "answer" | "cancel" | "disabled"; reason?: string };
  export function slashCompletion(text: string, items: readonly CompletionItem[]): { items: CompletionItem[]; activeIndex: number } | undefined;
  export function applySlashCompletion(text: string, item: CompletionItem): string;
  ```
- Consumes: existing `/api/prompt`, `/api/abort`, `/api/model`, `/api/thinking`, `/api/answer`, `/api/cancel`, `/api/session/start`, `/api/session/stop`; new catalog routes; existing `row.controls` D10 matrix.

- [ ] **Step 1: Write the failing tests.** Assert `composerAction` follows `row.controls`: idle allows send/model/thinking; working allows abort but refuses send with the server matrix reason; pending allows only answer/cancel; `modalDisabled:true` disables answer with the existing unproven copy; no steer button or `/api/steer` call exists. Assert model catalog failure shows a custom-model fallback and calls `/api/model` with the exact custom ID; model selection sends the selected ID only. Assert `/` opens a portal above the composer, arrows/Tab/Enter/Escape work, textarea focus remains, and `aria-activedescendant` names the active option; assertions use fake completion items, not a hardcoded production command list. Assert questionnaire answer bodies are exactly `[{option:0}]` or `[{other:"text"}]`.
- [ ] **Step 2: Run RED.** `cd scripts/pi-web/web && bunx vitest run src/completion.test.ts src/components/Composer.test.tsx src/components/ModelCombobox.test.tsx src/components/SlashCompletion.test.tsx src/components/Questionnaire.test.tsx` — expected FAIL: missing modules/components.
- [ ] **Step 3: Implement.** Use shadcn/ui surfaces with auto-growing textarea, compact model/thinking controls, `/` trigger, and legal Abort/Send actions driven only by `row.controls`; call existing control endpoints with exact bodies and confirmations. Use `GET /api/catalog/models` with custom-ID fallback; use `GET /api/catalog/completions` and portal the grouped completion list above the composer with keyboard handling and focus retention. Render structured questionnaire options from server transcript data and preserve the unproven latch. Do not add a new Pi control or browser-side grammar/parser.
- [ ] **Step 4: Run GREEN.** `cd scripts/pi-web/web && bunx vitest run src/completion.test.ts src/components/Composer.test.tsx src/components/ModelCombobox.test.tsx src/components/SlashCompletion.test.tsx src/components/Questionnaire.test.tsx`; `cd ../../.. && bun test scripts/pi-web/http.test.ts scripts/pi-web/daemon.test.ts scripts/pi-web/questionnaire.test.ts scripts/pi-web/state.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): add composer catalogs and questionnaire UI`.

### Task 12: Compose terminal/file utilities, Kanban overlay, mobile views, and bounded keep-alive

**Files:**
- Create: `scripts/pi-web/web/src/terminal-store.ts`, `terminal-store.test.ts`
- Create: `scripts/pi-web/web/src/components/TerminalPane.tsx`, `UtilitySidebar.tsx`, `FileTree.tsx`, `KanbanOverlay.tsx`, `ToastRegion.tsx`, and their `*.test.tsx`
- Modify: `scripts/pi-web/web/src/components/PaneStage.tsx`, `WorkspaceShell.tsx`, `App.tsx`, `styles.css`

**Interfaces:**
- Produces:
  ```ts
  export function createTerminalStore(capacity: number): {
    apply(delta: TerminalOutputDelta): void;
    snapshot(paneId: string): string;
    retain(paneId: string): void;
    evict(): string[];
    dispose(paneId: string): void;
  };
  ```
- Consumes: `/api/terminal/read`, `/api/terminal/input`, `/api/terminal/create`, `/api/files/list`, `/api/files/read`, `/api/kanban`, `/api/events` `terminal.output`; Task 8 read-only projection.

- [ ] **Step 1: Write the failing tests.** With capacity `2`, retain `A`, `B`, then `C`; assert `A` is evicted and `B`/`C` remain, hidden terminals remain mounted, and `dispose` releases evicted state. Navigation and Kanban open/close preserve the active terminal buffer while retention remains bounded. Assert `PaneStage` for `kind:"terminal"` renders only terminal header/canvas/touch accessory and no ChatPane, ModelCombobox, thinking control, or composer; `Ctrl+Shift+Esc` invokes the documented escape handler and does not send a terminal key; mobile shows one workspace/tab switcher and per-Pi `Chat | Files | Term`; Files below 1600px uses `Files | Terminal` tabs; FileTree has no edit/write control; zero badge is absent when count is zero and pending bell remains; toast region is top-right desktop/top-center mobile; inputs/touch targets expose >=16px/>=44px styles; `aria-live` never receives token deltas.
- [ ] **Step 2: Run RED.** `cd scripts/pi-web/web && bunx vitest run src/terminal-store.test.ts src/components/TerminalPane.test.tsx src/components/UtilitySidebar.test.tsx src/components/FileTree.test.tsx src/components/KanbanOverlay.test.tsx src/components/PaneStage.test.tsx src/components/ToastRegion.test.tsx` — expected FAIL: missing modules/components.
- [ ] **Step 3: Implement.** Use xterm.js terminals behind the store; keep only the retained LRU panes mounted, dispose evicted instances, and apply `terminal.output` deltas/reset snapshots. Compose a Pi-session-scoped collapsible/resizable utility sidebar with read-only Files and Terminal tabs; below 1600px use the tabbed mode and above it permit a vertical split. Compose the `?kanban=open` slide-over without unmounting chat/terminal; preserve query close behavior. Add the mobile segmented view, touch accessory bar, `100dvh`/`visualViewport` handling, documented xterm escape, semantic landmarks, focus styles, reduced-motion handling, token-based colors (importing existing `themes.css`), and toast placement away from the composer. Preserve pending bell/webhook and hide only zero attention badges.
- [ ] **Step 4: Run GREEN.** `cd scripts/pi-web/web && bunx vitest run src/terminal-store.test.ts src/components/TerminalPane.test.tsx src/components/UtilitySidebar.test.tsx src/components/FileTree.test.tsx src/components/KanbanOverlay.test.tsx src/components/PaneStage.test.tsx src/components/ToastRegion.test.tsx`; `cd ../../.. && bun test scripts/pi-web/themes-contrast.test.ts` — expected PASS.
- [ ] **Step 5: Commit.** Commit only the listed files: `feat(pi-web): compose terminal file and Kanban workspace UI`.

### Task 13: Serve the built SPA, update the gate, document the contracts, and verify physical layout

**Files:**
- Modify: `scripts/pi-web/daemon.ts`, `scripts/pi-web/server.ts`, `scripts/pi-web/server.test.ts`, `scripts/pi-web/daemon.test.ts`
- Modify: `scripts/check.sh`, `scripts/setup-deps.sh`, `scripts/setup-deps.ps1`, `scripts/pi-web/web/package.json`
- Modify: `.gitignore`, `docs/pi-web.md`, `docs/superpowers/specs/2026-12-23-pi-web-react-workspace-design.md`
- Create: `scripts/pi-web/web/playwright.config.ts`, `scripts/pi-web/web/tests/workspace.spec.ts`

**Interfaces:**
- Produces: `webDistDir()` returns `fileURLToPath(new URL("web/dist", import.meta.url))`; non-API GET routes serve built `index.html` while `/api/*`, `/healthz`, enrollment, and static path checks remain unchanged. The gated launcher is unchanged. Both setup scripts discover the web manifest and install it with `bun install`; staged check mode links `scripts/pi-web/web/node_modules`.
- Consumes: `web/package.json` `build` (`tsc --noEmit && vite build`), Vitest, Playwright, and the existing server/authentication gates.

- [ ] **Step 1: Write the failing delivery/layout tests.** Server tests: `GET /w/w5/t/w5:t1/p/w5:p1` with a temporary `webRoot` serves the built index; `/api/not-a-route` stays JSON `404`; `/healthz` stays public; `/api/enroll` keeps its existing auth/cookie behavior; traversal cannot read outside `webRoot`. Setup/check smoke tests assert the web manifest is discovered and staged mode links its `node_modules`. Playwright test: configure viewports `1440x900`, `1280x800`, `1920x1080`, `390x844` and cover chat, pure terminal, Files/Terminal sidebar, Kanban overlay, LiteLLM picker, slash completion, toast, and virtual-keyboard states; assert no toast/composer overlap, no zero badge, no clipped popovers, no horizontal overflow, touch targets >=44px, input font-size >=16px, xterm escape focus, and no per-token live-region announcements.
- [ ] **Step 2: Run RED.** `bun test scripts/pi-web/server.test.ts scripts/pi-web/daemon.test.ts` — expected FAIL: SPA route is 404 and web dependency discovery/staged linking is absent.
- [ ] **Step 3: Implement delivery and gates.** Change `webDistDir()` to `web/dist`; add the non-API SPA fallback without touching `/api/*`, `/healthz`, enrollment, or `staticFile` containment checks. Leave the gated launcher unchanged. Update both setup scripts to discover/install the web manifest with `bun install`, and update staged check mode to link `scripts/pi-web/web/node_modules`. Extend `scripts/check.sh` to run the web Vitest suite and `bun run build` (and include the Playwright command in the documented verification path; keep it separate from the fast default gate if browser dependencies are unavailable). Ignore only `scripts/pi-web/web/dist/` and Playwright artifacts; document `cd scripts/pi-web/web && bun run build`, new endpoints, and the unchanged security/lifetime contracts in `docs/pi-web.md`; update only the status/build-record portions of the current design doc, leaving the historical architecture doc untouched.
- [ ] **Step 4: Run full verification.** From the repo root run:
  ```sh
  bun test scripts/pi-web/
  (cd scripts/pi-web/web && bunx vitest run)
  (cd scripts/pi-web/web && bun run typecheck)
  (cd scripts/pi-web/web && bun run build)
  (cd scripts/pi-web/web && bunx playwright test)
  bash scripts/check.sh

  ```
  Then stage only the intended files and run `CHECK_STAGED=1 bash scripts/check.sh`. If Docker and a prebuilt image are available, build `docker build -f agent/docker/verify-base.Dockerfile -t ralph-verify/base:latest agent/docker/` and repeat the runtime smoke checks in a suitable container; otherwise record runtime verification as **inconclusive**, not passed.
- [ ] **Step 5: Commit.** Commit only the listed files, excluding generated `web/dist`, Playwright output, and unrelated dirty files: `feat(pi-web): serve Vite frontend and update verification gate`.

## New Files

The complete new-file map is the union of the `Create` entries above; no other source path is introduced. Backend files are `scripts/pi-web/additional-api.ts`, `workspace.ts`, `transcript-delta.ts`, `terminal.ts`, `terminal-output.ts`, `files.ts`, `remote-files.ts`, `remote-status.ts`, `catalog.ts`, `completion-catalog.ts`, `kanban.ts`, their named `*.test.ts` files, and the four approved spike fixtures under `scripts/pi-web/fixtures/`. Frontend files are the exact `scripts/pi-web/web/*` and `scripts/pi-web/web/src/**` paths listed in Tasks 9–13. Generated `scripts/pi-web/web/dist/index.html` and hashed `dist/assets/*` are produced by `bun run build`, not hand-authored or committed.

## Verification

- **Backend focused suites:** each task’s exact `bun test` commands above, followed by `bun test scripts/pi-web/`.
- **Existing compatibility suites:** `scripts/pi-web/http.test.ts`, `server.test.ts`, `daemon.test.ts`, `snapshot.test.ts`, `sessions.test.ts`, `start.test.ts`, `controls.test.ts`, `queue.test.ts`, `abort.test.ts`, `stop.test.ts`, `questionnaire.test.ts`, `state.test.ts`, `transcript-cache.test.ts`, `tailer.test.ts`, `branch.test.ts`, `env-scrub.test.ts`, `themes-contrast.test.ts`; Kanban suites `agent/extensions/kanban/{lib,gate}.test.ts` and `publish.test.ts` alone; library suites `remote-config`, `tunnel-states`, `session-env`, `litellm`.
- **Frontend:** `cd scripts/pi-web/web && bunx vitest run`, `bun run typecheck`, `bun run build`, and `bunx playwright test`.
- **Repository gate:** `bash scripts/check.sh`; after staging only intended files, `CHECK_STAGED=1 bash scripts/check.sh`.
- **Physical/browser acceptance:** verify exact viewports `1440x900`, `1280x800`, `1920x1080`, `390x844` and all listed UI states; verify no toast/composer overlap, no zero badge, no clipped popovers, no horizontal overflow, >=44px touch targets, >=16px inputs, keyboard escape from xterm, and no per-token live-region flooding.
- **Streaming/lifetime acceptance:** prove transcript streaming continues across Kanban open/close, terminal buffers survive navigation with bounded LRU retention, `#enroll=` is stripped before exchange, new `/api/*` routes return `401` without credentials, and parent-only lifetime tests remain unchanged.
- **Runtime container:** run the Docker build and runtime smoke check only if Docker and a prebuilt image are available; otherwise report **inconclusive**.

## Risks

- Unapproved terminal output, remote directory-listing, completion-metadata, or Kanban-discovery facts would block Tasks 5–8; do not replace the spike with guesses.
- Prefix-based transcript deltas must reset on compaction, branch switches, missing IDs, or rewritten content; otherwise clients can show abandoned branches or miss entries.
- Terminal xterm focus/key handling and OS keyboard resizing can conflict with the composer and slash portal; browser tests must exercise the virtual-keyboard layouts.
- Remote file operations must remain behind `opsFor`/`mapPath`; a direct `node:fs` fallback would violate the security contract. File reads must remain read-only and bounded.
- `web/dist` is not available in a clean checkout until the documented setup/build runs; the launcher remains unchanged and the existing placeholder is used until the build is present.
- Retaining legacy assets/tests is intentional regression protection but leaves unused code in the tree; if the owner prefers deletion, that should be a separately reviewed cleanup task rather than a silent removal.
- Browser/LRU behavior and the full gate are expensive; subagent-driven execution with fresh review is recommended to prevent shared-file (`daemon.ts`, `additional-api.ts`) regressions.

## Self-Review

1. **Spec coverage:** Every Goals, Decided interface design, Backend and integration work, File and delivery shape, and Verification requirement maps to Tasks 1–13 and the spike gate. No spec section is left without an owning task.
2. **Step scan:** Each task has a failing test, a RED command, a minimal implementation action naming exact files/signatures, a GREEN command, and a commit boundary. No “handle edge cases” or “add validation” placeholders remain; unknown wire behavior is explicitly spike-gated rather than guessed.
3. **Type consistency:** `WorkspacePayload`/`WorkspacePane`, `AdditionalApiDeps`, `TranscriptDeltaTracker`, `FileAdapter`, `RemoteStatus`, catalog DTOs, `CompletionItem`, and `ApiExtension` names are reused consistently across later tasks; `WorkspacePane.remote` and the remote callback are introduced additively in Task 6.
4. **Review Focus:** Each of the five lines has a concrete test owner (Tasks 9, 12, 4/12, 6, and 13), with exact assertions where the code permits and spike fixtures where it does not.
5. **Proportion:** The plan specifies decisions and verification without product-code bodies; implementation detail left open by the spec (dependency versions, component composition, bundle splitting, and concrete spike adapters) remains explicitly builder-owned.

## Execution Handoff

Plan complete and ready for owner review. Recommended execution method: **Subagent-driven** — fresh subagents should implement each task, a fresh reviewer should check it against the Global Constraints and Review Focus, and a whole-branch review should precede merge. This is recommended because the plan has many shared interfaces (`daemon.ts`, `additional-api.ts`, `workspace.ts`) and security/protocol boundaries where a shipped mistake is expensive. The approved spike must be complete before Tasks 5–8 begin. If the owner instead selects Native execution, use the required `superpowers:executing-plans` skill with an independent whole-branch review.