# pi-web — Phase A spike findings

Measured on this host, 2026-12-17 (herdr **0.9.3** / protocol 22, Windows 11,
`bun 1.4.3`, `node v24.9.0`, `pi 1.10.0`). Companion:
[`docs/pi-web-herdr-protocol.md`](pi-web-herdr-protocol.md) for every protocol shape.

**Safety discipline.** Every probe created exactly one tab labelled `pi-web-*` and
closed it in `finally`; nothing outside it was touched. `agent/trust.json` was
md5-compared before and after every `--approve` launch — **byte-identical** each time.
No push, no commit, no git-history change. Post-sweep: `w5:t1` (owner) and
`w5:t57` (this worker) are the only tabs; no `piweb*` agents remain. Step 4 re-verified
this: `agent/trust.json` md5 `773171ee…` byte-identical across all 7 `--approve`
launches, tab `pi-web-keys` closed in `finally` each time, post-sweep `w5:t1` + this
worker's tab only, no `piwebkeys*` agent left.

Scripts (all in `scripts/`, shebang'd so check.sh parses them as CLI entrypoints,
none run by the gate): `pi-web-probe-pipe.ts` · `pi-web-probe-events.ts` ·
`pi-web-probe-runtime.ts` · `pi-web-probe-stop.ts` · `pi-web-probe-keys.ts`.

---

## Headline — the finding that outranks every spike below

**The web app's core feature ("send a message to a session") is not a single call.**
On this host, all three obvious ways to submit a prompt to a herdr-launched pi
**silently fail**, each returning success:

| arm | reply | reality |
|---|---|---|
| socket `agent.prompt` | `{"type":"agent_prompted"}` | text staged in the composer, **no turn starts** |
| socket `pane.send_keys ["enter"/"Enter"/"Return"]` | `{"type":"ok"}` | **Enter dropped** (a letter key in the same call lands — proof) |
| CLI `agent send-keys <pane> enter`, **once** | `ok` | herdr: **`agent_prompt_stalled`** … "no observed working or blocked state within 5000 ms" |
| `pane.send_text` with a trailing `\n` | `{"type":"ok"}` | **no submit** |

**Working recipe** (reproduced; verified by pi's session JSONL appearing on disk with
the prompt and the reply):

1. `pane.send_text {pane_id, text}` — stage, no Enter.
2. Settle ~8 s.
3. `herdr agent send-keys <pane> enter` — **repeated**, 4× at ~2 s.
4. **Verify** the turn started (`agent_status → working`, `agent_prompt_stalled`,
   or the JSONL), **then stop sending Enters**.

Receipt: `USER: "Say exactly: LOSSY-ENTERS. No tools."` →
`ASSISTANT: thinking | TEXT:LOSSY-ENTERS [stop]`, `agent_status → done`.

Enters are lost **stochastically**, so this is a verify-and-retry loop, not a call.
Two hard rules follow, and both are D6's anti-goal in code form: **`{"type":"ok"}` is
never proof of delivery**, and a retry must stop the instant delivery is confirmed —
a blind extra Enter into an answered questionnaire tab is the corruption D6 forbids.
This is also why the repo's own `subagent-herdr` has `PROMPT_RECOVERY_ATTEMPTS`: the
This is also why the repo's own `subagent-herdr` has `PROMPT_RECOVERY_ATTEMPTS`: the
race is known, its remedy is bounded-retry-plus-verify, and the daemon inherits it.

⚠ **Scope, settled by step 4:** every "Enter dropped" arm above is the **composer /
prompt-submit path** (a turn has to start). Inside an open questionnaire TUI the same
socket `pane.send_keys` delivered a whole key program — arrows **and** Enter — **7/7
trials** (step 4 › C8). The loss is composer-bound, not pane-wide; read "Enters are
lost stochastically" as applying to prompt delivery, not to keystroke injection.

---

## Step 2 — endpoint discovery (`pi-web-probe-pipe.ts`) — **PASS, 3/3 arms**

| arm | result |
|---|---|
| (a) `net.connect("\\\\.\pipe\" + HERDR_SOCKET_PATH)` → snapshot | **PASS** — snapshot with `pane_id`s, protocol 22 |
| (b) read `%APPDATA%\herdr\herdr.sock` (`pid:timestamp`) → derive → connect | **PASS** — same snapshot |
| (c) `net.connect` the `.sock` path directly | **fails as designed** — **`ECONNREFUSED`**, not the `ENOTSOCK` D2 predicted |

