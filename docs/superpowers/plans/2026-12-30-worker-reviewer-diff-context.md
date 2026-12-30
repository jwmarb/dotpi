# Worker Reviewer Diff Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Attach a durable, worker-attributed diff bundle to each completed worker run and deliver it completely to an authorized reviewer without changing completion or reviewer-output contracts.

**Architecture:** Use per-process append-only journal segments and snapshots. Finalize in the child before its sidecar; parent terminal/restart recovery uses only persisted journal data. Keep the existing herdr `promptAgent` launch protocol, with a size-based system-prompt fallback for large tasks. Preserve raw diff bytes with nonce-framed data envelopes and prevent reviewer compaction through reviewer-scoped fit-based routing.

**Tech Stack:** TypeScript/Bun, Node filesystem primitives, `git diff --no-index`, existing pi/herdr APIs, and the existing `model-fallback` router.

**Spec:** `/home/joseph/.pi/docs/superpowers/specs/2026-12-30-worker-reviewer-diff-context-design.md`

## Global Constraints
- Capture only runs whose process-stamped agent is `worker`; never capture reviewers or other agents.
- Capture the whole repository containing the worker cwd, including ignored and generated files. For non-git cwds, use the run cwd boundary and explicitly report out-of-boundary changes; never claim filesystem-wide coverage.
- Remote workers use the existing remote execution/path policy. Never silently substitute a local same-named tree or claim a complete remote bundle after capture failure.
- Preserve every file diff without the existing 20 KB truncation. Keep large diff content out of `meta.json`, receipts, briefing text, and exit-sidecar grammar.
- Use per-tool attribution. Overlapping edits that cannot be attributed cleanly must be marked explicitly rather than silently assigned.
- `workerRunIds` is valid only for `agent: "reviewer"`. Require valid ids, `agent: "worker"`, `status: "done"`, and current root-session/validated ancestry. Invalid, unauthorized, unfinished, non-worker, missing, or incomplete requested bundles reject before a pane opens.
- Existing quality passes without `workerRunIds` retain the file-list fallback and must not claim a complete bundle was reviewed.
- Preserve worker receipts, reviewer output grammar, no-blocking-wait behavior, wake/notice routing, sidecar semantics, ownership, pending-spawn handling, and close/no-close behavior.
- Do not change `advance`, `upstreamHop`, `GATEWAY_UPSTREAM_FAILURE_PATTERN`, or the existing gateway `agent_before_settle` recovery. Do not add task restoration as a compaction fix: pi can shorten restored user/custom messages again.
- Use TDD for every new behavior and finish with focused suites, both affected typecheck scopes, an installed-Pi compaction smoke test, and `./scripts/check.sh`.

## Review Focus
1. **Parallel tools and multiple writer processes:** Task 1 tests reverse completion order, distinct writer ids, dense per-writer sequences, deterministic merge, and takeover closure.
2. **Blocked/aborted/unknown calls:** Task 2 tests `tool_execution_end` without `durationMs` produces `not_executed`, no open call, and no fabricated after-snapshot.
3. **Late parent settlement, remote workers, restart, and adoption:** Task 3 tests both `finishDone` and `settleFromSidecar`, plus fresh-module restart and adopted-directory recovery without reading a fresh `rec.cwd` diff.
4. **Large diff delivery and data-only framing:** Task 1 tests path helpers and raw envelope round-trips; Task 4 tests the 120,000-byte boundary, multibyte input, complete system-prompt content, Enter recovery, and literal `<result>` and `</result>` diff content.
5. **Context overflow and compaction:** Task 5 tests fit-based selection without cycle/probe spending, no-fit failure, unchanged non-reviewer routing, and an installed-Pi smoke test proving no compaction and a full fallback request.
6. **Untrusted records and bundle text:** Task 3 tests invalid ids, non-worker/unfinished records, wrong roots, symlinks, hash/path mismatches, and delimiter-like diff content treated as data.

