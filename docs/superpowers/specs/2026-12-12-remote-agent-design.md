# pi-remote — compiled remote execution tunnel (design)

Date: 2026-12-12 · Size: project · Status: **rev 6 — approved**
(rev 2 folded in the builder check and the first four user decisions; rev 3
added in-session multi-host; rev 4 added remote `on_halt` watches; rev 5
settled subagent behavior; rev 6 added the ENVIRONMENT AXIS — `local` the
unconditional default, a named host from `remoteAgent` as the routing axis
above the per-call `host`. Rev 5 erratum: probe-measured tool-name collision
semantics folded into Constraints — 2026-12-12. Rev 6 plan:
`docs/superpowers/plans/2026-12-13-remote-environment.md`.)

## Intent & why

The user runs pi locally but works on remote hosts; today every command needs
`ssh user@host` prepended. pi's extension API already supports routing built-in
tools elsewhere: `createBashTool`/`createReadTool`/`createWriteTool`/
`createEditTool` each accept an `operations` override, and the official
`examples/extensions/ssh.ts` routes read/write/edit/bash over SSH. But that
pattern spawns a fresh `ssh` process per call — a handshake every time and no
resident application.

The user wants an extension that **installs an active application**: a compiled
binary that runs **on the remote host** and **keeps a TCP connection open**, so
pi executes remote commands natively — no `ssh user@host` anywhere in what the
model writes.

Questionnaire answers (2026-12-12, rev 1): compiled tunnel + pi extension (not
the pure-TS per-command-ssh pattern); route **bash + read/write/edit** (fully
remote-native); language **Rust**; connection secured by the existing SSH layer.

Questionnaire answers (2026-12-12, rev 2 — after the builder check):

1. **read/edit owners**: *"Recreate pi-better-edit locally
   (https://github.com/Rianico/pi-better-edit)"* — vendor pi-better-edit as a
   local extension with an operations seam, so its read/edit keep their UX
   (hash-anchored edits, undo) while running on remote I/O. The npm package
   leaves the settings packages list.
2. **search tools**: *"Route search remotely (add grep/find ops to the
   protocol). If they do not exist in the remote host, installation via
   compiling from source"* — the protocol gains `grep`/`find` ops; missing
   remote search tooling may be installed, compiling from source as a
   last resort.
3. **path boundary**: agent dir stays local; other out-of-root paths fail
   loudly.
4. **remote platform**: Linux x86_64.

User answer (rev 3): *"One session must reach several hosts"* — in-session
multi-host is in scope for v1: a single pi session holds a tunnel to each
configured host and the model picks the host per tool call.

User addition (rev 4): *"tools like `on_halt` and `sleep` should also work
with pi-remote"* — remote `on_halt` watches (new goal + section below); `sleep`
is a pure local timer and stays host-independent by design.

User question (rev 5): *"What about subagents with pi-remote?"* — settled in
the Extension section: children inherit remote mode with their own tunnels;
the ControlMaster socket is machine-scoped so children never re-handshake;
local-execution agents (Docker verifier, git-hooks, changed-files) belong in
local-mode sessions.

## Goals

- A compiled Rust agent, `pi-remote-agent`: statically linked
  (`x86_64-unknown-linux-musl`, user-confirmed platform), runs on the remote
  host, serves pi tool operations over its tunnel: `ping`, `exec` (streaming,
  cancel, timeout), `read_file`, `write_file` (atomic), `mkdir`, `access`,
  `mime`, `grep`, `find`.
- A pi extension, `agent/extensions/pi-remote/` (directory extension per local
  convention), that:
  - installs the agent on each configured remote on first use (one-time SSH
    push per host, version-stamped, cached locally),
  - holds **one persistent SSH connection per configured host** — one
    authentication per host for install *and* serve via an SSH ControlMaster
    shared socket,
  - routes `bash`, `write`, and the search tools through the tunnels, with an
    optional `host` parameter on every routed tool (default: the primary
    host),
  - routes the user's `!` commands through the primary tunnel,
  - reports the primary remote's cwd in the system prompt and lists the
    configured hosts (name + remoteCwd) so the model can pick a `host`,
  - self-checks tool ownership at `session_start` and **refuses remote mode
    loudly** if a local-reading implementation would win a name it depends on.
- A **vendored local pi-better-edit** (from `github.com/Rianico/pi-better-edit`,
  v2.22.3 — identical to the installed npm copy; MIT) with an operations seam:
  in remote mode its `read`/`edit`/`undo_last_edit` run on remote I/O (with a
  `host` parameter), keeping the hash-anchored UX; unchanged behavior when
  remote mode is off.