Deviation is cosmetic; D2's conclusion (the `.sock` file is a lock file, the named
pipe is the endpoint) is confirmed. `endpoint.ts` (step 11) is unblocked:
env-first, lock-file fallback, **CLI verb surface** as the third arm — not
`herdr api <method> <json>`, which does not exist (protocol doc §6).

## Step 3 — push vs polling (`pi-web-probe-events.ts`) — **PASS, push confirmed**

Subscribe → `{"type":"subscription_started"}`, connection stays open, **9 pushes**
for one full agent lifecycle, zero polling in the loop:

```
pane_agent_detected → status=idle → status=working → status=done
→ status=idle → pane_agent_detected → status=unknown → pane_closed
```

Answers the spikes asked:

- **Push works.** `pane.agent_status_changed` carries `idle`/`working`/`done` for a
  real pi turn → **D3's tree status is push-driven as designed.**
- **Detection lag (D3's "~3 s", D5's "wait for herdr's own state"):**
  `ctrl+d` → `agent_not_found` in **≈1.1 s**. The ~3 s figure is conservative; a
  fixed 3 s sleep is pure latency the UI would pay on every stop. Treat `unknown` as
  "agent leaving". There is **no** `agent_not_found` event — absence is proven by a
  request's error code.
- **Interleaving (step 3's check) — FAILED, by protocol:** a request sent on the
  subscribed connection gets **no reply**. RPC is **one-shot per connection**
  (second request → `EPIPE`). The design's same-connection multiplexing does not
  exist; the daemon needs a persistent push connection **+** one-shot request
  connections. (The probe demonstrates the working form: snapshot on a *separate*
  connection while subscribed.)
- **Scope (not in the design):** status subscriptions are **pane-scoped** —
  `pane.agent_status_changed` requires `pane_id`. No global status firehose: the
  daemon holds one subscription per tracked pane, plus global lifecycle types.
- Push naming is inconsistent (dotted `pane.agent_status_changed`, underscored
  `pane_agent_detected`/`pane_exited`/`pane_closed`) — route on both.

## Step 5b — detached runtime (`pi-web-probe-runtime.ts`) — **GO**

Passes under **both** `bun scripts/…` and `node --experimental-strip-types scripts/…`:

| | |
|---|---|
| bun | **1.4.3** → `C:\Users\diept\.bun\bin\bun.exe` |
| node | **v24.9.0** → `C:\Program Files\nodejs\node.exe` |
| pi | **1.10.0** → `C:\Users\diept\.bun\bin\pi.exe` |
| `node:net` named pipe | **OK** — snapshot over the pipe, protocol 22, in both runtimes |
| `process.execPath` as JS runner | **YES** (it is `bun.exe` / `node.exe`, not `pi.exe`) |
| **`pi.exe` as JS runner** | **NO — hangs (`ETIMEDOUT`)** |

**Chosen runtime: bun.** Spawn argv for the detached daemon:

```
[process.execPath, "<repo>\\scripts\\pi-web\\daemon.ts"]
```

Never `pi scripts/pi-web/daemon.ts` — measured: `pi.exe` swallows the script as its
own argv and hangs, exactly the trap root `AGENTS.md` › NOTES and
`lib/runtime.ts`'s `runningCompiled()`/`piExecutable()` exist for. Node with
`--experimental-strip-types` is the viable fallback (transport works there too).
**The plan's blocking risk is cleared: bun is present, so the layout does not flip.**
Not yet measured: the detached lifecycle itself (pid/lock file, 60 s parent-count
grace, crash restart) — that is steps 19–20, and the argv above is what they encode.

## Step 5 — stop-pipeline pacing (`pi-web-probe-stop.ts`) — **arm (b) GO, arm (a) NO-GO**

20 trials per arm, real pi panes, run twice for arm (a) (the first run measured the
wrong predicate — see below — and its 10/20 reproduced exactly).

### ARM (b) — `ctrl+d` on an empty editor → **GO, 20/20 (100 %)**

```
trials ran: 20   success: 20 (100%)
latency ms: min 12525   median 14357   max 15372
VERDICT: GO
```

`ctrl+d` reaches pi cleanly every time. **But the exit takes 12.5–15.4 s to become
visible to herdr (median 14.4 s).** D5 says "wait up to ~10 s for the agent to
disappear … → fallback `ctrl+c ctrl+c` → … only if still alive, offer Force close
pane". At a median of 14.4 s that pipeline **fires its fallback and reaches the
force-close prompt on a session that was exiting normally** — the exact
"never silently"/confirm-sheet path D5 promises not to abuse.

**D5 amendment:** the post-`ctrl+d` grace must be **≥20 s**, not ~10 s, and the
force-close offer must not open before it elapses. The measured range is tight
(12.5–15.4 s, 20/20), so a fixed 20 s ceiling is safe.

⚠ **Discrepancy, not reconciled:** `probe-events.ts` measured the same transition at
**≈1.1 s** (single trial, repo cwd, CLI `agent get` polling) vs **13–15 s** here (20
trials, temp cwd, socket `agent.get` polling). Both are real measurements of
ctrl+d → `agent_not_found`. Step 18 must **not** hard-code either constant until this
is resolved; arm (b) is re-runnable in ~6 min (`--arm=b`).

### ARM (a) — one `ctrl+c ctrl+c` call → **NO-GO, 10/20 (50 %)**

```
trials ran: 20   success: 10 (50%)
latency ms (successes only): min 742   median 1872   max 7211
VERDICT: NO-GO at 50% — use the documented fallback (Esc → idle → pane.close)
```

Measured state is an **idle** pi, because D5's own precondition is "only fires if the
editor is empty" and the arm is an **exit** arm, not an interrupt — my first run
assumed "interrupt a running turn" and had to be redone (the corrected predicate is
documented in the script's comment, and the pass condition is *pi exited*).

The failures are **not random noise** — they strictly **alternate** (odd trials fail,
even trials exit, in both runs: `NO EXIT, EXITED, NO EXIT, EXITED, …`). That is the
signature of **one effective tap per call**: the two `ctrl+c` in a single
`send-keys` call do not register as a double-tap, so tap N of the pair is consumed
and tap N+1 completes the pair. The design's pacing argument — "one call, so the
500 ms double-tap window is plausible" — is **falsified**: a single call is ~50 %, i.e.
the call is a coin flip, not a plausible pacing.

**D5 amendment:** the `ctrl+c ctrl+c` fallback must be **two calls** (or one call
plus a verification-and-repeat loop, exactly like the prompt-Enter loop in §Headline),
and it inherits the same rule: **`ok` is not proof, verify the exit.** Where D5
already permits the documented fallback (`Esc` → idle → `pane.close`) it is now the
**preferred** arm, since it does not depend on a coin flip.

### Step 5 decision (what step 18's `stopPlan()` encodes)

1. `Esc` → wait for `idle`.
2. `ctrl+d` → **poll to 20 s** for the agent to disappear (arm b, 100 %).
3. Prefer `pane.close` over `ctrl+c ctrl+c` when the drain is clean.
4. If `ctrl+c ctrl+c` is used, **send it twice with verification between**, never one call.
5. Force-close stays confirm-gated and **never auto-fires** (unchanged by the data).

Arms and flags: `--arm=a|b|all --trials=N`; own tab labelled `pi-web-stop`, closed in
`finally`; per-trial output; go/no-go computed over **every trial that ran** (the
first version filtered failures out of the denominator and reported a bogus "GO").

## Step 4 — questionnaire keymap (D6) — **PASS 8/8 (C1–C8); 3 of D6's assumptions revised**

`pi-web-probe-keys.ts` driven live, 7 runs (`--only=` in chunks), 20 questionnaires
opened on one throwaway pi in tab `pi-web-keys` (cwd=TEMP). **Every outcome below is
read from the session JSONL `toolResult`, never from a `send-keys` reply** — across
the suite every key call returned `ok`, including the ones that produced corruption.

**Key tokens herdr accepts** (measured, identical on both channels): CLI
`up down left right tab shift+tab enter esc escape` → all `ok`; socket
`pane.send_keys` `up down tab enter esc` → all `ok`. Lowercase. These are step 16's
spellings, frozen.

### The frozen keymap (tap → keystroke program)

`L = options.length + 1` when `allowOther` is true — the "Type something." row **is a
selectable row** (C1: 3 options + other → `L=4`; `down`×3 landed on `4. Type something.`,
C3 proved it). Derived from the tool-call `arguments.questions[]`, never from a scrape.

| tap | program (one CLI call per key, 350 ms apart) | measured `toolResult` |
|---|---|---|
| option *i*, 1 question | `up`×`L` `down`×*i* `enter` | `Q1: user selected: 3. Blue opt` (C1) |
| option *i*, N questions | (`up`×`L` `down`×*t* `enter`)×N, then `enter` on Submit | `Q1: … 2 / Q2: … 3 / Q3: … 1`, all as targeted (C2) |
| "Other" free text | `up`×`L` `down`×(`L`−1) `enter` → `pane.send_text` → `enter` | `Q1: user wrote: purple-ish spike answer` (C3) |
| cancel | `esc` | `User cancelled the questionnaire` (C4) |

- **Single question: Enter submits immediately** — no Submit tab (C1/C3, gate 19–60 ms).
- **Multi-question: the last answer lands on the Submit tab** (`Ready to submit` +
  `Press Enter to submit`) and **Submit needs its own Enter** (C2, C6).
- **Normalisation rule — `up`×`L` is a stateless canonicaliser.** Up/Down clamp, so
  `up`×`L` reaches index 0 from *any* start index and twice in a row is harmless;
  C7 sent 8 consecutive `up`s from an unknown index and landed on 0. This is the
  property that makes D6's canonicalisation safe, and it is **measured**, not inferred.
- Source semantics from `ask-user.ts` all held: clamp-not-wrap, `isOther`→`inputMode`
  (C3: `Your answer:` appeared), Escape→`cancelled: true` (C4), `allAnswered()` gating (C2).

### `agent_status` at detection — the adjudication data

**`blocked` was NEVER reported for an open questionnaire: 0 of 20 detections.** All 20
were `agent_status: "working"`, detected by TUI text. The probe's own
`st === "blocked"` arm never fired once in 7 runs, and no log line anywhere carries
`blocked` as a status *value* (45 `working` samples, 2 `idle`, 2 `done`).

| case | prompt Enter that confirmed delivery | status at detection | outcome |
|---|---|---|---|
| C1 | #4 | `working` | PASS `Q1: user selected: 3. Blue opt` (gate 19 ms) |
| C1b | pre-status `done` | `working` (new questionnaire) | PASS — hazard reproduced, see below |
| C2 | #1 (JSONL marker true) | `working` | PASS — drop→TIMEOUT, Enter-only recovery (24 ms) |
| C3 | #1 | `working` | PASS `Q1: user wrote: purple-ish spike answer` (49 ms) |
| C4 | #1 | `working` | PASS `User cancelled the questionnaire` (16 ms) |
| C5 | pre-status `idle`/`done` | n/a (no questionnaire) | PASS — keys absorbed by the composer |
| C6 | #1 / #3 | `working` | PASS — corruption proven (unchosen Q2 answer) |
| C7 | #4 | `working` | PASS — shifted answers proven from the toolResult |
| C8 | #1 ×4 | `working` ×4 | PASS — 4/4 full socket deliveries, 0 partial |

**D6 revision: detection is JSONL-primary, not status-primary.** A pending
questionnaire = a `questionnaire` `toolCall` with no matching `toolResult`; the
questionnaire TUI's visible help line is the only herdr-side signal, and the webhook /
bell badge / D10 matrix must all key on the JSONL. D3's `blocked`-driven tree status
and D10's `blocked` row are **not** a reliable gate for pi questionnaires. The same bug
in the probe itself was the proof: `ensureIdle`'s cancel arm keyed on `blocked`, so it
never cancelled, and the leftover questionnaire poisoned the next case.

### The delivery-verification loop, measured on the prompt path

42 prompt deliveries: **28 confirmed on Enter #1, 2 on #3, 12 on #4** — 29 % needed the
full 4-Enter budget, i.e. the turn start lagged the first Enter by ~6–8 s (the §Headline
under-confirm, now quantified). Two corrections to the frozen loop:

1. **A stale `working` false-confirms delivery.** With the pane left busy by the
   previous case (C1b/C7 never reached idle), the loop confirmed at
   `enter #1 (JSONL marker: false)` and the prompt was **never submitted** → 2 ×
   `OPEN FAILED`. Status is only proof as a **transition from a non-busy pre-state**;
   the JSONL marker is the gold standard. `promptAgent` now samples the pre-status and
   requires `idle|done → working`, or the marker.
2. **Longer confirm window, never a blind re-send.** 12/42 landing at Enter #4 means
   4 Enters is at its bound; the loop now polls a further 20 s **without sending**
   anything and treats a late turn start as success. (It fired 0/42 — the window is a
   safety net, not a latency tax.) The reason it must not re-send is C1b, below.

**`toolResult` latency after the completing Enter: 16–77 ms (n=25, median 17).**
`DELIVERY_PROOF_MS` = 30 s is ~400× headroom; 3–5 s suffices, and the cost is paid only
on a miss — so the gate stays long and the *fast* answer is "not delivered yet".

### Partial-delivery hazard (the D6 anti-goal, reproduced from the toolResult)

- **C6 — blind extra Enter = next-tab corruption.** User intends Q1 only; the TUI
  auto-advances to Q2, the extra Enter answers **Q2 option 1**. toolResult:
  `Q1: … 2. Q1 opt 2 / Q2: … 1. Q2 opt 1` — an answer the owner never chose, with every
  call replying `ok`. Silent by every signal except the JSONL.
- **C7 — a mid-program drop re-targets everything after it.** Intended
  q1=opt1, q2=opt3 with Q1's Enter dropped; **landed q1=opt3, q2=opt1**
  (`Q1: user selected: 3. Q1 opt 3 Q2: user selected: 1. Q2 opt 1`). A lost Enter is not
  a lost keystroke, it is a shift: the Enter written as "Submit" is consumed answering
  the next tab, so the program is left one Enter short and the gate correctly times out.
- **C1b — a blind re-send of an answered program re-submits the PROMPT.** The Enter
  recalled the prompt from **composer history**, started a NEW turn, and opened a NEW
  questionnaire (TUI visible on screen, `status=working`); cleanup's Esc produced that
  questionnaire's own `User cancelled the questionnaire`. The §Headline's "a blind extra
  Enter into an answered questionnaire tab is the corruption D6 forbids" is real, and its
  mechanism is composer history, not a second submit of the same answers.
- **C5 — a key program into a non-questionnaire pane is inert**: `up`/`down` were
  absorbed by composer history recall, no questionnaire, no toolResult, status unchanged.

### What this changes for D6/D7 (surprises)

1. **`blocked` is dead for pi questionnaires** (0/20) → detection JSONL-primary (above).
2. **D6's `Tab`×totalTabs leg is unnecessary.** `up`×`L` normalises from any index with
   **no tab knowledge**, so `keys.ts` keeps `tabTo` for completeness and
   `questionnaire.ts` never calls it — one fewer class of shift corruption.
3. **Enter loss is composer-bound, not pane-wide.** C8: the whole program in **ONE**
   socket `pane.send_keys` call delivered 7/7 (3/3 + 4/4), arrows *and* Enter, gate
   17–18 ms — the §Headline/§4.7 "arrows land, Enter drops" behaviour did **not**
   reproduce inside the questionnaire TUI. So the socket single-call program is the
   fast path for key programs; the prompt path keeps CLI `enter` ×4 + verify. `ok` is
   still never proof: C6's corrupting Enter was one of these `ok` calls.
4. **D7 stands, with a sharpened premise**: herdr has no lock signal, *and* its status
   is not a transaction boundary (a stale `working` false-confirms). The per-pane queue
   must serialise on JSONL evidence, not on `agent_status`.

**Probe fixes found only by running it** (all in `pi-web-probe-keys.ts`, tsc-clean):
(a) `promptAgent` required a status *transition*, killing the stale-`working`
false-confirm; (b) `ensureIdle`'s cancel keyed on the TUI signature, not `blocked`;
(c) C1b's "opened a NEW questionnaire" check keyed on the TUI — on the first run it
reported `false` while the questionnaire was visibly on screen, i.e. the corruption was
**under-reported**; (d) C7's Enter budget (the shift consumes the Submit Enter, so the
toolResult is only readable if the case sends the one the drop stole).

## Not covered by Phase A (carried, deliberately)

- Detached-daemon lifecycle on Windows (steps 19–20): pid/lock file, detachment,
  60 s parent-count grace, crash restart.
- D8's env scrubbing at daemon startup (strip `HERDR_PANE_ID`/`HERDR_TAB_ID`/
  `HERDR_WORKSPACE_ID` + provider keys) — untested; a pane-spawned daemon inherits them.
