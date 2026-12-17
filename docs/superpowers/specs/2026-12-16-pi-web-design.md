# pi-web — a browser frontend for herdr-hosted pi sessions

**Date:** 2026-12-16
**Status:** Draft — pending builder check and owner approval

## Intent and why

The owner runs pi coding-agent sessions inside [herdr](https://herdr.dev), a
terminal workspace manager for AI agents. They want to **view and fully drive
those sessions from a browser** — a phone or another machine — without sitting
at a terminal. The web app lists every open pi session, shows its live
transcript, and lets the owner send messages, answer questionnaires, abort a
run, switch models, and start or stop sessions. It should appear on its own
(asynchronously) when sessions exist and disappear when none remain.

Why now: pi sessions are terminal-bound (herdr panes). Remote access means
monitoring and steering agents from anywhere on the local network, checking on
long-running work, and answering questionnaires without a terminal.

The owner's framing, confirmed in conversation: *"Manipulating pi sessions also
manipulates herdr too"* — pi sessions **are** herdr agents, so driving them
through herdr's control API is the same thing. That observation is the hinge
the whole design turns on.

## Goals

- A mobile-friendly web UI listing all open pi sessions: status
  (working/idle/waiting), cwd/project, last activity.
- Live transcript per session — structured messages, tool calls, thinking —
  rendered cleanly from the session's JSONL file, streamed as it grows.
- Full control of a session: send prompts/messages, answer pi's `questionnaire`
  prompts, abort the current run, switch model/thinking level.
- Start new pi sessions and close/stop existing ones from the browser.
- Reachable over LAN or a mesh VPN (Tailscale/ZeroTier-style); no public
  internet exposure required.
- The daemon starts asynchronously when the first session appears and never
  blocks pi/herdr startup; it exits when the last session closes.
- The web app is a **second frontend** to the same sessions, not a copy: an
  action taken in the browser shows up in the herdr pane and vice versa,
  because both act on one session. Multiple concurrent browser clients
  (phone + laptop) are supported.

## Non-goals

- Full herdr workspace management: pane resize/zoom, tab/workspace switching,
  layout manipulation. (Scope confirmed with the owner: pi sessions +
  start/stop only.)
- Public-internet exposure or multi-user auth/roles.
- Native mobile apps — responsive web only.
- Controlling pi sessions that are **not** running as herdr agents.
- Replacing the TUI. The terminal frontend stays first-class; this complements it.

## Anti-goals (what would make this a failure even if it "works")

- Blocking or delaying pi/herdr startup — the daemon must be fully detached.
- Exposing session control or transcripts on the network without a token.
- A fragile questionnaire bridge that drops or misroutes the owner's input —
  answers must land in the session correctly, every time.
- Racing or corrupting session JSONL files: the web app **reads** them; pi and
  herdr own writes.
- Guessing at herdr's protocol — use its published schema and skill, verify
  against the live server.

## Constraints

- **herdr is the control plane.** All listing, status, and control go through
  herdr's socket API (protocol 22) or its CLI. Measured: herdr 0.9.3, socket
  at `C:\Users\diept\AppData\Roaming\herdr\herdr.sock` on this Windows host
  (path differs per platform). `herdr api snapshot` already returns every
  agent with `agent_status`, `cwd`, its session-file path, pane/tab/workspace
  ids, and layout.
- **Session JSONL files are the structured transcript source.** herdr's
  `agent read`/`pane read` return raw terminal text (ANSI, TUI rendering);
  the session file — whose path herdr exposes — gives clean structured
  messages and tool calls. The daemon tails these for live updates.
- **Questionnaires are answered by keystroke simulation.** pi's `questionnaire`
  tool renders in the TUI; there is no RPC hook for an attached TUI session.
  The web app renders the options (from structured session data), and the
  daemon translates a tap into a `herdr agent send-keys` sequence. The exact
  keymap is a builder-discovery task (see "Left to the builder").
- **LAN/mesh only.** No public exposure. A shared-secret token still guards
  the UI and API — a neighbor on the LAN must not read transcripts or drive agents.
- **One herdr instance per daemon.** v1 assumes a single herdr server per
  machine; mesh VPN provides reach, not federation. Multi-machine is future work.
- **Windows host is the target.** The current environment is Windows; the
  daemon must work there (herdr socket, detached spawn, path handling). Linux
  compatibility is desirable but not a v1 requirement.
- **pi's RPC mode exists but is not the control path.** RPC mode hosts
  headless sessions with first-class `extension_ui_response`; our scope is
  driving existing TUI sessions through herdr. (RPC could inform a future
  web-native session feature — out of scope.)

## Approaches considered

Three shapes were put to the owner; they chose the third.

**A. Web-hosted sessions (pi RPC mode).** The daemon spawns and owns pi
sessions in RPC mode; the web app is their only frontend. Control is fully
native, questionnaires included (`extension_ui_response`). *Trade-off:*
terminal-launched sessions stay invisible and uncontrollable, and the web app
becomes a session host rather than a window onto existing work. Rejected —
the owner wants to drive the sessions they already start in herdr.

**B. A + read-only mirror of terminal sessions.** The same daemon plus a tiny
state-publishing extension in every pi session, so the web app can list and
live-view TUI sessions — read-only, since driving them isn't supported.
*Trade-off:* more moving parts (an extension in every session), and still no
control of terminal sessions. Rejected — doesn't satisfy "full remote control."

**C. Full control of terminal sessions through herdr. (Chosen.)** The web app,
via a daemon, drives existing herdr-hosted pi sessions through herdr's socket
API/CLI: list, read, prompt, send-keys, wait, start, stop. No bridge extension
inside sessions — herdr is already the control plane, and pi sessions are its
agents. *Why it won:* herdr ships exactly this API (snapshot, events/
subscriptions, `agent list/read/prompt/send-keys/wait`, `pane` control), it
gives real control of existing sessions including start/stop, and it matches
the owner's own mental model. The main fragility risk is questionnaire
handling via send-keys; it is mitigated by reading structured questionnaire
data from session files and testing the keymap hard.

## Decided design (my calls — the owner delegated the "how")

- **Daemon.** A small Bun/TypeScript daemon (`pi-web`) runs on the herdr
  machine. It talks to herdr's socket API (CLI as fallback), tails session
  JSONL files, and serves a static web UI plus a WebSocket (or SSE+POST)
  API for live updates and control commands. Code lives in a new
  `agent/extensions/pi-web/` (or `scripts/pi-web/` — the plan proposes),
  following repo conventions: TypeScript, `lib/` modules, tests beside them.
- **Auth.** A shared token (env var or a gitignored config file) guards every
  UI/API access. Sufficient for the LAN/mesh trust boundary; no user accounts
  or roles in v1. The daemon binds to a non-public interface where possible.
- **Lifecycle.** The daemon is spawned detached and asynchronously — e.g. a
  few lines in a pi `session_start` hook that checks a pid/lock file and
  spawns `pi-web` fire-and-forget, or a tiny watcher. The daemon subscribes
  to (or polls) herdr's agent count: it serves while at least one agent
  exists and exits after a short grace period (≈30 s) at zero. It never
  blocks pi/herdr startup, and a second spawn is a no-op (lock/pid file).
- **Transcript streaming.** Session JSONL is parsed into structured entries
  (user, assistant, tool call, tool result, thinking). The web app renders a
  conversation view; new entries stream to clients. herdr's snapshot feeds
  the session list and status, not the transcript body.
- **Questionnaire flow.** The daemon detects a pending questionnaire (from
  the session file's tool-call entry, or herdr agent state). The web app
  renders its options as tappable UI. A tap maps to a keystroke sequence sent
  via `herdr agent send-keys`, which pi's TUI receives as if typed. The
  keymap is discovered empirically (builder task) and encoded in the daemon.
- **Start/stop.** "Start a session" → `herdr agent start --kind pi` (with the
  right workspace/tab targeting); "stop" → a graceful exit via herdr (pane
  close, or keystrokes driving pi's own exit). Exact commands are confirmed
  against `herdr --skill` and the live schema during the build.
- **Web UI.** Mobile-first responsive single-page app: session list (status,
  cwd, activity), a session detail view (transcript + composer), questionnaire
  modals, and controls (abort, model/thinking, start/stop). Framework is the
  builder's choice — vanilla JS or a light framework, no heavy dependency.
- **Concurrency.** The daemon supports multiple simultaneous browser clients;
  all see the same session state (one source of truth: herdr + session files).

## Left to the builder

- **herdr socket protocol.** Run `herdr api schema --json` and `herdr --skill`
  to learn request/event/subscription shapes; prefer subscriptions over
  polling where available. `herdr api snapshot` is the starting point.
- **Questionnaire keymap.** Empirically test pi's `questionnaire` TUI (arrow
  keys, number keys, Enter, Esc) against `agent/extensions/ask-user.ts`, and
  encode the tap→keystroke mapping in the daemon. Test that answers land
  correctly in varied cases (multiple questions, free-text "other" option,
  cancellation).
- **Detached spawn + lifecycle on Windows** (and Linux if cheap): pid/lock
  files, process detachment, the idle-exit grace period, and surviving a
  daemon crash (restart on next session start).
- **Efficient JSONL tailing.** Change detection (fs.watch vs mtime polling)
  that appends incrementally without re-reading whole files; handle compaction
  (the file can be rewritten) and session switches.
- **Streaming transport.** WebSocket vs SSE+POST — SSE with POST commands may
  be simpler and sufficient; decide in the plan.
- **herdr agent states.** Enumerate real statuses (working, idle,
  waiting-for-input, …) and how to distinguish "questionnaire pending" from
  plain idle; verify against a live session.
- **Error handling.** herdr socket down, session file missing, agent exits
  mid-stream, token mismatch — degrade gracefully and surface state in the UI
  rather than hanging.
- **Security hardening.** Token generation/storage, binding to a specific
  interface (not `0.0.0.0`), CORS policy if needed, and not logging secrets.

## References for the builder

- `herdr api schema --json` — the full API schema (protocol 22).
- `herdr --skill` — herdr's own guidance for controlling panes/agents; also
  https://herdr.dev/agent-guide.md and https://herdr.dev/llms.txt.
- `agent/extensions/subagent-herdr/herdr.ts` — the repo's existing herdr CLI
  wrapper: measured behaviors, timeouts, pane primitives. Its `AGENTS.md`
  records herdr conventions this repo already relies on (agent prompt/read,
  liveness rules, pane ops).
- `agent/extensions/ask-user.ts` — pi's questionnaire extension; reading its
  TUI rendering is the shortcut to the keymap.
- `node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/` — RPC mode
  and `RpcClient`; useful for understanding the `extension_ui_response`
  pattern even though TUI control goes through send-keys.
- `agent/sessions/<project>/` — session JSONL layout (one file per session,
  append-only entries; `.session-env.json` beside them).

## Open questions for the owner

(None at design time — scope, control depth, access model, and lifecycle were
all confirmed in conversation. Anything the builder check surfaces that only
the owner can settle will be brought back in one round.)