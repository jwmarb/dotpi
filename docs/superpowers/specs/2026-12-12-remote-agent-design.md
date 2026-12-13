# pi-remote — compiled remote execution tunnel (design)

Date: 2026-12-12 · Size: project · Status: pending approval

## Intent & why

The user runs pi locally but works on a remote host; today every command needs
`ssh user@host` prepended. pi's extension API already supports routing built-in
tools elsewhere: `createBashTool`/`createReadTool`/`createWriteTool`/
`createEditTool` each accept an `operations` override, registering a tool under
a built-in name replaces it, and the official `examples/extensions/ssh.ts`
routes read/write/edit/bash over SSH. But that pattern spawns a fresh `ssh`
process per call — a handshake every time and no resident application.

The user wants an extension that **installs an active application**: a compiled
binary that runs **on the remote host** and **keeps a TCP connection open**, so
pi executes remote commands natively — no `ssh user@host` anywhere in what the
model writes.

Questionnaire answers (2026-12-12): compiled tunnel + pi extension (not the
pure-TS per-command-ssh pattern); route **bash + read/write/edit** (fully
remote-native); daemon language **Rust**; connection secured by the existing
SSH layer (no new firewall surface, no new auth).

## Goals

- A compiled Rust agent, `pi-remote-agent`: statically linked (musl), runs on
  the remote host, serves pi tool operations over the tunnel.
- A pi extension, `agent/extensions/pi-remote/` (directory extension per local
  convention), that:
  - installs the agent on the remote on first use (one-time SSH push),
  - holds **one persistent SSH connection** for the session,
  - routes `read`/`write`/`edit`/`bash` and the user's `!` commands through it,
  - reports the remote cwd in the system prompt,
  - installs/updates the agent transparently (version-stamped, cached locally).
- Inert without configuration: the extension auto-loads on every machine and
  does nothing until a remote is configured.
- Fail loudly: with a remote configured, tool operations error out when the
  tunnel is unavailable — never silently execute locally.

## Non-goals / anti-goals

