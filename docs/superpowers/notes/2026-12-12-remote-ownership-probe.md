# pi-remote Task 1 probe findings — load order and tool-name ownership

Measured 2026-12-12 with `agent/extensions/probe-ownership/index.ts` (throwaway; deleted by Task 15) for Task 1 of `docs/superpowers/plans/2026-12-12-pi-remote.md`. Tasks 7, 9, 11, 12 cite this file.

## Verdicts

- **Local-vs-package order:** built-in tool names (`write`, `bash`, `grep`, `find`, `ls`) are won by a local `agent/extensions/**` registration — the built-in is silently replaced, no conflict, no warning; package-owned names (`read`/`edit`/`undo_last_edit`/`ffgrep`/`fffind`) cannot be won by a local registration at all — co-registration aborts pi startup (`exit 1`, the package refused with "Tool X conflicts with …"), so between a local extension and an npm package there is no load-order precedence, only a fatal collision.
- **The active search names and their owner:** active search tools are `grep`/`find`/`ls` (built-in, locally winnable), `ffgrep`/`fffind` (Pi-Bolt: `opensec-pi-fff@0.11.1` — overlay claim confirmed; bun: `@ff-labs/pi-fff@0.11.0` from settings `packages`); `fff-multi-grep`/`multi_grep` are registered by **no** incumbent on either runtime (overlay claim refuted for those two names — the probe's sentinels won them unopposed).
- **Sentinel channel sufficient:** **yes** — `pi.getAllTools()` at `session_start` in RPC mode exposes the winner's `description` (sentinel hit), `sourceInfo.path`, `sourceInfo.origin`, and active-set membership for every tool, which is exactly what Tasks 7/9/12's ownership checks read.

## Measured environment

| | Pi-Bolt runtime | bun runtime |
|---|---|---|
| binary | `agent/cache/pi-shim/pi` → `~/.pi-bolt/pi-bolt-linux-x64/pi` | `~/.bun/bin/pi` → global bundle `cli.js` |
| version | `1.10.0 (Pi-Bolt 1.4.9, linux-x64, JIT off)` | `1.4.0` |
| fff provider | `opensec-pi-fff@0.11.1` (`agent/npm/node_modules/opensec-pi-fff/dist-bun/index.js`) — **injected overlay**, not in settings `packages` | `@ff-labs/pi-fff@0.11.0` (`agent/npm/node_modules/@ff-labs/pi-fff/src/index.ts`) — from settings `packages` |
| editor tools | `pi-better-edit@2.22.3` (`dist/index.js`) | same |

Settings `packages` (read from `agent/settings.json`, unmodified): `git:github.com/samfoy/pi-lsp-extension`, `npm:@ff-labs/pi-fff`, `npm:pi-better-edit`, `npm:pi-blackhole`, superpowers.

## e2e invocation (working, per plan)

```
pi --mode rpc --no-session --offline </dev/null
```

`session_start` **fires in RPC mode** on both runtimes (`reason: "startup"`) and the probe wrote `/tmp/pi-probe-tools.json` — the plan's fallback `pi -p "ping" --no-session --offline` was **not needed and not used**.

## Probe arming (deviation from the plan's Step 1)

The plan's probe arms all 12 sentinels unconditionally. Measured (matrix below): with the sentinels registered, **pi will not start at all** on this machine — registering a package-owned name makes pi refuse the package (load error), and pi exits 1 on any extension load error **before** `session_start` (`process.exit(1)` in pi's `main.js`). An always-armed probe committed to `agent/extensions/` would break every pi process machine-wide until Task 15 (this machine runs many concurrent pi sessions). So the committed probe arms only under `PI_PROBE_ARMED`:

- unset (committed default): registers nothing; appends the load-order line only. **Proven safe**: Pi-Bolt RPC exit 0, zero stderr, no JSON.
- `PI_PROBE_ARMED=all`: all 12 contested names — reproduces the fatal package conflicts (recorded below).
- `PI_PROBE_ARMED=skip-package`: contested names minus the five package-owned names (`read`, `edit`, `undo_last_edit`, `ffgrep`, `fffind`) — pi boots and the winners map is captured.

## Run matrix

| run | runtime | PI_PROBE_ARMED | mode | exit | JSON written |
|---|---|---|---|---|---|
| pibolt-all | Pi-Bolt | all | rpc | 1 | no (fatal: 5 package-name conflicts) |
| pibolt-skip | Pi-Bolt | skip-package | rpc | 0 | **yes** |
| bun-all | bun | all | rpc | 1 | no (fatal: 5 package-name conflicts) |
| bun-skip | bun | skip-package | rpc | 0 | **yes** |
| unarmed | Pi-Bolt | (unset) | rpc | 0 | no (safety check of committed default) |

## Load-order log (verbatim, `/tmp/pi-probe-order.log` after the 5 runs, seq 0–4)

```
0	file:///home/joseph/.pi/agent/extensions/probe-ownership/index.ts
1	file:///home/joseph/.pi/agent/extensions/probe-ownership/index.ts
2	file:///home/joseph/.pi/agent/extensions/probe-ownership/index.ts
3	file:///home/joseph/.pi/agent/extensions/probe-ownership/index.ts
4	file:///home/joseph/.pi/agent/extensions/probe-ownership/index.ts
```

The log records the probe's own import per pi process (one line per boot, seq resets with `PI_PROBE_SEQ_RESET=1`); it proves the probe is auto-loaded at every startup. Local-vs-package **order** is not readable from it — the loader's package-before-local order is fixed; the ownership evidence is the winners maps and the conflict logs below.

## arm=all: co-registering a package-owned name is fatal (stderr verbatim)

### Pi-Bolt (`exit 1`)

```
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js": Tool "read" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts. Two packages provide this tool: exclude one with pi-bolt remove --pi-bolt <source> (add --local for a project package; https://github.com/opensec-git/Pi-Bolt#pi-and-pi-bolt-side-by-side)
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js": Tool "edit" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts. Two packages provide this tool: exclude one with pi-bolt remove --pi-bolt <source> (add --local for a project package; https://github.com/opensec-git/Pi-Bolt#pi-and-pi-bolt-side-by-side)
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js": Tool "undo_last_edit" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts. Two packages provide this tool: exclude one with pi-bolt remove --pi-bolt <source> (add --local for a project package; https://github.com/opensec-git/Pi-Bolt#pi-and-pi-bolt-side-by-side)
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/opensec-pi-fff/dist-bun/index.js": Tool "ffgrep" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts. Two packages provide this tool: exclude one with pi-bolt remove --pi-bolt <source> (add --local for a project package; https://github.com/opensec-git/Pi-Bolt#pi-and-pi-bolt-side-by-side)
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/opensec-pi-fff/dist-bun/index.js": Tool "fffind" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts. Two packages provide this tool: exclude one with pi-bolt remove --pi-bolt <source> (add --local for a project package; https://github.com/opensec-git/Pi-Bolt#pi-and-pi-bolt-side-by-side)
Hint: Start without extensions using "pi-bolt -ne".
```

### bun (`exit 1`)

```
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/@ff-labs/pi-fff/src/index.ts": Tool "ffgrep" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/@ff-labs/pi-fff/src/index.ts": Tool "fffind" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js": Tool "read" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js": Tool "edit" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts
Error: Failed to load extension "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js": Tool "undo_last_edit" conflicts with /home/joseph/.pi/agent/extensions/probe-ownership/index.ts
Hint: Start without extensions using "pi -ne".
```

Note the asymmetry: Pi-Bolt adds "Two packages provide this tool: exclude one with `pi-bolt remove`"; bun reports plain conflicts. Both then exit 1 before any session.

## Winners maps (verbatim)

