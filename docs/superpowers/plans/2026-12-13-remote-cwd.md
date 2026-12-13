# pi-remote dynamic-cwd / list-targets revision — implementation plan

**Goal:** a dynamic, agent-owned remote cwd (a new `cwd` op the extension drives), a
list-of-targets `remoteAgent` config with key-then-password ssh auth, and the rev-5 inherit-only
subagent cwd policy. The agent's cwd lives in the agent process (per-host, dies with the tunnel);
the extension keeps an in-memory mirror for the prompt/status line and reconnect replay; the
states file carries it as a display mirror only.

## User decisions (binding)

1. **Legacy config: MIGRATE** — the old map shape (`{hosts:{dev:{remote,remoteCwd}}}`) is read
   with `remoteCwd` as the initial/seed cwd (not a loud break). A silent drop would write every
   file to the ssh login dir.
2. **cd detection: PARSE** (`trackCwd`) — the agent can't observe a child's cd, so the extension
   decides the cwd from the command text: last cd wins, `cd -`/`$VAR`/subshell → untracked + a
   printed notice, never a guess.
3. **Subagent inherit: PI_REMOTE_CWD env** — descendant-only; the child seeds its agent's cwd from
   it at connect. No store.
4. **Names: host part** (`user@host` → `host`, `-2`/`-3` suffixed on collision).
5. The planner's defaults (accepted): the unresolvable-cd notice; `SSH_ASKPASS` (not sshpass —
   not installed, leaks to `ps`, wants a pty); the `default` key dropped (first element = primary);
   the states file keeps a `cwd` (display mirror, schema v2).

## Two findings (the executor must hold)

- **The "query the agent after a cd" framing can't work**: `exec` spawns `bash` as the agent's
  *child* with `.current_dir(req.cwd)` (`rust/src/exec.rs:252-277`), so a command's cd never moves
  the agent. The extension must *decide* the cwd from the command text (`trackCwd`) and push it.
- **The cwd dies with the agent** (the user's requirement): a new pi session starts at the agent's
  launch dir, not the last cwd. Nothing writes the cwd to disk. The reconnect replay (step 5) is
  the consequence.

## Architecture

The agent's cwd is process memory (`AgentCwd(Mutex<PathBuf>)`, seeded from `std::env::current_dir()`,
`set_current_dir` on a set). The extension mirrors it per-host in `HostTunnel.cwd` (for the prompt /
status line + reconnect replay). The states file carries `cwd` as a display mirror (schema v2). The
`cwd` op: get (no `set`) answers the current cwd; set (with `set`) moves it and answers the new cwd
(one round trip). `PROTOCOL_VERSION` 2→3, `AGENT_VERSION` 0.2.0→0.3.0 (the ping check + the
version-line probe refuse a stale agent, so the musl rebuild + push is automatic). The internal
shape stays `RemoteConfig.hosts: Record<name, RemoteHostConfig>` (derived from the list, insertion
order = list order); only the settings file becomes a list.

## Tasks

### 1. `rust/src/codec.rs` — the `cwd` op on the wire
`KNOWN_OPS` → `[&str; 11]` adding `"cwd"`. `Request::Cwd { id, set?: string }` (set absent = get).
`ResultBody::Cwd { cwd }` (the answer is the cwd AFTER the request, so a set confirms itself).
`PROTOCOL_VERSION` → 3, `AGENT_VERSION` → "0.3.0". TDD: round-trip + the version constants.
Verify: `cd agent/extensions/pi-remote/rust && cargo test codec`.

### 2. `rust/src/{main,dispatch,cwd}.rs` — the agent's cwd state
`AgentCwd(Mutex<PathBuf>)` seeded from `current_dir()`; `get`, `set(p)` (absolute required →
`bad_request`; canonicalize → `not_found`/`not_a_directory`; `set_current_dir`; store). Thread into
`spawn_op`/`handle`. The `Request::Cwd` arm in `request_id`. TDD: get, set+get, relative → bad_request,
missing → not_found, a file → is_a_directory; the follow-up ping's cwd agrees. Verify: `cargo test`
+ the musl release build (`PATH="$HOME/.cargo/bin:$PATH" cargo build --release --target x86_64-unknown-linux-musl`).

