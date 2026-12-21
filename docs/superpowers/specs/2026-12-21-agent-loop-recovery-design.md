# Agent loop detection and recovery (design)

Date: 2026-12-21 · Size: project · Status: approved

## Intent & why

An agent can repeat the same assistant output or the same tool call indefinitely.
The repeated output may arrive across several turns, or may be streamed repeatedly
without the turn ever ending. Waiting for a timeout only reports the problem after
wasted work; it does not recover the conversation.

The requested behavior is to detect either shape of loop, interrupt the active
agent, rewind the active conversation to the checkpoint immediately before the
loop started, and retry automatically. The undo is a session-branch rewind, not
merely hiding messages from the model and not deleting the session JSONL.

## Goals

- Cover the main plain-pi session and plain-pi child processes on the current
  Windows host that load the same installed runtime and extensions. Pi-Bolt and
  `hornet.lan` are outside this change.
- Detect repeated normalized assistant output, including repeated segments within
  one stream, and repeated tool calls identified by tool name plus canonical
  arguments (ignoring call IDs).
- On detection, stop the active run, rewind to the last stable checkpoint before
  the first offending repetition, preserve the abandoned branch, add a visible
  recovery notice, and make one automatic retry with a corrective instruction.
- Give human input precedence: a user abort or a newly queued user message must
  not be overwritten by automatic recovery.
- Keep recovery bounded: one automatic recovery per genuine user turn. A second
  detection in that turn is surfaced for a human decision; a new genuine user
  message rearms the guard.
- Support interactive TUI, print, RPC, and JSON modes. Recovery emits a dedicated
  recovery event and a visible notice so external clients can reconcile the branch
  change. If that notification cannot be delivered, stop rather than silently
  rewinding under the client.

## Non-goals / anti-goals

- No modification of the compiled Pi-Bolt binary and no claim of Pi-Bolt
  compatibility.
- No modification of `hornet.lan` or any other remote host in this change.
- No external transcript watcher or supervisor, and no race with an active
  session writer.
- No deletion of session history. `SessionManager.branch()` moves the active leaf;
  the abandoned loop remains available as an abandoned branch for inspection.
- No unlimited recovery loop and no context-edit-only substitute for the requested
  true rewind.
- No interruption for ordinary token-by-token streaming growth, a single repeated
  tool call, or a brief repeated pattern that has not crossed the conservative
  threshold.
- No claim that rewinding the conversation undoes filesystem or shell side effects.

## Current runtime and constraints

- This `.pi` checkout tracks extensions and configuration, not pi core source.
- The running plain `pi` on the current Windows host is `1.10.0`, resolved through
  bun to the global `@earendil-works/pi-coding-agent` and
  `@earendil-works/pi-agent-core` packages under
  `~/.bun/install/global/node_modules/`.
- The live CLI entry is `dist/bundle/cli.js` → `dist/bundle/cli-runtime.js` →
  `dist/bundle/chunks/chunk-A6IMDCBN.js`. That bundle contains the live
  `AgentSession`; `dist/core/agent-session.js` is a separate unbundled copy used by
  package imports and tests. A patch to only one copy can therefore be inert in
  the other. The patch artifact must resolve the live bundle by content/marker,
  not assume that its hashed filename is permanent, and apply the same logical
  recovery change to the global unbundled core where needed.
- The repo-root `node_modules` copy is version `1.2.0` and is used by tests. It is
  not the running runtime and must not be patched. The new extension API will be
  consumed through a local structural type/fake rather than requiring the old
  declarations to contain it; runtime verification will explicitly target the
  patched global `1.10.0` installation.
- The installed runtime's `SessionManager` already supports append-only branches
  and `branch(branchFromId)`. The public extension context exposes a read-only
  session manager, so a local extension alone cannot perform a safe true rewind.
- Existing `subagent-herdr/child-done.ts` watchdog detects inactivity and notifies
  the parent; it does not detect repetition or roll back. Existing model-fallback
  recovery can force a request at settlement, but cannot provide this recovery
  ordering after an abort.
- The runtime edit will target only the resolved global plain-pi installation on
  this Windows host. The implementation must include a tracked patch/application
  and rollback artifact so the ignored installed-file edit can be reproduced or
  reversed. It must not modify Pi-Bolt or `hornet.lan`.

## Approaches

1. **Runtime-backed recovery (chosen).** Add a small loop-guard extension for
   detection and a narrow recovery request/API in the installed plain-pi runtime.
   The runtime owns abort, persistence, branch rewind, context refresh, and retry;
   the extension owns fingerprinting and checkpoint selection. This is the only
   approach that can make the requested sequence atomic and reliable for both
   streaming and tool-call loops.
2. **Session-replacement bridge.** Detect in an extension, abort, then use session
   fork/navigate/switch APIs and inject a retry. Rejected: recovery becomes
   asynchronous, can race with the active run, and is harder to make reliable in
   headless, RPC, and child sessions.
3. **External supervisor.** Watch transcripts or herdr panes and drive interrupt,
   rewind, and relaunch externally. Rejected: it duplicates session management,
   races with active writes, and cannot reliably interrupt an in-process stream.

A pure extension-only context-edit recovery was also considered and rejected:
it can omit entries from model context but does not provide the selected true
session-branch rewind.

## Decisions (builder's call, stated)