## Approved decisions and assumptions
- **Large-task transport — approved:** tasks up to `120_000` UTF-8 bytes use `promptAgent(renderedTask)` with Enter recovery. Larger tasks use the existing `system-prompt.md` file channel for the complete rendered task and a short `promptAgent` pointer with the same recovery. This avoids the measured Linux `E2BIG` ceiling and does not add the unsafe interactive startup-`@file` branch. If the complete diff must be in the `promptAgent` text argument for every size, large-task delivery remains blocked: `promptAgent` has no file/stdin transport and fails at approximately 131,072 bytes rather than truncating.
- **Fit routing — approved:** the exact estimator is one token per UTF-8 byte of the canonical request JSON defined below, and the exact `safetyMargin` is `4096` tokens. These are conservative heuristics, not pi’s tokenizer. Unknown estimator/window data must fail closed with an explicit quality-pass error and must never be treated as unlimited capacity.
- **Raw framing — approved:** original diff bytes remain verbatim inside the nonce-delimited data envelope. Result-like tags inside that payload are data, not unframed reviewer instructions or reviewer result delimiters.
- Capture excludes `.git` metadata and the active run’s own `worker-diff` control directory. Every other file in the repository, including ignored and generated files, is in scope.
- `workerRunIds` omission alone selects legacy fallback. A present empty array, duplicate ids, or invalid ids is an explicit error.
- Complete diff content with explicitly `ambiguous` attribution remains injectable with diagnostics — **approved**. Missing, corrupt, unreadable, binary, or otherwise incomplete capture is rejected.
- Records predating this feature or lacking a journal are not assigned a synthetic `git diff HEAD`; they remain missing/incomplete and reject when a bundle is requested.

## Shared contracts
The following declarations are normative and are defined before any task uses them.

### `agent/extensions/subagent-herdr/rundir.ts`

```ts
export const WORKER_DIFF_ARTIFACT_PATHS = {
  manifest: "worker-diff/manifest.json",
  bundle: "worker-diff/bundle.diff",
  journalDir: "worker-diff/journal",
  snapshotsDir: "worker-diff/snapshots",
  finalizerLock: "worker-diff/finalizer.lock",
  reviewerTask: "reviewer-task.md",
} as const;

export function workerDiffManifestPath(runDirPath: string): string;
export function workerDiffBundlePath(runDirPath: string): string;
export function workerDiffJournalDir(runDirPath: string): string;
export function workerDiffJournalSegmentPath(
  runDirPath: string,
  writerId: string,
): string;
export function workerDiffSnapshotsDir(runDirPath: string): string;
export function workerDiffSnapshotDir(
  runDirPath: string,
  snapshotId: string,
): string;
export function workerDiffSnapshotIndexPath(
  runDirPath: string,
  snapshotId: string,
): string;
export function workerDiffSnapshotObjectPath(
  runDirPath: string,
  snapshotId: string,
  sha256: string,
): string;
export function workerDiffFinalizerLockPath(runDirPath: string): string;
export function reviewerTaskPath(runDirPath: string): string;
```

Every helper requires an absolute, normalized `runDirPath` (`isAbsolute(runDirPath) && resolve(runDirPath) === runDirPath`) and throws `TypeError` otherwise. `writerId` must match `^[a-f0-9]{32,128}$`, `snapshotId` must match `^[a-z0-9][a-z0-9-]*$`, and `sha256` must match `^[a-f0-9]{64}$`; invalid values throw `TypeError`. Each helper joins only the fixed `WORKER_DIFF_ARTIFACT_PATHS` value and the validated suffix. Snapshot layout is exactly `<snapshotsDir>/<snapshotId>/index.json` and `<snapshotsDir>/<snapshotId>/objects/<sha256>`.

### `agent/extensions/subagent-herdr/worker-artifacts.ts`

This module contains only non-path shared types and the raw envelope helper.

