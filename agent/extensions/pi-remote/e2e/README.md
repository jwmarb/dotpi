# pi-remote e2e — Docker sshd harness (plan Tasks 13 + 14)

End-to-end tests for the pi-remote tunnel stack: the TypeScript side
(`agent/extensions/lib/remote-{protocol,config,tunnel}.ts`) against the real
Rust agent (`agent/extensions/pi-remote/bin/pi-remote-agent`) over real ssh,
in Docker sshd containers on this machine.

## Run it

```sh
bash agent/extensions/pi-remote/e2e/run.sh
```

That is the whole interface. The harness:

1. rebuilds `bin/pi-remote-agent` **only** when it is missing or the crate
   sources are newer than it (the tunnel's build-if-stale rule; the build
   needs `PATH="$HOME/.cargo/bin:$PATH"` — rustup is installed
   `--no-modify-path` on this host, see `../AGENTS.md`);
2. builds `sshd.Dockerfile` three ways — `pi-remote-e2e-sshd:rg` (the ripgrep
   host), `pi-remote-e2e-sshd:norg` (ripgrep removed) and
   `pi-remote-e2e-sshd:pw` (the password variant: `PasswordAuthentication
   yes`, `UsePAM yes`, no authorized_keys);
3. starts **five** containers on `127.0.0.1:2222` (rg) / `:2223` (norg) /
   `:2224` (dev) / `:2225` (prod) / `:2226` (pass) — the ports are pinned by
   the plan; a busy port fails loudly rather than renumbering. The image
   creates `/srv/e2e-dev` / `/srv/e2e-prod` on every host: the dynamic base
   is per-host process memory now, so those dirs are the destinations the
   cwd suites move a tunnel into, not configuration.
