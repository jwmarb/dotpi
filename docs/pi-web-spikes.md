# pi-web — Phase A spike findings

Measured on this host, 2026-12-17 (herdr **0.9.3** / protocol 22, Windows 11,
`bun 1.4.3`, `node v24.9.0`, `pi 1.10.0`). Companion:
[`docs/pi-web-herdr-protocol.md`](pi-web-herdr-protocol.md) for every protocol shape.

**Safety discipline.** Every probe created exactly one tab labelled `pi-web-*` and
closed it in `finally`; nothing outside it was touched. `agent/trust.json` was
md5-compared before and after every `--approve` launch — **byte-identical** each time.
No push, no commit, no git-history change. Post-sweep: `w5:t1` (owner) and
`w5:t57` (this worker) are the only tabs; no `piweb*` agents remain.

Scripts (all in `scripts/`, shebang'd so check.sh parses them as CLI entrypoints,
none run by the gate): `pi-web-probe-pipe.ts` · `pi-web-probe-events.ts` ·
`pi-web-probe-runtime.ts` · `pi-web-probe-stop.ts`.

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
race is known, its remedy is bounded-retry-plus-verify, and the daemon inherits it.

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
## Step 4 — questionnaire keymap (D6) — **NOT RUN**

`pi-web-probe-keys.ts` was **not written and no live `blocked` questionnaire was
driven** — this spike is open, and D6's constants (step 17) must stay unfrozen until
it runs. What is settled from source (`agent/extensions/ask-user.ts`), to be verified
not assumed: `isMulti = questions.length > 1` (`:128`), `totalTabs = questions.length + 1`
(`:129`), state `currentTab`/`optionIndex`/`inputMode` (`:132-134`), `allAnswered()`
(`:178-180`), `advanceAfterAnswer()` (`:182-194`), `handleInput` (`:211-286`) —
**Tab/Right wraps** modulo `totalTabs`, **Up/Down clamp** (no wrap, so `Up`×`opts.length`
canonicalises to 0), Enter on an `isOther` option enters `inputMode`, Escape in input
mode returns to the list, **Escape elsewhere submits `cancelled: true`**.

The step-5b/§Headline finding raises the stakes here: if Enters are lost
stochastically, the canonicalisation program (`Tab`×totalTabs, `Up`×N, `Down`×M) can
land **partially** — which is precisely the "send to the next tab" corruption D6
names. The probe must therefore measure **partial-program delivery**, not just the
happy path, and prove each case from the resulting `toolResult`.

## Not covered by Phase A (carried, deliberately)

- Detached-daemon lifecycle on Windows (steps 19–20): pid/lock file, detachment,
  60 s parent-count grace, crash restart.
- D8's env scrubbing at daemon startup (strip `HERDR_PANE_ID`/`HERDR_TAB_ID`/
  `HERDR_WORKSPACE_ID` + provider keys) — untested; a pane-spawned daemon inherits them.
- SSE/`Bun.serve` idle-timeout behaviour (plan amendment 1: `server.timeout(req, 0)`).
- `pane.run` / `pane.wait-output` are **CLI-only** (`pane.run` is not a socket
  variant — `unknown variant`), so the design's "atomically sends text and Enter"
  arm is a CLI arm.