- **Remote `on_halt` watches** (rev 4): the `on_halt` tool's watched command
  runs on the target host through its tunnel (optional `host` parameter,
  default primary), keeping the existing wake contract — `[on_halt]` steer
  message, outcome classification, bounded output capture, watch-id grammar —
  with the host named in the wake. `sleep` stays host-independent (a pure
  local timer; its early-wake already picks up `[on_halt]` wakes from remote
  watches).
- Inert without configuration: every piece auto-loads on every machine and
  does nothing until `remoteAgent` is configured.
- Fail loudly: with a remote configured, operations error out when the target
  tunnel is unavailable or a path policy rejects a path — never silently
  execute locally or resolve a local-only path on the remote.

## Non-goals / anti-goals

- **Not interactive**: no PTY, no streaming stdin — no vim/htop over the
  tunnel. (pi's bash tool is non-interactive anyway.)
- **Not a general SSH replacement**: no port forwarding, X11, or agent
  forwarding through the tunnel.
- **No cross-host operations**: no rsync/scp between hosts — every operation
  targets exactly one host. Moving files between remotes stays a plain `ssh`
  job.
- **No stateful shell (default)**: each exec carries an explicit cwd; no
  cross-command `cd`/env persistence. The resident agent leaves room for a
  stateful shell later; v1 stays stateless.
- **No remote daemon lifecycle**: nothing installed on a remote beyond the
  single static binary (plus, at most, an opt-in search binary install — see
  Decisions). Each agent's lifetime *is* its tunnel's: when pi exits, the SSH
  sessions close, agents see stdin EOF and exit. No orphans, no systemd, no
  boot persistence.
- **Anti-goal: silent local fallback.** A "remote" command quietly running
  locally, or a local-only path quietly resolved on the remote, is worse than
  an error. The same applies across hosts: a call aimed at a down host errors,
  it does not quietly run on the primary or locally.
- **Search-binary compilation is opt-in**: the agent errors clearly when no
  search binary is present; installing one (compiling from source as the
  user's stated last resort) is a deliberate step, never a silent mid-search
  action. In practice GNU grep covers virtually every Linux host, so this
  path should rarely fire.
- **Local-tree extensions are out of scope**: `changed-files`, `git-hooks`,
  and friends keep operating on the local working tree; in remote mode they
  are no-ops or local-only by nature. Noted as a consequence, not fixed here.
- Remote is Linux x86_64 with bash; local is this install's platform (Linux;
  no pwsh, so no powershell tool — see Constraints).

## Constraints (verified in source, 2026-12-12)

- **Tool-name collision semantics (rev 5 erratum — probe-measured 2026-12-12, `docs/superpowers/notes/2026-12-12-remote-ownership-probe.md`)**: three distinct behaviors. (a) **Built-in names** (`bash`, `write`, `grep`, `find`, `ls`): a local extension registration silently wins (first-wins, `runner.js`). (b) **Package-owned names** (`read`, `edit`, `undo_last_edit`, `ffgrep`, `fffind`): local co-registration is a **fatal load error** — pi exits 1 before `session_start` ("Two packages provide this tool…") — so the runtime self-check cannot catch it; registration must be **prevented at load** (remove the package first; one deployment). (c) `getAllTools()`'s `sourceInfo.path` + `description` is a sufficient self-check channel, and `getActiveTools`/`getAllTools`/`setActiveTools` live on `pi`, not `ctx`.
- **pi-better-edit (npm 2.22.3) owns `read`/`edit` in this install** with its
  own implementations: `edit.ts` registers `name: "edit"` via its own
  `createEditTool()`; `read.ts` registers `name: "read"` and builds a *local*
  `createReadTool(cwd)` internally for images. **No operations seam** — hence
  the vendoring decision. The GitHub repo (Rianico/pi-better-edit, HEAD
  2.22.3) ships `src/` + `index.ts` + `dist/`, manifest
  `pi.extensions → ./dist/index.js`, runtime deps `diff`, `file-type`,
  `unbash`, `xxhash-wasm`, optional `web-tree-sitter`.
- **Search family**: settings `packages` lists `npm:@ff-labs/pi-fff`, but the
  `piBolt.packagesOverlay` replaces it with `npm:opensec-pi-fff@0.11.1`
  (installed, 0.11.1). pi-fff's tool names are mode-dependent: override mode
  registers `grep`/`find`/`multi_grep`; normal mode `ffgrep`/`fffind`/
  `fff-multi-grep` (`FFF_TOOL_NAMES`/`OVERRIDE_TOOL_NAMES`). It also
  **re-manages the active tool set at `session_start`** (`registerPendingTools`
  prunes stale names, #855) — any deactivation by pi-remote must re-prune
  after it. Which names are actually won in this install (including under the
  Pi-Bolt overlay) is **resolved by the probe** (2026-12-12): `grep`/`find`/`ls` are built-ins (locally winnable); `ffgrep`/`fffind` are owned by opensec-pi-fff@0.11.1 under Pi-Bolt and @ff-labs/pi-fff@0.11.0 under bun; `fff-multi-grep`/`multi_grep` have no owner on either runtime.
- **codemode is not a leak**: scripts "reach the outside world only through
  tools" (`docs/codemode.md`) and codemode dispatches via `ctx.executeTool`
  (`docs/extensions.md`) — i.e. through the *registered* tools. It follows
  whichever implementation wins each name; there is no separate local path.
  The `host` parameter rides along automatically for codemode scripts.
- **System prompt cwd seam (rev-1 correction)**: the prompt renders cwd as a
  `<cwd>` section from `promptSections.cwd` (`core/system-prompt.js:110`);
  the string `Current working directory:` appears nowhere, so the official
  example's `systemPrompt.replace(...)` is a **silent no-op** on this pi
  version. The correct seam: mutate `event.systemPromptOptions.cwd` in
  `before_agent_start` (mutable sections; later handlers observe mutations;
  `docs/extensions.md:216` prefers section mutation over whole-prompt
  replacement).
- **Exec error contract**: `core/tools/bash.js` — abort throws
  `Error("aborted")`, timeout throws `Error("timeout:<secs>")`, signal
  terminations report `128 + signum`. The agent honors exactly this.
- **No pwsh on the local machine** → pi's powershell tool is not registered
  here. Rule if one ever is: remote mode disables or routes it (it must not
  remain a local-execution path).
- **Extension load order** (settings `packages` vs top-level `agent/extensions`
  `*.ts`): both arrive in one list (`resource-loader.js`); first-wins is
  verified, the relative order is **not** — settled by the probe, and the
  self-check makes the design order-independent.
- **Local conventions** (`agent/extensions/AGENTS.md`): directory extension =
  `index.ts` (wiring) + `lib.ts` (pure, tested); no `*.test.ts` at the
  `agent/extensions` top level; settings via `lib/settings.ts` (global
  `agent/settings.json`, project `.pi/settings.json` overrides on read,
  whole-object replace per key; the writer targets the global file only);
  sibling imports use `.js`; `lib/` imports no pi package (one exception:
  `widget.ts` → `pi-tui`); subdirectories carry their own `AGENTS.md`.
- **Remote**: Linux x86_64, key-based SSH auth only (non-interactive), bash
  required, nothing else (the agent is static).
- **Local toolchain**: cargo 1.100; `x86_64-unknown-linux-musl` target
  (builder verifies, `rustup target add` if missing — pure-Rust deps need no
  system musl). OpenSSH 10.6 local.

## Approaches

1. **Remote agent over persistent SSH stdio + thin TS extension** (chosen).
   The agent is a static Rust binary on the remote; the extension spawns
   `ssh user@host '<agent> serve'` once per session per host and holds it
   open; framed request/response traffic rides the session's stdio. The user
   picked "SSH secures and carries everything, agent on the remote"; stdio is
   that choice with strictly less surface: no TCP listener, no port, no token,
   and the agent's lifetime ties naturally to the tunnel (stdin EOF → exit).
   *Rev 2 composed on this: vendored better-edit for read/edit, search ops
   added to the protocol. Rev 3 adds in-session multi-host.*
2. *Remote agent listening on a TCP port, reached via SSH forward.* Rejected:
   adds a listener plus an auth token for no functional gain, and forces a
   remote daemon lifecycle instead of tunnel-bound lifetime.
3. *Remote agent dials outbound (reverse tunnel).* Rejected: requires local
   reachability from the remote; more moving parts.
4. *Local daemon holding multiplexed SSH channels (russh), no remote binary.*
   Considered first, superseded when the user redirected: the compiled app
   should run on the remote host.
5. *Pure-TS extension, per-command `ssh` (official example pattern).* Rejected:
   handshake per command, nothing compiled, no resident application.

## Architecture

### How the tunnel works mechanically (no ports anywhere)

`ssh user@host '<agent> serve'` is a child process of the pi extension. SSH
connects that child's stdin/stdout to the remote command's stdin/stdout over
the encrypted TCP connection to sshd — exactly how an interactive `ssh`
session connects your terminal to a remote shell. No TCP port is opened on
either machine: the pipes of the ssh child *are* the local endpoint of the
tunnel, and the frames travel

```
extension ──stdio──> ssh (local child) ══TCP 22══> sshd ──stdio──> pi-remote-agent
```

The official `ssh.ts` example uses the same mechanism for one command per
invocation; this design keeps the process alive for the whole session and
speaks the richer protocol below over its stdio. **One pi process holds one
tunnel per configured host** (N hosts = N ssh children = N independent agent
processes, one on each host); several pi sessions can additionally target
different hosts via per-project `.pi/settings.json` overrides.

### Wire protocol (agent ↔ extension, per tunnel)

Newline-delimited JSON frames over the SSH session's stdio; base64 for
binary-safe payloads; every message id-tagged so concurrent operations
interleave safely:

- Request: `{"id":N,"op":"exec","command":"…","cwd":"/abs/path","timeoutSec":30}`
- Responses: `{"id":N,"type":"data","stream":"stdout","data":"<b64>"}` …
  `{"id":N,"type":"done","exitCode":0}`; failures are a `done` plus an `error`
  frame (exact shape a builder constant).
- Ops: `ping`; `exec` (streaming; `cancel` frame); `read_file`; `write_file`
  (tmp + rename); `mkdir`; `access`; `mime` (`file --mime-type -b`, null when
  absent); **`grep`** (pattern, path, options: regex/ignore-case/max-results/
  files-with-matches — agent runs `rg` preferring `--json`, falls back to
  `grep -r`, returns framed match batches); **`find`** (name globs, path —
  agent runs `rg --files` or `find(1)`).
- 64 KiB cap per data frame; agent flushes per read.
- The agent writes **only frames to stdout**; diagnostics go to stderr
  (captured by the extension for its log).
- Host selection is a *local* concern: the extension picks the tunnel by the
  call's `host`; the protocol itself never mentions hosts.

### Agent (`pi-remote-agent`, Rust, on the remote)

- One static binary (`x86_64-unknown-linux-musl`); subcommands: `serve`,
  `--version`. One independent process per host.
- tokio + minimal deps; **no SSH library** — SSH lives below it.
- `exec`: `bash -c <command>` with the request's cwd; timeout kills (TERM,
  then KILL after 5 s); output streamed as data frames; exit codes and signals
  per pi's contract (128+signum).
- `grep`/`find`: ripgrep preferred, GNU grep / `find(1)` fallback; when no
  search binary exists, a clear error — installing one is an opt-in step
  (compiling from source permitted as last resort, per the user), never a
  silent mid-search action.
- Concurrency: multiple in-flight operations, bounded (e.g. 32).
- stdin EOF → exit 0; SIGTERM/SIGINT → clean exit. Binds nothing; writes no
  files except itself.

### Extension (`agent/extensions/pi-remote/`, TypeScript, local)

- Layout per directory convention: `index.ts` (wiring), `lib.ts` (pure,
  tested: frame codec, settings shape, path policy, host routing,
  install/staleness logic, ownership self-check), its own `AGENTS.md`, and the
  Rust crate in a subdirectory (placement the builder's call; built binary
  cached under the extension dir, gitignored — the same binary is pushed to
  every host).
- **Config** (`settings.json` key `remoteAgent` via `lib/settings.ts`; project
  `.pi/settings.json` overrides per key, so per-project host sets work):

  ```json
  "remoteAgent": {
    "default": "dev",
    "hosts": {
      "dev":  { "remote": "user@devhost",  "remoteCwd": "/srv/a" },
      "prod": { "remote": "user@prodhost", "remoteCwd": "/opt/a" }
    }
  }
  ```

  A single host is a one-entry map; `default` names the primary (a one-entry
  map may omit it). No `remoteAgent.hosts` → inert.
- **Install flow** (`session_start`, async, notified) — per host:
  1. One ControlMaster connection per host for the whole flow
     (`ControlMaster=auto`, `ControlPath` scoped by user+host and **shared
     across pi processes on the machine**, bounded `ControlPersist`) —
     **one authentication per host per machine** even on FIDO2/MFA hosts:
     subagent children reuse the master instead of each re-handshaking
     (rev 5 correction — a per-process socket multiplied handshakes; agents
     remain channel-per-process, so none are orphaned).
  2. Local binary: build once when missing or stale (crate source newer than
     binary) for `x86_64-unknown-linux-musl`; cached under the extension dir;
     the same artifact is pushed to every host.
  3. Remote binary: `ssh host '<agent> --version'`; on mismatch, push via
     `ssh host 'umask 077 && mkdir -p ~/.pi-remote/bin && cat > …tmp &&
     chmod +x … && mv …'`, binary on stdin (atomic-ish replace; no scp
     dependency).
  4. Tunnel: spawn `ssh … user@host '~/.pi-remote/bin/pi-remote-agent serve'`,
     hold stdio, speak frames.
  5. Status line + notify listing each host's state:
     `remote: dev user@devhost:/srv/a · prod user@prodhost:/opt/a`.
- **Host selection & routing**: every routed tool gains an optional `host`
  parameter — an enum of the configured names, defaulting to the primary.
  pi-remote owns the `bash`/`write` registrations and extends their tool
  definitions' schemas (builder verifies the definition shape exposed by
  `createBashTool`/`createWriteTool`); the search tools carry the same
  parameter; `read`/`edit` carry it through the better-edit seam. codemode
  follows registered tools, so `tools.bash({ command, host })` works with no
  extra wiring.
