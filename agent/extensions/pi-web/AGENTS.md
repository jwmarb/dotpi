# pi-web — the gated launcher for the pi-web daemon

The inventory row is in `agent/extensions/AGENTS.md` (the `pi-web/` row of WHERE TO LOOK); the
operator guide is `docs/pi-web.md`; the daemon's own rules live under `scripts/pi-web/` (each
module's header owns its rule). This file covers what you need to change the LAUNCHER itself —
`index.ts`, which pi auto-loads in every session, including the 350+ subagent runs.

## The gates — a spawn needs all three

1. **Not a subagent child.** `PI_SUBAGENT_RUN_ID` (kanban's bail, widened) OR
   `PI_SUBAGENT_LINEAGE` (`lib/agents.ts` `LINEAGE_ENV`) → return. D3: a child pane never starts,
   keeps alive, nor terminates the daemon, and a grandchild carries the lineage.
2. **Interactive TUI.** `process.stdin.isTTY` — pi's RPC mode, `pi -p`, and the `--offline` probe
   all run without one, and a probe that spawned a daemon would leak a process per invocation.
3. **`session_start` with reason `startup`** (the `git-hooks.ts` gate shape) — `/new`, `/resume`
   and `/fork` must not re-spawn what startup already started.

Plus the lock pre-check: a live pid+heartbeat pair (`<agentDir>/pi-web/`, staleness
`HEARTBEAT_STALE_MS` 60 s — both halves required: a pid alone says nothing after the process
dies, a heartbeat alone proves nothing about a process) is a no-op. The read is ADVISORY — the
daemon's own single-instance claim (`scripts/pi-web/lifecycle.ts`) is the authority for the race
this cannot arbitrate, because two parents starting at once can race the lock file. Crash
recovery is exactly this gate re-running: kill -9 the daemon and the next parent session start
respawns it (the daemon writes nothing that needs repairing).

## Never import a daemon module at startup

The import allowlist is `node:child_process`, `node:fs`, `node:os`, `node:path`, `../lib/layout.js`,
`../lib/runtime.js` — and `@earendil-works/pi-coding-agent` as a TYPE-ONLY import (erased by
bun/jiti, so nothing from it loads). A daemon module binds a port; importing one at pi startup
would be a startup hazard in every session. The allowlist is a TEST, not a comment:
`launcher.test.ts` gate (e) reads this file's own import specifiers. The two lock-file names are
spelled here rather than imported from `scripts/pi-web/paths.ts` for the same reason;
`paths.test.ts` pins them as the daemon's.

## The measured spawn argv

`[<bun>, "<repo>\\scripts\\pi-web\\daemon.ts"]` — the program is always BUN: the daemon needs
`Bun.serve`, and node cannot run it at all (node's type-stripping does not remap the daemon's
`.js` specifiers to `.ts`, so `node scripts/pi-web/daemon.ts` dies with ERR_MODULE_NOT_FOUND —
`--experimental-strip-types` fails the same way; node is not a fallback runtime). Where bun
comes from:

- **compiled Pi-Bolt** — `execPath` IS pi; its embedded bun runs the script under `BE_BUN_ENV`,
  as kanban's board process does;
- **bun-hosted pi** (`process.versions.bun` set) — `process.execPath`;
- **node-hosted pi** — `bun` resolved from PATH, then `~/.bun/bin` (kanban's `findBun()`
  precedent, copied here — the import allowlist forbids importing kanban's lib). No bun found ⇒
  NO spawn: one logged line via `effects.log`, startup unaffected.

Never a `pi` program: `pi.exe` as a JS runner swallows the script as its own argv and hangs
(`ETIMEDOUT`, measured — `docs/pi-web-spikes.md` §Step 5b). win32 puts the script on argv
(CreateProcess cannot exec a `.ts` by its shebang); on POSIX a bun-hosted pi runs the script and
its `#!/usr/bin/env bun` shebang owns it, a node-hosted pi spawns the resolved bun explicitly
(the shebang's PATH lookup would miss a `~/.bun/bin`-only install).

The spawn itself is detached, `stdio: "ignore"`, `windowsHide: true`, `unref()` — the five keys
are a measured contract pinned by `launcher.test.ts` (`spawnOptions`), because `windowsHide` is
the one property a fake `spawn` effect cannot observe (a detached child flashing a console window
at every parent startup). Env: the runtime floor only (`SPAWN_ENV_KEYS` allow-copy — narrower
than `scripts/pi-web/env-scrub.ts`'s KEEP set; the scrub is the daemon's authority and runs as
its first startup step).

## Conventions

- **Every failure is swallowed.** A bad lock file, an unwritable state dir, or a throwing spawn
  costs this startup's daemon and nothing else — `maybeStartDaemon` returns false and pi starts.
  This extension must never be the reason pi will not start.
- **No work at module top level.** check.sh IMPORTS this file; a top-level side effect is
  startup-fatal (`agent/extensions/AGENTS.md` › ANTI-PATTERNS).
- **It registers no tools, no commands, no UI, no keybindings** — its whole cost is one lock
  read and one spawn at startup.
- The daemon's lifecycle rules (60 s parent-count grace, clean shutdown, version skew after
  `auto-update`) are NOT here — they live in `scripts/pi-web/lifecycle.ts` + `daemon.ts`, and the
  operator-facing story is `docs/pi-web.md`.
