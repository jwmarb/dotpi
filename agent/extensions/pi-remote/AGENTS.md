# pi-remote — routed `bash`/`write`/`grep`/`find` with a `host` parameter

The extension half of pi-remote (plan Task 9). `index.ts` is the wiring: it re-registers the
built-in `bash`, `write`, `grep` and `find` with an optional `host` literal-union parameter,
routing every call BY THE CURRENT ENVIRONMENT (`lib/remote-env.ts`): a remote environment
through the per-host tunnels in `lib/remote-tunnel.ts` — the single policy gate, so there is
no silent local fallback, ever — and a local environment through pi's built-in LOCAL ops (the
local branch never touches the tunnel gate). The Rust agent lives in `rust/`; its built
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
- **Search mandate.** In a REMOTE environment the fff search family (`ffgrep`/`fffind`/…) is
  deactivated via `pi.setActiveTools` — on `pi`, never on an event's `ctx` (the probe measured
  it); `grep`/`find` are ours and stay active. In a LOCAL environment the saved family is
  RESTORED (`restoreLocalSearchTools`, the saved set captured once at `session_start`) — but
  only what pi-remote ITSELF pruned (W6b): the every-turn re-assertion never resurrects a tool
  the user or a sibling removed mid-session.
- **MEASURED RULING (W6a): the saved-set capture cannot precede a sibling's `session_start` tool
management.** pi resolves extensions in package-manager order — `settings.packages` first, then
  settings-local entries, then the auto-discovered project/user extension dirs (where `pi-remote`
  lives), then builtins — and fires `session_start` handlers in that order, so `pi-fff` (a settings
  package) resolves before `pi-remote` (an auto-discovered extension) — a sibling's pruning at
  `session_start` therefore always lands before pi-remote's capture, so the saved set is the
  post-sibling set by construction. No pi-remote-observable moment precedes it (the active set
  is only final once every extension has registered), and a full fix needs pi to expose the
  pre-`session_start` set or a handler priority — out of scope. The bounded consequence: the
  local restore can only fail to bring back names a sibling removed BEFORE the first capture;
  those names are the sibling's to manage, and pi-remote's own prune/restore cycle (the mandate)
  is unaffected.