- **Path policy (user decision, per target host)**: the session's local cwd
  is the shared coordinate system — a local path under `localCwd` maps into
  the *target host's* `remoteCwd` (string-replace, official-example
  semantics); the local agent dir (`~/.pi/agent` — skills, AGENTS.md,
  settings) and project `.pi` resource dirs **stay local reads** (they belong
  to the pi install, not the project); **any other out-of-root path errors
  loudly** with a clear message — never silently resolved on a remote.
- **System prompt**: mutate `event.systemPromptOptions.cwd` to the primary
  remote's cwd (corrected seam), and list the configured hosts (name +
  remoteCwd + which is default) in a prompt section so the model can pick a
  `host` (exact section seam — `customSections`/`systemPromptOptions` —
  builder verifies). `user_bash` (`!` commands) routes to the primary tunnel;
  a user command cannot carry a `host` parameter — noted, not fixed in v1.
- **Reconnect & failure isolation**: each tunnel respawns independently with
  exponential backoff; one host's tunnel being down errors only calls aimed
  at that host — never the others, never a local fallback; status line
  reflects per-host state.
- **Ownership self-check** (`session_start`): pi-remote verifies the effective
  implementations of the names it depends on are the remote-aware ones
  (sentinel in each tool's description/annotations); on conflict it **refuses
  remote mode with a clear error** and names the incumbent — never silently
  local.
- **Subagent children** (rev 5): herdr children are separate pi processes
  that load the same extensions and settings, so they inherit remote mode
  automatically — their `bash`/`write`/search/`read`/`edit`/`on_halt` route
  through their own tunnels. Stated consequences:
  - *Tunnel multiplication*: each child holds its own ssh children and its
    own agent processes per host (N hosts × M children). Agents are small
    and stdio-only, and children are crash-isolated — one child's tunnel
    dying never touches another's. Consolidation behind a shared local
    daemon is rejected-approach-2 territory — revisit only if it bites.
  - *Authentication*: children reuse the machine-scoped ControlMaster —
    no per-child handshakes.
  - *cwd mapping*: children default to the orchestrator's cwd, so the
    localCwd→remoteCwd mapping holds; a child spawned with a different cwd
    hits the loud out-of-root error by policy — it can never quietly work
    on the wrong machine.
  - *Local-execution agents conflict*: the Docker-based `verifier`,
    `git-hooks`, and `changed-files` need the local machine/tree; with
    remote mode on their assumptions break loudly, not silently. Policy:
    remote projects verify **tunnel-native** (the project's own test/build
    commands run on the remote host via bash/`on_halt`); the Docker-based
    verifier serves local projects. Configure `remoteAgent` **per project**
    (`.pi/settings.json`) — a global key would drag every session, including
    local-only ones, into remote mode.

### Vendored pi-better-edit (read/edit on remote I/O)

- Source: `github.com/Rianico/pi-better-edit` v2.22.3 (identical to the
  installed npm copy; MIT). Vendored as a local extension
  (`agent/extensions/pi-better-edit/` or a local package source — the builder
  probes what pi accepts; deps `diff`, `file-type`, `unbash`, `xxhash-wasm`,
  optional `web-tree-sitter` must resolve from the vendored location).
- **Seam**: its `index.ts` gains an operations provider — when `remoteAgent`
  is configured, `read`/`edit`/`undo_last_edit` accept an optional `host`
  parameter and run on that host's tunnel I/O; otherwise unchanged local
  behavior. Undo keeps working against remote files because the seam covers
  read + write.
- **Undo keying**: undo records are keyed by `(host, path)` — the same local
  path on two hosts is two different files, and undo must never restore
  across hosts.
- The vendored copy carries provenance + local-modification notes in its
  `AGENTS.md`; upstream updates are re-applied by diffing (builder's call on
  cadence).
- **Settings change (user-visible)**: `npm:pi-better-edit` is removed from the global `settings.json` `packages` list as part of this deliverable (approved via this design). **Order (probe-measured)**: the npm copy is removed *before* the vendored copy registers `read`/`edit` — co-registration is a fatal load error — and both land in one deployment; the intervening no-owner window is harmless (built-in `read`/`edit` serve). The search family's package may also need toggling for remote work — documented, applied only with explicit confirmation.

### on_halt — remote watch; sleep's host-independence (rev 4)

- **on_halt remote mode**: when `remoteAgent` is configured, the watched
  command runs through the target host's tunnel (`exec` op; optional `host`
  parameter, default primary) instead of a local `spawn`. The state machine
  is unchanged: outcome classification (`success`/`error`/`timeout`), watch-id
  grammar, bounded head+tail capture (fed from the tunnel's streaming data
  frames), 24 h timeout ceiling. Timeout enforcement rides the tunnel: the
  watch's timeout is passed as the exec `timeoutSec` (agent-side TERM→KILL),
  and the wake message names the host. Without remote config, on_halt is
  exactly today's local behavior.