4. generates a throwaway ed25519 key and a throwaway ssh config (five
   aliases — the alias IS the host name, the list settings name each host by
   its target's host part), seeds `authorized_keys` (0600, owner `agent`) in
   the four key hosts — the pass container gets NONE, so its key attempt
   fails 255 and ensureMaster's askpass retry is the only way in;
5. writes a temp project `.pi/settings.json` as the LIST shape
   (`["agent@rg", "agent@norg", "agent@dev", "agent@prod",
   "agent:e2e-pass@pass"]` — the first element is the primary, the
   `user:password@host` element is the password host), and exports
   `PI_REMOTE_E2E=1`, `PI_CODING_AGENT_DIR=<temp agent dir>`,
   `PI_REMOTE_E2E_PROJECT`, `PI_REMOTE_E2E_SSH_CONFIG`;
6. runs `PI_REMOTE_E2E=1 bun test agent/extensions/pi-remote/e2e/`;
7. tears everything down on **every** exit path (trap): containers, temp
   dirs, and the ControlPath sockets + master processes of the e2e hosts
   (the harness owns those masters — the production "never `-O exit` a
   shared master" rule is about live pi sessions).

## Requirements

- a running Docker daemon **and** the `docker` CLI (`run.sh` builds and
  starts the containers, and the reboot-style test drives `docker stop` /
  `docker start` on the fixed `pi-remote-e2e-dev` container name), `bun`,
  `ssh`/`ssh-keygen` clients with ControlMaster/`ControlPath` support;
- a **POSIX host** for the harness and the reboot-style test: `run.sh` is
  bash, the suites use `pgrep`/`pkill` on `ControlPath` sockets
  (`/tmp/pi-remote-*.sock`) and `execSync("docker …")` — Windows has no
  `pgrep`/`pkill` or POSIX socket cleanup (the unit-level stale-`ControlPath`
  pins are `skipIf(process.platform === "win32")` for the same reason), so
  this test does not run there;
- free ports 2222–2226 on 127.0.0.1;
- cargo with the `x86_64-unknown-linux-musl` target — only consulted when the
  agent binary is missing or stale.

## The five hosts

- **`rg`** — ripgrep installed: the preference-order engine for `grep`/`find`.
- **`norg`** — ripgrep removed: exercises the GNU `grep -rn` / `find(1)`
  fallbacks end-to-end, and the `no_search_binary` error (a `PI_REMOTE_SEARCH=rg`
  pin cannot be satisfied there).
- **`dev` / `prod`** — Task 14's routing hosts: both from the rg image, so
  per-host routing, failure isolation, cross-host undo and the subagent
  round-trip are asserted against distinct machines. Their cwd is per-host
  process memory (the dynamic base): `cwd.test.ts` moves each into its own
  `/srv/e2e-*` dir and pins the replay.
- **`pass`** — Task 9's password host: the pw image variant, no
  authorized_keys. Every suite's `startAll` installs it, so the
  key-then-password sequence (BatchMode 255 → the askpass retry) runs on
  every e2e invocation, not just in a dedicated test.
  (`policy.test.ts`'s "ghost" host — a seed cwd that does not exist — is a
  settings entry only, no container; its socket is still cleaned.)

## The suites

- `serve.test.ts` — install (first push / no-push-when-current / atomic stale
  replace), ping, exec (echo / exit codes / signals / timeout / cancel),
  binary read-write, mime, grep on both hosts with engine assertions, find
  globs + limit, the `no_search_binary` rejection naming the remote PATH,
  agent-kill reconnect, the ownership self-check refusal, classified `readdir` `{name,isDir}` metadata (including a symlink to a directory), an actually oversized directory yielding one clean `bad_request` cap error with no oversized frame and the same tunnel still serving a small `readdir`/`cwd`/`ping`, plus a fresh `RemoteOps.ping()` after the cap error, and a present foreign `ls` winner refusing the mode.
- `env.test.ts` — `ls` coverage over real tunnels: remote-absolute, local-display, and `ctx.cwd` calls list the same remote-only entries (no local leakage), plus empty-directory, missing/file errors, and limit/truncation details through the full tool result, including `limit: 0` (clamped to one entry) and `limit: 2.9` (floored to two).
- `policy.test.ts` — Review Focus 1 + 2 against a real remote: localCwd-mapped
  reads served from the REMOTE path (proved by a file differing locally and
  remotely), agent-dir and project `.pi` paths stay local, out-of-root paths
  reject loudly (host, path, the live cwd, the cd remedy, both roots named)
  with no remote syscall, and a host whose seed cwd does not exist comes up
  down with every call rejecting loudly. Remote `.pi`/`agent` `ls` classification: remote absolute and relative entries (including the `ctx.cwd` cases) read remote-only entries and never local config, explicit local project `.pi` still reads local config, and `..`/unrelated `ctx.cwd` escapes reject. The same namespaces are also driven through the registered `ls` tool (captured via `registerTool`, never a hand-built `LsPath`) with planted `local-A.txt`/`remote-B.txt` markers: remote absolute/relative and `file://` calls return `remote-B` and never `local-A`, explicit local and `file://` local calls return `local-A` and never `remote-B`, and the `..`/unrelated-`ctx.cwd` rejections hold through the registered tool.
- `multi-host.test.ts` — Task 14: routing per `host`, the default host, an
  unknown host, failure isolation (dev down, prod serves), tunnel recovery,
  undo and hash anchors never crossing hosts, and the subagent round-trip
  (two pi processes, one host, own tunnels, own wakes), and the dynamic base:
  the mirror agrees with the agent's pwd, and a move on one host leaves the
  other's untouched.
  The reboot-style test (`docker stop/start`) moves `dev` to
  `/srv/e2e-dev`, stops `pi-remote-e2e-dev` (dropping any outlived master),
  and requires both `dev` to be `down` and a real failed SSH `true` or
  `--version` probe observed at the spawn seam; it does not infer a reconnect
  from elapsed time alone. It also asserts `dev` calls reject as `tunnel
  unavailable`, `prod` keeps serving, and nothing ran locally; `docker start`
  alone then recovers `dev` — no `restartHost`, `/reload`, or environment
  switch — with the backoff reconnect replaying the moved cwd. Both prod master
  pid observations are required to be defined and equal. A container stop/start
  **simulates** an endpoint going away and coming back, but it does not prove a
  real system reboot: `docker start` resumes the same container, filesystem,
  image, host keys, and pushed agent binary, so it exercises the transport
  reconnect, not OS/init, kernel, service, or host-key regeneration.
- `better-edit.test.ts` — the vendored extension driven for real: remote
  anchors, stable anchors across an edit, stale-anchor refusal, `undo_last_edit`
  restoring remote bytes, and the unconfigured local path.
- `halt-wake.test.ts` — remote `on_halt` watches: the wake names the host,
  timeout/kill classification, bounded capture, the down-host error, early
  sleep wake on a remote steer, cancel/kill. The stopped-dev-container case
  uses a unique `/tmp` marker on both filesystems: the failed watch must not
  create it on Hornet or dev, and the recovered watch must create `ran2` on dev
  while the Hornet-side marker remains absent.
- `cwd.test.ts` — Task 11, the dynamic-cwd revision's behaviour as live
  assertions: `opsFor(host).cwd()` after connect is the launch dir (and the
  exec pwd agrees), a `cd` moves it (and a path op maps into the new base),
  the reconnect replay restores a moved cwd after the agent dies, and a
  descendant seeds its tunnel from `PI_REMOTE_CWD` (the connect replays
  instead of adopting).
- (zz-experiment.test.ts — deleted: it duplicated multi-host's assertions and
  hard-coded this checkout's paths; the keep-or-delete ruling it promised is
  the deletion itself.)

All suites start with `const live = process.env.PI_REMOTE_E2E === "1" ?
describe : describe.skip;` — without the env var they self-skip, so
`./scripts/check.sh` stays green on machines without Docker.

## Rulings (measured while building this, not guessed)

- **Measured lib bug — reported by the first harness run, fixed in
  `lib/remote-config.ts` (83c5f76):
  `sshArgs` used to emit the binary push's stdin file as `-n <file>` argv —
  `sshArgs` used to emit the binary push's stdin file as `-n <file>` argv —
  but `-n` is an ssh FLAG (stdin from /dev/null), not a valued option.
  Measured on the first harness run: the binary path parses as the
  destination hostname and `agent@<host>` becomes the remote command's
  first word — `bash: agent@e2e-rg: command not found`, exit 127 (the fixed
  ControlPath master masked it into a remote bash error instead of a
  resolution failure). The fix: `sshArgs` no longer emits the pair (the
  tunnel pipes the file's bytes into the child's stdin, as `runTool`
  already did). The e2e spawn wrappers still strip a `-n <file>` pair
  defensively; `remote-config.test.ts` pins `not.toContain("-n")`.

- **The ssh config rides `-F` through the tunnel's injected spawn seam**, not
  `$HOME/.ssh/config`: OpenSSH 10.6p2 on this host reads its per-user config
  from the *passwd* home — a temporary `$HOME` is ignored (measured with
  `ssh -G`). The temp config (written by `run.sh`, path exported as
  `PI_REMOTE_E2E_SSH_CONFIG`) carries the mapped ports and
  `StrictHostKeyChecking=no` / `UserKnownHostsFile=/dev/null` for the e2e
  aliases only; the test files wrap the tunnel's `spawn` to prepend `-F`.
  The user's real `~/.ssh/config` is never touched.

- **`git` is installed in the image** beyond the plan's package list: the
  known tree must be a real git repository for ripgrep 16 to apply
  `.gitignore` at all — an empty `.git` directory does not trigger the rules
  (measured), and the agent's search args are fixed (`--no-config`, no
  `--no-require-git`).

- **`no_search_binary` is driven directly over `exec`** on the `norg` host
  (`PI_REMOTE_SEARCH=rg <agent> serve` fed a grep frame): the serve
  channel's agent env is fixed at spawn and the tunnel carries no per-host
  env, so the pin is applied to the very binary the tunnel serves. The
  asserted contract is the agent's: pinned-but-missing → `no_search_binary`
  naming the remote PATH, no silent fallback, no silent install.

- **`find` + `.gitignore`:** rg 16 applies `.gitignore` to `--files` only
  *without* an explicit `--glob` (an explicit glob overrides the ignore
  rules — measured). The agent's find passes `--glob`, so a matching glob
  lists gitignored files; the gitignore contract is pinned by the grep test
  (rg's *search* skips gitignored paths inside a repo), and the find test
  pins the measured behaviour instead of the plan's aspirational wording.

- **Timeout/cancel grammar:** the e2e mirrors `pi-remote/index.ts`'s
  `bashOperations.exec` throws (`timeout:<secs>`, `aborted`) over
  `opsFor().exec` — the tunnel maps the agent's `timeout`/`aborted` error
  frames to `{ timedOut }` / `{ aborted }` results, and the adapter is where
  pi's contract throws.

- **Chunked file payloads (C1):** a file over the single-frame cap (786336 raw bytes, `MAX_SINGLE_FRAME_BYTES`) rides `data` frames — the write declares the raw `size` and the payload follows as data frames, the read streams 64 KiB chunks before a `size`-only result; an over-cap line whose id is recoverable is answered `bad_request`, never dropped. The 1 MiB boundary e2e test crosses both directions.
- **No `ssh -N` master (W4):** the serve channel's `ControlMaster=auto` creates the shared master; the tunnel spawns no `-N` child, so a reconnect cannot orphan one.
- **`controlPathFor` hashes the ssh target (W5):** two checkouts naming a host with different remotes get different sockets; one target, one master.
- **Bounded op frames (W11):** `opFrame` defaults a 120 s timeout; `grep`/`find` carry an `AbortSignal` that sends the wire's `cancel` frame. A hung agent cannot wedge the session forever.
- **The span provider's outline test is host-warm, container-cold (environmental — measured, not a provider bug):** `better-edit.test.ts`'s "a host-only file's outline survives in remote mode" passes on this host (51/0) and failed in a fresh container (50/1, "[No symbols found.]"). The vendored read provider outlines a `.ts` file through `web-tree-sitter` plus a digest-verified grammar that is FETCHED ON FIRST USE from a pinned github.com release URL and cached under `<stateRoot>/grammars` (this host: `~/.local/state/pi-better-edit/grammars` — the typescript grammar is warm there, so the outline parses). A fresh container has no cache, and the first-use fetch cannot land: either github.com is unreachable or the fetch misses the 250 ms read budget (`DEFAULT_GRAMMAR_READ_BUDGET_MS`), and `requestGrammar` answers `unavailable`/`cold` — measured directly: a cold cache with a failing fetch returns `{"status":"unavailable"}` — so the provider declines and the outline is empty. The failure is in grammar ACQUISITION, not the span provider and not the dynamic cwd: the cache path is `stateRoot`-based (env-driven, absolute) and the language is chosen by file extension; neither reads the cwd. Run this pin on a host (or pre-warm the cache); the rest of the suite does not touch the grammar path.
