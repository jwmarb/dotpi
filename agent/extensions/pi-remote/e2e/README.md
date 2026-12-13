# pi-remote e2e — single-host Docker sshd harness (plan Task 13)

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
2. builds `sshd.Dockerfile` twice — `pi-remote-e2e-sshd:rg` (the ripgrep
   host) and `pi-remote-e2e-sshd:norg` (ripgrep removed);
3. starts both containers on `127.0.0.1:2222` / `127.0.0.1:2223` (the ports
   are pinned by the plan; a busy port fails loudly rather than renumbering);
4. generates a throwaway ed25519 key and a throwaway ssh config, seeds
   `authorized_keys` (0600, owner `agent`) in both containers;
5. writes a temp project `.pi/settings.json` whose `remoteAgent.hosts` name
   the two hosts (`rg` → `agent@e2e-rg`, `norg` → `agent@e2e-norg`,
   `remoteCwd /srv/e2e`), and exports `PI_REMOTE_E2E=1`,
   `PI_CODING_AGENT_DIR=<temp agent dir>`, `PI_REMOTE_E2E_PROJECT`,
   `PI_REMOTE_E2E_SSH_CONFIG`;
6. runs `PI_REMOTE_E2E=1 bun test agent/extensions/pi-remote/e2e/`;
7. tears everything down on **every** exit path (trap): containers, temp
   dirs, and the ControlPath sockets + master processes of the e2e hosts.

## Requirements

- a running Docker daemon, `bun`, `ssh`/`ssh-keygen` clients;
- free ports 2222 and 2223 on 127.0.0.1;
- cargo with the `x86_64-unknown-linux-musl` target — only consulted when the
  agent binary is missing or stale.

## The two hosts

- **`rg`** — ripgrep installed: the preference-order engine for `grep`/`find`.
- **`norg`** — ripgrep removed: exercises the GNU `grep -rn` / `find(1)`
  fallbacks end-to-end, and the `no_search_binary` error (a `PI_REMOTE_SEARCH=rg`
  pin cannot be satisfied there).

## The suites

- `serve.test.ts` — install (first push / no-push-when-current / atomic stale
  replace), ping, exec (echo / exit codes / signals / timeout / cancel),
  binary read-write, mime, grep on both hosts with engine assertions, find
  globs + limit, the `no_search_binary` rejection naming the remote PATH,
  agent-kill reconnect, and the ownership self-check refusal.
- `policy.test.ts` — Review Focus 1 + 2 against a real remote: localCwd-mapped
  reads served from the REMOTE path (proved by a file differing locally and
  remotely), agent-dir and project `.pi` paths stay local, out-of-root paths
  reject loudly (host, path, both cwds, both roots named) with no remote
  syscall, and a host whose `remoteCwd` does not exist errors loudly.

Both specs start with `const live = process.env.PI_REMOTE_E2E === "1" ?
describe : describe.skip;` — without the env var they self-skip, so
`./scripts/check.sh` stays green on machines without Docker.

## Rulings (measured while building this, not guessed)
- **Measured lib bug, worked around in the spawn seam (reported, not fixed):
  `lib/remote-config.ts`'s `sshArgs` emits the binary push's stdin file as
  `-n <file>` argv — but `-n` is an ssh FLAG (stdin from /dev/null), not a
  valued option. Measured on the first harness run: the binary path parses as
  the destination hostname and `agent@<host>` becomes the remote command's
  first word — `bash: agent@e2e-rg: command not found`, exit 127 (the fixed
  ControlPath master masked it into a remote bash error instead of a
  resolution failure). `runTool` already pipes the file's bytes into the
  child's stdin, so the e2e spawn wrapper strips the `-n <file>` pair,
  making the push invocation ssh-correct. `lib/` is out of this task's
  scope; the fix belongs in `sshArgs` (drop the `-n` emission) and its unit
  test (`remote-config.test.ts` pins the pair).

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