```ts
export interface WorkerToolStartEvent {
  toolCallId: string;
  toolName: string;
  input?: Record<string, unknown>;
  parentToolCallId?: string;
}

export interface WorkerToolEndEvent {
  toolCallId: string;
  isError: boolean;
  durationMs?: number;
}

export interface WorkerJournalRecord {
  v: 1;
  runId: string;
  writerId: string;
  seq: number;
  kind:
    | "tool_start"
    | "tool_before"
    | "tool_after"
    | "tool_end"
    | "turn_boundary"
    | "writer_end"
    | "takeover";
  callId?: string;
  parentCallId?: string;
  toolName?: string;
  sourceOrdinal?: number;
  snapshotId?: string;
  inputHash?: string;
  status?: "executed" | "not_executed" | "abandoned" | "orphan_crashed";
  isError?: boolean;
  durationMs?: number;
  causedBy?: string;
}

export interface WorkerJournalSnapshot {
  records: WorkerJournalRecord[];
  openCalls: Array<{ callId: string; writerId: string; seq: number }>;
  writers: Array<{
    writerId: string;
    state: "open" | "ended" | "crashed";
    lastSeq: number;
  }>;
  tornTails: Array<{ writerId: string; bytes: number }>;
  malformedRecords: number;
  fingerprint: string;
}

export interface WorkerJournalWriter {
  readonly writerId: string;
  startTool(event: WorkerToolStartEvent): void;
  beforeTool(event: WorkerToolStartEvent, snapshotId: string): void;
  afterTool(event: WorkerToolStartEvent, snapshotId: string): void;
  endTool(event: WorkerToolEndEvent): void;
  boundary(kind: "turn_boundary" | "writer_end" | "takeover"): void;
  close(): void;
}

export interface WorkerDiffManifest {
  version: 1;
  runId: string;
  task: string;
  workspaceRoot: string;
  cwd: string;
  environment: string;
  files: string[];
  fileErrors: Record<string, string[]>;
  ambiguous: string[];
  diagnostics: string[];
  status: "complete" | "incomplete";
  journalFingerprint: string;
  bundleSha256?: string;
  bundleBytes?: number;
}

export interface AuthorizedWorkerBundle {
  runId: string;
  manifest: WorkerDiffManifest;
  diff: Buffer;
}

export type WorkerRunAuthorization =
  | { ok: true; mode: "legacy" }
  | { ok: true; mode: "bundles"; bundles: AuthorizedWorkerBundle[] }
  | { ok: false; error: string };

export interface CaptureIO {
  gitRoot(cwd: string, host?: string): Promise<string | undefined>;
  snapshot(root: string, host?: string): Promise<Map<string, Buffer>>;
}

export interface WorkerDiffHookAPI {
  on(
    event: "tool_execution_start",
    handler: (event: WorkerToolStartEvent) => void,
  ): void;
  on(
    event: "tool_call",
    handler: (event: WorkerToolStartEvent) => Promise<void>,
  ): void;
  on(
    event: "tool_result",
    handler: (event: WorkerToolStartEvent & { isError?: boolean }) => Promise<void>,
  ): void;
  on(
    event: "tool_execution_end",
    handler: (event: WorkerToolEndEvent) => void,
  ): void;
  on(event: "agent_end" | "session_shutdown", handler: () => void): void;
}

export function renderWorkerDiffEnvelope(input: {
  runId: string;
  diff: Buffer;
  sha256: string;
  metadata?: Record<string, unknown>;
}): Buffer;
```

The fingerprint is SHA-256 over `JSON.stringify` of an object with keys `records`, `writers`, `tornTails`, and `malformedRecords`, in that order. `records` uses the deterministic causal merge below; the other arrays are sorted by `writerId`, then by their numeric fields. No timestamp participates.

`renderWorkerDiffEnvelope` performs no entity escaping and no Unicode normalization. It constructs `metadataBytes = Buffer.from(JSON.stringify(metadata ?? {}), "utf8")` and `payload = Buffer.concat([diff, Buffer.from("\n"), metadataBytes])`. For the smallest nonce `n = 0, 1, ...`, it constructs UTF-8 begin/end lines:

```text
--- WORKER DIFF DATA BEGIN <runId> <sha256>< "_" repeated n times > ---
--- WORKER DIFF DATA END <runId> <sha256>< "_" repeated n times > ---
```

It chooses the first nonce for which neither complete begin nor end byte sequence occurs anywhere in `payload`, then returns `Buffer.concat([beginBytes, Buffer.from("\n"), payload, Buffer.from("\n"), endBytes])`. `sha256` is over the original diff bytes. The original `diff` Buffer appears verbatim at the start of `payload`; extraction of that byte range returns the original Buffer exactly. Invalid run ids, invalid hashes, or metadata serialization failure throw.

### `agent/extensions/subagent-herdr/worker-journal.ts`

