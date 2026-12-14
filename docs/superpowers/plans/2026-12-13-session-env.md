# pi-remote session environment-tagging — implementation plan

**Goal:** tag every pi session with the environment it was conducted in (`local` or a configured
`remoteAgent` host), so after `/remote-env`/`set_environment` moves the environment, `/sessions`
shows that environment's previous sessions and resuming one carries the environment with it.

**Blocked-on (resolved):** the environment axis (`lib/remote-env.ts`) has landed — its exported
names (`LOCAL_ENV`, `currentEnv`, `currentEnvHost`, `envLabel`, `initEnv`, `publishEnvVar`,
`resolveEnvName`, `setEnv`) are the contract. This plan lands AFTER the environment axis.

## User decisions (binding)

1. **/sessions view:** the current environment's sessions by default, each row carries a small env
   token, **Ctrl-A** toggles to show all environments. A pure-local list stays pixel-identical.
2. **Resume order:** resume the session FIRST, then move the environment to it. (Measured: switching
   first would stamp the session you are *leaving* with the destination env.)

## The planner's assumptions (accepted)

1. "Tracked locally" is already true — sessions live in `~/.pi/agent/sessions/<encoded-cwd>/<ts>_<uuid>.jsonl`. The gap is only the environment TAG, not a store.
2. The environment is a TAG on a session, never part of its key (pi's store is cwd-keyed; the live session's dir can't move mid-session). Two sessions at the same cwd in two environments are disambiguated by the tag.
3. "The environment of a session" = **last-conducted (last-touch) wins**, not first-touch.
4. The tag is written ONLY when `remoteAgent` is configured — INERT without configuration (no sidecar, no custom entry, no UI change; the local install stays byte-identical).
5. A session with no tag is `local` (marked `legacy`). Pre-axis, a configured remoteAgent routed remotely by default, so a legacy session may really have been remote — the "all" view surfaces it.
6. Sidecar/entry names: index file `.session-env.json`, custom entry `customType: "pi-session-env"`.
7. Board/states file is out of scope (tunnel-states v3 already carries the writer's env + the board's `(here)`).

## Architecture

- **`lib/session-env.ts` (new)** — the whole grammar: the tag shape, the sidecar index (load-safe
  read, atomic write), the custom-entry encode/decode, the env filter, the row token, the resume
  decision, the two cross-extension event names. Pure — no pi package, no TUI.
- The tag lives TWO places: a JSONL custom entry `pi-session-env` (the AUTHORITY, appended by pi) and
  a `.session-env.json` sidecar index in the session dir (a CACHE for fast listing; invisible to
  `listSessionsFromDir` which keeps only `.jsonl`). `recoverTagFromSessionFile` reads the last entry
  from a session file's tail when the index misses.
- **Two events** (`lib/`): `SESSION_ENV_EVENT` ("session-env:changed", pi-remote → sessions, payload
  `{env, host}`) and `SESSION_ENV_SWITCH_REQUEST_EVENT` ("session-env:switch-request", sessions →
  pi-remote). Siblings must not import each other for a name, so the names live in `lib/`.
- The tag writer (`sessions.ts`) hooks `session_start` (every reason), `session_shutdown` (the sweep),
  and the `SESSION_ENV_EVENT` listener. `appendCustomEntry` is not on the ReadonlySessionManager Pick —
  the cast + a `typeof` guard (the repo's documented gap, `model-fallback/footer.ts:147`).

## Tasks

### 1. `lib/session-env.ts` + `lib/session-env.test.ts` (new) + the AGENTS.md lib row
The grammar (exact exports): `SESSION_ENV_CUSTOM_TYPE`, `SESSION_ENV_INDEX_NAME`,
`SESSION_ENV_SCHEMA_VERSION = 1`, `SESSION_ENV_EVENT`, `SESSION_ENV_SWITCH_REQUEST_EVENT`,
`MAX_SESSION_ENV_FILE_BYTES`, `SESSION_ENV_TAIL_BYTES`; `SessionEnvTag {env, host?, at, legacy?}`,
`SessionEnvIndex {version, sessions}`; `sessionEnvIndexPath`, `indexKeyFor` (basename),
`encodeSessionEnvTag`, `decodeSessionEnvTag`, `parseSessionEnvIndex` (load-safe, never throws),
`readSessionEnvIndex`, `writeSessionEnvTag` (atomic `<path>.<pid>.tmp` + renameSync, mode 0600, prunes
dead keys via `liveKeys`), `envOfSessionFile` (no row ⇒ `{env: LOCAL_ENV, legacy: true}`),
`recoverTagFromSessionFile` (last entry in the tail wins), `filterSessionsByEnv`, `envColumnWanted`,
`ResumePlan` + `resumePlanFor` (same env ⇒ resume; known host ⇒ switch-then-resume; unknown/no-config
⇒ ask; no tag + current dev ⇒ switch-then-resume to local). Import `LOCAL_ENV` from `./remote-env.js`
only (a lib-internal import is not a consumer; no cycle). TDD per the planner's step list. The AGENTS.md
row: key `session-env.ts`, consumers `sessions, pi-remote`, stating the sidecar is a CACHE and the
JSONL entry is the authority.
Verify: `bun test agent/extensions/lib/session-env.test.ts` + the tsc scope + module-graph.

### 2. Write the tag — `sessions.ts` touch points
`tagLiveSessionEnv(ctx, env, host)` — returns immediately when `remoteConfig()` is undefined; else
resolves the session file + dir, appends the custom entry (`appendCustomEntry` via the cast + typeof
guard) and writes the index row. Wire three touch points in the default export before
`pi.registerCommand`: `session_start` (every reason), `session_shutdown` (the sweep), and the
`SESSION_ENV_EVENT` listener (module-level `capturedCtx`). Pin: a pi child that never chats leaves no
`.jsonl` (the entry lands with the first message — `session-manager.js:794-810`).
Verify: `bun test agent/extensions/lib/sessions.test.ts` + module-graph + tsc.

### 3. Announce and honour the move — `pi-remote/index.ts`
Inside `switchEnvironment` after `publishEnvVar()`: `pi.events?.emit(SESSION_ENV_EVENT, {env, host, at})`
(one announce point — every mover funnels through it). Extract `moveEnvironmentTo(config, name, pi,
setStatus)` beside `switchEnvironment` (validate via `resolveEnvName`; for a remote name `await
opsFor(name).cwd()` BEFORE the move — the tunnel-ready gate; then `switchEnvironment`). Register the
`SESSION_ENV_SWITCH_REQUEST_EVENT` listener (config-present branch only) → `moveEnvironmentTo` +
notify. Coordinate with `pi-remote/env.test.ts` (the env worker's file): pin the emit + the reverse.
Verify: `bun test agent/extensions/pi-remote/env.test.ts` + `funnel.test.ts` + module-graph + tsc.

### 4. Filter and mark — the `/sessions` modal
`SessionsModalArgs` gains `tags`, `currentEnv`, `showAllByDefault`; local `showAll` beside `search`.
`baseList()` filters by environment; BOTH branches of `applySearch` start from `baseList()` (the
empty-search branch must not reset to all — the one behavioural trap). A row env-token cell between
the date and body (`envColumnWanted` ⇒ 0 width when only local, so a pure-local list is pixel-identical).
`Ctrl-A` toggle (handled before the printable fallthrough; plain `a` stays in the search). Title from
`sessionsTitleText`; hint `Ctrl-A all/local`; empty state names the env. New exports
`sessionsTitleText` + `envTokenCell` tested in `lib/sessions.test.ts`.
Verify: `bun test agent/extensions/lib/sessions.test.ts` + tsc. Manual: with a config, `/sessions`
names the env + the token + Ctrl-A widens; with no config, byte-identical.

### 5. Resume carries the environment — `sessions.ts`
Before listing, backfill the index (recover the tag for each miss; a file with no entry ⇒ legacy local).
Replace the handler tail with the plan: `resumePlanFor(tagOf(selected), currentEnv(), cfg ? [LOCAL_ENV,
...hostNames()] : [])` — `resume` ⇒ today's path; `switch-then-resume` ⇒ `await ctx.switchSession(selected)`
FIRST, then `pi.events?.emit(SESSION_ENV_SWITCH_REQUEST_EVENT, {env})`, then notify; `ask` ⇒
`ctx.ui.confirm(...)` and resume only on true. No silent cross-environment resume.
Verify: tsc + `bun test agent/extensions`.

### 6. e2e — the on-disk proof
New `agent/extensions/pi-remote/e2e/session-env.test.ts` (reference `multi-host.test.ts` `bootChild`):
a pi child with a config tags its session with the environment; `/sessions` filters; a resume carries
the environment; the sidecar + the JSONL entry agree. Plus `pi-remote/env.test.ts` coordination (step 3).
Verify: `bash agent/extensions/pi-remote/e2e/run.sh`.

### Docs
`agent/extensions/AGENTS.md` (the `session-env.ts` row + the consumer lists), `pi-remote/AGENTS.md`
(the announce/honour contract). The module-graph test enforces the lib row.

## Conventions

TDD (failing test → confirm fail → implement → confirm pass → commit); measured reality beats plan
text (a ruling in the receipt); the module-graph test needs a row for `session-env.ts`; per-directory
typecheck; the e2e is the integration gate; the repo gate is `./scripts/check.sh`; path-scoped commits,
flags before `--`; the extension stays INERT when `remoteAgent` is absent.