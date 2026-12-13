# Kanban connected-hosts feature — implementation plan

**Goal:** the kanban board shows every remote host that any live pi process currently has
tunneled, cross-session. Each pi-remote process publishes its per-process `TunnelState[]` to a
shared per-pid file; the kanban extension reads, merges and publishes those rows in the
projection; the board draws a **scrollable Hosts section above the Changed Files section** (the
board already pages — j/k, PgUp/PgDn, g/G, `[n-m/total]` footer — so the section scrolls with the
cards).

## User decisions (binding)

1. **Render placement:** a scrollable section in the body, **above the Changed Files section**
   (the user chose "scrollable section"; the board's existing paging carries it). Not a fixed
   header. (One-line move if the user later prefers a top badge: reorder the `renderFrame` body.)
2. **Path family:** `$XDG_RUNTIME_DIR/pi-remote/tunnels/<pid>.json`, fallback
   `<agentDir>/cache/pi-remote/tunnels/<pid>.json` — never shared `/tmp` (runtime.ts:68-71 rules
   a world-writable dir another user can pre-create unacceptable). Settled by the planner, accepted.
3. **Writer location:** the lib's `notify` funnel (setState → notify → publishStates), not
   `pi-remote/index.ts`'s `onState` (`stateListener` is a single slot; `notify` is the only funnel
   every transition passes through).
4. **Liveness:** by pid (a file is trusted while its pid is alive), not timestamp; `writtenAt` only
   breaks equal-rank ties. Mirrors `sweepDeadRuntimeDirs`.
5. **Merge rank** (highest wins): `ready` > `connecting` > `installing` > `building` > `refused` >
   `down` > `idle`. A host present in no live file is **omitted**, not shown as down.
6. **No `KANBAN_SCHEMA_VERSION` bump** — `hosts` is an optional additive field.
7. **Test boundary:** the kanban wiring (5 s tick + event) is not unit-tested; the risky parts
   (file grammar, merge, projection round-trip, render) are, and the e2e pins the cross-process
   merge.

## Architecture (the executor must hold)

Writer: `lib/remote-tunnel.ts` publishes the whole registry snapshot to
`<statesDir>/<pid>.json` on every state change, enabled by `startAll` and inert otherwise. Reader:
the kanban extension reads every `^\d+\.json` file, drops dead/unreadable/foreign ones, merges to
one row per host (best state wins), caches and republishes the projection when they change.
Transport: the rows travel in the projection — `board.ts` stays read-only, no new file access.

## Tasks

### Task 1 — `lib/tunnel-states.ts`: grammar, path, merge (new module)

Create `agent/extensions/lib/tunnel-states.ts` + `agent/extensions/lib/tunnel-states.test.ts`.

Interfaces:
- `TUNNEL_STATE_NAMES = ["idle","building","installing","connecting","ready","down","refused"] as const`;
  `TunnelStateName`; `TUNNEL_STATES_SCHEMA_VERSION = 1`; `TUNNEL_STATE_EVENT = "tunnel-state:update"`.
- `StatesFile { schemaVersion: 1; pid: number; writtenAt: string; states: { name, remote, remoteCwd, state, detail?, version? }[] }`.
- `tunnelStatesDir(env?)` — XDG_RUNTIME_DIR/pi-remote/tunnels, else agentDir()/cache/pi-remote/tunnels.
- `statesFileName(pid)`, `staleStatesOwner(name)` (`^(\d+)\.json$` only).
- `writeStatesFile(dir, snapshot)` — mkdirSync 0700, tmp 0600, rename; failures swallowed.
- `readMergedTunnelStates(dir, opts?: { alive? }): MergedHost[]` —
  `MergedHost { name, remote, remoteCwd, state, detail?, version?, liveSessions }`.
- `MAX_STATES_FILES = 64`, `MAX_STATES_FILE_BYTES = 65_536`.

