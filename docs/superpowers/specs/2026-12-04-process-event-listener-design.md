# Process event listener — `on_halt` tool (design)

Date: 2026-12-04 · Size: small change · Status: pending approval

## Intent & why

Agents currently wait on long-running commands with blocking `bash` calls or by
`sleep`-polling, which burns a turn's context on waiting and can't wake the
agent early. The user wants a tool any agent can call that launches a process
in the background and *notifies the agent by chat message* when the process
completes successfully, completes unsuccessfully (error), or times out —
delivering the command's output into the herdr chat.

Example call from the request:

```
on_halt("python3 ./process-that-takes-a-long-time.py", timeout=300)
```

## Goals

- A pi extension tool, `on_halt`, granted per-agent: the orchestrator and the
  command-running agents (worker, spiker, verifier) carry it in their
  `tools:` grant (`agent/agents/*.md`).
  *Erratum (re-review 2026-12-04):* the original goal read "available to
  **every** agent (orchestrator, workers, children) with no per-agent
  wiring"; the shipped tool rides in per-agent `tools:` grants, not a
  wiring-free broadcast.
- The tool returns immediately with a watch id and ack; the agent ends its
  turn instead of blocking or sleeping.
- On process exit or timeout, the agent receives a chat message (via
  `pi.sendUserMessage(..., { deliverAs: "steer" })`) containing: outcome
  (success / error / timeout), exit code or signal, the command, the watch id,
  and the captured stdout/stderr.
- Timeout kills the process: SIGTERM, then SIGKILL after a 5 s grace; the
  message reports `timed out` plus partial output.
- Multiple concurrent watches are supported; each wake names its watch id.
- System prompts encourage its use for long-running commands, in two layers:
  1. The tool's own `description` + `promptGuidelines` (the `sleep.ts`
     pattern) — `dynamic-prompt.ts` injects tools into every agent's system
     prompt at runtime, so the guidance rides automatically: use `on_halt`
     for long-running commands instead of blocking bash or sleep-polling;
     after calling it, end the turn.
  2. A one-line CONVENTIONS entry in the root `AGENTS.md` (which rides in
     every context): long-running commands go through `on_halt`, not
     blocking bash.
## Non-goals / anti-goals

- **Not** a replacement for `sleep` (bounded delays with no process) or for
  `subagent` (delegation). Anti-goal: a blocking wrapper — the whole point is
  the async wake.
- No persistence across pi restarts: the watcher lives in the pi process. If
  pi dies mid-run the process keeps running but the wake is lost. Accepted —
  same failure envelope as existing wake mechanisms.
- No streaming of partial output; one message per terminal event.

## Approaches

1. **Standalone extension `agent/extensions/on-halt.ts`** (chosen). Follows
   the `sleep.ts` pattern: one file, `defineTool`, auto-discovered by every pi
   process. Uses the same wake channel as `subagent-herdr`
   (`sendUserMessage` + `deliverAs: "steer"`, user-confirmed). Cleanest:
   zero coupling to the delegation machinery.
2. *Fold into `subagent-herdr`.* Rejected: that extension owns delegation
   run-dirs and notice grammar; process watching is orthogonal and would
   entangle two contracts.
3. *Blocking tool with server-side timeout.* Rejected: that is just `bash`
   with a timeout — no early wake, no steer, contradicts the request.

## Decisions (builder's call, stated)

- **Command shape:** a shell string run via `bash -c` (matches the user's
  example). cwd inherits from the agent's session.
- **Output cap:** stdout+stderr captured together, truncated head+tail to
  16 000 chars with a `[…truncated N chars…]` marker, mirroring the
  truncation convention in `subagent-herdr/briefing.ts`.
- **Tool ack text** instructs the agent to end the turn; `promptGuidelines`
  tell it not to sleep-poll an `on_halt` watch.
- **Wake text** starts with a fixed `[on_halt]` marker line so the agent (and
  tests) can recognize it; never matches user input (it is injected, not
  typed into a pane, so no notice-regex concerns apply).
- **Fast finish:** if the process exits before the ack returns, the wake is
  still sent through the same queue — no special-casing.
- **Interruption semantics:** if the turn is aborted while a watch runs, the
  process and watch continue; the wake still arrives.

- **Windows divergence:** the kill is `taskkill /F /T` on the direct tree
  instead of a process-group kill (no WIFSIGNALED semantics, no trapped
  signals; msys-forked grandchildren can survive), plus a direct
  `child.kill` fallback, and the local drain grace drops to 500 ms
  (`WIN32_DRAIN_MS`) because every Windows kill leaves an outside pipe
  writer. Remote effects are unaffected — they end the stream on the
  terminal frame.

## What's left to the builder

- Exact module layout (single file vs. `on-halt/` dir with a pure-logic
  module for tests) — repo convention is one test file per module
  (`bun test agent/extensions/on-halt*.test.ts`).
- Renderers for the tool call/result in the TUI (follow `sleep.ts`'s
  `renderCall`/`renderResult`).

## Verification

- `bun test` on the pure-logic suite: outcome classification (exit 0 / non-zero
  / signal / timeout), truncation, message formatting.
- Manual: call `on_halt("sleep 3 && echo done", timeout=10)` from a live agent,
  end the turn, confirm the steer message arrives with the output; repeat with
  a failing command and with a timeout shorter than the command.