Captured from `pi.getAllTools()` at `session_start` with `PI_PROBE_ARMED=skip-package`, `--mode rpc --no-session --offline`. `sentinel: true` ⇒ the probe (local top-level) owns the name; the five `sentinel: false` contested rows are the package owners. `activeToolsReceiver: "pi"` — `getActiveTools`/`getAllTools`/`setActiveTools` are functions on `pi` and **undefined on the event `ctx`** in both runtimes (`registryMembers` rows below).

### Pi-Bolt winners map

```json
{
  "capturedAt": "2026-12-13T03:04:18.349Z",
  "armed": "skip-package",
  "reason": "startup",
  "activeToolsReceiver": "pi",
  "registryMembers": {
    "pi": {
      "getActiveTools": "function",
      "getAllTools": "function",
      "setActiveTools": "function"
    },
    "ctx": {
      "getActiveTools": "undefined",
      "getAllTools": "undefined",
      "setActiveTools": "undefined"
    }
  },
  "tools": [
    {
      "name": "read",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "bash",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "powershell",
      "winner": "builtin:powershell",
      "origin": "top-level",
      "active": false,
      "sentinel": false
    },
    {
      "name": "edit",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "write",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "grep",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "find",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "ls",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "display_file",
      "winner": "/home/joseph/.pi/agent/extensions/display-file.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "on_halt",
      "winner": "/home/joseph/.pi/agent/extensions/on-halt.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "sleep",
      "winner": "/home/joseph/.pi/agent/extensions/sleep.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "fff-multi-grep",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "multi_grep",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "subagent",
      "winner": "/home/joseph/.pi/agent/extensions/subagent-herdr/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "subagent_tasks",
      "winner": "/home/joseph/.pi/agent/extensions/subagent-herdr/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "pi_update",
      "winner": "/home/joseph/.pi/agent/extensions/auto-update/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "todo",
      "winner": "/home/joseph/.pi/agent/extensions/todo.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "questionnaire",
      "winner": "/home/joseph/.pi/agent/extensions/ask-user.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "trade_journal",
      "winner": "/home/joseph/.pi/agent/extensions/trade-journal/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_diagnostics",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_hover",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_definition",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_references",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_symbols",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_rename",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_code_actions",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_completions",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "code_overview",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "ast_search",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "code_rewrite",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "undo_last_edit",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "recall",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-blackhole/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "ffgrep",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/opensec-pi-fff/dist-bun/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "fffind",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/opensec-pi-fff/dist-bun/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "codemode",
      "winner": "builtin:codemode",
      "origin": "top-level",
      "active": false,
      "sentinel": false
    },
    {
      "name": "tool_search",
      "winner": "builtin:tool-search",
      "origin": "top-level",
      "active": false,
      "sentinel": false
    }
  ]
}
```

### bun winners map