- **Why not a local spawn in remote mode**: watching a local process while
  the session is remote is the same silent-local hazard as local command
  execution — a 24 h `make` watched on the wrong machine reports the wrong
  outcome. Hence routing, with the loud-failure rule applying to a down host
  (the watch errors; it never quietly falls back to local).
- **sleep**: a pure local timer — no process, filesystem, or network
  touchpoint — so it is host-independent and unchanged in remote mode. Its
  edge-triggered early-wake polls pending messages, so an `[on_halt]` wake
  from a remote watch ends a sleep early exactly as it does for local
  watches. `sleep-guard` operates on bash command strings and is likewise
  host-independent.
- **Shared tunnel module**: on_halt joining the consumer list settles the
  design's open placement question — the pure tunnel module (ssh spawn +
  frame codec + host registry, no pi imports) fits `agent/extensions/lib/
  remote-tunnel.ts`, shared by pi-remote, the vendored better-edit, and
  on_halt without violating the lib/ convention (builder confirms).


### Search tools — ownership resolution (probe first)

The search names (`grep`/`find` or `ffgrep`/`fffind`, mode- and overlay-
dependent) are currently owned by the fff family. Routing them remotely
requires exactly one owner per name, and that owner must be remote-aware in
remote mode. Candidates, in order of preference:

1. **pi-remote registers the remote search tools and wins the names** — if
   the probe shows pi-remote loads before package extensions, this is
   deterministic; otherwise the conflicting package is toggled off for remote
   work (settings change, user-confirmed) and the self-check enforces.
   **Probe verdict (2026-12-12)**: confirmed for the built-in names — `grep`/`find` are locally winnable unconditionally; `ffgrep`/`fffind` are package-owned (fatal to co-register) and are therefore *deactivated*, never registered by pi-remote.
2. **Vendor the fff family locally with a seam** — the bigger hammer: pi-fff
   is an indexing search engine (frecency, cursors, home-dir scanning), so
   vendoring means replicating that machinery remotely. Prefer candidate 1
   unless the probe rules it out.

Mandate either way: in remote mode no local-reading search tool may remain
active; `pi.setActiveTools` pruning must re-apply after pi-fff's
`session_start` pass (and after `/reload`, per its #855 stale-name handling).


### The environment axis (rev 6)

An explicit **environment** sits above the per-call `host`: `local` — the
machine pi runs on, the UNCONDITIONAL default (decision 1: NO settings key,
no migration, no notify; a configured `remoteAgent` starts local) — or a named
host from `remoteAgent`. The state is per-pi-process module state
(`lib/remote-env.ts`); `currentEnvHost()`'s `undefined` is the local signal
every consumer understands (the ops gate, `remoteEnabled`, the on-halt
watchdog pick).

- **The switch** (decision 2): the orchestrator moves the environment with the
  `set_environment` tool; the human with `/remote-env user@host
  /path/to/dir` (or `/remote-env local`). A remote target is gated behind its
  tunnel's readiness BEFORE the move; an optional `cwd` moves the target's cwd
  as part of the switch. The switch republishes `PI_REMOTE_ENV` +
  `PI_REMOTE_CWD`, changes the active set, and re-renders the status line.
- **Routing**: every routed tool resolves `params.host ?? currentEnvHost()`.
  The per-call `host` parameter survives as a ONE-CALL override — it never
  moves the environment, and a switch never changes a tool registration. A
  local environment runs pi's built-in LOCAL ops (the local branch never
  touches the tunnel gate); `user_bash` rides the environment (undefined
  locally). `opsFor`'s `host ?? cfg.default` is intentionally unchanged — the
  environment is resolved one layer up, in the tools.