- SSE/`Bun.serve` idle-timeout behaviour (plan amendment 1: `server.timeout(req, 0)`).
- `pane.run` / `pane.wait-output` are **CLI-only** (`pane.run` is not a socket
  variant — `unknown variant`), so the design's "atomically sends text and Enter"
  arm is a CLI arm.

---

## Task 0 — React workspace spike gate (2026-12-24, herdr 0.9.3 / protocol 22, Windows 11, bun 1.4.3)

Pre-Tasks-5–8 gate for the React workspace plan. Probes run from the repo root:
`herdr api schema --json` (protocol 22, 102 methods, 26 event types), `herdr --skill`
(214-line skill doc), `bun scripts/pi-web-probe-events.ts` (9 pushes, push model
re-confirmed), `bun scripts/pi-web-probe-pipe.ts` (PASS 3/3). Fixtures:
`fixtures/terminal-spike.json` · `fixtures/remote-files-spike.json` ·
`fixtures/completion-spike.json` · `fixtures/kanban-spike.json`. Disposable tab
`pi-web-t0term` (original run) and `pi-web-t0fix` (fix rounds — cleanup inside a real
try/finally; the fix-round probe verifies the close by the reply shape — `tab.close`
returns `{"result":{"type":"ok"}}` — and the temp cwd removal by existence check; both
observed true); no product code touched.