```json
{
  "capturedAt": "2026-12-13T03:04:49.286Z",
  "armed": "skip-package",
  "reason": "startup",
  "activeToolsReceiver": "pi",
  "registryMembers": {
    "pi": {
      "getActiveTools": "function",
      "getAllTools": "function",
      "setActiveTools": "function"
    },
    "ctx": {
      "getActiveTools": "undefined",
      "getAllTools": "undefined",
      "setActiveTools": "undefined"
    }
  },
  "tools": [
    {
      "name": "read",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "bash",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "powershell",
      "winner": "builtin:powershell",
      "origin": "top-level",
      "active": false,
      "sentinel": false
    },
    {
      "name": "edit",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "write",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "grep",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "find",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "ls",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "questionnaire",
      "winner": "/home/joseph/.pi/agent/extensions/ask-user.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "pi_update",
      "winner": "/home/joseph/.pi/agent/extensions/auto-update/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "display_file",
      "winner": "/home/joseph/.pi/agent/extensions/display-file.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "on_halt",
      "winner": "/home/joseph/.pi/agent/extensions/on-halt.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "fff-multi-grep",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "multi_grep",
      "winner": "/home/joseph/.pi/agent/extensions/probe-ownership/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": true
    },
    {
      "name": "sleep",
      "winner": "/home/joseph/.pi/agent/extensions/sleep.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "subagent",
      "winner": "/home/joseph/.pi/agent/extensions/subagent-herdr/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "subagent_tasks",
      "winner": "/home/joseph/.pi/agent/extensions/subagent-herdr/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "todo",
      "winner": "/home/joseph/.pi/agent/extensions/todo.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "trade_journal",
      "winner": "/home/joseph/.pi/agent/extensions/trade-journal/index.ts",
      "origin": "top-level",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_diagnostics",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_hover",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_definition",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_references",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_symbols",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_rename",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_code_actions",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "lsp_completions",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "code_overview",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "ast_search",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "code_rewrite",
      "winner": "/home/joseph/.pi/agent/git/github.com/samfoy/pi-lsp-extension/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "ffgrep",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/@ff-labs/pi-fff/src/index.ts",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "fffind",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/@ff-labs/pi-fff/src/index.ts",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "undo_last_edit",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-better-edit/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "recall",
      "winner": "/home/joseph/.pi/agent/npm/node_modules/pi-blackhole/dist/index.js",
      "origin": "package",
      "active": true,
      "sentinel": false
    },
    {
      "name": "codemode",
      "winner": "builtin:codemode",
      "origin": "top-level",
      "active": false,
      "sentinel": false
    },
    {
      "name": "tool_search",
      "winner": "builtin:tool-search",
      "origin": "top-level",
      "active": false,
      "sentinel": false
    }
  ]
}
```

## Consequences for later tasks

1. **Task 9** (`pi-remote` registers `bash`/`write`/`grep`/`find`): these are built-in names — a local registration silently wins them on both runtimes. Safe. It must **not** register `ffgrep`/`fffind` — co-registration with fff is boot-fatal; deactivate fff via `pi.setActiveTools` (available on `pi` only, not `ctx`).
2. **Tasks 11/12** (vendored `read`/`edit`/`undo_last_edit` vs `npm:pi-better-edit`): the plan's ordering — "the local copy must own the names **before** the npm copy leaves, so there is never a window with no owner" — is **refuted by the probe**: with both registered, pi exits 1 (the exact `read`/`edit`/`undo_last_edit` conflicts above). The safe ordering is the opposite: **remove `npm:pi-better-edit` from settings first (Task 12), then let the vendored copy register** — and land both in one deployment, because the "no owner" window that the plan fears is harmless (pi's built-in `read`/`edit` are replaceable and come back) while the "both owners" window is a machine-wide boot failure.
3. **Task 7** (`checkOwnership`): the incumbent is readable per the sentinel channel; also note a co-registration conflict is not survivable at runtime — the refusal must prevent registration, not report after it.
4. **Search deactivation** (plan's `batt` row): the active fff names to deactivate are exactly `ffgrep` + `fffind` on both runtimes; `fff-multi-grep`/`multi_grep` do not exist as registered tools on this install and need no deactivation.

## Facts measured post-probe (Task 15)

- **Model-free pi invocation** — recorded above under "e2e invocation":
  `pi --mode rpc --no-session --offline </dev/null` fires `session_start` on
  both runtimes; the plan's `pi -p "ping" --no-session --offline` fallback
  was not needed and not used.
- **Musl target install path (Task 5, this host):** `rustup target add
  x86_64-unknown-linux-musl` through `~/.cargo/bin/rustup` — rustup is
  installed `--no-modify-path`, so `~/.cargo/bin` is not on PATH and builds
  need `PATH="$HOME/.cargo/bin:$PATH"`. The musl-tools + `.cargo/config.toml`
  linker fallback was not needed (same ruling in
  `agent/extensions/pi-remote/AGENTS.md`).
