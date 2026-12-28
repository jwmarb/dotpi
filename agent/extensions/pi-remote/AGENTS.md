# pi-remote — routed `bash`/`write`/`grep`/`find`/`ls` with a `host` parameter, the Rust wire agent, and the Docker-sshd e2e

The extension half of pi-remote: `index.ts` re-registers the built-in `bash`, `write`, `grep`, `find` and `ls`
with an optional `host` parameter and routes every call by the CURRENT ENVIRONMENT (`../lib/remote-env.ts`) —
a remote environment through the per-host tunnels (`../lib/remote-tunnel.ts`, the single policy gate, no silent
local fallback), a local environment through pi's built-in local ops. The shared library (`remote-env.ts`,
`remote-tunnel.ts`, `remote-config.ts`, `remote-protocol.ts`, `tunnel-states.ts`, `session-env.ts`,
`footer-cwd.ts`) lives in `../lib/` (`agent/extensions/lib/`, owned by the extensions tier — imported as
`../lib/*.js`, never restated here). `rust/` is the agent crate; its built musl binary is committed at
`bin/pi-remote-agent`. The extension is inert without `remoteAgent.hosts`.

## WHERE TO LOOK

| Question | Answer |
|---|---|
| Extension entry + lifecycle | `index.ts:1225` factory; config read once at import (`:162`); inert path `:1238` (malformed-config report-only `session_start` `:1230-1236`); tools registered `:1258-1264` (including `ls`); handlers `session_start` `:1266`, `before_agent_start` `:1320`, `user_bash` `:1361`, `session_shutdown` `:1367` |
| Tool registrars | `registerBash` `index.ts:554`, `registerWrite` `:588`, `registerGrep` `:613`, `registerFind` `:705`, `registerLs` `:777` — pure `ls.ts` formatter `formatLsEntries` (`:36`, no I/O, no ops adapter; entry cap floors the requested limit and clamps to at least one, pi 1.10/1.11) |
| Env switch + self-check | `switchEnvironment` `index.ts:951`, `applyActiveSet` `:351`, `runSelfCheck` `:538`; `registerSetEnvironment` `:1096` / `registerRemoteEnvCommand` `:1152`; `OWNED_HERE` `:323`, `OWNED_SEARCH_NAMES` `:326` |
| Local helpers | `remote-exec.ts` (`execRemoteHome`, `remoteExecCwd` — home validity via shared `isValidRemoteHome` in `../lib/remote-config.ts`), `autocomplete.ts` (`wrapRemoteAutocompleteProvider`, `hasAtPrefix`); `envLine` (`index.ts:368`) stamps `[env …]` on routed results |
| Remote resource view | `resource-view.ts` — `registerRemoteResourceViewProvider` (`:561`), `createRemoteResourceProvider` (`:567`), remote-B resource discovery/merge; registered at `index.ts:1253` before the routed tools. Suites: `resource-view.test.ts`, `resource-view-lifecycle.test.ts`, `remote-resource-policy.test.ts`, `resource-read.test.ts`, `e2e/resource-view.test.ts` |
| Rust agent | `rust/src/` — `main.rs:18` `main`, `serve` `:116`; modules `codec.rs`, `cwd.rs`, `dispatch.rs`, `exec.rs`, `fs.rs`, `search.rs`. `PROTOCOL_VERSION` 4 (`codec.rs:27`), `AGENT_VERSION` `"0.4.0"` (`:35`), `KNOWN_OPS` 12 ops (`:58`, including `readdir`), mirrored in `../lib/remote-protocol.ts` |
| e2e harness | `e2e/run.sh` (five Docker sshd hosts on ports 2222–2226, last a password host), `e2e/*.test.ts`, `e2e/sshd.Dockerfile`, `e2e/README.md` — including `ls` over real tunnels (`e2e/env.test.ts`: remote-absolute/local-display/`ctx.cwd`, empty/missing/file, limit/truncation incl. `limit: 0` and `limit: 2.9`), classified `readdir` metadata, oversized-response tunnel survival with a fresh `RemoteOps.ping()`, the present-foreign-`ls` self-check refusal (`e2e/serve.test.ts`), and remote `.pi`/`agent` classification driven through the registered `ls` tool with local-A/remote-B and file-URL cases (`e2e/policy.test.ts`) |

