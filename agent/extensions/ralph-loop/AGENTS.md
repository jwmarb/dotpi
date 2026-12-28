# ralph-loop — settle-driven completion loop, plus the advisor/verifier `--verify` gates and their Docker images

The command surface, the completion tag and the `--verify` modes are in the root `AGENTS.md`. This file covers
the internals. Line refs were checked on 2026-12-27.

## WHERE TO LOOK

| File | Owns |
|---|---|
| `index.ts` | Session wiring only: loop state, footer, the three `registerCommand`s (`:840`, `:848`, `:856`), and `evaluateSettle` (`:411-506`, wired as the `agent_settled` handler at `:508-510`), which is the whole contract. Imports `probeSessionAsync` from `../lib/session-async.ts` and `rootSessionIdForProcess` from `../lib/session-identity.ts` (`:60-61`) |
| `lib.ts` | Pure logic with **zero imports**: `parseArgs`, `detectCompletion`, fingerprinting, prompt rendering, verdict parsing, `decideVerificationTransition`, the settle decision — `settlePlan` (pauses on `pendingAsyncCount > 0`) — and `statusLine(state, pendingAsync?)` (the footer, a positive count appends the generic `⏸ async×N`) |
| `reconciliation.ts` | The async reconciler: `createAsyncReconciler` with exactly one unref'd timer, a 500 ms poll (`RECONCILE_POLL_MS`) and a `RESUME_GRACE_MS` (= `NOTICE_COALESCE_MS` + 300 = 600 ms, strictly longer than the 300 ms completion-coalesce window) after the first zero probe — `zeroSince` is recorded once, never extended on every wake. Generation/epoch-guarded against stale callbacks; `agentStart` and `cancel` clear the timer and invalidate the generation; tested in `reconciliation.test.ts` |
| `gate-agent.ts` | `resolveGateAgent` (`:68`) reads `agents/<name>.md` via `join(agentsDir(), …)` (`:79`) and returns `{chain, tools, promptBody}`. It is the one seam both gates use |
| `gate.ts` | Static gate (`advisor`): `captureBaseline` (`:108`), `withChainEnv` (`:70`), `runGate` |
| `runtime-gate.ts` | Runtime gate (`verifier`, `RUNTIME_TIMEOUT_MS` 600 s `:61`, `parseRuntimeVerdict` `:74`). The docker-run recipe is *prompt text* for the verifier. This code never runs the tests itself |
| `image.ts` | `ensureImage` (`:513`): project profile and digest, web detection, Dockerfile synthesis, base-image build. Docker is used only for `image inspect`/`version`/`build` |
| `lib.test.ts` | Pure-logic suite (it also imports `index.js` for `GATE_FALLBACK_MODEL`); `reconciliation.test.ts` covers the reconciler with a fake clock, `index.test.ts` drives both loop commands through a stub `ExtensionAPI` against the real probe |

## THE SETTLE HANDLER (`evaluateSettle`, `index.ts:411-507`), in order

The handler mirrors the queued-message, aborted/error, and pending-pause guards inline before delegating the remaining decision to the pure `settlePlan` in `lib.ts` — the remaining order below is its contract,
and it is unit-tested; `index.ts` keeps only the side effects of the remaining plan.

1. Bail while `stopping`/`awaitingDecision`/`verifying`. Yield if `ctx.hasPendingMessages()`.
2. If `lastStop` is `aborted`, stop as cancelled. If it is `error`, stop as error.
3. Pending async work owned by the current root session (`probeSessionAsync(rootSessionIdForProcess(process.env, ctx.sessionManager.getSessionId()))`) → `reconciler.pause`, `showStatus` and return. Steps 1–2 are checked **before** this pause, so a queued message or an aborted/error settle is never swallowed by the pause. A turn that ended to wait is not an iteration: no fingerprint update, no stall count, no nudge, no dispatch. The reconciler polls the shared probe and resumes once the work is gone and the grace elapses, so a dropped wake cannot wedge the loop; there is no watch baseline — pre-existing work pauses too. Runs before progress/completion so a gate audit never races pending work.
4. Progress accounting (`fingerprint`/`isProgress`) runs **before** the completion check.
5. Completion: `detectCompletion` looks only at the last `COMPLETION_TAIL_CHARS` = 600 (`lib.ts:54`). It requires the tag (or a documented near-miss) as the sign-off. Prose such as "Done." never matches.
6. Stall: `stallCount >= STALL_LIMIT` (4). Before that, one *nudge*, which is only reworded continuation text (`renderContinuation(state, stalled)`), not a handler. **No `agent_before_settle` guard exists here.** That guard is kanban's alone.
7. Cap: `iteration >= maxIterations` (default 25) calls `askToContinue`. Otherwise `dispatchContinuation`.

Continuations go through `setTimeout(…, 0)` inside a `try/catch` (a throw in a timer exits pi) with
`expandPromptTemplates: false`. They are guarded by a state-snapshot check and the 30 s `DISPATCH_TIMEOUT_MS` watchdog.

## THE GATES