TDD — the test file's cases (exact): the XDG/agent-dir path; `staleStatesOwner` accepts only
`<pid>.json`; write round-trip + no tmp + mode 0600; merge "any live session ready ⇒ ready"
(liveSessions 2); merge rank (refused > idle, ready > connecting); tie takes the newer `writtenAt`;
merge drops dead pids + sweeps their files; ignores foreign/unparseable/wrong-schema/oversize files;
drops an unknown state but keeps the host out; sorts by name. Confirm fail (`Cannot find module`),
implement, confirm pass. Docs: the AGENTS.md lib table row (· kanban, pi-remote) + `layout.ts`'s
consumer list gains `tunnel-states`. Run module-graph (obey its failure message), typecheck
(`cd agent/extensions && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json`), commit.

### Task 2 — publish from the tunnel registry

Modify `agent/extensions/lib/remote-tunnel.ts` + its test.

- `TunnelDeps` gains `statesDir: string | undefined` (DEFAULT_DEPS: `undefined` — off by default,
  like `logFile`).
- `TunnelState.state` becomes `TunnelStateName` imported from `./tunnel-states.js` (one source).
- `startAll` resolves the target once: `deps = { ...deps, statesDir: deps.statesDir ?? tunnelStatesDir() }`.
- `notify` additionally calls a module-local `publishStates()`: no-op when `statesDir === undefined`;
  otherwise `writeStatesFile(...)` in try/catch (a publish failure must not fail a tunnel).
- Test hygiene: every `setTunnelDepsForTesting({...})` call gains `statesDir: <per-test scratch>`.

TDD — the test file's `describe("cross-session states file")`: startAll publishes a states file per
pid (parsed states === tunnelStates(), pid === process.pid); every transition republishes (drive to
ready, stopAll, assert all idle + the file changed); no remoteAgent config publishes nothing
(readdir is []). Confirm fail, implement, confirm pass, `git status --porcelain $XDG_RUNTIME_DIR/pi-remote`
empty. Typecheck, commit.

### Task 3 — the projection field

Modify `agent/extensions/kanban/lib.ts` + `lib.test.ts`.

- `HostInfo { name, remote, remoteCwd, state: TunnelStateName, detail?, version?, liveSessions }`
  (TunnelStateName imported as a type from `../lib/tunnel-states.js` — lib→lib edge, no cycle).
- `KanbanProjection` gains `hosts?: HostInfo[]`.
- `buildProjection` gains `hosts?` and copies only when non-empty (the changedFiles pattern).
- `parseProjection` gains `parseHosts(v.hosts)` — drops non-string name/remote/remoteCwd, a state not
  in TUNNEL_STATE_NAMES, a non-integer liveSessions (default 1 when absent).

TDD — `describe("hosts in the projection")`: round-trip (one ready dev + one down prod with
detail/version/liveSessions 2, deep-equal); drops a malformed host and keeps the rest; no-hosts
parses exactly as before (no `hosts` key). Confirm fail, implement, confirm pass, typecheck, commit.

### Task 4 — the render (board + widget)

Modify `agent/extensions/kanban/lib.ts`, `board.ts`, `lib.test.ts`.

- `HOSTS_SHOWN = 6`; `HOST_GLYPH` (ready ●, idle ○, else ◆); `HOST_TONE` (ready success, idle dim,
  building/installing/connecting warning, down/refused error).
- `hostsBody(hosts, width, style?)` — `[]` when empty/width ≤ 0; a bold `Hosts (n)` heading, then up
  to HOSTS_SHOWN rows `${glyph} ${cleanText(name)}  ${state}${version?" "+version:""}${detail?": "+cleanText(detail):""}`
  through `fit`; a `+k more` line when truncated.