### Terminal facts (measured on a live shell pane)

- **`pane.read` reply wraps the result:** `{id, result:{type:"pane_read", read:{pane_id,
  workspace_id, tab_id, source, format, text, revision, truncated}}}` — text is at
  `result.read.text`. All four sources (`visible|recent|recent_unwrapped|detection`) return
  the same shape; `recent_unwrapped` strips the trailing newline. **`revision` did not move
  across output** (fix round measured it at 0 before output, after a no-output reread, after
  real output, after 30 executed lines, after input-only `send_text`, inside the push
  snapshot, in the snapshot pane record, and at `tab.create`) — revision-based delta polling
  is UNVERIFIED; diff the read text instead (fixture `revision` block).
- **CLI:** `herdr pane read <PANE_ID> [--source visible|recent|recent-unwrapped|detection]
  [--lines N] [--format text|ansi] [--ansi] [--raw]` — default source `recent`, plain text
  output (never JSON). Note the CLI spelling `recent-unwrapped` vs the socket's
  `recent_unwrapped`.
- **Output pushes:** `pane.output_matched` is the ONLY subscribable event carrying terminal
  output. It is match-driven and carries the matched line plus a full `recent_unwrapped`
  read snapshot (not a delta); no replay OBSERVED IN THIS WINDOW (full replay behaviour
  unverified). `pane_output_changed`
  exists in the schema's EventData but has **no subscription variant** — `events.subscribe`
  rejects it (`invalid_request: unknown variant`), so it can never be pushed.