- **The cross-session states file.** Every process with `remoteAgent` publishes its whole registry
  (`lib/remote-tunnel.ts`'s `notify` funnel → `publishStates`, before `stateListener`) to
  `$XDG_RUNTIME_DIR/pi-remote/tunnels/<pid>.json` on every state change — the agent-dir
  `cache/pi-remote/tunnels/` fallback, never a world-writable shared `/tmp`. Display-only: the
  kanban board reads it for its Hosts section, a write failure is swallowed, and `TUNNEL_STATE_EVENT`
  is emitted — same process only (`pi.events` is a per-process EventEmitter), so it repaints this
  process's board immediately; another process's board learns on its 5 s poll.
- **`!` commands** (`user_bash`) ride the CURRENT environment: a local one returns undefined
  (pi runs them locally); a remote one rides that host's tunnel. A user command carries no
  `host` (noted, not fixed in v1). A refusal or a down tunnel throws loudly.
- **Status + log.** The footer status line (key `pi-remote`) renders `statusLineText`; tunnel
  state transitions append to `agent/logs/pi-remote.log` through the lib's `appendLog`.

- **Remote `@` completion + footer cwd.** Remote `@` completion is remote-only, rooted at the remote cwd, and fails closed: a nonzero exit, stderr, abort, or timeout yields no suggestions, never local ones. It preserves the typed absolute/`~/` display prefixes, requires GNU `find`/`-printf` on the remote, and uses `-L` to follow symlinks. The footer-cwd merge is via `lib/footer-cwd.ts`: pi-remote publishes the override and model-fallback's footer reads it; local sessions are unchanged (`undefined` = the local cwd). A model-fallback-disabled session still shows the local cwd — fixing that would need a pi-core change. `/remote-env user@host [path]` defaults an omitted `path` to the remote user's home.

## Environment (the routing axis)

An explicit ENVIRONMENT axis sits above the per-call `host` (plan
`docs/superpowers/plans/2026-12-13-remote-environment.md`): `local` — the machine pi runs
on, the UNCONDITIONAL default (decision 1: NO settings key, no migration, no notify — a
configured `remoteAgent` now starts local) — or a named host from `remoteAgent`. The state
lives in `lib/remote-env.ts` (per-pi-process module state; `currentEnvHost()`'s `undefined`
is the local signal every consumer understands).

- **The switch.** The orchestrator moves it with the `set_environment` tool; the human with
  `/remote-env user@host [path]` (or `/remote-env local`); an omitted `[path]` defaults to the remote user's home. A remote target is gated
  behind its tunnel's readiness (`opsFor(name).cwd()`) BEFORE the environment moves — an
  unready tunnel throws the existing `tunnelUnavailable` grammar and the environment stays
  put; an optional `cwd` moves the target's cwd as part of the switch. The switch
  put; an optional `cwd` moves the target's cwd as part of the switch (a `cwd` with `local`
  is ignored — the result says so; local rides this machine's own cwd). The switch
  republishes `PI_REMOTE_ENV` + `PI_REMOTE_CWD`, republishes the states file under the NEW
  environment (`republishStates` — W2: the readiness gate's cwd refresh published before the
  slot moved, so without it the board's `(here)` mark would ride the next publish, one switch
  stale), changes the active set, and re-renders the status line.
- **Routing.** Every routed tool resolves `params.host ?? currentEnvHost()`. The per-call
  `host` parameter survives as a ONE-CALL override — it never moves the environment, and
  the environment never changes a registration (no `unregisterTool`; tools keep their
  `host` params at every load).
- **Descendants.** A subagent inherits its parent's environment through `PI_REMOTE_ENV`
  (the `PI_REMOTE_CWD` pattern), validated against the child's config at `initEnv` — a var
  naming no known host falls back to local, never to a phantom. A `/reload` re-runs
  `initEnv`, and the published var carries the session's environment across it.
- **Context-awareness, three channels.** (a) dynamic-prompt renders a `## Environment`
  section — MEASURED RULING: `dynamic-prompt.ts` returns `{systemPrompt}`, which SUPPRESSES
  the sections pi-remote writes, so the section is rendered by dynamic-prompt itself, read
  from `lib/remote-env.ts` + `lib/remote-tunnel.ts` (NOT from
  `event.systemPromptOptions.sections` — the extension load order is unmeasured); pi-remote
  keeps writing `sections["remote_agents"]` for a plain pi install. (b) The footer status
  line carries the `env:` token. (c) An `[env …]` line is appended to every routed tool
  result — bash/write/grep/find AND the vendored read/edit/undo (`stampEnvLine`,
  decision 4).
- **The board.** The states file's schema v3 carries the writer's `env`; the merge marks
  the host a live session works in with `here` — the kanban board's `(here)` (decision 3).
- **The session-environment announce** (plan `2026-12-13-session-env`). Every move funnels
  through `switchEnvironment`, which emits `SESSION_ENV_EVENT` (`session-env:changed`,
  `{env, host, at}`) — the one announce point; the `sessions` extension listens and stamps the
  live session with the new environment (last touch wins). The REVERSE direction needs no
  event: a cross-environment `/sessions` resume moves the environment inside
  `switchSession`'s `withSession` (pi is stale after the replacement — every `pi.*` method
  throws on the stale runner), where `setEnv` + `publishEnvVar` + `tagLiveSessionEnv` run on
  the replacement's own live ctx; pi-remote's own `session_start` re-seeds the slot from the
  published `PI_REMOTE_ENV`. Decision 2 still holds — the session is resumed first, then the
  environment moves to it (switching first would stamp the session being left with the
  destination) — but the moved half rides the replacement, not the event bus, and the
  `SESSION_ENV_SWITCH_REQUEST_EVENT` listener + `moveEnvironmentTo` that honoured it are gone
  with it. The consequence a reader should know: the resume's move skips the readiness gate
  (`opsFor(name).cwd()`) — a down tunnel surfaces loudly on the first routed call instead.
  Inert without `remoteAgent`.


## The wire ops (protocol 3) + the cwd lifetime rule