```ts
export function openWorkerJournal(input: {
  runDir: string;
  runId: string;
  writerId?: string;
}): WorkerJournalWriter;

export function readWorkerJournal(runDir: string): WorkerJournalSnapshot;
```

### `agent/extensions/subagent-herdr/worker-diff.ts`

```ts
export function finalizeWorkerDiff(input: {
  runDir: string;
  runId: string;
  runDirBases?: readonly string[];
}): void;

export function readWorkerDiffBundle(runDir: string): {
  manifest: WorkerDiffManifest;
  diff: Buffer;
};
```

### `agent/extensions/subagent-herdr/worker-capture.ts`

```ts
export function createCaptureIO(environment: string): CaptureIO;

export async function captureWorkerBaseline(input: {
  runDir: string;
  runId: string;
  task: string;
  cwd: string;
  environment: string;
  io?: CaptureIO;
}): Promise<void>;

export function registerWorkerDiffHooks(
  api: WorkerDiffHookAPI,
  env: NodeJS.ProcessEnv,
): WorkerJournalWriter | undefined;
```

### `agent/extensions/subagent-herdr/worker-review.ts`

```ts
export const MAX_INLINE_REVIEWER_TASK_BYTES = 120_000;
export const REVIEWER_SYSTEM_PROMPT_POINTER =
  "The complete review task is appended to your system prompt. Review all of it without truncation and return the normal reviewer result.";

export function authorizeWorkerRunIds(input: {
  agent: string;
  workerRunIds?: readonly string[];
  callerRootSessionId: string;
  callerRunId?: string;
  runDirBases: readonly string[];
}): WorkerRunAuthorization;

export function renderReviewerTask(input: {
  task: string;
  reviewerRunId: string;
  bundles: readonly AuthorizedWorkerBundle[];
}): Buffer;

export function planReviewerDelivery(input: { renderedTask: Buffer }):
  | { mode: "inline"; task: string }
  | { mode: "system-prompt"; task: string; systemPromptAppend: Buffer };
```

`renderReviewerTask` concatenates the original orchestrator task’s UTF-8 bytes and each `renderWorkerDiffEnvelope` result with `Buffer.from("\n\n")` separators. It returns a Buffer and performs no entity escaping. `planReviewerDelivery` uses `renderedTask.byteLength` for the inline guard; inline mode converts the complete Buffer to a UTF-8 string only after the guard, while system-prompt mode returns the original Buffer unchanged.

### `agent/extensions/model-fallback/index.ts` and `lib.ts`

```ts
export const REVIEWER_CONTEXT_FIT_SAFETY_MARGIN = 4096;

export function estimateReviewerRequestTokens(input: {
  systemPrompt: string;
  messages: unknown;
  tools: unknown;
}): number;

export function firstFittingIndex(input: {
  startIndex: number;
  chainLength: number;
  isUsable: (index: number) => boolean;
  contextWindowOf: (index: number) => number | undefined;
  estimatedTokens: number;
  safetyMargin: number;
}): number | undefined;

export function describeReviewerContextFitExhausted(
  chain: readonly ChainEntry[],
  estimatedTokens: number,
): string;
```

The estimator is exactly:

```ts
Buffer.byteLength(
  JSON.stringify({
    systemPrompt: input.systemPrompt,
    messages: input.messages,
    tools: input.tools,
  }),
  "utf8",
)
```

Serialization failure or a non-JSON result fails closed. Fit requires `contextWindow >= estimatedTokens + safetyMargin`; the exact margin is `4096`.

## Plan
For each task, the first checkbox writes one failing test group, the second runs it, implementation checkboxes name one file or function, and the final checkbox reruns the focused tests.

### Task 1: Run-dir paths, raw envelope, journal, and bundle primitives

**Files:**
- Modify: `agent/extensions/subagent-herdr/rundir.ts`
- Modify: `agent/extensions/subagent-herdr/rundir.test.ts`
- Create: `agent/extensions/subagent-herdr/worker-artifacts.ts`
- Create: `agent/extensions/subagent-herdr/worker-artifacts.test.ts`
- Create: `agent/extensions/subagent-herdr/worker-journal.ts`
- Create: `agent/extensions/subagent-herdr/worker-journal.test.ts`
- Create: `agent/extensions/subagent-herdr/worker-diff.ts`
- Create: `agent/extensions/subagent-herdr/worker-diff.test.ts`