## CONVENTIONS (local)

- **Ownership sentinel + self-check.** Every routed description carries `SENTINEL`; the check re-runs on `session_start` AND every `before_agent_start`. An incumbent winning a routed name refuses the mode loudly, naming each source path (the edit trio included); a passing re-check lifts the refusal. A name absent from the `getAllTools()` winner rows is ignored (a filtered result may omit it) — only a present winner lacking `SENTINEL` is reported.
- **Classified `ls`.** `registerLs` classifies with the pure `resolveLsPath` (`../lib/remote-config.ts`) into an `LsPath` before any read: explicit local config roots (`agentDir`, project `.pi`) win first, then containment in the live remote cwd (sent unchanged), then the `localCwd` display mapping via `mapPath`; relative paths join in the namespace `ctx.cwd` selects (absent ⇒ live remote cwd), and `~` expands against the remote home only. Absolute classification uses dual normalization — host flavor for local roots/`mapPath`, POSIX flavor for remote containment — so win32 backslashes never enter POSIX containment; on POSIX a backslash is a filename character, not a separator. `file://` inputs decode via `fileURLToPath` before classification (malformed URLs are loud errors), and win32 `~\` expands against the POSIX remote home. Home validity is the shared `isValidRemoteHome` (single-line absolute POSIX): an invalid/multiline cached home triggers the `execRemoteHome` fallback, whose signal is forwarded and whose abort rejects the call with `Operation aborted`; the remote execution is abort-raced (checks before home lookup, before and after `readdir`, no wire cancel for `readdir`). A joined remote path is never rerun through `mapPath` or the local-config check, and a `..` escaping the live remote cwd or a local exception root is a loud error. `RemoteOps.readdir` fails closed on malformed classified input before any I/O (kind must be `local`/`remote` with a string absolute path — remote POSIX, no NUL/CR/LF), matches the classified `LsPath` kind directly — a remote path rides one `readdir` frame unchanged, a local exception reads locally — with no per-entry remote stats. `RemoteOps.ping()` sends a fresh wire `ping` validated against protocol/agent version.
- **Routing.** Every routed call resolves `params.host ?? currentEnvHost()`; `host` is a one-call override that never moves the environment; a down/refused tunnel throws, never falls back locally.
- **Environment axis.** `local` is the unconditional default (no settings key); the switch is gated on tunnel readiness (`opsFor(name).cwd()`), republishes `PI_REMOTE_ENV`/`PI_REMOTE_CWD` and the states file, and is announced via `SESSION_ENV_EVENT` (the `sessions` extension tags the live session). Descendants inherit via `PI_REMOTE_ENV`, validated at `initEnv`. `/remote-env user@host [path]` defaults the omitted path to the remote user's home.
- **Search mandate.** In a remote environment the fff search family is deactivated via `pi.setActiveTools` (on `pi`, never on `ctx`); in a local environment the saved set is restored — only what pi-remote itself pruned (a sibling's `session_start` pruning always lands before the capture).
- **Cwd lifetime.** The agent's cwd is process memory (`AgentCwd(Mutex<PathBuf>)`, `cwd.rs:20-22`) and dies with the agent; reconnect replays the extension's mirror (`HostTunnel.cwd`), descendants seed from `PI_REMOTE_CWD`. `trackCwd` reads the command text: last `cd` wins, `cd -`/`$VAR`/subshell untracked + notice.
- **Reconnect is transport-only and endpoint-only.** Auth / host-key / protocol / build failures stay `down` with no timer; `failTunnel` rejects pending ops and nothing is replayed (callers re-issue). Timers and in-flight installs are generation-owned; a stale `ControlPath` is unlinked only after two explicit `not_running` checks (tri-state via `ssh -O check`); no `ssh -N` master and nothing kills the shared ControlMaster (`ControlPersist=1800`). Backoff 1 s doubling to 30 s, reset on a successful `ping`.
- **Lazy install.** The musl binary is built only when the version probe mismatches (a matching remote is adopted); a host that cannot build gets the remedy message, never a raw `spawn cargo ENOENT`. Windows OpenSSH mux noise (`mux_client_request_session: read from master failed`) is confirmed with `ssh -O check`.
- **Payloads + blocking work.** A file over the single-frame cap rides `data` frames (C1); blocking fs/search runs on `spawn_blocking` (W10); `opFrame` defaults a 120 s op timeout and `grep`/`find` send a wire `cancel` frame on abort (W11); `write_file` writes atomically via a `create_new` temp. `readdir` is the bounded-response exception: `respond_bounded` serializes the actual frame and sends it only when the complete encoded buffer fits `MAX_FRAME_BYTES` (1 MiB); an over-cap result or error is replaced by one fixed-size `bad_request` frame (`readdir response exceeds the 1048576-byte frame cap`) — never a partial or oversized frame — and the tunnel survives it.
- **Subagent policy.** Children are separate pi processes that hold their own tunnels (machine-scoped ControlMaster, hashed on the ssh target) and inherit the orchestrator's environment through the explicit herdr handoff of `PI_REMOTE_ENV` and `PI_REMOTE_CWD` (each entry as an explicit `--env` argument; `PI_REMOTE_CWD` is the per-host cwd map the child seeds from, not a single cwd). `subagent.environment` can select a different `local`/configured-host environment for one launch without moving the parent — omitted, the child inherits the parent's environment. `set_environment` and `/remote-env` are the parent movers; neither `subagent.environment` nor routed per-call `host` overrides move the parent. `remoteAgent` belongs per project (`.pi/settings.json`) — a global key would drag local-only sessions into remote mode. Agents needing local execution (Docker `verifier`, `git-hooks`, `changed-files`) belong in local-mode sessions.
- **Visible env.** The `[env …]` line (`envLine`, `index.ts:368`; `stampEnvLine` belongs to `pi-better-edit`) rides every routed result; the footer carries the `env:` token; `dynamic-prompt.ts` renders the `## Environment` section (pi-remote writes `remote_agents` only for a plain pi install). `user_bash` rides the current environment (local returns `undefined`, `:1361-1365`).

