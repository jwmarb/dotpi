# pi-remote environment axis — implementation plan (rev: user decisions settled)

**Goal:** give pi-remote an explicit **environment** axis — `local` (the machine pi runs on,
the unconditional default) or a named host from `remoteAgent` — that the orchestrator switches
with a tool call, that the human switches with `/remote-env`, that every routed tool routes by,
and that the model is told about every turn.

## User decisions (binding)

1. **No `remoteDefault` key.** Opening a new pi session is **always local first** — no settings
   key, no migration, no notify. The default is unconditionally `local`.
2. **The human switches via `/remote-env user@host /path/to/dir`** — a command taking the target
   and the directory. The orchestrator switches via the **`set_environment` tool**. Both exist.
3. **The board marks the current environment** — a `(here)` mark on the host row (states-file
   schema v3).
4. **The vendored `read`/`edit`/`undo_last_edit` results carry the `[env …]` line too** (a
   vendored-copy diff is accepted).

## Findings (the executor must hold)

- **`dynamic-prompt.ts:218` returns `{ systemPrompt: orchestratorPrompt }`, which SUPPRESSES the
  `sections` pi-remote writes** (`pi-remote/index.ts:496`; the file's own comment at `:202-208`).
  So a prompt-visible fact must be rendered by `dynamic-prompt` itself — the `## Environment`
  section is added there, read from the env module (not from `event.systemPromptOptions.sections`,
  to avoid the unmeasured extension load order). pi-remote keeps writing `sections["remote_agents"]`
  for a plain pi install with no dynamic-prompt.
- **The default flip breaks remote-by-default users** — but per decision 1 there is no key, so the
  flip is unconditional: a configured `remoteAgent` now starts local. The e2e's six suites keep
  their remote premise by switching environment (step 12), not by a settings key.
- **`tunnel-states.ts` schema v3 is a hard version gate** (`isStatesFile` rejects any other
  version): an older live session's hosts vanish from a newer session's board until it restarts.
  Accepted — the states dir is ephemeral per-pid and every writer is in this repo.
- **`opsFor`'s `host ?? cfg.default` is intentionally unchanged** — the env is resolved one layer
  up, in the tools. A future caller that forgets the environment routes to the primary host
  remotely (the footgun that caused the incident); the tools are the gate.
- **Store keys do not migrate and must not**: `fileKey` is `host::path` remotely and the plain path
  locally, so a file edited on a host and later edited locally has two independent undo/lease
  histories. That is correct (different filesystems).

## Architecture

- **Environment = a name**: `"local"` or a configured host name. Per-pi-process module state (like
  the tunnel registry), not shared across sessions. A subagent inherits its parent's through
  `PI_REMOTE_ENV` (the `PI_REMOTE_CWD` pattern).
- **`currentEnvHost()` returns `undefined` for local** — that `undefined` is the local signal every
  consumer already understands (the ops gate, `remoteEnabled`, the watchdog pick).
- **A switch never changes tool registrations** (no `unregisterTool`; a tool gained mid-run appears
  next run). All routed tools + the vendored trio keep their `host` param and registrations at
  every load; only the *routing inside `execute`* reads the environment.
- **The per-call `host` param survives** as a one-call override — it never moves the environment.
- **Tunnels keep starting eagerly** at `session_start` so a switch is instant.
- **Context-awareness, three channels**: (a) dynamic-prompt renders an `## Environment` section
  (the every-turn channel), (b) the footer status line, (c) an `[env …]` line appended to routed
  tool results (bash/write/grep/find AND the vendored read/edit/undo).

## Tasks

### 1. `agent/extensions/lib/remote-env.ts` (new) + `remote-env.test.ts`
The environment grammar + the per-process slot, pure, no pi package. Exports: `LOCAL_ENV = "local"`;
`envFromConfig(cfg, hostNames)` (initial: `PI_REMOTE_ENV` when it names a known host, else
`LOCAL_ENV` — decision 1, no key); `currentEnv()`, `currentEnvHost()` (`undefined` when local);
`resolveEnvName(raw, hostNames)` → `{env} | {error}` naming the valid names; `setEnv(name)`;
`envLabel(cfg, env, cwds)`; `envPromptSection(cfg, env, cwds, notices)` — leading
`Current environment: LOCAL machine (/work/repo)` or `Current environment: REMOTE hornet.lan
(user@hornet.lan:/srv/a)`, stating what runs there, that the other filesystem is unreachable except
by a per-call `host=`, and that `set_environment`/`/remote-env` move it; `statusEnvToken(cfg, env)`;
`publishEnvVar()` (writes `process.env.PI_REMOTE_ENV`); `resetEnvForTesting()`.
Verify: `bun test agent/extensions/lib/remote-env.test.ts` + the tsc scope.

### 2. `agent/extensions/lib/remote-config.ts`
(a) `hostsPromptSection` gains an `env` parameter and leads with `envPromptSection`'s first line.
(b) `statusLineText` gains `env` and prefixes `env: local ` / `env: dev `. (c) New
`restoreLocalSearchTools(active, saved)` beside `pruneLocalSearchTools` — the union that puts
`saved ∩ LOCAL_SEARCH_NAMES` back into `active`, deduped, order kept. **No `remoteDefault` key**
(decision 1) — `readRemoteConfig` is unchanged except threading nothing new.
Verify: `bun test agent/extensions/lib/remote-config.test.ts` (the prompt leads with the env; the
restore helper puts `ffgrep`/`fffind` back and leaves `bash` alone).

### 3. `agent/extensions/pi-better-edit/src/remote-ops.ts`
`remoteEnabled()` becomes `remoteConfig() !== undefined && currentEnvHost() !== undefined`;
`activeHost()` becomes `hostSlot.getStore() ?? currentEnvHost()`. `fileKey`/`unfileKey`/`hostOfKey`/
`hostParamSchema` stay untouched (they derive from `remoteEnabled()`). **Decision 4:** the trio's
read/edit/undo results carry the `[env …]` line — add it where the trio formats its result (find the
result-formatting seam in the vendored src; it routes by the environment silently otherwise).
Verify: `cd agent/extensions/pi-better-edit && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json`.

### 4. `agent/extensions/on-halt.ts`
The watchdog pick becomes `params.host ?? currentEnvHost()`: in a local environment
`watchdogs.get(null)` (the local watchdog) answers, so a local `on_halt` spawns a local `bash -c`
and its wake carries no host label; the per-host registry + the `host` param stay.
Verify: `bun test agent/extensions/lib/on-halt.test.ts` (a pin: with a config and a local
environment, the effects are the local ones — no `opsFor` call).

### 5. `agent/extensions/pi-remote/index.ts` — the routing core + the switch
(a) In `registerBash`/`registerWrite`/`registerGrep`/`registerFind`'s execute: resolve
`const target = params.host ?? currentEnvHost()`; when `target === undefined`, call the built-in
definition's execute with **no** `operations` override (pi's local ops, no `trackCwd`, no `opsForHost`)
— the local branch must not touch the tunnel gate. (b) `user_bash`: return `undefined` in a local
environment so pi runs `!` commands locally. (c) `before_agent_start`: the cwd is left untouched when
local; the active-set line becomes `restoreLocalSearchTools(...)` when local, `pruneLocalSearchTools(...)`
when remote, with `saved` captured once at `session_start`. (d) `session_start`: `initEnv(cfg)` +
`publishEnvVar()` (no notify — decision 1). (e) **New `registerSetEnvironment(pi, cfg)`**: params
`{ environment?: "local" | <host names>, cwd?: string }`; with no `environment` it reports the
current env, its cwd, and the host list; with one it validates via `resolveEnvName`, and for a remote
target calls `opsFor(name).cwd()` first so an unready tunnel throws the existing `tunnelUnavailable`
grammar **before** the environment moves; an optional `cwd` goes through `opsFor(name).setCwd(cwd)`;
then `setEnv` + `publishEnvVar()` + `publishRemoteCwdEnv()` + the active-set change +
`ctx.ui.setStatus(STATUS_KEY, …)`. (f) **New `/remote-env` command** (decision 2): parses
`user@host /path/to/dir` (or `local`), validates, and performs the same switch as `set_environment`
(the human path). (g) `remoteDescription`/`hostGuideline` state the rule: "routes to the current
environment; `host` overrides this call; `set_environment`/`/remote-env` moves the environment."
(h) Every routed result (bash/write/grep/find) gets one appended line `[env <label>]` — reuse the
existing `notice` append for bash, the same one-block append for write/grep/find.
Verify: `bun test agent/extensions/pi-remote/funnel.test.ts` (the existing cd/notice pins stay green).