- **Detection default:** require three consecutive normalized repetitions before
  acting. Tool signatures use the tool name and canonicalized arguments. Assistant
  comparison uses normalized text/thinking content and repeated stream segments,
  not the ever-growing cumulative snapshot alone. A different user request or a
  materially different signature starts a new sequence. Exact normalization and
  threshold constants may be tuned only with fixtures; they must not weaken the
  three-repetition default silently.
- **Checkpoints:** capture the session leaf at each assistant `message_start`,
  before the partial assistant message is persisted. For a cross-turn repeated
  sequence, use the checkpoint associated with the first occurrence in that
  sequence. For repetition within one stream, use the start of that assistant
  response. If no valid checkpoint exists, do not auto-recover; report the loop.
- **Recovery ordering:** a detector requests recovery rather than branching from
  an event handler. The runtime marks a distinct loop-requested abort, stops the
  stream or tool activity, waits for event persistence and quiescence, then calls
  `sessionManager.branch(checkpointId)`, refreshes the agent context from the
  session projection, appends the recovery message, and starts the retry. It must
  never branch while a response or tool result is still being persisted.
- **Runtime retry isolation:** the loop-requested abort suppresses the normal
  provider auto-retry, overflow recovery, settle boundary, and queued-continuation
  paths for the abandoned attempt. The single recovery retry is a separate bounded
  action and does not consume the provider retry budget. Normal model routing still
  applies. A recurrence after the recovery retry stops automatic recovery.
- **Retry bound and latch:** one automatic recovery per genuine user turn. The
  retry carries a visible custom recovery message explaining that repetition was
  detected and asking for a different approach. A second detection in the same user
  turn stops automatic recovery and leaves a human-readable notice; a new genuine
  user message rearms the guard. It is not a permanent session-wide disable.
- **Human precedence:** user-initiated aborts and new user input cancel a pending
  automatic recovery. The guard must not impersonate a user abort or discard a
  queued human message.
- **Children:** the extension is auto-loaded in every plain-pi process on this
  host, including children. The loop-requested abort is internal to recovery: it
  does not emit a normal aborted `agent_end` or a stalled notice, and it does not
  write a success `.exit` sidecar. The child remains alive through rewind/retry;
  only the final clean end follows the normal child-done completion path. If
  recovery fails, the runtime emits a failure/recovery notice and permits normal
  failure classification. Repetition recovery must not also emit a duplicate
  parent health-check notice for the same event.
- **Client modes:** recovery is enabled in TUI, print, RPC, and JSON modes. The
  runtime emits a dedicated recovery event containing the checkpoint and abandoned
  branch information, plus the normal session-tree/projection update and a visible
  custom message. If the recovery notification cannot be delivered to the client,
  recovery stops and reports an error instead of silently rewinding external
  controller state.
- **Mutating tools:** automatic rewind also applies when repeated calls may have
  changed files or shell state, as requested. The recovery notice must explicitly
  say that conversation rewind does **not** undo filesystem or shell side effects
  and must identify the potentially mutating tool calls from the abandoned branch
  (with bounded/redacted arguments) so the user can perform any needed cleanup.
- **Capability handshake and drift:** the extension probes for a versioned recovery
  capability before acting. If the installed runtime lacks it or has an incompatible
  version, the guard fails open with one warning per session and does not interrupt
  or rewind anything. A missing/stale patch must never crash extension startup or
  silently leave the feature appearing enabled. If the live bundle cannot be
  patched safely, implementation stops and reports that rather than falling back
  to context-only recovery.
- **Runtime touchpoints:** the global plain-pi live bundle containing
  `AgentSession` and its extension runner, the corresponding global unbundled
  `dist/core` session/runner files where needed for imports and tests, and a new
  `agent/extensions/loop-guard/` extension with pure detector logic and tests. The
  exact patch file layout is left to the builder, but the live-bundle requirement,
  global-only target, and tracked reproducibility artifact are not.

## What's left to the builder

- Resolve and verify the actual running plain-pi package and live bundle paths
  before applying the runtime patch; do not use the repo-root test copy.
- Choose the concrete module layout for the runtime recovery coordinator, the
  versioned capability handshake, and the tracked patch/application/rollback
  artifact.
- Implement the pure fingerprint/checkpoint logic and its fixtures, including
  streaming repetition, repeated tool arguments, canonical argument ordering,
  ordinary progress, user input, mutating-tool warnings, missing checkpoints,
  capability drift, and second-detection behavior.
- Implement the runtime recovery coordinator and its suppression of provider
  retry/overflow/settlement/child-done paths for the abandoned attempt.
- Verify TUI, print, RPC, JSON, and child-process behavior against the real plain
  pi executable; keep Pi-Bolt and `hornet.lan` unchanged.

## Verification

- Unit-test the detector and checkpoint state machine with repeated text, repeated
  streaming segments, repeated tool calls with different IDs, canonical argument
  ordering, ordinary progress, user input, mutating-tool warnings, and retry
  exhaustion/rearm behavior.
- Test the runtime recovery sequence with a fake session/run: abort first, persist
  first, rewind second, retry last; verify that provider retry/overflow/settlement
  paths are suppressed, the abandoned branch remains in the session tree, and user
  abort/queued input wins.
- Test the capability handshake with missing, stale, and compatible runtimes, and
  test child recovery without a false `.exit` sidecar or duplicate parent notice.
- Run the repository's extension checks and a real plain-pi smoke test that forces
  a repeated tool call and a repeated streamed response, then confirms one rewind,
  one corrective retry, recovery notification, and the mutating-tool warning.
  Pi-Bolt and `hornet.lan` are not part of the success claim.
