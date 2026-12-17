# pi-web — a browser frontend for herdr-hosted pi sessions

**Date:** 2026-12-16
**Status:** In build — owner approved all decisions 2026-12-17 (D1–D5 with four refinements; D6–D11 technical); builder-checked (reviewer). Phase A spikes measured + committed (`72d480a`); step 4 (questionnaire keymap) in progress. Plan: `docs/superpowers/plans/2026-12-16-pi-web-plan.md`. **Measured findings override parts of the decisions below — read "Phase A measurement revisions" first.**

## Phase A measurement revisions (2026-12-17)

Phase A spikes measured this design's herdr/pi assumptions on the live host (herdr 0.9.3, bun 1.4.3, Windows). The authoritative record is **`docs/pi-web-herdr-protocol.md` §8** (9-row deviations table) + **`docs/pi-web-spikes.md`** (both committed). **Where a decision below contradicts these measurements, read this section as the override.** None are scope changes — all are empirical refinements inside the approved approach (this design's own "builder must measure" clauses anticipated them).

- **Delivery is a verify-and-retry loop (overrides D6, D7, D5).** `agent.prompt` only *stages* text; socket `pane.send_keys` Enter returns `{"type":"ok"}` but **silently drops it** (Enters are lost stochastically). Working recipe: `pane.send_text` → settle ~8 s → CLI `herdr agent send-keys <pane> enter` ×4 @ ~2 s → **verify** (status→working, or the session JSONL) → stop. **`ok` is never proof of delivery**; a retry stops the instant delivery is confirmed. This is D6's anti-goal in code form.
- **Stop pipeline revised (overrides D5).** `ctrl+d` on an empty editor: **GO 20/20**, but the exit takes **median 14.4 s** (12.5–15.4 s) to become visible → D5's "~10 s wait" is too short; **post-`ctrl+d` grace must be ≥20 s**, and force-close must not be offered before it elapses. One `ctrl+c ctrl+c` call: **NO-GO 10/20** (one effective tap per call — the pair does not register as a double-tap) → if used at all, **two calls with verification between**; this design's own fallback **`Esc` → idle → `pane.close`** is now **preferred**. Sequence: `Esc` → idle → `ctrl+d` → poll ≤20 s → prefer `pane.close` → force-close confirm-gated, never auto. (Exit detection measured ~1.1 s and ~14.4 s in two arms — unreconciled; step 18 must hard-code neither; ≥20 s is safe for both.)
- **Connection model revised (overrides D8, plan steps 3/11).** RPC is **one-shot per connection** (a second request → `EPIPE`); the subscription connection is **push-only** (requests on it get no reply). Same-connection multiplexing does not exist. The daemon = **one persistent subscription connection + one-shot request connections** (or the CLI). `herdr api <method> <json>` **does not exist** (`api` is `snapshot`+`schema` only) — the fallback arm is the **CLI verb surface** (`herdr agent/pane/tab …`).
- **Status subscriptions are pane-scoped (overrides D3/D5).** `pane.agent_status_changed` requires `pane_id`; there is no global firehose — the daemon holds one subscription per tracked pane. Push names are inconsistent (dotted `pane.agent_status_changed`; underscored `pane_agent_detected`/`pane_exited`/`pane_closed`) — route on both. Push events **work** (9 per lifecycle, zero polling), so D3's tree status is push-driven as designed.
- **Start flow revised (overrides D4, plan step 21).** Socket `agent.start` is async (returns `unknown`); the CLI blocks ~4 s; **there is no `cwd` param** — the launch path comes from `tab.create{cwd}`. Positive: `--approve` in an untrusted cwd left `agent/trust.json` byte-identical (md5-verified) and reached interactive-ready in ~4 s, so D4's trust handling is safe.
- **Runtime resolved (plan steps 5b/19/20).** bun 1.4.3 present; the daemon spawn argv is `[process.execPath, "<repo>\\scripts\\pi-web\\daemon.ts"]` (never `pi …` — `pi.exe` hangs as a JS runner). `node --experimental-strip-types` is the viable fallback. The blocking layout risk is cleared.
- **Cosmetic (D2).** Direct `.sock` connect → `ECONNREFUSED`, not `ENOTSOCK`; the core claim holds (`.sock` is a lock file; the named pipe is the endpoint).

