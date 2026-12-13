# pi-remote — routed `bash`/`write`/`grep`/`find` with a `host` parameter

The extension half of pi-remote (plan Task 9). `index.ts` is the wiring: it re-registers the
built-in `bash`, `write`, `grep` and `find` with an optional `host` literal-union parameter,
routing every call through the per-host tunnels in `lib/remote-tunnel.ts` — the single policy
gate, so there is no silent local fallback, ever. The Rust agent lives in `rust/`; its built
binary lands in `bin/pi-remote-agent` (the artifact's gitignore is Task 5's).

- **Inert without configuration.** No `remoteAgent.hosts` (global `agent/settings.json` or a
  project `.pi/settings.json`) means zero registrations and zero handlers. A MALFORMED key is
  reported once at `session_start`, not swallowed — `readRemoteConfig` promises a problem is
  reported.
- **Ownership sentinel + self-check.** Every routed description carries `pi-remote:v1`. The
  self-check re-runs at `session_start` AND every `before_agent_start` (pi-fff re-manages
  tools at `session_start`, `/reload` re-registers); an incumbent winning a routed name
  refuses the whole mode — loudly, naming each incumbent's source path — and a passing re-check
  lifts the refusal. The edit trio (`read`/`edit`/`undo_last_edit`) IS checked:
  the vendored copy carries the sentinel, so an incumbent winning one of them
  refuses the mode (the e2e pins the winner map).
- **Search mandate.** In remote mode the fff search family (`ffgrep`/`fffind`/…) is deactivated
  via `pi.setActiveTools` — on `pi`, never on an event's `ctx` (the probe measured it);
  `grep`/`find` are ours and stay active.
- **The cross-session states file.** Every process with `remoteAgent` publishes its whole registry
  (`lib/remote-tunnel.ts`'s `notify` funnel → `publishStates`, before `stateListener`) to
  `$XDG_RUNTIME_DIR/pi-remote/tunnels/<pid>.json` on every state change — the agent-dir
  `cache/pi-remote/tunnels/` fallback, never a world-writable shared `/tmp`. Display-only: the
  kanban board reads it for its Hosts section, a write failure is swallowed, and `TUNNEL_STATE_EVENT`
  is emitted — same process only (`pi.events` is a per-process EventEmitter), so it repaints this
  process's board immediately; another process's board learns on its 5 s poll.
- **`!` commands** (`user_bash`) ride the primary tunnel; a user command carries no `host`
  (noted, not fixed in v1). A refusal or a down tunnel throws loudly.
- **Status + log.** The footer status line (key `pi-remote`) renders `statusLineText`; tunnel
  state transitions append to `agent/logs/pi-remote.log` through the lib's `appendLog`.

## Subagent policy (rev 5)

Children are separate pi processes loading the same extensions and settings:
they inherit remote mode and hold their own tunnels; the machine-scoped
ControlMaster (`/tmp/pi-remote-<uid>-<fnv1a8(remote)>.sock` — hashed on the ssh target, W5; `ControlPersist=1800`)
means no per-child handshake. A child spawned elsewhere than the orchestrator's
cwd hits the loud out-of-root error by policy. `remoteAgent` is configured
**per project** (`.pi/settings.json`) — a global key would drag every session,
including local-only ones, into remote mode. Agents needing local execution
(Docker `verifier`, `git-hooks`, `changed-files`) belong in local-mode
sessions; remote projects verify tunnel-native (the project's own test/build
commands run on the remote host via bash/`on_halt`).

Measured rulings baked into the code: pi's bash `timeout` parameter is in SECONDS (pi's own
schema and the built-in local ops agree — `resolveTimeoutMs` multiplies by 1000), so the wire's
`timeoutSec` is `Math.ceil(timeout)` and the throw is `timeout:${timeout}` with that same value;
delegation runs through `createBashToolDefinition(...).execute` — the five-argument form that
keeps `ctx` — rather than the wrapped tool's four-argument `execute`; `relativizeFindResultPath`
and `GREP_MAX_LINE_LENGTH` are mirrored locally because the package's exports map blocks the
deep imports that would reach them.

Reviewer-finding fixes (2026-12-13, cluster k23): C1 — a file payload over the single-frame cap (786336 raw bytes, `MAX_SINGLE_FRAME_BYTES`) rides `data` frames: `read_file` streams them before its `size`-only result, a chunked `write_file` declares the raw `size` and the payload follows as data frames; an over-cap line whose id is recoverable is answered `bad_request`, never dropped. W10 — every blocking fs/search op runs on `spawn_blocking`. W11 — `opFrame` defaults a 120 s op timeout; `grep`/`find` carry an `AbortSignal` that sends the wire's `cancel` frame. W4 — no `ssh -N` master: the serve channel's `ControlMaster=auto` creates the shared master. W5 — `controlPathFor` hashes the ssh target, not the host name. Suggestions: `Cargo.lock` counts as a source for build-if-stale; `write_file`'s temp opens `create_new`.

## Rust agent (`rust/`) — build, test, search hook

- **Tests:** `cd agent/extensions/pi-remote/rust && cargo test` (codec split/oversize + bad-line id extraction, exec
  exit/signal/timeout/cancel/cap, fs atomic + mime + chunked read frames + WriteAccumulator + create_new temp,
  dispatch spawn_blocking routing, grep/find both engines).
- **Static build — the path this host took (plan Task 5):** `rustup target add
  x86_64-unknown-linux-musl` through `~/.cargo/bin/rustup`. rustup was installed with
  `--no-modify-path`, so `~/.cargo/bin` is **not** on PATH and the system `/usr/bin/cargo`
  (Arch's) does not see rustup's targets — prefix builds with
  `PATH="$HOME/.cargo/bin:$PATH"`. Then
  `cargo build --release --target x86_64-unknown-linux-musl`; `ldd bin/pi-remote-agent` →
  "statically linked", `file` → "static-pie linked". The musl-tools +
  `.cargo/config.toml` linker fallback was not needed.
- **`PI_REMOTE_SEARCH=rg|grep|find`** pins the search engine — the agent's only way to choose
  a binary (never a silent download). Unset: prefer `rg`, fall back to GNU `grep -rn` /
  `find(1)`; a pinned or preferred binary that is missing yields `no_search_binary` (the
  message carries the remote's `PATH`).