- **Input events: none.** Across a whole input+output window the subscription received
  exactly one push; `pane.updated`/`pane.scroll_changed`/`pane.agent_status_changed` never
  fired for plain shell input or output. Consequence: the queue's `observeTerminalActivity`
  (human lease refresh) cannot be driven by a herdr input event — no event conflates input
  with output, because neither fires for input. Output/revision polling must NOT call
  `observeTerminalActivity`; only an explicit browser keystroke/injection path (Task 5's
  terminal input) may refresh the lease. Measured: `observeTerminalActivity`
  (scripts/pi-web/queue.ts:205) has NO production caller outside tests — the recursive grep
  matches are the definition (queue.ts:117,205), a doc comment (queue.ts:27), test callers
  (queue.test.ts:176,184,186,201), and spike-probe comments; comments and test callers are
  not production callers.
  Terminal input is owned by Task 5; the direct-TUI limitation (a daemon cannot see
  herdr-level keystrokes made outside the UI) is marked for owner approval. **Direct-TUI
  probe (fix round 2, `scripts/pi-web/spike-t0/direct-tui-input-spike.ts`):** a disposable
  pane subscribed to ALL THREE subscribable event kinds; direct input delivered as a human's
  keystrokes would arrive (staged text, no Enter) produced NO input-specific event — the only
  push was `pane.output_matched` firing on the ECHO of the staged line, and `pane.read`
  before/after proved the input landed (57→74 chars). Measured negative evidence: direct
  human input yields no usable event beyond its output echo and no lease signal (the schema's
  `SubscriptionEventKind` enum has no input variant; `observeTerminalActivity` has no
  production caller outside tests). OWNER DECISION (binding, fix round 3): the lease is
  refreshed ONLY by the explicit browser terminal input path (Task 5); the output echo of a
  staged line is NEVER human activity. LIMITATION (preserved): the probe's input was
  RPC-STAGED (pane.send_text/pane.send_keys over the socket), not a physical keyboard press
  — it proves what staged RPC input does at the wire, not physical-keyboard behaviour.