- [ ] Add failing path-helper and raw-envelope tests for exact joins, invalid path components, nonce collisions, raw result-like content, and byte-for-byte round-trips.
- [ ] Add failing journal/diff tests for two writers, reverse completion, blocked calls, torn tails, takeover, complete diffs, and idempotent finalization.
- [ ] Run `bun test agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/subagent-herdr/worker-artifacts.test.ts agent/extensions/subagent-herdr/worker-journal.test.ts agent/extensions/subagent-herdr/worker-diff.test.ts`; confirm FAIL because the new contracts are absent.
- [ ] Modify `rundir.ts` to add `WORKER_DIFF_ARTIFACT_PATHS` and the exact path-join helpers above.
- [ ] Modify `rundir.test.ts` to prove every exact path join and every invalid-input rejection.
- [ ] Create `worker-artifacts.ts` with only the non-path shared types and raw Buffer envelope helper above.
- [ ] Create `worker-artifacts.test.ts` to prove nonce selection, raw payload preservation, and exact diff Buffer round-tripping without entity escaping.
- [ ] Implement `openWorkerJournal` and `WorkerJournalWriter` in `worker-journal.ts`: atomic writer claim, per-writer dense sequences, complete-line writes, fsync at boundaries, and idempotent close.
- [ ] Implement `readWorkerJournal` in `worker-journal.ts`: deterministic causal merge, `not_executed`/orphan closure, torn-tail handling, and fingerprint generation.
- [ ] Implement `finalizeWorkerDiff` in `worker-diff.ts`: snapshot-based per-file `git diff --no-index`, absolute headers, no size truncation, atomic bundle/manifest publication, and finalizer-claim serialization.
- [ ] Implement `readWorkerDiffBundle` in `worker-diff.ts`: guarded reads, strict manifest validation, and hash/byte verification for complete bundles.
- [ ] Run the same test command; confirm PASS.

### Task 2: Worker capture and child-side finalization

**Files:**
- Create: `agent/extensions/subagent-herdr/worker-capture.ts`
- Create: `agent/extensions/subagent-herdr/worker-capture.test.ts`
- Modify: `agent/extensions/subagent-herdr/child-done.ts`
- Modify: `agent/extensions/subagent-herdr/child-done.test.ts`

- [ ] Add failing capture tests for repository-root discovery, bash edits, untracked/ignored/generated files, deletion, pre-existing changes, non-git boundaries, remote failure, and blocked calls.
- [ ] Run `bun test agent/extensions/subagent-herdr/worker-capture.test.ts agent/extensions/subagent-herdr/child-done.test.ts -t "worker diff"`; confirm FAIL.
- [ ] Implement `createCaptureIO` and `captureWorkerBaseline` in `worker-capture.ts` using `gitEnv()`, `lstat`, no ignore rules, no external symlink following, and the existing remote policy.
- [ ] Implement `registerWorkerDiffHooks` in `worker-capture.ts`: start records at `tool_execution_start`, before snapshots at `tool_call`, after snapshots at `tool_result`, and closure only at `tool_execution_end`.
- [ ] Wire both `complete` and `finishRun` in `child-done.ts` to write `writer_end`, call `finalizeWorkerDiff`, and then write the existing sidecar, with best-effort failure handling and no grammar or predicate changes.
- [ ] Run the same test command; confirm PASS.

### Task 3: Parent terminal recovery, restart/adoption, and authorization