### 3. `lib/remote-protocol.ts` — the TS mirror
`PROTOCOL_VERSION` → 3, `AGENT_VERSION` → "0.3.0". `CwdRequest { id, op:"cwd", set? }` in the
`RequestFrame` union. `ResultFrame.cwd` already exists (the ping's) — reuse. `RemoteOps` gains
`cwd(): Promise<string>` + `setCwd(p): Promise<string>`. TDD: the round-trip + the version pin.
Verify: `bun test agent/extensions/lib/remote-protocol.test.ts`.

### 4. `lib/remote-config.ts` — the list config, the password, the dynamic base, the cd tracker
(a) `parseRemoteAgent` accepts an array of strings (`["joseph@devbox","ops:s3cr3t@prodbox"]`);
absent/[] → inert. `parseTarget(raw)` splits at the last `@`, the local part at the first `:` into
user/password. `RemoteHostConfig` = `{ name, target, password? }` — **remoteCwd deleted**; target is
the ssh argv destination (password stripped). `name` = the host part, `-2`/`-3` on collision.
`default` = the first element. **MIGRATE the legacy map** (decision 1): read `remoteCwd` as the seed
cwd. (b) `mapPath(cfg, host, absPath, base, home?)` — `base` is the target's current agent cwd
(the caller supplies it; the function stays pure); the out-of-root message names the live cwd +
the `cd` remedy. (c) `sshArgs` gains `auth?: "key"|"password"` (key = byte-identical to today);
password: no BatchMode, `PubkeyAuthentication=no PreferredAuthentications=password
NumberOfPasswordPrompts=1`. `askpassEnv(host, dir)` (SSH_ASKPASS + a 0600 `.pass` file under the
tunnel-states dir family, 0700, never /tmp). (d) `trackCwd(command, currentCwd, home)` — built on
`lib/shell-tokens.ts` (tokenize per segment, commandWord per segment); last cd wins; no arg/`~` →
home; absolute → normalized; relative → join+normalize; `-`/`$VAR`/`$(…)`/backticks/brace →
untracked; a subshell segment is not a move; null for no cd. `hostsPromptSection(cfg, cwds)` +
`statusLineText` read the mirror. TDD: the array shape + the migrate pin, the mapPath base pins
(two bases → two paths; the message names the base), the trackCwd cases, the sshArgs auth pins
(the password in neither argv nor the env keys). Verify: `bun test agent/extensions/lib/remote-config.test.ts`.

### 5. `lib/remote-tunnel.ts` — the tunnel is the cwd's client
`TunnelState`/`idleState`: `remoteCwd` → `cwd?`. `HostTunnel` gains `cwd?` + `home?`.
`RequestSpec` gains `{ op:"cwd"; set? }`. **Adopt/replay in `openServeChannel`** (after the ping,
before ready): cache `t.home`; if `t.cwd` is set (reconnect — a fresh agent), send `{op:"cwd",set:t.cwd}`
+ store; else send `{op:"cwd"}` + adopt. **`ensureMaster(t)`** in `installHost` between buildIfStale
and ensureRemoteBinary: spawn `ssh <key argv, "true">`; exit 0 → the master is up (no auth later);
exit 255 + `host.password` → write askpass.sh (0700) + the `.pass` (0600), retry with auth:"password"
+ the env; else failTunnel with firstLine(stderr). `stopAll` unlinks the pair. `buildOps`: the gate
uses `mapPath(cfg,h,p,t.cwd??"")` (throw naming the host if the cwd isn't established); `cwd()`/
`setCwd(p)` refresh the mirror. `remoteCwds()` + `remoteCwdOf(name)`. TDD: the reconnect sends a
`cwd set` with the pre-drop value; opsFor throws when the cwd isn't established; the auth sequence
(BatchMode exit-255 → a second spawn with PubkeyAuthentication=no + SSH_ASKPASS_REQUIRE=force; no
spawn argv contains the password). Verify: `bun test agent/extensions/lib/remote-tunnel.test.ts`.

### 6. `lib/tunnel-states.ts` + `kanban/lib.ts` — the display mirror's field
`TunnelHostState`/`StatesFile`/`MergedHost`/`readHostRow`: `remoteCwd` → `cwd?` (display mirror).
`TUNNEL_STATES_SCHEMA_VERSION` 1→2; a v1 reader must not show a fixed config base as a live cwd.
`kanban/lib.ts`: `HostInfo` + the row validator + `effectiveCwd` → the merged/default row's `cwd ?? localCwd`.
Verify: `bun test agent/extensions/lib/tunnel-states.test.ts agent/extensions/kanban/lib.test.ts`.

### 7. `pi-remote/index.ts` — the extension drives the cwd
`bashOperations` is the single funnel (registerBash's execute + user_bash). After `ops.exec` returns
exit 0 && !aborted && !timedOut, call `trackCwd(command, t.cwd, home)`; on `{cwd}` call
`ops.setCwd(newCwd)` + return a `cwdNotice` on the result; on `{untracked}` return
`{cwdNotice: "remote cwd not tracked: …"}`. `registerBash` appends the notice + cd guidance.
`searchRoot` passes the dynamic base to mapPath (via remoteCwdOf). `session_start`: the notify line
drops remoteCwd; publish `PI_REMOTE_CWD` on every cwd change (a remoteCwds() diff in onState +
after each setCwd). `before_agent_start`: `systemPromptOptions.cwd = remoteCwdOf(default) ?? localCwd`;
`sections["remote_agents"] = hostsPromptSection(cfg, remoteCwds())`; best-effort `void opsFor(name).cwd()`
refresh for the next run (never await). Subagent gate: honor `PI_REMOTE_CWD` (a child seeds t.cwd
from it at connect). Verify: `bun test agent/extensions/pi-remote/` + the tsc scope.

### 8. Docs
`AGENTS.md` rows 59-61 (the list shape, the dynamic-base mapPath, trackCwd, parseTarget/askpassEnv,
the key-then-password argv; the cwd op client, ensureMaster, remoteCwds, the states file as a display
mirror; schema v2). **No new lib module** (trackCwd/askpassEnv live in remote-config.ts, cwd.rs is a
rust module) → no new module-graph row. `pi-remote/AGENTS.md`: the op table gains `cwd` + the
lifetime rule. `e2e/README.md`: the fifth container + the list-shaped settings. Verify: the module-graph test.

### 9. `e2e/run.sh` — the harness config + a password host
The settings block → the list (`["agent@e2e-rg",…]`). A fifth container from a `password` variant
of sshd.Dockerfile (PasswordAuthentication yes, UsePam yes, a set password, no authorized_keys) on
:2226 + PASS_HOST/PASS_PORT + the HOST_NAMES/SOCKS entry + cleanup. bootChild's settings writer takes
`string[]`. Verify: `bash -n run.sh && PATH="$HOME/.cargo/bin:$PATH" bash run.sh` (the first run
pays the musl rebuild).

### 10. `e2e/{multi-host,policy}.test.ts` — re-pin to the dynamic base
The `hosts[X].remoteCwd` assertions → `opsFor(X).cwd()` equals `pwd`; prod's cwd differs from dev's;
no-host routing lands on the first target. The out-of-root pins assert the new message names the
live cwd + the cd remedy. Verify: `PI_REMOTE_E2E=1 bun test` under run.sh.

### 11. New e2e suite: `e2e/cwd.test.ts`
The spec's behaviour as live assertions: `opsFor(DEV).cwd()` after connect = the launch dir; a
`cd` + a later `opsFor(DEV).cwd()` = the new dir; the reconnect replay (kill + restart → the cwd is
restored); the subagent inherit (PI_REMOTE_CWD). Verify: under run.sh.

### 12. The whole-repo gate
`./scripts/check.sh` → green; the e2e → green; the cargo test → green. The final verification.

## Conventions

TDD (failing test → confirm fail → implement → confirm pass → commit); measured reality beats plan
text (a ruling in the receipt); the module-graph test (a new lib module needs a row — none here);
per-directory typecheck (`cd agent/extensions && tsc -p tsconfig.json`); the e2e is the integration
gate; path-scoped commits, flags before `--`.