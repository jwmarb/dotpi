# pi-web — herdr socket protocol (measured, not guessed)

The protocol record the design's anti-goal "no guessing at herdr's protocol" demands.
Everything here was **captured live on this host** — no shape below is inferred from
`--help` or from the schema alone.

| | |
|---|---|
| herdr | **0.9.3**, `protocol: 22`, `schema_version: 1` |
| Host | Windows 11 (`win32`), `bun 1.4.3`, `node v24.12.0` |
| Measured | 2026-12-17, Phase A spikes |
| Reproduce | `bun scripts/pi-web-probe-pipe.ts` (endpoint, 3 arms) · `bun scripts/pi-web-probe-events.ts` (push + lifecycle) |
| Raw captures | `C:\Users\diept\pi-web-scratch\captures.json`, `schema.json` (`herdr api schema --json`), `skill.md` (`herdr --skill`) |

## 1. Endpoint (D2 / D8)

The real control endpoint is a **Windows named pipe**, not the `.sock` path.

- **Primary:** `\\.\pipe\` + `process.env.HERDR_SOCKET_PATH`. herdr injects
  `HERDR_SOCKET_PATH` into every process it launches, so a daemon spawned from a pi
  session inherits it. Value observed: `herdr-ctl-<…>` (a bare name, no prefix).
- **Amendment (Phase G, 2026-12-17):** re-measured on this host, `HERDR_SOCKET_PATH`
  carries the **full lock-file path** (`C:\Users\diept\AppData\Roaming\herdr\herdr.sock`),
  not the bare name recorded above — `toPipeName` prefixes `\\.\pipe\` idempotently
  (it checks for the prefix first), so both spellings resolve to the same pipe.
- **Fallback:** `%APPDATA%\herdr\herdr.sock` is a **lock file** whose contents are
  `pid:timestamp` — a liveness marker, **not** a pipe name and not connectable.
- **Measured surprise (design D2 said `ENOTSOCK`):** `net.connect()` on the `.sock`
  path fails with **`ECONNREFUSED`**, not `ENOTSOCK`. The design's conclusion is
  unaffected — the `.sock` file is not a connectable socket — but the probe asserts
  on "connect refused/error", not on a specific `ENOTSOCK` code.

`probe-pipe.ts` prints three labelled outcomes; all three pass: (a) env-derived pipe
→ snapshot with `pane_id`s, (b) lock-file read + derived pipe → snapshot, (c) direct
`.sock` connect → refused.

## 2. Framing

NDJSON over the pipe, one JSON object per line, both directions.

```
→  {"id":"cap-1","method":"session.snapshot","params":{}}\n
←  {"id":"cap-1","result":{"type":"session_snapshot","snapshot":{…}}}\n
←  {"id":"cap-1","error":{"code":"pane_not_found","message":"…"}}\n
```

- Replies correlate by `id` (any client-chosen string; the CLI uses `cli:tab:create`).
- `result.type` carries the discriminator (`session_snapshot`, `tab_created`, `ok`, …).
- Errors are `{code,message}` — machine-readable codes (`agent_not_found`,
  `pane_not_found`, `tab_not_found`, `invalid_request`, `invalid_key`,
  `agent_not_ready`, `agent_prompt_stalled`, `agent_blocked`).
- A push frame has **no `id`**: `{"event":"<name>","data":{…}}`.

## 3. Connection model — **the biggest deviation from the design**

Measured three independent ways (`probe-events.ts` header records it):

1. **Regular RPC is one-shot per connection.** The server replies, then closes. A
   second request on the same connection gets **`EPIPE`**.
2. **`events.subscribe` is the exception** — its reply arrives, the connection
   **stays open**, and events are pushed forever after.
3. **The subscription connection is push-only.** A regular request sent on it gets
   **no reply at all** (measured: timeout).

**Consequence:** same-connection multiplexing (design D8, plan step 11, and plan step
3's "interleave a snapshot on the subscribed connection") is **not supported**. The
daemon needs:

- one **persistent subscription connection** (pushes in), and
- **one-shot connections** (or the CLI) for every request.

The honest form of "interleave" is a snapshot on a *separate* connection while the
subscription is live — `probe-events.ts` does exactly that and prints the proof.

A client must also expect the server to close idle connections and re-subscribe.

## 4. The 9 methods — live request + reply

All captured verbatim (truncated only for width). ⚠ = a parameter that differs from
what the design/plan assumed.

### 4.1 `session.snapshot` — params `{}`

```
→ {"id":"cap-1","method":"session.snapshot","params":{}}
← {"id":"cap-1","result":{"type":"session_snapshot","snapshot":{"version":"0.9.3","protocol":22,
   "focused_workspace_id":"w5","focused_tab_id":"w5:t57","focused_pane_id":"w5:p65",
   "workspaces":[{"workspace_id":"w5","number":1,"label":".pi","focu…
```

The whole tree in one read: workspaces → tabs → panes, with `agent_status` and
`agent_session` on panes. This is the daemon's cold-start state and its resync source.

### 4.2 `agent.list` — params `{}`

```
→ {"id":"cap-1","method":"agent.list","params":{}}
← {"id":"cap-1","result":{"type":"agent_list","agents":[{"terminal_id":"term_662cae058ad5b1",
   "agent":"pi","terminal_title":"π - .pi","agent_status":"idle","screen_detection_skipped":true,
   "agent_session":{"s…
```

Also `tab.list {workspace_id}` → `{type:"tab_list",tabs:[{tab_id,workspace_id,number,
label,focused,pane_count,agent_status}]}` and `pane.list {}` →
`{type:"pane_list",panes:[{pane_id,terminal_id,workspace_id,tab_id,focused,cwd,agent,…}]}`
— `pane.list` is the cheapest source of `cwd`, which D3's tree needs for the
project/label chip.

### 4.3 `tab.create` — params `{workspace_id?, label?, focus?, cwd?, env?}`

```
→ {"id":"cap-1","method":"tab.create","params":{"workspace_id":"w5","label":"pi-web-cap","focus":false}}
← {"id":"cap-1","result":{"type":"tab_created","tab":{"tab_id":"w5:t67","workspace_id":"w5","number":199,
   "label":"pi-web-cap","focused":false,"pane_count":1,"agent_status":"unknown"},
   "root_pane":{"pane_id":"w5:p7M","terminal_id":"term_662d6cf…
}}
```

Read the ids from `result.tab.tab_id` and `result.root_pane.pane_id` (not
`tab_id`/`root_pane_ids` at top level). ⚠ **`focus:false`, not `no_focus:true`.**
This is where **`cwd`** is set — see 4.4.

### 4.4 `agent.start` — params `{name, kind, pane_id, args?, timeout_ms?}`

```
→ {"id":"r1","method":"agent.start","params":{"name":"piwebfin01","kind":"pi","pane_id":"w5:p7A","args":["--approve"],"timeout_ms":60000}}
← {"id":"r1","result":{"type":"agent_started","agent":{"terminal_id":"term_662d69e68236c23","name":"piwebfin01",
   "agent_status":"unknown","workspace_id":"w5","tab_id":"w5:t5R","pane_id":"w5:p6S","focused":false,"launch_pendin…
}}
```

Three measured traps for D4 (start at any path, always `--approve`):

- ⚠ **No `cwd` parameter.** The property list is exactly `args, kind, name, pane_id,
  timeout_ms`. The session's directory comes from **`tab.create {cwd}`** — so
  "start a session at path P" = `tab.create{cwd:P}` then `agent.start` into its root
  pane. The web app must never reuse a pane whose cwd it does not control.
- ⚠ **Socket `agent.start` is asynchronous.** It returns in ~150 ms with
  `agent_status:"unknown"` and `interactive_ready` unset. The **CLI**
  `herdr agent start` *blocks* until the TUI is interactive-ready (~4 s measured) —
  skill.md: "A successful `agent start` returns only after Herdr detects the expected
  agent … and considers it ready for interactive input." A socket-first daemon must
  poll `agent.get` until status ≠ `unknown` before prompting (`probe-events.ts` does).
- The launch is a PowerShell wrapper (`argv:["pi","--approve"]`), and on win32 `pi`
  is an `.exe`: herdr emits
  `if((Get-Command pi …).CommandType -eq 'ExternalScript'){& pi '--approve'}else{Start-Process -FilePath pi -ArgumentList '--approve' -NoNewWindow -Wait}`.

### 4.5 `agent.get` — params `{target}`

`target` accepts the **pane id** (recommended — stable) or the agent name. Reply
`result.agent` keys:

```
agent, agent_session, agent_status, cwd, focused, interactive_ready, name, pane_id,
revision, screen_detection_skipped, state_change_seq, tab_id, terminal_id,
terminal_title, terminal_title_stripped, workspace_id
```

- **`agent_session.value` is pi's session JSONL path** — e.g.
  `C:\Users\diept\.pi\agent\sessions\--C--Users-diept-.pi--\2026-12-17T16-21-31-638Z_01a284cf-….jsonl`.
  **Major for D9:** the daemon gets the transcript path from herdr and needs no
  sessions-directory scan and no "newest file" heuristic. ⚠ It can name a file that
  does not exist yet (pi creates it lazily), so treat a missing file as "no
  transcript yet", never as an error.
- `agent_status` values observed: `unknown`, `idle`, `working`, `done`.
- `name` targets go stale: after an agent exits, prompting by name returns
  `agent_not_ready: "agent X is not an active named agent"`. Pane ids do not.

### 4.6 `pane.send_text` — params `{pane_id, text}`

```
→ {"id":"cap-1","method":"pane.send_text","params":{"pane_id":"w5:p7M","text":"capture probe"}}
← {"id":"cap-1","result":{"type":"ok"}}
```

Literal text, no Enter. An embedded `\n` does **not** submit (measured: text staged,
turn never started).

### 4.7 `pane.send_keys` — params `{pane_id, keys[]}`

```
→ {"id":"cap-1","method":"pane.send_keys","params":{"pane_id":"w5:p7M","keys":["esc"]}}
← {"id":"cap-1","result":{"type":"ok"}}
```

⚠ **The Enter trap — the single most dangerous fact in this document.**
`keys:["enter"]`, `["Enter"]`, `["Return"]` all return `{"type":"ok"}` and are
**silently dropped**. Proof: after sending `enter`×3 then `M`, pi's composer showed
only `M` — characters land, Enter does not. `["C-m"]` and `["Key_Enter"]` are rejected
outright (`invalid_key`), so an "unsupported key" error is *not* a reliable signal
that a key will be dropped. **`ok` on this method does not mean the keystroke
arrived.** The CLI `herdr agent send-keys <pane> enter` **does** land.

### 4.8 `pane.close` — params `{pane_id}`

```
→ {"id":"cap-1","method":"pane.close","params":{"pane_id":"w5:p7M"}}
← {"id":"cap-1","result":{"type":"ok"}}
```

Tearing down a tab closes its panes (`pane_closed` fires per pane). `tab.close` is
CLI-only over the socket surface we probed.

### 4.9 `events.subscribe` — params `{subscriptions:[{type, …}]}`

```
→ {"id":"cap-sub","method":"events.subscribe","params":{"subscriptions":[{"type":"pane.agent_status_changed","pane_id":"w5:p7M"},{"type":"pane.closed"}]}}
← {"id":"cap-sub","result":{"type":"subscription_started"}}
```

**Subscription variants are not uniformly scoped** (from `schema.json`, confirmed
live — omitting a required field is an `invalid_request` **and closes the
connection**):

| scope | types | required |
|---|---|---|
| **pane-scoped** | `pane.agent_status_changed`, `pane.scroll_changed`, `pane.output_matched` | `type`, **`pane_id`**, … |
| **global** | `pane.created`, `pane.closed`, `pane.exited`, `pane.agent_detected`, `tab.*`, `workspace.*` | `type` |

**Design consequence (D3/D5):** there is no global status firehose. For a session
tree the daemon must hold **one `pane.agent_status_changed` subscription per tracked
pane**, re-subscribed on reconnect, plus the global lifecycle types for discovery.

⚠ `pane.get` requires **`pane_id`** (not `target`); `pane.read` requires
**`source`** — the SOCKET enum is `visible` | `recent` | `recent_unwrapped` | `detection`
(underscores; live schema `ReadSource`, protocol 22). The CLI spelling differs:
`herdr pane read <pane> --source recent-unwrapped` (dashes). CLI
`herdr pane read <pane> --format text` returns **plain text, not JSON**.
(Correction recorded in the Task 0 fix round: the socket line previously spelled the
source `recent-unwrapped`, matching the CLI; the live schema measures `recent_unwrapped`.)

## 5. Push events — confirmed working (D3/D5)

Push envelope: `{"event":"<name>","data":{…}}`, no `id`.

⚠ **Naming is inconsistent**: the *subscription* type is dotted
(`pane.agent_status_changed`) while several *pushes* arrive underscored
(`pane_agent_detected`, `pane_exited`, `pane_closed`) — and
`pane.agent_status_changed` arrives dotted. **Match both forms**, never a literal
one, and the status lives at `data.agent.agent_status`.

A full measured lifecycle (`probe-events.ts`, 9 pushes, zero polling in the loop):

```
@t+720ms    pane_agent_detected
@t+4138ms   pane.agent_status_changed  status=idle        ← TUI ready
@t+17706ms  pane.agent_status_changed  status=working     ← the turn ran
@t+22230ms  pane.agent_status_changed  status=done
@t+23637ms  pane_closed  (sibling pane)
@t+24240ms  pane.agent_status_changed  status=idle
@t+24240ms  pane_agent_detected
@t+24542ms  pane.agent_status_changed  status=unknown     ← agent leaving
@t+24743ms  pane_closed  (our pane)
```

**`agent_status_changed` pushes `idle`/`working`/`done` for a real pi turn — the
hierarchy tree's live status (D3) can be push-driven as designed.**

**Measured detection lag (D3's "~3 s", D5's "wait for herdr's own state") — unresolved discrepancy:**
`ctrl+d` → `agent_not_found` was measured at **≈1.1 s** once (`probe-events.ts`, single
trial, repo cwd) and at **12.5–15.4 s, median 14.4 s, 20/20** in
`pi-web-probe-stop.ts` arm (b) (temp cwd, socket polling). Both are honest measurements
of the same transition, so **do not hard-code either constant**; re-run
`bun scripts/pi-web-probe-stop.ts --arm=b` before step 18 pins a grace period.
Either way D5's "wait up to ~10 s" is too short, and a fixed sleep is pure latency.
The exit sequence is `idle` → `agent_detected` → `unknown` → connection-closed, so
treat `unknown` as "agent is leaving". There is **no `agent_not_found` event** — absence
is proven by a request's `agent_not_found` **error code**, not by a push.
`events.wait {match_event, timeout_ms}` exists as a pull fallback (schema-confirmed)
but was not needed: push works.

## 6. The CLI fallback — **D8's assumption is wrong**

⚠ **`herdr api <method> <json>` does not exist.** `herdr api` accepts **only**:

```
herdr api snapshot
herdr api schema [--json | --output PATH]
```

Design D8 and plan step 11 assume it as the CLI arm of the endpoint ladder; it is
not a generic RPC form. **The real CLI fallback is the verb surface** —
`herdr agent start|get|prompt|send-keys|list`, `herdr pane get|read|send-keys|
send-text|close|list|run|wait-output`, `herdr tab create|close|list`, each printing
the same `{id,result}` / `{id,error}` JSON as the socket. This is the seam the repo's
own `agent/extensions/subagent-herdr` already uses in production.

## 7. Prompting pi — verified recipe (blocks the app's core feature)

`agent.prompt {target, text, wait}` exists (`wait` is a **struct**
`AgentPromptWaitOptions`, not a boolean — `true` is rejected) and returns
`{type:"agent_prompted"}`. **That is not delivery.** Measured on this host:

- `agent.prompt` stages the text in pi's composer; its own "encoded Enter … as one
  ordered submission" (skill.md) **is lost**.
- The socket `pane.send_keys` Enter arm is **silently dropped** (§4.7).
- A **single** CLI `agent send-keys <pane> enter` after staging is **also frequently
  lost** — herdr's own stall gate reports
  `agent_prompt_stalled` / "produced no observed working or blocked state within 5000 ms".
- A trailing `\n` in `pane.send_text` does **not** submit.

**The recipe that reproduced delivery** (verified by pi's session JSONL appearing on
disk with the prompt and the reply):

1. `pane.send_text {pane_id, text}` — stage (no Enter).
2. Let the TUI settle (~8 s measured; a launch-time race, the same one
   `subagent-herdr` codes around with `PROMPT_RECOVERY_ATTEMPTS`).
3. `herdr agent send-keys <pane> enter`, **repeated** (4× spaced ~2 s).
4. **Verify** the turn started — `agent_status → working`, the
   `agent_prompt_stalled` code, or the session JSONL. Then stop sending Enters.

```
USER:      [{"type":"text","text":"Say exactly: LOSSY-ENTERS. No tools."}]
ASSISTANT: thinking | TEXT:LOSSY-ENTERS [stop]     ← reply arrived; agent_status → done
```

Enters are lost **stochastically**, so "send Enter, verify, retry bounded" is a
requirement, not an optimization. **Never** treat `{"type":"ok"}` as proof of
delivery — that is the exact anti-goal D6 exists to prevent (a blind retry
double-submits into the next tab).

## 8. Deviations from the design, in one place

| # | Design/plan said | Measured | Affects |
|---|---|---|---|
| 1 | `.sock` connect → `ENOTSOCK` | `ECONNREFUSED` (core claim holds) | D2, probe-pipe |
| 2 | `herdr api <method> <json>` is the CLI fallback arm | **does not exist**; `api` is `snapshot`+`schema` only; the CLI verb surface is the fallback | **D8, step 11** |
| 3 | a subscription multiplexes with requests on one connection | RPC is **one-shot**; the subscription connection is **push-only** | **D8, steps 3 & 11** |
| 4 | one `events.subscribe` gives status changes | pane-scoped: **one subscription per pane** (`pane_id` required) | D3, D5 |
| 5 | `agent.prompt` submits a prompt (§ "sends text followed by encoded Enter") | Enter is **lost**; needs settle + repeated CLI Enters + verification | **D6, D7 (the app's core path)** |
| 6 | socket `send_keys` `ok` = keystroke delivered | `ok` on Enter is a **silent drop** | D5, D6, D7 |
| 7 | socket `agent.start` is ready when it returns | async (`unknown`); CLI blocks ~4 s; **no `cwd` param** (use `tab.create{cwd}`) | D4, step 21 |
| 8 | ~3 s exit detection lag; `ctrl+c ctrl+c` in **one** call fits pi's 500 ms double-tap | lag measured **1.1 s and 14.4 s** in two arms (unresolved; D5's ~10 s grace is too short). **One** `ctrl+c ctrl+c` call exits pi in **10/20** trials — NO-GO | **D3 grace, D5 stop** |
| 9 | push event names as subscribed | pushes arrive **underscored** for `agent_detected`/`exited`/`closed`, dotted for `agent_status_changed` | event routing |

Positive confirmations: protocol 22; NDJSON framing; push events **work**;
`agent_status_changed` carries `idle`/`working`/`done`; `agent.get` exposes the
**session JSONL path**; `pane.list` exposes `cwd`; `--approve` in an untrusted cwd
left `trust.json` **byte-identical** (md5 verified) and reached
interactive-ready in ~4 s (D4 safe).

## 9. Not measured (open for Phase B)

- Questionnaire keymap on a live `blocked` pane (step 4) — D6's canonicalisation
  (`Tab`×totalTabs, `Up`×`opts.length`) and the duplicate-send hazard are **unverified**.
- Stop-pipeline pacing — **measured**: arm (b) `ctrl+d` **GO 20/20**, arm (a) one
  `ctrl+c ctrl+c` **NO-GO 10/20** (strictly alternating failures = one effective tap
  per call). Numbers, signature, and the two D5 amendments: `docs/pi-web-spikes.md` §5.
- Detached-spawn + 60 s idle-exit lifecycle on Windows (step 5b) — `process.execPath`
  facts are captured (bun → `bun.exe`, node → `node.exe`; win32 cannot exec a
  argv); the detached daemon lifecycle is not built. **Runtime choice is settled: bun
  1.4.3, argv `[process.execPath, "<repo>\\scripts\\pi-web\\daemon.ts"]`; `pi.exe` as a
  JS runner hangs (`ETIMEDOUT`), so it must never be the spawn program.**
- `pane.run` / `pane.wait-output` are **CLI-only** (`pane.run` is not a socket
  variant: `unknown variant`). The design's "atomically sends text and Enter" arm is
  therefore a CLI arm, not a socket arm.