- Static runs first and short-circuits on any non-approve. Runtime runs only for `runtime|both`. `DEFAULT_MAX_VERIFICATIONS` = 3 (`lib.ts:348`). The static timeout is 180 s (`lib.ts:351`).
- `inconclusive` is a first-class verdict. It **stops the loop** and never approves. The causes include no Docker daemon (`image.ts:517-522`), no manifest (`:546-554`), and a failed image build (`:587`).
- The gate children are headless `piExecutable() -p --no-session --model fallback/auto --tools …`, with the chain set as `PI_FALLBACK_CHAIN` by `withChainEnv`. Never pass `--provider` or `--no-extensions`, because the serving provider is `litellm.ts`, which is an extension. If an agent file has no `model`, the fallbacks are `advisor` → `openai/gpt-5.6-sol` and `verifier` → `anthropic/claude-opus-5`.
- Images: the base is `ralph-verify/base:latest` (`image.ts:89`), built on demand from `agentDir()/docker/verify-base.Dockerfile`. The project image is `ralph-verify/<slug>:<16-hex sha256>` over manifests, lockfiles, the shipped Dockerfile and the web flag. Synthesized Dockerfiles go to `agentDir()/verify-images/<slug>/` and never into the verified tree. A project that ships its own Dockerfile never pulls the browser base.
- Both gate fallback models (`GATE_FALLBACK_MODEL`, `index.ts:103`; `RUNTIME_FALLBACK_MODEL`, `runtime-gate.ts:50`) are inert with the current fleet: `advisor.md:7` and `verifier.md:7` each declare `model`.

## CONVENTIONS (local)

- This is the only extension that spawns pi children **directly** (`pi.exec`), not through `subagent-herdr`. It imports `childFallbackChain` from that extension's `lib.js` (`gate-agent.ts:32`) and `NOTICE_COALESCE_MS` from its `release-ledger.js` (`reconciliation.ts:31`, for `RESUME_GRACE_MS`). The chain grammar, `CHAIN_ENV` and `FALLBACK_MODEL_REF` come from `../model-fallback/lib.js`.
- The loop reads session-owned async activity from the shared probe `../lib/session-async.ts` (`probeSessionAsync`), keyed by `rootSessionIdForProcess` from `../lib/session-identity.ts` — a nested process uses only its inherited root id. It pauses (and marks the footer `⏸ async×N`) on any pending count, including work already pending at loop start; `reconciliation.ts` polls the probe and resumes after the grace period, so a dropped wake cannot wedge the loop.
- **Cancellation and epochs.** One loop epoch (`loopEpoch`) guards every resume and dispatch: `agent_start` calls `reconciler.agentStart` and drops any queued continuation; stop, `session_shutdown`, `session_start` (session replacement) and replacing a running loop all call `reconciler.cancel(loopEpoch)` and increment the epoch, so a stale timer callback or a queued continuation from a dead loop cannot dispatch. The reconciler's `resume` re-checks the epoch, queued messages and the probe before delegating to reconciler-mode `evaluateSettle`, and `dispatchPrompt` re-checks epoch, session identity and queued messages immediately before `pi.sendUserMessage`. There is exactly one reconciliation timer at any instant (every handle `unref()`'d, at most one successor scheduled).
- **Reload tears the loop down; it does not restore it.** `session_shutdown` drops loop state and cancels reconciliation, and the fresh closure's `session_start` cancels again and stops any carried state — no loop-state persistence across `/reload` or process restart. A subsequently started same-session loop rediscovers durable pending work through the shared probe and pauses again; the reload tests assert the old closure cannot resume or dispatch after poll + grace.
- `withChainEnv` mutates `process.env` and **restores the previous value** rather than deleting it, because a loop running inside a delegated child inherits that child's chain. It is not reentrant, so gates must run one at a time.
- The `verifying` latch is cleared in `finally` (`index.ts:682-684`; `finish` clears it too at `:541-542`). Else the loop wedges.
- Gate agents come from `agentsDir()`. They never come from a repo's `.pi/agents/` (by design, `gate-agent.ts`): a repo that could rewrite its own gate could make it approve everything.
- A gate agent's tool allowlist is the agent file's `tools:` when it declares one (`gate-agent.ts:85`), so `DEFAULT_GATE_TOOLS`/`DEFAULT_RUNTIME_TOOLS` are inert with the current fleet — and `advisor.md`/`verifier.md` declare `subagent`/`subagent_tasks` (`verifier.md` also `on_halt`), wider than the read-only-advisor framing. The runtime artifacts dir is created world-writable (`mkdtemp` + `chmod 0o777`, `index.ts:636-639`) so a project Dockerfile's own `USER` can write.

## COMMANDS

```sh
bun test agent/extensions/ralph-loop/            # lib, index, reconciliation
cd agent/extensions/ralph-loop && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json   # tests not in include
```

## ANTI-PATTERNS

- Un-anchoring the completion match. The opening prompt *names* the tag, so an `includes` match fires on iteration 1. Test the short acknowledgement directly, because padded tests give false confidence.
- Accepting prose ("Done.") as completion. On the other side, rejecting documented near-misses of the tag is what made agents loop forever upstream.
- Re-prompting after `aborted`, or letting a loop survive `session_start`.
- Widening advisor's tools to get behavioural proof. Use the runtime gate.
- Gating only the first claim. The repair after a rejection needs auditing most.
- Letting gate wording affect the stall fingerprint, or resetting `stallCount` on new audit info.
- Letting the verifier write a test to create evidence, or dropping `:ro` mounts. Redirect writes to `/tmp`.
- Reporting a broken harness (missing interpreter or dev dependency) as FAIL. It is INCONCLUSIVE.
- Trusting a green unit suite for a user-facing UI goal. The UI must be driven.
- `captureBaseline` (`gate.ts:114`) calls `pi.exec("git", …)` **without `gitEnv()`**, which is a known gap. Do not copy it.