### 6. `agent/extensions/pi-remote/env.test.ts` (new)
The unit-level proof on the fake-tunnel harness copied from `funnel.test.ts`: (i) a configured
session starts `local` and `bash` runs through pi's **local** ops; (ii) `set_environment {environment:"dev"}`
then `bash` writes an `exec` frame to the dev fake and the result line carries `[env dev …]`;
(iii) `host="prod"` on one call routes that call to prod and leaves `currentEnv()` = dev; (iv) a bad
name errors listing `local, dev, prod`; (v) switching to local restores `ffgrep`/`fffind` into
`getActiveTools` and prunes them again on the way back out; (vi) `PI_REMOTE_ENV` and `PI_REMOTE_CWD`
are republished by the switch; (vii) `remoteEnabled()` from the vendored seam is false locally, true/dev
remotely, and the trio's result carries `[env]` (decision 4).
Verify: `bun test agent/extensions/pi-remote/env.test.ts`.

### 7. `agent/extensions/lib/tunnel-states.ts` — schema v3
`StatesFile` gains a file-level `env: string` (the writer's current environment),
`TUNNEL_STATES_SCHEMA_VERSION` → 3, `isStatesFile` requires it, `readMergedTunnelStates` sets a new
`MergedHost.here: true` on the host at least one live file names as *its* environment (`false` when
every live env is `local`), and a local-env file contributes `env: "local"` (no row).
Verify: `bun test agent/extensions/lib/tunnel-states.test.ts`.

### 8. `agent/extensions/lib/remote-tunnel.ts`
`publishStates()` writes `env: currentEnv()` into the snapshot (imports `currentEnv` from
`./remote-env.js`). Nothing else changes.
Verify: `bun test agent/extensions/lib/remote-tunnel.test.ts`.

### 9. `agent/extensions/kanban/lib.ts` + `kanban/index.ts`
`HostInfo` gains `here?: boolean`, `parseHosts` validates it, `hostsBody` appends a `(here)` mark to
that row, `compactHostLabel` leaves it out, and `effectiveCwd` gains a required `envHost: string |
undefined` parameter — `undefined` ⇒ `localCwd`, a name ⇒ that row's cwd (falling back to the seed,
then `localCwd`). Update the call site `kanban/index.ts` to pass `currentEnvHost()`. This fixes a real
bug the environment makes visible: today `effectiveCwd` shows the default host's cwd for every session
with a config, including one working locally.
Verify: `bun test agent/extensions/kanban/lib.test.ts` + `bun test agent/extensions/kanban`.