- **Shell Enter:** `pane.send_text` with a trailing `\n` does NOT execute (the newline is
  delivered literally; PowerShell shows a `>>` continuation). `pane.send_text` (stage) +
  `pane.send_keys ["enter"]` (submit) DOES execute. Same split as the pi composer headline.
- **`tab.create` reply:** root pane is at `result.root_pane.pane_id` (not `root_pane_id`);
  `focus:false` + `cwd` + `label` work as the plan assumes.

### Integration facts (measured from source + live captures)

- **Command metadata source:** `BUILTIN_SLASH_COMMANDS` in the installed pi's
  `@earendil-works/pi-coding-agent/dist/core/slash-commands.js` — 24 commands
  `{name, description, argumentHint?}`. The TUI autocomplete also adds prompt-template,
  extension-command (`invocationName`), and `skill:<name>` sources; none of those three are
  visible to the daemon over the socket (protocol 22 has no command/skill methods).
- **Skill insertion grammar:** `/skill:<name> [args]`; pi expands it at submit to
  `<skill name="…" location="…">\nReferences are relative to <baseDir>.\n\n<body>\n</skill>`
  (+ `\n\n<args>`). Unknown skill passes through unchanged. The UI inserts the plain text;
  it must not re-implement the expansion.
- **Skill visibility boundary:** the daemon sees only `discoverSkills(roots)` (a directory
  scan); pi's resolved/package set lives in-process (`resourceLoader.getSkills()`, surfaced
  to extensions as `systemPromptOptions.skills`). No wire contract exists for it — recorded
  as the boundary, not invented.
