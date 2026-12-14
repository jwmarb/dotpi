# pi-better-edit — vendored upstream with the pi-remote operations seam

Vendored copy of [`github.com/Rianico/pi-better-edit`](https://github.com/Rianico/pi-better-edit)
v2.22.3 (MIT, `LICENSE` kept), copied from the installed npm tarball — deliberately **not**
GitHub HEAD: the tarball ships no test suites, which `scripts/check.sh` would otherwise
discover and run. This directory replaced the former `npm:pi-better-edit` package (removed
from `agent/settings.json` in the same deployment): the ownership probe measured that
co-registering a package-owned name (`read`/`edit`/`undo_last_edit`) locally is a **fatal**
load error (pi exits 1 machine-wide, before `session_start`), so the two copies must never
both be in a load path at once.

## The remote seam — the locally modified files

Upstream is unmodified except for these files (plan Task 11,
`docs/superpowers/plans/2026-12-12-pi-remote.md`):

| File | What the seam adds |
|---|---|
| `src/remote-ops.ts` | NEW — the whole seam: `setRemoteOps`/`remoteOps`/`remoteEnabled`/`withHost`/`activeHost`/`fileKey`/`unfileKey`/`hostOfKey`/`hostParamSchema`/`stampEnvLine`, over `lib/remote-tunnel.ts` (`opsFor`, `remoteConfig`, `remoteCwds`), `lib/remote-env.ts` (`currentEnvHost`, `LOCAL_ENV`, `envLabel`) and `lib/remote-protocol.ts` (`RemoteOps`, `SENTINEL`). The environment axis (plan 2026-12-13): `remoteEnabled()` is configured AND the current environment routes remotely; `activeHost()` resolves the per-call `host` override (which never moves the environment) over the environment's host; `stampEnvLine` appends the `[env …]` line (decision 4). |
| `src/fs-write.ts` | `readBytes`/`writeAtomic` delegate to `remoteOps()` (`readFile`/`mkdir`+`writeFile`); `resolveTarget` returns the path unchanged in remote mode, because the tunnel applies the path policy and a local `lstat` walk would resolve a remote path against the local tree. |
| `src/read.ts`, `src/edit.ts`, `src/edit-undo.ts` | `host` schema parameter (declared only in remote mode), `SENTINEL` appended to the tool description, `execute` wrapped in `withHost(params.host, …)` and its result stamped with the `[env …]` line (`stampEnvLine`, decision 4 — the routing is otherwise silent); the edit adapter lifts `host` out before the strict payload admission and the presenter. |
| `src/undo-store.ts` | undo rows keyed `(host, path)` at `upsertUndo`/`getUndoEntry`/`deleteUndo` (the three primitives `readUndo`/`writeUndo`/`removeUndo` route through); transaction rows are unkeyed in `parseUndoRows`, where the stored path feeds file I/O back. |
| `src/snapshot-store/index.ts` | the per-path hash-anchor store keyed `(host, path)` at its public entry points — the single layer both `snapshotIOFor` (the `hashesFor` path) and the direct callers go through. |
| `package.json`, `tsconfig.json` | manifest for a directory extension (`pi.extensions: ["./index.ts"]`, no `main`/`dist`, runtime deps only) and the typecheck scope. |

Inert without configuration (the Global Constraint): with no `remoteAgent` settings every
seam function is the npm package's behaviour — no `host` parameter, plain-path store keys,
local I/O, byte-identical store rows, so no store migration. With configuration, the
ENVIRONMENT decides (decision 1): a LOCAL-environment session is local everywhere —
`remoteEnabled()` false, the trio does local I/O, and its `host` parameter is not even
declared; a REMOTE environment routes the calls. The `[env …]` stamp rides the results
whenever the settings exist.

## The `fileKey` rule

`fileKey(path)` is `` `${activeHost()}::${path}` `` in remote mode and `path` unchanged
locally — `activeHost()` is the per-call `host` override, else the current environment's
host (`undefined` ⇒ local) (Review Focus 6: the same path on two hosts is two files).
Every store key — undo
records and hash anchors — goes through it, so served anchors for `/srv/a/f.txt` on `dev`
can never be reused for the same path on `prod`. `unfileKey` is the inverse, for the few
rows whose stored path feeds file I/O back. `opsFor` is the only I/O gate: a configured host
whose tunnel is not ready is a loud error naming the host — never a silent local fallback.

## Upgrade recipe — on user request, not automatic

1. `npm pack pi-better-edit@<new>` and unpack it outside every load path (e.g. `/tmp`).
2. Diff the unpacked tree against this one; the seam hunks above are the only expected deltas.
3. Re-apply the seam hunks, and re-check `package.json`/`tsconfig.json` against the new tree.
4. Re-run this directory's checks: `cd agent/extensions/pi-better-edit &&
   ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json`, then
   `bun test agent/extensions/lib/module-graph.test.ts` and `./scripts/check.sh` from the repo root.