- **Not interactive**: no PTY, no streaming stdin into the agent — no vim/htop
  over the tunnel. (pi's own bash tool is non-interactive anyway.)
- **Not a general SSH replacement**: no port forwarding, X11, or agent
  forwarding through the tunnel.
- **No stateful shell (default)**: each exec carries an explicit cwd; no
  cross-command `cd`/env persistence. The resident agent leaves room for a
  stateful shell later; v1 stays stateless for predictability.
- **No remote daemon lifecycle**: nothing installed on the remote beyond the
  single static binary — no systemd service, no packages. The agent's lifetime
  *is* the tunnel's: when pi exits, the SSH session closes, the agent sees
  stdin EOF and exits. No orphans on the remote, no reboots-to-consider.
- **Anti-goal: silent local fallback.** A "remote" command quietly running
  locally would be worse than an error.
- Remote is POSIX with bash; local is whatever platform pi runs on (the tunnel
  is just an `ssh` child process, which works on Windows too).

## Constraints

- **pi API** (verified in the installed package,
  `@earendil-works/pi-coding-agent`): `createXTool(cwd, { operations })`
  overrides; `BashOperations.exec(command, cwd, { onData, signal, timeout, env })`
  → `{ exitCode }` (signal terminations as 128+signum); same-name
  `registerTool` replaces the built-in; `user_bash` event returns
  `{ operations }`; `before_agent_start` may patch the system prompt; no
  `unregisterTool`; registration happens at load.
- **Local conventions** (`agent/extensions/AGENTS.md`): directory extension =
  `index.ts` (wiring) + `lib.ts` (pure, tested); no `*.test.ts` at the
  `agent/extensions` top level (pi auto-loads and will not start); settings via
  `lib/settings.ts` (global `agent/settings.json`, project `.pi/settings.json`
  overrides, whole-object replace per key); sibling imports use `.js`; `lib/`
  imports no pi package; subdirectories get their own `AGENTS.md`.
- **Remote**: SSH access exists (`user@host`), key-based auth only (the tunnel
  is non-interactive — no password prompts possible); bash on the remote;
  nothing else (the agent is static).
- **Local toolchain**: cargo 1.100 present; static builds need the
  `x86_64-unknown-linux-musl` / `aarch64-unknown-linux-musl` rustup targets
  (builder verifies, `rustup target add` if missing — pure-Rust deps mean no
  system musl required).
- **Transport is OpenSSH 10.6** (local): `ssh` exec with piped stdio handles
  `~/.ssh/config`, ProxyJump, agent auth, and keepalives — zero SSH code on the
  local side.

## Approaches

1. **Remote agent over persistent SSH stdio + thin TS extension** (chosen).
   The agent is a static Rust binary on the remote; the extension spawns
   `ssh user@host '<agent> serve'` once per session and holds it open; framed
   request/response traffic rides the session's stdio. The user picked "SSH
   secures and carries everything, agent on the remote localhost, no new
   firewall surface"; stdio is that choice with strictly less surface: no TCP
   listener on the remote, no port to pick or collide, no token to manage, and
   the agent's lifetime ties naturally to the tunnel (stdin EOF → exit).
   *Flagged for approval: this refines the user's "SSH forward" pick — same
   guarantees, minus the listener.*
2. *Remote agent listening on a TCP port on the remote, reached via SSH
   forward.* Rejected (refinement of 1): adds a listener plus an auth token
   for no functional gain here, and forces a remote daemon lifecycle
   (systemd/nohup, crash-restart, boot persistence) instead of tunnel-bound
   lifetime. Worth revisiting only if one remote agent should ever be shared
   across several local pi processes.
3. *Remote agent dials outbound to a local listener (reverse tunnel).*
   Rejected: requires the local machine to be reachable from the remote; more
   moving parts; the user's network is SSH-reachable in the normal direction
   anyway.
4. *Local daemon holding multiplexed SSH channels (russh), no remote binary.*
   Considered first (the user's initial pick), superseded when the user
   redirected: the compiled app should run on the remote host. Rejected on
   that instruction, and it also re-implements SSH client machinery that
   OpenSSH already does better.
5. *Pure-TS extension, per-command `ssh` (official example pattern).* Rejected
   at the questionnaire: handshake per command, nothing compiled, no resident
   application — not what was asked.

## Architecture

### Wire protocol (agent ↔ extension)

Newline-delimited JSON frames over the SSH session's stdio; base64 for
binary-safe payloads; every message id-tagged so concurrent operations
interleave safely:

- Request: `{"id":N,"op":"exec","command":"…","cwd":"/abs/path","timeoutSec":30}`
- Responses: `{"id":N,"type":"data","stream":"stdout","data":"<b64>"}` …
  `{"id":N,"type":"done","exitCode":0}`; errors are a `done` with a non-zero
  exit code plus an `error` frame.
- Ops: `ping`; `exec` (streaming; cancellation via a `cancel` frame);
  `read_file`; `write_file` (atomic: write tmp + rename); `mkdir`; `access`
  (readability check); `mime` (`file --mime-type -b`, null when `file` is
  absent).
- 64 KiB cap per data frame; agent flushes per read. Chunk size and the exact
  error shape are builder constants.
- The agent writes **only frames to stdout**; diagnostics go to stderr
  (captured by the extension for its log) — stdout is the protocol.

### Agent (`pi-remote-agent`, Rust, on the remote)

- One static binary; subcommands: `serve` (stdio tunnel mode) and `--version`
  (install freshness check).
- tokio + minimal deps; **no SSH library** — SSH lives below it.
- `exec`: `bash -c <command>` with the request's cwd; timeout kills
  (TERM, then KILL after 5 s); stdout/stderr streamed as data frames; exit
  code per pi's contract (signals reported as 128+signum).
- Concurrency: multiple in-flight operations, bounded (e.g. 32).
- stdin EOF → exit 0; SIGTERM/SIGINT → clean exit. No listener, no files
  except the binary itself.

### Extension (`agent/extensions/pi-remote/`, TypeScript, local)

- Layout per directory convention: `index.ts` (wiring), `lib.ts` (pure,
  tested: frame codec, settings shape, localCwd→remoteCwd path mapping,
  install/staleness logic), its own `AGENTS.md`, and the Rust crate in a
  subdirectory (placement is the builder's call; built binary cached under
  the extension dir, gitignored).
- **Config**: `settings.json` key `remoteAgent` via `lib/settings.ts` —
  `{ "remote": "user@host", "remoteCwd": "/abs/path" }`; `remoteCwd` optional,
  defaulting to the remote user's home. No `remoteAgent.remote` → the
  extension registers nothing and is inert.
- **Install flow** (`session_start`, async, with UI notification):
  1. Local binary: build with cargo when missing or stale (crate source newer
     than binary) for the remote arch — detected once via
     `ssh host 'uname -m'`; cached under the extension dir.
  2. Remote binary: `ssh host '<agent> --version'`; on mismatch, push with
     `ssh host 'umask 077 && mkdir -p ~/.pi-remote/bin && cat > …tmp &&
     chmod +x … && mv …'`, binary on stdin (atomic-ish replace; no scp
     dependency).
  3. Tunnel: spawn `ssh -o ServerAliveInterval=… -o ServerAliveCountMax=…
     user@host '~/.pi-remote/bin/pi-remote-agent serve'`, hold stdio, speak
     frames. Exact option set is the builder's call.
  4. Status line + notify, official-example style: `remote: user@host:/path`.
- **Tool overrides**: mirror `examples/extensions/ssh.ts` — rebuild the four
  tools with `operations` that speak frames to the tunnel; path mapping
  localCwd→remoteCwd with the official example's string-replace semantics.
- **`user_bash`** → remote exec operations; **`before_agent_start`** → system
  prompt cwd replaced (same substitution as the official example).
- **Reconnect**: tunnel child dies → exponential backoff respawn; in-flight
  operations fail with clear errors; status line reflects tunnel state.
- **Subagent children**: herdr children load the same extensions and settings,
  so they inherit the routing (with the same cwd mapping) — a consequence,
  noted, not a goal.

### Security

- All traffic rides inside one SSH connection; the agent binds **nothing**
  (stdio only) — no port, no token, nothing for other remote users or
  processes to reach.
- Auth is the user's existing SSH keys/agent; nothing secret is stored or
  transmitted by the design.
- The remote binary lands user-owned (`~/.pi-remote/bin`, umask 077) and is
  replaced atomically.
- The agent executes as the SSH user — the same trust as the user's own SSH
  session.

## Decisions (builder's call, stated)

- **stdio refinement of the user's "SSH forward" pick** — flagged above; the
  approval conversation is where it gets confirmed or corrected.
- Stateless exec (explicit cwd per command) as the v1 default.
- Fail loudly; never fall back to local execution.
- Agent lifetime == tunnel lifetime; no remote daemon lifecycle.
- bash required on the remote (pi bash semantics); exec runs `bash -c` and
  errors clearly when it is missing.
- Remote arch detected at install; multi-arch static musl builds cached
  locally; rebuild triggered by source staleness or version mismatch.
- NDJSON + base64 framing, 64 KiB chunks, id-tagged concurrency.
- Push via `cat` over ssh with tmp+mv replace.
- Inert without config; status line while active; no `/remote` command in v1
  (the status line suffices) — revisit if the builder disagrees.

## What's left to the builder

- Exact frame schema constants (error shape, chunk cap, bounded concurrency
  number) and the codec details, mirrored in Rust and TS tests.
- Rust crate placement inside the extension dir; cargo build settings; musl
  target verification on this machine.
- The ssh spawn option set (keepalive values, batch-mode flags, etc.).
- First-build UX (blocking notify vs background build) and the
  build-failure surface.
- Log location for the extension's tunnel diagnostics.

## Verification

- **Rust**: unit tests for the framing codec, exec timeout/exit/signal
  semantics, path handling; `cargo test`.
- **TS**: `lib.ts` pure functions via `bun:test` per convention (codec mirror,
  settings shape, staleness check, path mapping); `tsc -p tsconfig.json`.
- **E2E spike**: a Docker sshd container (the verifier agent has Docker):
  run the install flow against it, then exec echo/exit codes, file
  round-trips, timeout and cancel, kill-the-agent → reconnect.
- **Manual**: the user runs a real pi session against their host.