- **Descendants**: a subagent inherits its parent's environment through
  `PI_REMOTE_ENV` (the `PI_REMOTE_CWD` pattern), validated against the child's
  config at `initEnv` — a var naming no known host falls back to local.
- **Context-awareness, three channels**: (a) dynamic-prompt renders a
  `## Environment` section — measured: the forced prompt SUPPRESSES the
  sections pi-remote writes, so dynamic-prompt renders it itself, read from
  the env modules (not from `event.systemPromptOptions.sections` — the
  extension load order is unmeasured); pi-remote keeps writing
  `sections["remote_agents"]` for a plain pi install. (b) The footer status
  line carries the `env:` token. (c) An `[env …]` line is appended to every
  routed tool result — bash/write/grep/find AND the vendored read/edit/undo
  (decision 4).
- **The board** (decision 3): the states file's schema v3 carries the writer's
  `env`; the merge marks the host a live session works in with `here` — the
  kanban board's `(here)`.

## Security

- All traffic rides inside SSH connections; agents bind **nothing** (stdio
  only) — no ports, no tokens, nothing for other remote users or processes to
  reach.
- Auth is the user's existing SSH keys/agent; nothing secret is stored or
  transmitted. ControlMaster sockets are 0600, session-scoped, cleaned up.
- Remote binaries land user-owned (`~/.pi-remote/bin`, umask 077) and are
  replaced atomically.