- **Step 4 (keymap) complete — PASS 8/8; `blocked` is dead for pi questionnaires (0/20 detections).** A pending questionnaire = a `questionnaire` toolCall with no matching toolResult, so **detection is JSONL-primary** — D1's bell/webhook, D3's tree status, and D10's `blocked` row must all key on the JSONL signal, not herdr's `blocked` (all 20 open questionnaires read `working`). Frozen keymap (spikes doc §Step 4): tokens are lowercase (`up down left right tab shift+tab enter esc escape`); `up`×L (L = options+1 when allowOther) is a **stateless canonicaliser** (Up/Down clamp), so **D6's `Tab`×totalTabs leg is unnecessary** (`questionnaire.ts` never calls it); Enter loss is **composer-bound, not pane-wide** — a whole key program in ONE socket `pane.send_keys` call delivered 7/7, so the single-call socket program is the fast path for key programs (the prompt path keeps CLI `enter`×4 + verify). Delivery loop: a **stale `working` false-confirms** (status is proof only as a transition from a non-busy pre-state; the JSONL marker is the gold standard), and the loop polls a **longer window (~20 s, no re-send; late turn-start = success)**. **D7's queue must serialise on JSONL evidence, not `agent_status`.**

**Carried to Phase B (still unmeasured):** detached-daemon lifecycle (pid/lock, 60 s grace, crash restart); D8 env scrubbing; the SSE idle timeout (`server.timeout(req,0)`). Step 4 (keymap) is **done** — its constants are frozen in `docs/pi-web-spikes.md` §Step 4.

## Intent and why