- **Kanban projection:** the kanban extension is the sole writer — atomic tmp+rename onto
  `<runtimeDir>/projection.json`, runtimeDir = `$XDG_RUNTIME_DIR/pi-kanban/<pid>-*` or
  `<tmpdir>/pi-kanban-<pid>-*`. Discovery: scan those roots, `parseProjection` each, select
  by `sessionId` or `cwd` (the projection carries the session's effective cwd); `ownerPid`+
  `generatedAt` disambiguate stale files. **Workspace→session mapping (fix round, measured
  live):** KanbanProjection carries NO workspace id — map workspaceId → snapshot pane's
  `agent_session.value` (sessionPath) → the JSONL first line `{"type":"session","id":…}` →
  that id IS the projection's `sessionId` (writer: `ctx.sessionManager.getSessionId()`,
  index.ts:394); cwd is the fallback. **Selection rule (fix round 2, measured, 8 negative
  cases pass):** sessionId match (else cwd; a target with NEITHER has no selection basis →
  empty) → drop dead `ownerPid` (`process.kill(pid,0)`) — if EVERY candidate is dead the
  result is EMPTY, a dead projection is never returned (round 1 fell back to the dead
  candidates, contradicting the rule; fixed and re-measured) → newest `generatedAt` → higher
  `seq` on tie; no match → empty, never another board. Live capture (fix round 2 retained
  output `.spike-t0/kanban-out2.json`): the same projection file re-observed at seq 2428,
  ownerPid 9180 alive, sessionId matching the snapshot session's JSONL header id.
- **RemoteOps immediate children (fix round, measured over a LIVE tunnel):** there is NO
  readdir/list op. `glob("*", cwd)` maps to the remote `find` op (`rg --files --glob`,
  find(1) fallback with `-type f`) — RECURSIVE and FILES ONLY: depth-1 filtering yields the
  immediate FILES but misses the immediate SUBDIRECTORIES, so it is NOT a complete listing.
  The directory-capable operation is `exec` with `find <dir> -maxdepth 1 -mindepth 1`
  (measured: lists the directory `a` and the file `top1`, omits the depth-2 path `${dir}/a/b`
  — round 1 checked `${dir}/b`, a path that never existed; the corrected assertion and the
  absence proof are in the retained output). Windows path
  policy: every path arg resolves against localCwd — remote absolutes are refused; express
  targets under the local cwd. `startAll` brought all three hosts to `ready`; `stopAll`
  returned them to `idle`.
- **session-env → `opsFor(host)`:** the `pi-session-env` JSONL custom entry is the authority
  (the `.session-env.json` sidecar is a cache — not the authority reader); last touch wins.
  Authoritative recovery: `recoverTagFromSessionFile` (session-env.ts:228, 64 KiB tail,
  last decodable entry; measured live, including last-touch over an earlier host tag).
  `SessionEnvTag {env, host?, at?, legacy?}` — the ENV-ONLY shape `{env:"local",at}` is
  valid (measured); a host tag keeps `host`; no-env is rejected; no tag → the CURRENT SOURCE
  fallback writes a legacy-local row, but that is NOT the approved rule — the owner-approved
  rule (binding, fix round 3) is unknown/refuse for undefined recovery with no local
  fallback; only an explicit `env:"local"` tag is local/legacy.
  `tag.host` → `opsFor(host)` (the single path-policy gate). **Measured END TO END (fix
  round 2):** a session file whose LAST `pi-session-env` entry carries a host tag is recovered
  with `recoverTagFromSessionFile`, and the RECOVERED `tag.host` — not the ready host name —
  is what `opsFor()` is called with; over the ready hornet.lan tunnel it returned the full
  14-op surface. The session cwd is the root (local `process.cwd()`, or `remoteCwdOf(host)`
  in remote mode). No second mapper needed. **Recovery boundaries (measured):** `undefined`
  is returned for three indistinguishable causes — genuinely absent tag, read failure, and a
  tag older than the 64 KiB tail — so the unknown-versus-legacy-local rule was an explicit
  OWNER decision, now BINDING (fix round 3): undefined → UNKNOWN, REFUSE, no local fallback;
  only an explicit `env:"local"` tag is local/legacy. The current source behaviour
  (undefined → the caller writes the legacy-local row) is the fallback being replaced.
  Refusals exercised live and SELF-CHECKING (fix round 3): a path outside the roots is
  refused by the path gate with the expected "is outside the roots this session can reach"
  error, and an exec cwd that maps into the root but does not exist remotely fails at spawn
  with 'failed to spawn bash: No such file or directory (os error 2)' — both asserted, and an
  unexpected success fails the probe. Remote-tree cleanup is likewise PROVEN: rm exit code 0
  plus a follow-up `test -e` absence check, both retained in the output.