- Agents execute as the SSH user on their host — the same trust as the user's
  own SSH sessions. A host's configuration therefore fully determines what
  that tunnel can touch; the `host` parameter never widens it.

## Decisions (builder's call, stated)

- **stdio refinement of the user's "SSH forward" pick** — same guarantees,
  minus the listener (flagged in rev 1; carried forward).
- **Multi-remote map schema** (`default` + `hosts`); a single host is a
  one-entry map; project-level `.pi/settings.json` overrides give per-project
  host sets (rev 3).
- **Shared local coordinate system**: the session's local cwd maps into each
  host's `remoteCwd`; the `host` parameter selects the destination (rev 3).
- **`host` parameter on every routed tool** (schema extension of the
  registrations pi-remote owns; better-edit seam carries it for read/edit),
  defaulting to the primary; `user_bash` routes to the primary (rev 3).
  (rev 6: superseded by the environment axis — routing follows the current
  environment; `host` is a one-call override; `user_bash` rides the
  environment.)
- **Per-tunnel lifecycle and failure isolation**: one host down errors only
  that host's calls (rev 3).
- **Undo keyed by `(host, path)`** (rev 3).
- **Remote on_halt watches** (rev 4): watched commands run through the target
  host's tunnel; the wake contract is unchanged and names the host. A down
  host errors the watch (loud), never a silent local spawn.
- **sleep stays host-independent** (rev 4): pure local timer; its early-wake
  already picks up remote on_halt wakes; sleep-guard is string-level and
  host-independent.
- **Shared tunnel module** lands in `agent/extensions/lib/remote-tunnel.ts`
  (rev 4 hint; builder confirms) — one pure implementation for pi-remote,
  the vendored better-edit, and on_halt.
- **Machine-scoped ControlMaster** (rev 5): ControlPath by user+host,
  shared across pi processes, bounded ControlPersist — one authentication
  per host per machine; children reuse it; agents stay channel-per-process.
- **Subagent policy** (rev 5): children inherit remote mode through their
  own tunnels; remote projects verify tunnel-native (project checks run on
  the remote); agents needing local execution belong in local-mode sessions;
  `remoteAgent` is configured per project, not globally.