## COMMANDS

```sh
bash agent/extensions/pi-remote/e2e/run.sh                    # five-container Docker sshd harness (ports 2222-2226); self-skips without Docker
PI_REMOTE_E2E=1 bun test agent/extensions/pi-remote/e2e/      # e2e suites
cd agent/extensions/pi-remote/rust && cargo test              # codec/exec/fs/dispatch/search unit tests
PATH="$HOME/.cargo/bin:$PATH" cargo build --release --target x86_64-unknown-linux-musl   # rustup is --no-modify-path here
cd agent/extensions/pi-remote && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
```

- `rust/Cargo.toml` says `version = "0.1.0"` while the wire `AGENT_VERSION` is `"0.4.0"` (`codec.rs:35`) — the wire constant is the source of truth.
- `tsconfig.json` has `include: ["index.ts"]` and `typeRoots: ["../subagent-herdr/node_modules/@types"]`: `remote-exec.ts`, `autocomplete.ts`, `ls.ts`, `resource-view.ts` and all tests are not typechecked by this scope.
- `e2e/run.sh` is POSIX-only (pgrep/pkill, socket cleanup); it does not run on Windows.

## ANTI-PATTERNS

- Hardcoding local paths instead of `../lib/*` for the shared routing library — this tier imports it.
- A silent local fallback, or classifying a remote `done` exit code (including 255) as a tunnel failure.
- A generic text veto on `cargo`: build failures use their typed `cannotBuild` path, not pattern matching.
- Adopting an `internal` error as a missing directory (`not_found`/`bad_request`/`not_a_directory`/`is_a_directory` are the coded path refusals).