**Files:**
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.ts`
- Modify: `agent/extensions/subagent-herdr/run-lifecycle.test.ts`
- Modify: `agent/extensions/subagent-herdr/settle-stuck.test.ts`
- Modify: `agent/extensions/subagent-herdr/index.ts`
- Modify: `agent/extensions/subagent-herdr/wake.test.ts`
- Create: `agent/extensions/subagent-herdr/worker-review.ts`
- Create: `agent/extensions/subagent-herdr/worker-review.test.ts`

**Additional interface:**
```ts
// Optional property on RunLifecycleEffects:
finalizeWorkerDiff?: (rec: RunRecord) => void;
```

- [ ] Add failing tests for `finishDone`, `settleFromSidecar`, fresh-module restart, adopted directories, and every authorization rejection class.
- [ ] Run `bun test agent/extensions/subagent-herdr/run-lifecycle.test.ts agent/extensions/subagent-herdr/settle-stuck.test.ts agent/extensions/subagent-herdr/wake.test.ts agent/extensions/subagent-herdr/worker-review.test.ts -t "worker diff"`; confirm FAIL.
- [ ] Add the optional recovery effect immediately before `effects.saveMeta` in `finishDone`, inside its successful-transition branch, preserving save→close order.
- [ ] Add the same optional recovery effect immediately before `effects.saveMeta` in `settleFromSidecar`, inside its successful-transition branch, preserving save/no-close order.
- [ ] Implement journal-only recovery in `index.ts`, including the factory-start adoption section near `index.ts:2021-2028` and `adoptRunFromDisk`; never capture a fresh `rec.cwd` diff.
- [ ] Create `worker-review.ts` and implement `authorizeWorkerRunIds` with the exact discriminated result, validated real directories/artifacts, current root or ancestry, complete status, fingerprint/hash, and in-boundary paths.
- [ ] Create `worker-review.test.ts` and implement `renderReviewerTask` using the shared raw Buffer envelope for every bundle and its metadata.
- [ ] Run the same test command; confirm PASS.

### Task 4: Reviewer spawn input and existing `promptAgent` delivery

**Files:**
- Modify: `agent/extensions/subagent-herdr/index.ts`
- Modify: `agent/extensions/subagent-herdr/wake.test.ts`
- Modify: `agent/extensions/subagent-herdr/worker-review.ts`
- Modify: `agent/extensions/subagent-herdr/worker-review.test.ts`
- Modify: `agent/extensions/dynamic-prompt.ts`
- Modify: `agent/extensions/lib/dynamic-prompt.test.ts`
- Modify: `agent/agents/reviewer.md`

- [ ] Add spawn/delivery tests for authorization errors before launch state, legacy omission, the 120,000-byte boundary, multibyte input, large system-prompt delivery, and Enter recovery.
- [ ] Add framing tests containing literal `<result>` and `</result>` diff content, existing entities, and delimiter-like lines.
- [ ] Run `bun test agent/extensions/subagent-herdr/wake.test.ts agent/extensions/subagent-herdr/worker-review.test.ts agent/extensions/lib/dynamic-prompt.test.ts -t "workerRunIds"`; confirm FAIL.
- [ ] Forward `workerRunIds` explicitly and return `{ok:false,error}` before `makeRunId` or `beginSessionAsyncLaunch` for every invalid authorization result.
- [ ] Implement `planReviewerDelivery` in `worker-review.ts` using the Buffer byte-length guard and the exact inline/system-prompt return shapes above.
- [ ] Use `planReviewerDelivery` in `launchRegisteredRun`: inline the complete rendered task through existing `promptAgent` at or below `MAX_INLINE_REVIEWER_TASK_BYTES`; above it, write the exact rendered Buffer to `reviewerTaskPath(dir)` and append those raw bytes to the existing `systemPromptPath` body before sending `REVIEWER_SYSTEM_PROMPT_POINTER` through the same `promptAgent` path with Enter recovery. Do not add `initialPromptPath` or startup `@file`; leave legacy delivery unchanged.
- [ ] Update `qualityPassSection` for reviewer-only `workerRunIds`, orchestrator-owned edits/glue, complete-diff/no-truncation instructions, explicit no-fit failure, unchanged grader gates, and legacy file-list fallback.
- [ ] Update only the reviewer Procedure in `agent/agents/reviewer.md` to treat inline bundles as authoritative for worker changes and retain legacy file-list review otherwise; preserve the reviewer output grammar.
- [ ] Run the focused tests and `child-done.test.ts`; confirm PASS. The original diff Buffer must round-trip byte-for-byte through the raw envelope. Raw unescaped result-like tags from the diff must occur only inside the nonce-delimited data payload, never as unframed reviewer instructions or reviewer result delimiters; no entity escaping or truncation is used.

### Task 5: Reviewer-scoped fit routing before compaction

**Files:**
- Modify: `agent/extensions/model-fallback/lib.ts`
- Modify: `agent/extensions/model-fallback/index.ts`
- Modify: `agent/extensions/model-fallback/lib.test.ts`
- Create: `agent/extensions/model-fallback/index.test.ts`

- [ ] Add failing pure tests for the canonical request estimator, `firstFittingIndex`, the exact `4096` margin, unknown windows, no-fit behavior, budget preservation, and unchanged non-reviewer routing.
- [ ] Run `bun test agent/extensions/model-fallback/lib.test.ts agent/extensions/model-fallback/index.test.ts`; confirm FAIL.
- [ ] Implement `estimateReviewerRequestTokens` using exactly `Buffer.byteLength(JSON.stringify({systemPrompt, messages, tools}), "utf8")`, with serialization failure failing closed.
- [ ] Implement `firstFittingIndex` and `describeReviewerContextFitExhausted` without changing `advance`, `upstreamHop`, `GATEWAY_UPSTREAM_FAILURE_PATTERN`, or gateway recovery.
- [ ] Integrate fit selection into `route()` after `applyConcurrency` and before lease reservation, only for reviewer requests carrying the bundle marker; preserve budget fields on fit skips and fail closed on unknown estimator/window data.
- [ ] Add the installed-Pi smoke test with an oversized first reviewer prompt and a two-model chain; assert no compaction entry and a complete fallback request.
- [ ] Run the fallback tests and smoke coverage; confirm PASS without adding task restoration.

## New Files
- `agent/extensions/subagent-herdr/worker-artifacts.ts`
- `agent/extensions/subagent-herdr/worker-artifacts.test.ts`
- `agent/extensions/subagent-herdr/worker-journal.ts`
- `agent/extensions/subagent-herdr/worker-journal.test.ts`
- `agent/extensions/subagent-herdr/worker-diff.ts`
- `agent/extensions/subagent-herdr/worker-diff.test.ts`
- `agent/extensions/subagent-herdr/worker-capture.ts`
- `agent/extensions/subagent-herdr/worker-capture.test.ts`
- `agent/extensions/subagent-herdr/worker-review.ts`
- `agent/extensions/subagent-herdr/worker-review.test.ts`
- `agent/extensions/model-fallback/index.test.ts`

## Verification
```sh
bun test agent/extensions/subagent-herdr/rundir.test.ts \
  agent/extensions/subagent-herdr/worker-artifacts.test.ts \
  agent/extensions/subagent-herdr/worker-journal.test.ts \
  agent/extensions/subagent-herdr/worker-diff.test.ts \
  agent/extensions/subagent-herdr/worker-capture.test.ts \
  agent/extensions/subagent-herdr/worker-review.test.ts \
  agent/extensions/subagent-herdr/run-lifecycle.test.ts \
  agent/extensions/subagent-herdr/settle-stuck.test.ts \
  agent/extensions/subagent-herdr/wake.test.ts \
  agent/extensions/subagent-herdr/child-done.test.ts