The owner runs pi coding-agent sessions inside [herdr](https://herdr.dev), a terminal workspace manager for AI agents. They want to **view and fully drive those sessions from a browser** — a phone or another machine — without sitting at a terminal. The web app lists every open pi session, shows its live transcript, and lets the owner send messages, answer questionnaires, abort a run, switch models, and start or stop sessions. It appears on its own (asynchronously) when sessions exist and disappears when none remain.

Why now: pi sessions are terminal-bound (herdr panes). Remote access means monitoring and steering agents from anywhere on the local network, checking on long-running work, and answering questionnaires without a terminal.

The owner's framing, confirmed in conversation: *"Manipulating pi sessions also manipulates herdr too"* — pi sessions **are** herdr agents, so driving them through herdr's control API is the same thing. That observation is the hinge the whole design turns on.

## Goals

- A mobile-friendly web UI listing all open pi sessions as a **hierarchy tree**: parent sessions are top-level nodes (status `idle`/`working`/`blocked`/`done`, cwd/project, last activity), subagents **nested under their parent** (collapsible, count chip when collapsed), not a flat churn list.
- Live transcript per session — structured messages, tool calls, thinking — rendered cleanly from the session's JSONL file, streamed as it grows. **Active branch only** (leaf→root walk), with compaction boundaries shown.
- Full control of a session: send prompts/messages, answer pi's `questionnaire` prompts (with delivery **proven**), abort the current run, switch model/thinking level (idle only).
- Start new pi sessions (via a narrow `tab create` + `agent start` carve-out) and stop existing ones (graceful drain pipeline) from the browser.
- In-app attention state: a **bell icon** in the header carrying a pending count badge and a dropdown of sessions waiting for input (**pull-only**, no push in v1), plus **one opt-in outbound webhook** fired on transition into the blocked/pending-questionnaire state (owner-chosen target, off by default).
- Reachable over the **Pangolin** mesh VPN (default; plaintext HTTP acceptable inside the WireGuard tunnel) or LAN (opt-in, TLS required). Token-guarded, with one-time QR enrollment bootstrap.
- The daemon starts asynchronously when the first parent session appears, never blocks pi/herdr startup, and exits after a grace period when the last parent session closes.
- The web app is a **second frontend** to the same sessions, not a copy: an action taken in the browser shows up in the herdr pane and vice versa. Multiple concurrent browser clients (phone + laptop) are supported.

## Non-goals

- Full herdr workspace management: pane resize/zoom, tab/workspace switching (beyond the narrow start/stop carve-out), layout manipulation. **Carve-out:** the daemon may call `tab create` and `pane.close` *only* as part of session start/stop (and cleanup of a pane it created in a failed start). Everything else stays excluded.
- PWA web-push notifications in v1 (requires HTTPS the phone trusts — a second project). Documented as v2.
- Public-internet exposure or multi-user auth/roles.
- Native mobile apps — responsive web only.
- Controlling pi sessions that are **not** running as herdr agents.
- Replacing the TUI. The terminal frontend stays first-class; this complements it.

## Anti-goals (what would make this a failure even if it "works")

- Blocking or delaying pi/herdr startup — the daemon must be fully detached.
- Exposing session control or transcripts on the network without a token. The token is **root-equivalent** (it drives pi's bash tool = arbitrary command execution); transcripts carry credentials (a real questionnaire asked for an SSH password as free text; another recorded a plaintext `sk-…` key).
- A fragile questionnaire bridge that drops or misroutes the owner's input — answers must land correctly, every time. Delivery is proven (D6); on non-confirmation, fail loud rather than blind-retry.
- Racing or corrupting session JSONL files: the web app **reads** them; pi and herdr own writes. Stop drains before closing (D5); a truncated tail is warned about, never silently repaired.
- Guessing at herdr's protocol — use its published schema/skill and verify against the live server.

## Constraints

- **herdr is the control plane.** All listing, status, and control go through herdr's socket API (protocol 22) or CLI. Measured: herdr 0.9.3. The `.sock` path (`C:\Users\diept\AppData\Roaming\herdr\herdr.sock`) is a **lock file** (`pid:timestamp`); the real endpoint is a **named pipe** `\\.\pipe\<that path>`, delivered via the `HERDR_SOCKET_PATH` env var herdr injects into processes it launches. A daemon spawned from a pi session inherits it — plus pane-scoped identity and provider keys (see D8).
- **herdr has no `agent stop`.** Only `pane.close`, `pane.release_agent`, `pane.clear_agent_authority` (the latter two are herdr bookkeeping, not agent shutdown). Stop must be a keystroke-driven exit or a pane close (D5).
- **Session JSONL files are the structured transcript source.** `agent read`/`pane read` return raw terminal text; the session file (path in the snapshot's `agent_session.value`) gives clean structured entries. Files are **trees** (every entry carries `parentId`) with `compaction`, `context_edit`, `model_change`, `thinking_level_change`, `custom`, `custom_message` entry types — the renderer must walk the active branch (D9).
- **pi keybindings (measured):** `app.interrupt = Esc`, `app.clear = Ctrl+C`, `app.exit = Ctrl+D`; double Ctrl+C within 500 ms triggers `shutdown()`; Ctrl+D exits only on an empty editor. Session entries are written per completed message via `appendFileSync`; the loader skips malformed lines — so a kill can only truncate the last line (bounded, not catastrophic).
- **Questionnaire TUI (`ask-user.ts`):** arrows/Enter/Tab/Esc only — **no number-key selection** (the `1. 2. 3.` labels are cosmetic). Selection is relative to TUI state (`currentTab`, `optionIndex`, `inputMode`) the daemon cannot read directly; it must be canonicalised from the JSONL tool-call arguments. Escape submits `cancelled: true`. Multi-question requires all answered before Submit.
- **Subagent transcripts live under `agent/subagent-runs/<id>/`, not `agent/sessions/<project>/.** Classification is machine-checkable: the snapshot's `agent_session.value` path separates the two, and herdr child names are `<agent>-<runId>`. `meta.json` carries `ownerPane` (the parent's `pane_id`) in 351/351 records — the live grouping key.
- **The mesh is not currently up.** `netbird status` → Disconnected, 0 peers; Mullvad CLI also installed and disconnected. Host Ethernet IPv4 is 10.13.32.4 (a private LAN segment). The owner must establish and confirm a mesh before D2's default works.
- **Windows host is the target.** The daemon must work on Windows (named pipe, detached spawn, firewall). Linux compatibility is desirable but not a v1 requirement.
- **pi's RPC mode exists but is not the control path.** RPC mode hosts headless sessions with `extension_ui_response`; our scope is driving existing TUI sessions through herdr.

## Approaches considered

Three shapes were put to the owner; they chose the third.

**A. Web-hosted sessions (pi RPC mode).** The daemon spawns and owns pi sessions in RPC mode; the web app is their only frontend. Control is fully native, questionnaires included (`extension_ui_response`). *Trade-off:* terminal-launched sessions stay invisible and uncontrollable, and the web app becomes a session host rather than a window onto existing work. Rejected — the owner wants to drive the sessions they already start in herdr.

**B. A + read-only mirror of terminal sessions.** The same daemon plus a tiny state-publishing extension in every pi session, so the web app can list and live-view TUI sessions — read-only, since driving them isn't supported. *Trade-off:* more moving parts (an extension in every session), and still no control of terminal sessions. Rejected — doesn't satisfy "full remote control."

**C. Full control of terminal sessions through herdr. (Chosen.)** The web app, via a daemon, drives existing herdr-hosted pi sessions through herdr's socket API/CLI: list, read, prompt, send-keys, wait, start, stop. No bridge extension inside sessions — herdr is already the control plane, and pi sessions are its agents. *Why it won:* herdr ships exactly this API (snapshot, events/subscriptions, `agent list/read/prompt/send-keys/wait`, `pane` control), it gives real control of existing sessions including start/stop, and it matches the owner's own mental model. The main fragility risk is questionnaire handling via send-keys; it is mitigated by proving delivery from session files (D6) and testing the keymap hard.

## Decisions

### Owner-level decisions (CONFIRMED by owner 2026-12-17; refinements folded in)

**D1 — Notifications: a bell icon (pull-only, in-app); opt-in webhook off by default; web-push is v2.**
v1 ships a **bell icon** in the app header: a pending-count badge plus a dropdown listing every session waiting for input (parents; a child's questionnaire rolls up under its parent, so no alert storm). This is **pull-only** — "you see it the moment you look," not "it tells you." Plus **one opt-in outbound webhook** (`POST` from the daemon to an owner-chosen URL — iOS Shortcuts / an ntfy topic / a personal webhook) fired on transitions into the blocked/pending-questionnaire state; payload is metadata only ("session '.pi' awaiting input", never transcript text); **off by default** (the owner gave no target, so it stays off until configured). Detection is nearly free: herdr classifies a question UI as `agent_status: "blocked"` and pushes `pane.agent_status_changed`; the JSONL gives precise confirmation (a `toolCall` named `questionnaire` with no matching `toolResult`). Full PWA web-push is a second project (HTTPS the phone trusts; over a mesh that needs a domain + DNS-01 certs) — v2.
*Owner confirmed:* notifications are a **bell icon** (badge + dropdown of waiting sessions). The webhook stays opt-in/off by default (no target given). Parent-level alerting, children roll up.

**D2 — Trust boundary: mesh-only default; LAN opt-in with TLS; QR enrollment bootstrap.**
Default: bind the daemon to the **Pangolin mesh** interface only (or loopback + the mesh IP); plaintext HTTP is acceptable inside the Pangolin (WireGuard) tunnel; a token is still required on every request. LAN is an explicit opt-in (`trust = "lan-tls"`) that refuses to start without TLS and documents the Windows firewall rule (`New-NetFirewallRule` scoped to the port + private profile) as an elevated step. The token is root-equivalent (full transcripts + `send-keys`/`prompt` → drives pi's bash = arbitrary command execution) and transcripts carry credentials — treat it as an admin password. Bootstrap: a host-side `pi-web enroll` command prints a one-time QR (`http://<mesh-ip>:<port>/#enroll=<one-time-code>`, single-use, short TTL); the phone scans it, exchanges the code for a long-lived token stored client-side (localStorage / HttpOnly cookie); `history.replaceState` strips the code from the URL. The long-lived token is never typed and never sits in a URL.
*Owner confirmed:* the mesh is **Pangolin** and the **phone is enrolled**; plaintext HTTP over the mesh is accepted; LAN is not needed in v1. This machine's Pangolin IP/interface is a config value resolved at build time. (The advisor's earlier "disconnected" finding was Netbird/Mullvad — installed here but not the owner's mesh.)

**D3 — Session list is a hierarchy tree; parents at top level, children nested; lifetime counts parents.**
The session list is a **hierarchy tree**. Top level = parent sessions only (`agent_session.value` under `agent/sessions/`), each a tree node. Subagent agents (path under `agent/subagent-runs/`, or `name` matching `-sub-[0-9a-f]{4}$`) are **nested under their parent node** — expandable/collapsible with a count chip when collapsed — plus a persisted "show subagents" toggle. Orphans (a child whose parent is not live) sit in one collapsible "orphans" node, never top level. Grouping key: `meta.json`'s `ownerPane` (351/351) matched against the snapshot's `pane_id`. Lifetime: the daemon counts **parent** agents only and exits after a 60 s grace at zero parents; subagent panes neither start, keep alive, nor terminate the daemon. The spawn trigger is also gated to parent/orchestrator sessions (children carry `PI_SUBAGENT_LINEAGE` — the hook must not spawn from them), which removes churn flapping entirely. The grace period is insurance for herdr's ~3 s detection lag.
*Owner confirmed:* the list is a **hierarchy tree** (parents with children nested). Lifetime counts parents only (advisor default).

**D4 — Start flow: narrow pane carve-out (`tab create` + `pane.close` only); any path, trusted.**
Carve-out: the daemon may call `tab create` and `pane.close` **only** as part of start and stop (and cleanup of a pane it created in a failed start). Everything else — `pane.split`, resize, zoom, move, swap, ratios, tab/workspace switching — stays excluded. Start flow: `tab create --workspace <caller's workspace> --cwd <dir> --label <project> --no-focus` → read `.result.root_pane.pane_id` → `agent start <unique-name> --kind pi --pane <root_pane> -- --approve` → optional first prompt. Names: `[a-z][a-z0-9_-]{0,31}`, unique among live agents; generate `pi-<4hex>`; on `agent_name_taken` retry a fresh name **on the same pane** (the pane is not consumed by a name rejection). Never predict ids — take them from responses. **Launch cwd: any path the owner gives** — a free-text field plus "recent" suggestions from cwds observed live in the snapshot (authoritative paths, no slug decoding); **no allowlist** (owner: "any path, trust the user"). **Trust: always `--approve`** — the owner is trusted, so a started session never hangs behind the TUI trust prompt; this adds no new exposure because the token is already root-equivalent (it can drive pi's bash). Failure: if `agent start` never reaches interactive-ready (30 s default), surface the error + pane id; close the pane automatically only if no agent was ever detected on it.
*Owner confirmed:* **any path, trusted** — no allowlist, always `--approve`. `tab create` targets the current workspace (advisor default).

**D5 — Stop semantics: graceful drain pipeline, never-silent loss, confirm-gated force close.**
herdr has no `agent stop`. Stop is a drain pipeline: `Esc` (interrupt any running turn / cancel a questionnaire) → wait for herdr state `idle`/`done` → `ctrl+d` (`app.exit`; runs `session_shutdown` cleanup) → wait up to ~10 s for the agent to disappear / the pane to report `done` → fallback `herdr agent send-keys <pane> ctrl+c ctrl+c` (one call, so the 500 ms double-tap window is plausible; only fires if the editor is empty) → wait again → only if still alive, offer **"Force close pane"** behind an explicit confirmation. Losing an in-flight turn if draining fails: acceptable but **never silently** — when the session is `working`, Stop opens a confirm sheet stating the current turn will be aborted and closed; when `idle`/`done`, Stop is a single tap. **Abort** (Esc only) stays a separate, lighter control from **Stop session**. After exit, wait for herdr's own state (`done`/`agent_not_found`, ~3 s detection lag) rather than a fixed sleep, then close the pane (a `done` pane persists with scrollback until closed). Confirm last-entry completeness before declaring "stopped": parse the last non-empty JSONL line; if it does not parse, report a truncated-tail warning — the daemon must **not** repair or rewrite the file.
*Owner confirms:* a forced close discarding an in-flight turn is acceptable (recommended: yes, with confirmation); confirm-first on Stop-while-working (recommended) vs one-tap always; force-close never auto-fires after a timeout (recommended: never).
*Builder must measure:* whether herdr's `send-keys` pacing delivers `ctrl+c ctrl+c` close enough for pi's 500 ms double-tap; whether `ctrl+d` reaches pi cleanly through a bracketed-paste-capable pane. Fallback if ctrl+c×2 is unreliable: `Esc` → wait idle → `pane.close` (safe — the turn is already recorded as aborted).

### Technical decisions (mine, grounded in the reviewer's verified findings)

**D6 — Questionnaire delivery contract: canonicalise, send, prove; fail loud on non-confirmation.**
A pending questionnaire = an assistant message carrying `toolCall{name:"questionnaire", arguments:{questions:[…]}}` with no matching `toolResult`. The web app renders the options from that structured data (not a terminal scrape). On a tap: the daemon canonicalises the TUI position from the tool-call arguments (question count, option count, current tab/index are recoverable from the JSONL), sends the key sequence (`Tab`×totalTabs, `Up`×opts.length to normalise, `Down`×N to target), then **proves delivery** by waiting for the matching `toolResult` to appear. On non-confirmation: fail loud and disable the modal — no blind retry (a retry can double-submit into the *next* tab, or Escape-cancel a live question). Cancel: an explicit UI button mapped to `Esc` (which submits `cancelled: true`), behind its own confirm. Free-text "other" answers go through `pane.send_text` (literal text input). Multi-question must satisfy `allAnswered()` before Submit.
*Why:* the reviewer verified delivery is provable via the `toolResult`; this satisfies the anti-goal "answers must land correctly, every time" without a fragile blind retry.

**D7 — Input arbitration: per-pane injection queue + lease.**
Keystroke injection is not transactional and herdr exposes no lock/lease/busy signal (102 socket methods, none for arbitration), so terminal typing and a browser tap contending on the same pane is a real race. Decision: the daemon serialises all pane mutations through a per-pane injection queue with a lease (one injector at a time), a queue-depth bound, and a stale-command TTL. The UI shows a visible "in use at the terminal" state when a lease is held / recent terminal activity is detected. Not last-write-wins.
*Why:* prevents corrupted lines from interleaved human+machine input; the cost is a small queue + state, worth it for the anti-goal.

**D8 — Windows endpoint discovery + env scrubbing.**
Endpoint: use `HERDR_SOCKET_PATH` when present (a pi-spawned daemon), constructing the named pipe `\\.\pipe\<HERDR_SOCKET_PATH>`; otherwise parse the lock file (`<roaming>\herdr\herdr.sock`, format `pid:timestamp`) to derive the pipe name, or fall back to the CLI (`herdr api snapshot`). Prefer socket-first with push events (`events.subscribe`; `pane.agent_status_changed` exists) over CLI polling. **Env scrubbing:** a daemon spawned from a pi session inherits pane-scoped identity (`HERDR_PANE_ID`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`) and the session's provider keys/cwd. The daemon must strip those (and any session-specific secrets) from its own environment at startup, so it does not run as a pane-scoped child and does not leak keys; a daemon restarted by a scheduler or after a crash has no env and must use the lock-file/CLI path.
*Why:* the reviewer proved the lock file is not a socket (`ENOTSOCK`) and the pipe name is the env-var path; scrubbing stops the daemon inheriting session identity/secrets.

**D9 — Transcript rendering: active-branch tree walk with compaction boundaries.**
Session files are trees (every entry carries `parentId`) with `compaction`, `context_edit`, `model_change`, `thinking_level_change`, `custom`, `custom_message` entry types. The renderer walks **leaf→root for the active branch only** (never an abandoned branch), shows a compaction boundary (so the owner does not see pre-compaction text they thought was summarised away), and caps the initial payload (tail + lazy scroll-up). The parser is a tree walk + branch selection, not a flat `for` loop. Compaction can rewrite the file — the tailer must detect a whole-file rewrite (inode/size regression) and re-walk, not just append.
*Why:* the reviewer measured 8 `compaction` entries in one 32 MB file; linear rendering would show abandoned branches + pre-compaction text = reads as corruption on a phone.

**D10 — Control × state matrix.**
Which controls are legal in which `agent_status` (`idle|working|blocked|done|unknown` — herdr's enum, no "waiting"):
- `idle`/`done`: all controls (prompt, model/thinking switch, start, stop).
- `working`: abort (Esc) + steer/follow-up queue only; model switch disabled (composer busy mid-run); Stop opens the confirm sheet (D5).
- `blocked` (questionnaire pending): answer or cancel only (D6); no prompt/abort/model-switch (the questionnaire modal owns input).
- Model/thinking switching is verifiable from the transcript (`model_change`/`thinking_level_change` entry types appear) and allowed only when idle.
- The abort key mapping is an empirical builder task (Esc = `app.interrupt`; it must not fire while a questionnaire modal owns Esc as cancel).
*Why:* the reviewer flagged abort/model-switch as the same fragility class as questionnaires; a matrix + empirical keymap prevents wrong-key mistakes (e.g. Ctrl+C exiting pi and taking the session with it).

**D11 — Daemon placement + lifecycle: gated launcher, single instance, parent-count lifetime.**
The daemon is **not** an auto-loaded top-level extension (that would run its spawn logic in every session including 350+ subagents → lock-file fights). Instead: a dedicated launcher gated to orchestrator/interactive TUI sessions only (children carrying `PI_SUBAGENT_LINEAGE` do not spawn), or a manual/scheduled start. Single instance via a pid/lock file (a second spawn is a no-op). Lifetime: counts **parent** agents (D3); exits after a 60 s grace at zero parents. Survives a daemon crash: restart on the next parent session start (the launcher re-checks the lock). A long-lived daemon running from a checkout that `auto-update` mutates in place: the daemon re-reads code on restart; UI/daemon version skew is tolerated in v1 (documented), or the daemon self-restarts on a version change.
*Why:* the reviewer flagged auto-load = 350 lock-file fights + half-updated-checkout risk; gating + lock + parent-count lifetime resolves it.

## Left to the builder

- **herdr socket protocol.** `herdr api schema --json` + `herdr --skill` for request/event/subscription shapes; prefer `events.subscribe` / `pane.agent_status_changed` (push) over polling. `herdr api snapshot` is the starting point.
- **Questionnaire keymap.** Empirically test pi's `questionnaire` TUI (arrows/Enter/Tab/Esc, no number keys) against `agent/extensions/ask-user.ts`; encode the tap→keystroke mapping (D6). Test varied cases: multi-question, free-text "other", cancel, and **prove delivery via the `toolResult`**.
- **Stop-pipeline measurement (D5).** Verify herdr `send-keys` pacing for `ctrl+c ctrl+c` within pi's 500 ms double-tap window; verify `ctrl+d` reaches pi cleanly through a bracketed-paste-capable pane. If unreliable, fall back to Esc→idle→`pane.close`.
- **Detached spawn + lifecycle on Windows** (and Linux if cheap): pid/lock files, process detachment, the 60 s idle-exit grace (parent-count, D3/D11), crash recovery (restart on next parent session start), env scrubbing (D8).
- **Efficient JSONL tailing.** Change detection (fs.watch vs mtime polling) that appends incrementally; handle compaction whole-file rewrites (D9) and session switches; tolerate a truncated last line (bounded corruption, the loader skips malformed lines).
- **Streaming transport.** WebSocket vs SSE+POST — SSE with POST commands may be simpler and sufficient; decide in the plan.
- **Branch-selection parser (D9).** Leaf→root active-branch walk + compaction-boundary rendering + payload cap.
- **Control × state matrix enforcement (D10).** Gate controls by `agent_status`; disable illegal ones in the UI.
- **Start flow (D4).** `tab create` → `agent start` → name-collision retry → trust flag (`--approve`/`--no-approve`) → interactive-ready detection (30 s) → failure cleanup.
- **QR enrollment (D2).** Host-side `pi-web enroll` producing a one-time QR; single-use code with TTL; token exchange; client-side storage; URL stripping.
- **Webhook (D1).** Opt-in outbound `POST` on blocked/pending transitions; metadata-only payload; off by default; authenticated pending-attention endpoint.
- **Error handling.** herdr socket down, session file missing, agent exits mid-stream, token mismatch, mesh disconnected — degrade gracefully and surface state in the UI rather than hanging.
- **Security hardening.** Token generation/storage, binding to the mesh interface (not `0.0.0.0`), LAN TLS refusal without a cert, CORS if needed, no secret logging.

## References for the builder

- `herdr api schema --json` — the full API schema (protocol 22, 102 methods).
- `herdr --skill` — herdr's own guidance for controlling panes/agents; also https://herdr.dev/agent-guide.md and https://herdr.dev/llms.txt.
- `agent/extensions/subagent-herdr/herdr.ts` — the repo's existing herdr CLI wrapper: measured behaviors, timeouts, pane primitives. Its `AGENTS.md` records herdr conventions (agent prompt/read, liveness rules, pane ops, the ~3 s detection lag).
- `agent/extensions/ask-user.ts` — pi's questionnaire extension: `handleInput` (arrows/Enter/Tab/Esc, no number keys), TUI state (`currentTab`/`optionIndex`/`inputMode`), Escape=cancel, `allAnswered()` gating.
- pi keybindings (measured by the advisor): `app.interrupt=Esc`, `app.clear=Ctrl+C`, `app.exit=Ctrl+D`; double ctrl+c within 500 ms → `shutdown()`; ctrl+d exits only on an empty editor (`keybindings.js:13-15`, `interactive-mode.js:3461-3479`, `:2876-2885`).
- `node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/` — RPC mode + `RpcClient` (for understanding the `extension_ui_response` pattern; TUI control goes through send-keys).
- `agent/sessions/<project>/` — parent session JSONL (append-only entries; `.session-env.json` beside them).
- `agent/subagent-runs/<id>/meta.json` — `ownerPane` (parent pane_id, 351/351), `paneId`, `parentRunId` (nested children).
- Live measurements (reviewer + advisor): herdr 0.9.3; named pipe `\\.\pipe\<HERDR_SOCKET_PATH>`; lock-file format `pid:timestamp`; 351 run dirs (265 MB) vs 68 session files (123 MB); mesh disconnected (Netbird/Mullvad); host LAN IP 10.13.32.4.

## Owner decisions (confirmed 2026-12-17)

The owner confirmed all five owner-level decisions, with four refinements now folded into D1–D4 above:

1. **Notifications (D1):** a **bell icon** (pending badge + dropdown of waiting sessions); the opt-in webhook stays off by default (no target given); web-push is v2.
2. **Mesh (D2):** the mesh is **Pangolin** and the **phone is enrolled**; plaintext HTTP over the mesh is accepted; LAN is not needed in v1. (The advisor's earlier "disconnected" finding was Netbird/Mullvad; Pangolin's connectivity and this machine's IP/interface are verified at build.)
3. **Subagents (D3):** the session list is a **hierarchy tree** (parents with children nested); lifetime counts parents only.
4. **Start (D4):** **any path, trusted** — no allowlist, always `--approve`.
5. **Stop (D5):** advisor defaults confirmed — graceful drain, confirm-gated stop-while-working, force-close never auto-fires.

The technical decisions (D6–D11) are grounded in the reviewer's verified findings; the owner approved them ("defaults are fine").