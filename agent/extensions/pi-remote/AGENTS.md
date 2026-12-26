# pi-remote — routed `bash`/`write`/`grep`/`find` with a `host` parameter, the Rust wire agent, and the Docker-sshd e2e

The extension half of pi-remote: `index.ts` re-registers the built-in `bash`, `write`, `grep` and `find`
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
| Extension entry + lifecycle | `index.ts:819` factory; config read once at import (`:111`); inert path `:836`; tools registered `:844-847`; handlers `session_start` `:843`, `before_agent_start` `:887`, `user_bash` `:924`, `session_shutdown` `:930` (a report-only `session_start` at `:828` is the malformed-config branch) |
| Tool registrars | `registerBash` `index.ts:472`, `registerWrite` `:506`, `registerGrep` `:531`, `registerFind` `:623` |
| Env switch + self-check | `switchEnvironment` `index.ts:697`, `applyActiveSet` `:269`, `runSelfCheck` `:456`; `set_environment` / `/remote-env` registered `:848-849`; `OWNED_HERE` `:241`, `OWNED_SEARCH_NAMES` `:244` |
| Local helpers | `remote-exec.ts` (`execRemoteHome`, `remoteExecCwd`), `autocomplete.ts` (`wrapRemoteAutocompleteProvider`, `hasAtPrefix`) |
| Rust agent | `rust/src/` — `main.rs:18` `main`, `serve` `:115`; modules `codec.rs`, `cwd.rs`, `dispatch.rs`, `exec.rs`, `fs.rs`, `search.rs`. `PROTOCOL_VERSION` 3 (`codec.rs:27`), `AGENT_VERSION` `"0.3.0"` (`:35`), `KNOWN_OPS` 11 ops (`:58`), mirrored in `../lib/remote-protocol.ts` |
| e2e harness | `e2e/run.sh` (five Docker sshd hosts on ports 2222–2226, last a password host), `e2e/*.test.ts`, `e2e/sshd.Dockerfile`, `e2e/README.md` |

## CONVENTIONS (local)

- **Ownership sentinel + self-check.** Every routed description carries `SENTINEL`; the check re-runs on `session_start` AND every `before_agent_start`. An incumbent winning a routed name refuses the mode loudly, naming each source path (the edit trio included); a passing re-check lifts the refusal.
- **Routing.** Every routed call resolves `params.host ?? currentEnvHost()`; `host` is a one-call override that never moves the environment; a down/refused tunnel throws, never falls back locally.
- **Environment axis.** `local` is the unconditional default (no settings key); the switch is gated on tunnel readiness (`opsFor(name).cwd()`), republishes `PI_REMOTE_ENV`/`PI_REMOTE_CWD` and the states file, and is announced via `SESSION_ENV_EVENT` (the `sessions` extension tags the live session). Descendants inherit via `PI_REMOTE_ENV`, validated at `initEnv`. `/remote-env user@host [path]` defaults the omitted path to the remote user's home.
- **Search mandate.** In a remote environment the fff search family is deactivated via `pi.setActiveTools` (on `pi`, never on `ctx`); in a local environment the saved set is restored — only what pi-remote itself pruned (a sibling's `session_start` pruning always lands before the capture).
- **Cwd lifetime.** The agent's cwd is process memory (`AgentCwd(Mutex<PathBuf>)`, `cwd.rs:21-33`) and dies with the agent; reconnect replays the extension's mirror (`HostTunnel.cwd`), descendants seed from `PI_REMOTE_CWD`. `trackCwd` reads the command text: last `cd` wins, `cd -`/`$VAR`/subshell untracked + notice.
- **Reconnect is transport-only and endpoint-only.** Auth / host-key / protocol / build failures stay `down` with no timer; `failTunnel` rejects pending ops and nothing is replayed (callers re-issue). Timers and in-flight installs are generation-owned; a stale `ControlPath` is unlinked only after two explicit `not_running` checks (tri-state via `ssh -O check`); no `ssh -N` master and nothing kills the shared ControlMaster (`ControlPersist=1800`). Backoff 1 s doubling to 30 s, reset on a successful `ping`.
- **Lazy install.** The musl binary is built only when the version probe mismatches (a matching remote is adopted); a host that cannot build gets the remedy message, never a raw `spawn cargo ENOENT`. Windows OpenSSH mux noise (`mux_client_request_session: read from master failed`) is confirmed with `ssh -O check`.
- **Payloads + blocking work.** A file over the single-frame cap rides `data` frames (C1); blocking fs/search runs on `spawn_blocking` (W10); `opFrame` defaults a 120 s op timeout and `grep`/`find` send a wire `cancel` frame on abort (W11); `write_file` writes atomically via a `create_new` temp.
- **Subagent policy.** Children are separate pi processes that inherit remote mode and hold their own tunnels (machine-scoped ControlMaster, hashed on the ssh target); a child inherits the orchestrator's cwd via `PI_REMOTE_CWD`. `remoteAgent` belongs per project (`.pi/settings.json`) — a global key would drag local-only sessions into remote mode. Agents needing local execution (Docker `verifier`, `git-hooks`, `changed-files`) belong in local-mode sessions.
- **Visible env.** The `[env …]` line (`stampEnvLine`) rides every routed result; the footer carries the `env:` token; `dynamic-prompt.ts` renders the `## Environment` section (pi-remote writes `remote_agents` only for a plain pi install). `user_bash` rides the current environment (local returns `undefined`).

## COMMANDS

```sh
bash agent/extensions/pi-remote/e2e/run.sh                    # five-container Docker sshd harness (ports 2222-2226); self-skips without Docker
PI_REMOTE_E2E=1 bun test agent/extensions/pi-remote/e2e/      # e2e suites
cd agent/extensions/pi-remote/rust && cargo test              # codec/exec/fs/dispatch/search unit tests
PATH="$HOME/.cargo/bin:$PATH" cargo build --release --target x86_64-unknown-linux-musl   # rustup is --no-modify-path here
cd agent/extensions/pi-remote && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
```

- `rust/Cargo.toml` says `version = "0.1.0"` while the wire `AGENT_VERSION` is `"0.3.0"` (`codec.rs:35`) — the wire constant is the source of truth.
- `tsconfig.json` has `include: ["index.ts"]` and `typeRoots: ["../subagent-herdr/node_modules/@types"]`: `remote-exec.ts`, `autocomplete.ts` and the tests are not typechecked by this scope.
- `e2e/run.sh` is POSIX-only (pgrep/pkill, socket cleanup); it does not run on Windows.

## ANTI-PATTERNS

- Hardcoding local paths instead of `../lib/*` for the shared routing library — this tier imports it.
- A silent local fallback, or classifying a remote `done` exit code (including 255) as a tunnel failure.
- A generic text veto on `cargo`: build failures use their typed `cannotBuild` path, not pattern matching.
- Adopting an `internal` error as a missing directory (`not_found`/`bad_request`/`not_a_directory`/`is_a_directory` are the coded path refusals).