- **ControlMaster shared socket per host** for install + serve: one
  authentication per host for the whole flow (MFA/FIDO-safe).
- **Corrected cwd seam**: `systemPromptOptions.cwd` mutation, not string
  replacement (verified no-op otherwise); hosts listed via a prompt section
  (exact seam for the builder to verify).
- **Exec error contract**: `aborted` / `timeout:<secs>` throws, 128+signum for
  signals (verified in `core/tools/bash.js`).
- **Ownership self-check with loud refusal** — the design's answer to
  first-wins being silent.
- **Probe first**: load order and the live tool-set winners (including the
  Pi-Bolt overlay) are settled by a throwaway probe extension before the
  search/better-edit wiring is built.
- **x86_64-unknown-linux-musl** pinned for v1 (user-confirmed platform);
  aarch64/macOS later if ever needed.
- **Search binary order**: ripgrep → GNU grep → clear error; compile-from-
  source install is opt-in, per the user's answer.
- Stateless exec (explicit cwd per command) as the v1 default.
- Fail loudly; never fall back to local execution or silent remote resolution.
- Agent lifetime == tunnel lifetime; no remote daemon lifecycle.
- bash required on the remote; exec runs `bash -c`.
- NDJSON + base64 framing, 64 KiB chunks, id-tagged concurrency.
- Push via `cat` over ssh with tmp+mv replace.
- Inert without config; status line while active; no `/remote` command in v1.
- **The environment axis** (rev 6, user decisions binding): (1) NO
  `remoteDefault` key — a new session is always local first; (2) `/remote-env
  user@host /path/to/dir` (human) + `set_environment` (tool); (3) the board
  marks the current environment (`here`, states schema v3); (4) the vendored
  read/edit/undo results carry the `[env …]` line too (a vendored-copy diff is
  accepted).

## What's left to the builder

- The probe (load order + live winners) and the resulting search-ownership
  mechanism.
- Tool-definition schema extension: the exact shape `createBashTool`/
  `createWriteTool` expose for editing the parameters schema (and the same
  for the search tools' registrations).
- Prompt-section seam for the host list (`customSections` vs
  `systemPromptOptions`) — verified against the installed types.
- better-edit seam design: how the vendored copy obtains per-host tunnel
  operations (shared module placement — `lib/remote-tunnel.ts` hits the
  "lib/ imports no pi package" convention only if the operations types are
  structural; a `pi-remote/` subdirectory import crosses extension boundaries)
  and its dependency resolution from the vendored location.
- Exact `grep`/`find` op schema and result mapping onto the search tools'
  semantics (regex detection, filters, limits).
- Frame schema constants (error shape, chunk cap, concurrency bound); crate
  placement; cargo build settings; ssh spawn option values; per-host
  ControlMaster socket naming; log location; first-build UX and
  build-failure surface.

## Verification

- **Probe** (before building): scratch extension prints the winning
  implementation per tool name and the extension load order; settles search
  ownership and confirms the self-check sentinel approach.
- **Rust**: unit tests for the framing codec, exec timeout/exit/signal
  semantics, grep/find invocation + output parsing; `cargo test`.
- **TS**: `lib.ts` pure functions via `bun:test` per convention (codec mirror,
  multi-host settings shape, host routing, staleness, path policy incl. local
  exceptions and loud out-of-root errors, ownership self-check logic);
  `tsc -p tsconfig.json`.
- **E2E spike**: Docker sshd container(s) — install flow, exec echo/exit
  codes, file round-trips, timeout and cancel, grep/find ops against a known
  tree, kill-the-agent → reconnect, self-check refusal when an incumbent
  wins. **Multi-host**: two hosts (two containers or two homes) — `host`
  parameter routing, per-host failure isolation (one tunnel down, the other
  keeps serving), and undo never restoring across hosts.
- **better-edit remote round-trip**: read/edit through the tunnel with hash
  anchors stable across a remote edit; `undo_last_edit` restores remote
  content.
- **on_halt remote watch**: watch a long-running remote command (sleep in a
  container), confirm the `[on_halt]` wake carries the remote outcome and the
  host name; a down host errors the watch loudly (no silent local spawn); a
  sleep in progress wakes early on the remote watch's steer message.
- **Subagent round-trip**: a child process in remote mode routes a bash call
  through its own tunnel and receives its own on_halt wake; killing one
  child's tunnel leaves another child's tunnel unaffected.
- **Manual**: the user runs a real pi session against their hosts.