bun test agent/extensions/model-fallback/lib.test.ts \
  agent/extensions/model-fallback/index.test.ts
bun test agent/extensions/lib/dynamic-prompt.test.ts

(cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json)
(cd agent/extensions/model-fallback && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json)

./scripts/check.sh
```

All focused tests, including the new path/envelope helper suites, the installed-Pi compaction smoke test, and both typecheck scopes must pass before the repository gate; the gate must also pass.

## Risks
- Large-task system-prompt delivery requires the approval flag above; it is not the unsafe interactive startup-`@file` protocol.
- Raw result-like tags remain verbatim inside the data envelope. If byte-level absence from all reviewer input is required instead of inert data framing, a separate encoded/data-only channel requires approval.
- The byte-based estimator and exact `4096` margin are heuristics requiring approval. Unknown estimator/window data fails closed, but an inaccurate estimate can still cause an explicit quality-pass failure.
- Journal fsync and whole-workspace snapshots add latency and disk use; deterministic segmentation avoids corruption but does not eliminate cost.
- Concurrent same-file edits can remain explicitly ambiguous; remote or crashed captures may intentionally produce incomplete bundles and reject reviewer spawns.
- Fit-based routing changes reviewer model selection before compaction; non-reviewer routing and existing gateway recovery must remain unchanged.