The agent speaks eleven ops (`rust/src/codec.rs` `KNOWN_OPS`); the extension mirrors them in
`lib/remote-protocol.ts` (`PROTOCOL_VERSION` 3, `AGENT_VERSION` 0.3.0 — the ping check and the
version-line probe refuse a stale agent; the musl rebuild + push is LAZY — it runs only when the version mismatches, and a matching remote version is ADOPTED).

| op | answers | notes |
|---|---|---|
| `ping` | protocol, version, user, home, cwd, pid | the install's liveness + version probe; `home` feeds trackCwd's `~` fallback |
| `cwd` | the cwd AFTER the request | no `set` = get (adopt); with `set` = move + confirm (replay). The answer is the canonical path, never the caller's text |
| `exec` | exit code / signal / timeout / abort, streamed data frames | `.current_dir(cwd)` — a command's cd never moves the agent (the finding) |
| `read_file` / `write_file` | bytes (chunked over `data` frames past the single-frame cap, C1) | atomic replace; `write_file` reports the bytes it wrote |
| `mkdir` / `access` / `mime` / `stat` | the fs primitives | `stat` answers `isDir` in one round trip |
| `grep` / `find` | matches / paths (both engines, `PI_REMOTE_SEARCH`) | `cancel` frame on abort (W11) |

**The cwd lifetime rule:** the agent's cwd is process memory (`AgentCwd(Mutex<PathBuf>)`, seeded
from `current_dir()` at spawn) — **it dies with the agent**. Nothing writes it to disk: a new pi
session starts at the launch dir, and the extension's in-memory mirror (`HostTunnel.cwd`, the
`remoteCwds()` family) is the only memory of a moved one — the reconnect **replays** it (a `cwd`
set with the pre-drop value), and a descendant seeds its own tunnel from `PI_REMOTE_CWD`. The
states file's `cwd` (schema v2) is a display mirror only; a v1 reader must not show a fixed
config base as a live cwd. The extension decides the cwd from the command text (`trackCwd`):
last cd wins, `cd -`/`$VAR`/subshell → untracked + a printed notice, never a guess.

## Restart recovery — endpoint-only reconnect

`lib/remote-tunnel.ts` retries only explicit SSH **endpoint** (transport)
failures, and only by reinstalling the transport (`ensureMaster` →
`ensureRemoteBinary` → `openServeChannel`). `isEndpointSignature` /
`SshEndpointError` accepts connection refused / timeouts, `no route to host`,
network unreachable, connection reset, the general OpenSSH forms `connection
closed by ...`, `connection to ... closed by remote host`, `disconnected from ...`, and the active-session `read from remote host ...: connection closed` / `disconnected` forms, broken pipe / `EPIPE` /
`ECONNRESET`, ControlSocket failures, and the mux-noise
`mux_client_request_session: read from master failed`. Serve-channel stdin
errors are also handled: `EPIPE`, `EOF`, and `ERR_STREAM_DESTROYED` fail the
tunnel and schedule reconnect only when the error is transient. Terminal
errors and exits fail and detach the channel and reject pending operations immediately. Reconnect classification waits for `close` on readable piped streams, with a bounded drain fallback for other cases, and uses final stderr plus any terminal error. Late non-endpoint stderr cancels only the same generation's reconnect timer; ENOENT and other non-endpoint terminal errors never retry.
Backoff is `backoffDelayMs`: 1 s, doubling, capped at 30 s, reset by a
successful `ping`.

**No retry for anything else.** Before matching an endpoint pattern, the
classifier vetoes `Permission denied` (authentication), host-key failures
(`Host key verification failed`, remote host identification changed),
protocol / version mismatch, `cannot build`, and `error frame`. Plain `Error`s
from those paths — auth / host-key probe failures, version-mismatch and
protocol-mismatch throws, build failures wrapped by `cannotBuild`, non-endpoint
push failures, and filesystem errors surfaced during install — stay `down`
with no timer. `cargo` is not a generic text veto: a host whose target is
literally `cargo` can still retry a connection refusal; build failures use
their typed `cannotBuild` path. Only the `not_found`, `bad_request`, `not_a_directory`, and `is_a_directory` coded agent errors are cwd path refusals; an `internal`
error is not silently adopted as a missing directory. A remote `done` exit
code, including 255, remains a command result, not a tunnel failure.