### 10. `agent/extensions/dynamic-prompt.ts` — the every-turn channel
Add `environmentSection?: string` to `buildOrchestratorPrompt`'s opts, rendered as `## Environment`
immediately after the header block. At the call site pass
`environmentSection: remoteConfig() ? envPromptSection(cfg, currentEnv(), remoteCwds(), {}) : ""` —
imported from `lib/remote-tunnel.js` and `lib/remote-env.js`, **read from the modules, not from
`event.systemPromptOptions.sections`**. No `remoteAgent` ⇒ `""` ⇒ byte-identical.
Verify: `bun test agent/extensions/lib/dynamic-prompt.test.ts` (the `## Environment` section + the
no-config byte-identical pin).

### 11. Docs
`agent/extensions/AGENTS.md`: a new `lib/remote-env.ts` row + updated consumer lists.
`pi-remote/AGENTS.md`: an `## Environment` section (default-local, `/remote-env`, `set_environment`,
the one-call `host` override, `PI_REMOTE_ENV`, the active-set restore) + the measured ruling that
dynamic-prompt suppresses `sections`. `pi-better-edit/AGENTS.md`: the seam row's `remoteEnabled`/
`activeHost` sentences + the `[env]` line.
Verify: `bun test agent/extensions/lib/module-graph.test.ts` + `bun test agent/extensions`.

### 12. e2e
`agent/extensions/pi-remote/e2e/run.sh`: the six existing suites keep their remote premise by
switching environment at harness setup (set `PI_REMOTE_ENV` for the children, or a `set_environment`
RPC call) — **not** a settings key (decision 1). New `e2e/env.test.ts`: with no environment switch,
the session is local and `bash` runs `uname -n` on **this** machine; `set_environment {environment:"dev"}`
reports `/srv/e2e-dev`; `write` lands a file in the dev container (`docker exec` proves it); a `cd`
then a switch back to `local` and a `bash` `pwd` proves the local cwd was never moved; `/remote-env`
(the human path) switches too; the merged states file's dev row carries `here` while the environment
is dev.
Verify: `bash agent/extensions/pi-remote/e2e/run.sh`.

### 13. Spec + plan docs
Write `docs/superpowers/plans/2026-12-13-remote-environment.md` in the house plan shape, recording
the four decisions + the findings. Add rev 6 to
`docs/superpowers/specs/2026-12-12-remote-agent-design.md`: the environment as the routing axis above
the per-call `host`.
Verify: `./scripts/check.sh`.

### 14. Gates + commits
`cd agent/extensions && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json`;
`cd agent/extensions/pi-better-edit && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json`;
`bun test agent/extensions`; `bash agent/extensions/pi-remote/e2e/run.sh`; `./scripts/check.sh`.
Path-scoped commits, one per step group (lib → extension routing → vendored seam → board → prompt →
docs → e2e), flags before `--`.

## Conventions

TDD (failing test → confirm fail → implement → confirm pass → commit); measured reality beats plan
text (a ruling in the receipt); the module-graph test needs a row for the new lib module
(`remote-env.ts`); per-directory typecheck; the e2e is the integration gate; the repo gate is
`./scripts/check.sh`; path-scoped commits, flags before `--`; the extension stays INERT when
`remoteAgent` is absent.