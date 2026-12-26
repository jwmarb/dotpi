# ralph-loop — settle-driven completion loop, plus the advisor/verifier `--verify` gates and their Docker images

The command surface, the completion tag and the `--verify` modes are in the root `AGENTS.md`. This file covers
the internals. Line refs were checked on 2026-12-26.

## WHERE TO LOOK

| File | Owns |
|---|---|
| `index.ts` | Session wiring only: loop state, footer, the three `registerCommand`s (`:735`, `:743`, `:751`), and the `agent_settled` handler (`:343-406`), which is the whole contract |
| `lib.ts` | Pure logic with **zero imports**: `parseArgs` (`:190`, the one place verify mode is decided), `detectCompletion` (`:274`), fingerprinting, prompt rendering, verdict parsing, `decideVerificationTransition` (`:638`), the settle decision — `settlePlan` (`:789`) and `armedWatchCount` (`:755`) — and `statusLine(state, pendingWatches)` (`:977`; the footer, a positive watch count appends `⏸ on_halt×N`) |
| `gate-agent.ts` | `resolveGateAgent` (`:68`) reads `agents/<name>.md` via `join(agentsDir(), …)` (`:79`) and returns `{chain, tools, promptBody}`. It is the one seam both gates use |
| `gate.ts` | Static gate (`advisor`): `captureBaseline` (`:108`), `withChainEnv` (`:70`), `runGate` |
| `runtime-gate.ts` | Runtime gate (`verifier`, `RUNTIME_TIMEOUT_MS` 600 s `:61`, `parseRuntimeVerdict` `:74`). The docker-run recipe is *prompt text* for the verifier. This code never runs the tests itself |
| `image.ts` | `ensureImage` (`:513`): project profile and digest, web detection, Dockerfile synthesis, base-image build. Docker is used only for `image inspect`/`version`/`build` |
| `lib.test.ts` | The only suite (it also imports `index.js` for `GATE_FALLBACK_MODEL`) |

## THE SETTLE HANDLER (`index.ts:343-406`), in order

The handler delegates the decision to the pure `settlePlan` in `lib.ts` — the order below is its contract,
and it is unit-tested; `index.ts` keeps only the side effects of the plan.

1. Bail while `stopping`/`awaitingDecision`/`verifying`. Yield if `ctx.hasPendingMessages()`.
2. If `lastStop` is `aborted`, stop as cancelled. If it is `error`, stop as error.
3. A watch the loop armed is pending: `armedWatchCount(pendingWatchIds(), watchBaseline) > 0` → `showStatus` and return. A turn that ended to wait for a wake is not an iteration: no fingerprint update, no stall count, no nudge, no dispatch; the wake starts the next turn. Runs before progress/completion so a gate audit never races a watched process. The baseline (`watchBaseline`, snapshotted at `startLoop`) keeps a watch armed across a session switch/reload — whose wake the invalidated runtime may have dropped — from pausing the loop forever.
4. Progress accounting (`fingerprint`/`isProgress`) runs **before** the completion check.
5. Completion: `detectCompletion` looks only at the last `COMPLETION_TAIL_CHARS` = 600 (`lib.ts:54`). It requires the tag (or a documented near-miss) as the sign-off. Prose such as "Done." never matches.
6. Stall: `stallCount >= STALL_LIMIT` (4). Before that, one *nudge*, which is only reworded continuation text (`renderContinuation(state, stalled)`), not a handler. **No `agent_before_settle` guard exists here.** That guard is kanban's alone.
7. Cap: `iteration >= maxIterations` (default 25) calls `askToContinue`. Otherwise `dispatchContinuation`.

Continuations go through `setTimeout(…, 0)` inside a `try/catch` (a throw in a timer exits pi) with
`expandPromptTemplates: false`. They are guarded by a state-snapshot check and the 30 s `DISPATCH_TIMEOUT_MS` watchdog.

## THE GATES

- Static runs first and short-circuits on any non-approve. Runtime runs only for `runtime|both`. `DEFAULT_MAX_VERIFICATIONS` = 3 (`lib.ts:358`). The static timeout is 180 s (`lib.ts:361`).
- `inconclusive` is a first-class verdict. It **stops the loop** and never approves. The causes include no Docker daemon (`image.ts:518-523`), no manifest (`:547-555`), and a failed image build (`:587`).
- The gate children are headless `piExecutable() -p --no-session --model fallback/auto --tools …`, with the chain set as `PI_FALLBACK_CHAIN` by `withChainEnv`. Never pass `--provider` or `--no-extensions`, because the serving provider is `litellm.ts`, which is an extension. If an agent file has no `model`, the fallbacks are `advisor` → `openai/gpt-5.6-sol` and `verifier` → `anthropic/claude-opus-5`.
- Images: the base is `ralph-verify/base:latest` (`image.ts:89`), built on demand from `agentDir()/docker/verify-base.Dockerfile`. The project image is `ralph-verify/<slug>:<16-hex sha256>` over manifests, lockfiles, the shipped Dockerfile and the web flag. Synthesized Dockerfiles go to `agentDir()/verify-images/<slug>/` and never into the verified tree. A project that ships its own Dockerfile never pulls the browser base.

## CONVENTIONS (local)

- This is the only extension that spawns pi children **directly** (`pi.exec`), not through `subagent-herdr`. It imports only `childFallbackChain` from that extension (`gate-agent.ts:32`). The chain grammar, `CHAIN_ENV` and `FALLBACK_MODEL_REF` come from `../model-fallback/lib.js`.
- The loop reads process-wide watch state from `../lib/on-halt-watches.js` (a `globalThis` + `Symbol.for` carrier, like kanban's board registry), because pi loads each extension through its own module cache — extension modules are not shared. It snapshots `pendingWatchIds()` into `watchBaseline` at `startLoop` and pauses (and marks the footer) only on ids OUTSIDE the baseline: a pre-existing watch's wake may have been dropped by an invalidated runtime, and pausing on it could wedge the loop.
- `withChainEnv` mutates `process.env` and **restores the previous value** rather than deleting it, because a loop running inside a delegated child inherits that child's chain. It is not reentrant, so gates must run one at a time.
- The `verifying` latch is cleared in `finally` (`index.ts:578`; `finish` clears it too at `:437`). Else the loop wedges.
- Gate agents come from `agentsDir()`. They never come from a repo's `.pi/agents/` (by design, `gate-agent.ts`): a repo that could rewrite its own gate could make it approve everything.
- A gate agent's tool allowlist is the agent file's `tools:` when it declares one (`gate-agent.ts:85`), so `DEFAULT_GATE_TOOLS`/`DEFAULT_RUNTIME_TOOLS` are inert with the current fleet — and `advisor.md`/`verifier.md` declare `subagent`/`subagent_tasks` (`verifier.md` also `on_halt`), wider than the read-only-advisor framing. The runtime artifacts dir is created world-writable (`mkdtemp` + `chmod 0o777`, `index.ts:535-546`) so a project Dockerfile's own `USER` can write.

## COMMANDS

```sh
bun test agent/extensions/ralph-loop/lib.test.ts
cd agent/extensions/ralph-loop && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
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