**Timers and in-flight installs are generation-owned.** `scheduleReconnect` captures the tunnel generation and records `timerGeneration`; callbacks and `clearReconnect` verify ownership before clearing or installing. `installHost` clears a pending timer on entry, then synchronously detaches any old ready child, rejects its pending operations, and publishes a non-ready state before advancing the generation. Retained `exec` handles carry a child/generation lease and reject after reinstall. `setRefusal`, `stopAll`, and `restartHost` invalidate installs and end serve channels by stdin EOF. None of these kills a shared ControlMaster or runs `ssh -O exit` — idle masters expire via `ControlPersist=1800`.

**Stale `ControlPath` cleanup is gated on an explicit liveness result.** In
`ensureMaster`, a non-zero first probe (mux path only) is confirmed with
`controlMasterCheck` (`ssh -O check`, 15 s). The result is tri-state:
`running` for exit 0, `not_running` only for a completed non-zero exit with an
endpoint diagnostic, and `unknown` for every other result or a thrown spawn /
timeout error. A running master is kept, even on noisy mux output. The socket
file is unlinked only when the first check is endpoint-`not_running` **and** an
immediate recheck is also explicitly `not_running`; an unknown recheck never
unlinks. `ENOENT` is ignored, other unlink errors throw. Cleanup never kills
the master itself. Tests inject `controlPathFor` with a unique temporary path.

**Reconnect is transport-only.** `failTunnel` rejects every pending op with
the `tunnelUnavailable` grammar and clears the pending set; a reconnect does
not replay failed operations — callers re-issue them. After a fresh `ping`,
`openServeChannel` caches `home` and restores the cwd from the mirror: a
non-empty mirror is replayed as a `cwd` `set`, an empty one adopts the agent's
`cwd` `get`. Only the coded path refusals above fall back to adoption (recorded
as a `cwd replay refused` detail on the ready state); an `internal` or other
non-coded replay / adoption error fails the install instead of reporting a dead
host ready. The generation checks prevent an invalidated install from publishing
`ready` after stop or refusal.

## Subagent policy (rev 5)

Children are separate pi processes loading the same extensions and settings:
they inherit remote mode and hold their own tunnels; the machine-scoped
ControlMaster (`/tmp/pi-remote-<uid>-<fnv1a8(remote)>.sock` — hashed on the ssh target, W5; `ControlPersist=1800`)
means no per-child handshake. A child spawned elsewhere than the orchestrator's
cwd hits the loud out-of-root error by policy — unless it inherits: a descendant's tunnels seed
from `PI_REMOTE_CWD` (decision 3), so the connect replays the orchestrator's cwd into the child's
fresh agent instead of adopting the launch dir.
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

Measured rulings (2026-12-14, the Windows client + the Linux remote hornet.lan): (i) the
LAZY build — the musl artifact is built ONLY when a push is required (the version probe
mismatches); a matching remote version is ADOPTED (hornet.lan already runs 0.3.0, protocol
3), and a host that cannot build (Windows: no cargo, no musl linker) is told the remedy —
"cannot build the musl artifact on this host; run `cargo build --release --target
x86_64-unknown-linux-musl` on a Linux host, or place the artifact at
`agent/extensions/pi-remote/bin/pi-remote-agent`" — never a raw `spawn cargo ENOENT`.
(ii) The Windows OpenSSH mux noise — OpenSSH_10.0p2's first probe can print
"mux_client_request_session: read from master failed" and exit non-zero while the master it
started survives; `ensureMaster` confirms the master with `ssh -O check` before failing, so
the surviving master is used. (iii) Windows host, POSIX remote: the mux-noise verification
and the lazy build both target that pairing; the askpass PASSWORD arm is POSIX-only on
Windows (SSH_ASKPASS needs an executable; unexercised here — hornet.lan is key-auth), and
the tests gate the POSIX-only assertions (the 0600/0700 mode bits — NTFS reports 0o666 and
does not enforce chmod — and symlinks, which need Developer Mode) on the platform's
capability, the assertions kept on POSIX.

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