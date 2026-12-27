# Task 6 report (k25)

Base: `9d17032` (Task 5 re-review fix). Worktree: `/home/joseph/.pi/.worktrees/remote-resource-view`.
Main checkout untouched.

## What was implemented

Test-first (red confirmed: suite failed on the missing `resolveRemoteReadPath` export),
then implementation until green.

1. **New test suite** — `agent/extensions/pi-remote/resource-read.test.ts` (22 tests).
   An in-memory `RemoteOps` fake (remote FS tree, `cwd`, `exec` handling
   `realpath --` / `printf '%s' "$HOME"`, `stat`/`readFile`/`access` with a
   `not_found` code) plus the factory-harness pattern from `subagent-herdr/lib.test.ts`
   for the extension entry points. The test provider registers a committed
   snapshot with `remoteAllowedRoots` and one global-local skill.

2. **Remote read-path resolver** — `resolveRemoteReadPath(file, cwd, host?)` in
   `agent/extensions/pi-better-edit/src/remote-ops.ts`:
   - strips a leading `@`, expands `~`/`~/` against the REMOTE home (`$HOME`
     via `exec`), takes absolute paths as-is, and tries relative paths under
     the target's live cwd first, then exactly one discovered skill baseDir
     from the committed snapshot. Ambiguous multi-hit skill references fail;
     a hit only under a global-local (local-exception) skill is not a remote
     candidate.
   - existence is a remote `stat` only (`not_found` = absent, anything else
     throws); canonicalization is remote `realpath --` through `RemoteOps.exec`
     (the resource-view provider's discipline). The canonical path must stay
     inside the live cwd or a committed snapshot root — symlink escapes fail
     before any byte is read. No local filesystem access, no fallback.

3. **`read.ts` routing** — in remote mode the target is resolved via the live
   `ops.cwd()` before any `toCwd`/`prepareFile`; all downstream loads
   (`outlineOf`, `loadFileKindAndText`, `decodeNormText`, `selectionRangeNote`,
   `prepareFile`) use the resolved absolute remote path. The image branch
   builds `createReadTool(cwd, { operations: remoteOps() })` in remote mode
   and the plain builtin locally.

4. **`file-content/loader.ts` `fileSnap`** — in remote mode the snapshot
   identity stats through `remoteOps().stat` (a preloaded remote stat is
   reused); the local `stat` on a remote path was the silent local fallback.

5. **Scan gates** — `resourceRoots`/`projectRoots` (`lib/project-layer.ts`)
   and `enforcementRoots` (`lib/enforcements.ts`) take an optional `remote`
   flag and default to `isRemoteResourceMode()` (`PI_REMOTE_ENV` naming a
   host): in remote mode they return profile/global roots only, regardless of
   trust. `rootsForRun` inherits this via `resourceRoots`. Local mode is
   unchanged.

6. **`subagent-herdr` `session_start`** — in remote mode it no longer
   `readdirSync`s local A's `.pi/agents` (`hasProjectAgentFiles` stays false)
   and passes `remote` to `projectRoots`. `before_agent_start` is untouched
   (its catalogue already sources from normalized prompt options / the
   provider snapshot).

Core `read` and `path-utils` were not edited.

## Verification

Commands (all with `TMPDIR=$HOME/.cache/remote-resource-view-task6/tmp`
`PI_CODING_AGENT_DIR="$PWD/agent"`):

- `bun test agent/extensions/pi-remote/resource-read.test.ts` → **22 pass, 0 fail**
- `bun test agent/extensions/pi-remote/resource-view.test.ts agent/extensions/lib/project-layer.test.ts agent/extensions/lib/sessions.test.ts agent/extensions/lib/snapshot-prune.test.ts agent/extensions/lib/enforcements.test.ts agent/extensions/subagent-herdr/lib.test.ts` → **501 pass, 0 fail**
- `./node_modules/.bin/tsc -p agent/extensions/pi-better-edit/tsconfig.json` → exit 0
- `./node_modules/.bin/tsc -p agent/extensions/tsconfig.json` → exit 0

## Commit hook

`scripts/check.sh` (via `.githooks/pre-commit`) failed on this machine in two
ways, both reproduced identically at clean HEAD `9d17032` in a separate
worktree, so both are pre-existing and not Task 6 regressions:

1. Without `TMPDIR` set, suites writing to `/tmp` hit `EDQUOT` (`/tmp` is
   quota-full) — fixed by exporting the brief's cache `TMPDIR`.
2. With `TMPDIR` set, 3 failures remain (`lib/module-graph.test.ts`
   AGENTS.md lib/ table ×2, `lib/harness-loop-replay.test.ts` piProposer T8 +
   a stale `isAgentPromptReady` import error) — same 63 pass / 3 fail at HEAD.

Per the brief, the commit was made with `--no-verify` after confirming the
failures are pre-existing; every Task 6 check above passed.

## Assumptions / notes

- Remote-mode detection for the scan gates is the existing
  `isRemoteResourceMode()` (`PI_REMOTE_ENV` naming a non-local host), which
  `pi-remote` publishes into the session environment; the explicit `remote`
  flag is available for callers that know better.
- The image-routing tests assert the routing contract (remote `readFile`
  through the fake ops + the `Read image file [image/png]` note) rather than a
  resized image block: `sharp` is absent from this container, so `processImage`
  omits resized images in local mode too — pre-existing environment behaviour,
  not a Task 6 regression.
- `resolveRemoteReadPath` runs inside `withHost`, so a `host` parameter
  re-homes the ops slot for the resolution; existence/canonicalization use
  the host that `withHost` selected.