- `FrameInput` gains `hosts?`; `renderFrame` appends `hostsBody(...)` **before** `changedFilesBody(...)`
  (the user's choice: the section is above Changed Files and scrolls with the body).
- `compactLines` prepends `hosts: dev ready · prod down` after its title.
- `board.ts` `frameLines` passes `...(projection?.hosts ? { hosts: projection.hosts } : {})`.

TDD — `describe("hosts render")` with a recording Style: renderFrame draws a Hosts section above
Changed Files (body lines contain `Hosts (2)`, dev/ready, prod/down: connection refused; ready
painted success, down error); no Hosts section without hosts (undefined and []); never exceeds width
(width 20, 200-char detail); strips control characters; caps at HOSTS_SHOWN + `+3 more`; compactLines
summarises. Confirm fail, implement, confirm pass + gate.test.ts green, typecheck, commit.

### Task 5 — wire the reader (kanban) and the event (pi-remote)

Modify `agent/extensions/kanban/index.ts`, `agent/extensions/pi-remote/index.ts`.

- kanban: `let hosts: HostInfo[] = []; let hostsDigest = ""; let hostsTimer;`; `HOSTS_POLL_MS = 5000`;
  `refreshHosts(ctx)` = `readMergedTunnelStates(tunnelStatesDir())` → digest-compare → publish;
  `startHostsPolling`/`stopHostsPolling` (idempotent); `publish` passes `hosts` to `buildProjection`;
  `ensureBoard`/`openOrAdopt` start the poll, `closeBoard` + the `session_shutdown` quit branch stop it;
  `pi.events?.on(TUNNEL_STATE_EVENT, ...)` beside the CHANGED_FILES_EVENT handler.
- pi-remote: `onState` gains `pi.events?.emit(TUNNEL_STATE_EVENT, undefined)`.

No new unit test (the wiring is glue; `readMergedTunnelStates` is injected-testable). Verify:
typecheck, `bun test kanban/lib.test.ts kanban/gate.test.ts`, import-not-throw
(`bun -e 'await import("./agent/extensions/kanban/index.ts")'`). **Manual check (record in the commit
message):** two herdr sessions both with remoteAgent; `/kanban` in A; in B let a host reach ready;
within 5 s A's board shows the host row; `kill -9` B → within 5 s A's row disappears. Commit.

### Task 6 — docs

Modify `agent/extensions/kanban/AGENTS.md`, `agent/extensions/pi-remote/AGENTS.md`.
- kanban: a WHERE TO LOOK row (HostInfo/hostsBody, refreshHosts/HOSTS_POLL_MS/TUNNEL_STATE_EVENT,
  readMergedTunnelStates) + the merge rule in one clause.
- pi-remote: a bullet — every process with remoteAgent publishes `<xdg>/pi-remote/tunnels/<pid>.json`
  on each transition (agent-dir cache fallback, never /tmp); display-only, a write failure swallowed.
Verify module-graph + the grep counts. Commit.

### Task 7 — e2e gate

Modify `agent/extensions/pi-remote/e2e/run.sh`, `e2e/multi-host.test.ts`.
- run.sh §7: `mkdir -p "$TMP/runtime"` (0700) + `export XDG_RUNTIME_DIR="$TMP/runtime"` so the
  children publish into the harness's dir (required — otherwise the e2e reads the operator's live
  tunnels).
- The failing test in multi-host.test.ts (reuse the two `pi --mode rpc` children fixture): "the
  states file of each live child merges into one ready host" — both children ready on rg →
  `readMergedTunnelStates` has exactly one rg row, state ready, liveSessions 2; kill one child, await
  the exit, assert liveSessions === 1 with state still ready; kill the second, assert the row is gone.
- Run the suite (the new test passes; cleanup leaves `$TMP/runtime` empty — assert with ls);
  `./scripts/check.sh`; rehearse the hook (`CHECK_STAGED=1`); commit.

## Conventions

TDD (failing test → confirm fail → implement → confirm pass → commit); measured reality beats plan
text (a conflict → a ruling in the receipt); the module-graph test needs a row for a new lib module;
per-directory typecheck (`../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json`); the pre-commit
hook runs check.sh staged; the e2e harness (`bash agent/extensions/pi-remote/e2e/run.sh`) is the
integration gate; path-scoped commits, flags before `--`.