- **File-read cap:** `MAX_SINGLE_FRAME_BYTES` = 786,336 bytes (confirmed from
  `remote-protocol.ts`: `floor(((1<<20)-128)*3/4)`), matching the plan's stated cap.

### Inconclusive / not measured

- `pane.output_matched` replay semantics beyond "no replay observed in this window" were not
  probed (only one match window observed); full replay behaviour is unverified.
- **`revision` behaviour is INCONCLUSIVE for output-delta use:** measured 0 at every
  observation point across real output (herdr 0.9.3, protocol 22, Windows plain shell pane).
  The monotonic-counter claim is not carried; polling must diff text or wait for a pane
  where revision moves.
- The human-lease refresh path is recorded as a consequence (no herdr input event exists),
  not as a working daemon integration — terminal input is owned by Task 5. The direct-TUI
  probe (fix round 2) measured the negative evidence: direct human input produces no usable
  event beyond its output echo and no lease signal. OWNER DECISION (binding, fix round 3):
  the lease is refreshed ONLY by the explicit browser terminal input path (Task 5); the
  output echo of a staged line is never human activity. The probe's input was RPC-STAGED, not
  a physical keyboard press — the physical-keyboard proof is not claimed.
- **Text-snapshot diffing is verified only for the tested cases** (fix round 2 pure probe,
  `scripts/pi-web/spike-t0/text-snapshot-diff-spike.ts`: prefix append, overlapping
  snapshots, truncation, non-prefix reset, idempotence, empty accumulator — 6/6 pass, plus a
  chained append→append→overlap-append→reset sequence whose expected outcomes AND resulting
  text are asserted in the probe and part of its pass/fail exit status). The exact rule, as
  implemented and documented: prefix append; strict-suffix truncation replacement;
  otherwise longest suffix/prefix overlap append; non-overlap reset. It is NOT a claim that
  general text diffing is verified; the daemon adapter must implement exactly this rule.

## Task 5 — verified terminal transport (implemented from the Task 0 gate)

- **Read:** socket `pane.read` with `source: "recent_unwrapped"` (underscore);
  the CLI arm maps it to `--source recent-unwrapped` (dash). Text is read
  only from `result.read.text`; a reply at `result.text`, with a
  non-string text, or with a non-`pane_read` result is refused as
  `malformed_pane_read`, never guessed.
- **Output streaming:** `pane.output_matched` is snapshot-only and
  match-driven, and `revision` stayed 0 at every observation point, so
  neither drives continuous output. `terminal-output.ts` polls
  `pane.read` every 500 ms per attached pane and diffs the text with
  the verified rule above (prefix append; strict-suffix truncation
  replacement before overlap; longest suffix/prefix overlap append;
  otherwise reset). `revision` is carried through when present but is
  never a delta key, and output/text snapshots never call
  `observeTerminalActivity`.
- **Input:** exactly one `pane.send_text {pane_id, text}` (no implicit
  Enter — a trailing `\n` is literal) or one `pane.send_keys
  {pane_id, keys}`, under the existing per-pane queue lease. Explicit
  browser input calls `queue.observeTerminalActivity` first, then takes
  the observed lease; a refused acquire returns `lease-held` with zero
  socket calls and the lease is released in `finally`. Non-Pi input
  never goes through the Pi D10 matrix. **Limitation:** direct-TUI
  (physical) input has no herdr event and cannot refresh the lease —
  only the explicit browser path does.
- **Create:** `tab.create {workspace_id?, cwd, label, focus: false}`;
  IDs come from `result.root_pane.pane_id` / `result.tab.*`. No
  `agent.start`, no daemon-owned shell. An existing `kind: "terminal"`
  pane in the same workspace/cwd/host is reused first.
