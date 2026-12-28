# kanban — the orchestrator's board: single-writer state, settle guard, read-only side-pane viewer

The inventory row is in the repo-root `AGENTS.md` (`:60`, the `kanban/` row of WHERE TO LOOK). This file covers what you need to change the module itself.
Line refs were checked on 2026-12-26. The files change often, so grep for the exported name if a ref misses.

## WHERE TO LOOK

| Question | Answer |
|---|---|
| Op semantics, id minting, note rules | `lib.ts` `applyOp` (`:294`, pure: never mutates `prev`, throws `KanbanError` to refuse). `KanbanOp` (`:108`): add/move/note/rename/link/unlink/drop/clear_done — `show` is not an op, it short-circuits in `index.ts:643`. Column aliases (`todo`, `wip`, `doing`, …) are accepted for humans |
| Caps | `lib.ts:95-106`: `MAX_CARDS` 200, `MAX_TITLE` 200 (enforced `:275`), `MAX_NOTE` 500 (`:281`), `MAX_RUNS_PER_CARD` 8, `MAX_ADD_PER_CALL` 20. The last reaches the prompt only through the refusal message at `:306`, which interpolates the constant, so raising the cap breaks no prose |
| How state survives reload/rewind | `lib.ts` `reconstructFromEntries` (`:474`) replays the session branch: tool-result `details.state` plus `kanban-state` custom entries from `/kanban`. A malformed newest snapshot is skipped in favour of the previous one. `index.ts` `repair()` re-appends when the digest differs |
| Settle guard | `lib.ts` `SETTLE_DISPOSITION` (`:749`, the one rule table) → `settleDisposition`/`actionableCards`/`settleSignature`/`nudgeFor` (`:764`, `:784`, `:802`, `:848`). The nudge's move clauses come from `NUDGE_MOVE_TARGETS` (`:812`; a non-exempt target is a compile error), and the prompt sentence is `SETTLE_GUIDELINE` (`:775`), hand-written but tested against the table. Wired at `index.ts:858` (`agent_before_settle`; `agent_settled` at `:845` only repairs + refreshes the widget). It acts only when `outcome === "completed"` and dedupes by signature (columns **and** run statuses). Before either, an early probe return: `probeSessionAsync(rootSessionIdForProcess(process.env, ctx.sessionManager.getSessionId()))` (`index.ts:864-865`, imports `../lib/session-async.ts` / `../lib/session-identity.ts` at `:108-109`) returns while the current root session owns pending async work, before the outcome check, `nudgeFor` and any `nudged` mutation — so the next settle after the work finishes still nudges on this state. A missing/invalid session id or a probe failure fails open to the existing behaviour |
| Who owes an action | Read `SETTLE_DISPOSITION`; in prose: done/blocked are exempt. A card whose linked run is positively `running` is exempt. in_progress is always actionable. backlog/review are exempt only while something else is waiting |
| Pane open/adopt/close, projection publish | `index.ts` (`publish`, `replaceSync`, `findBun`). The pane registry is process-global (`Symbol.for("pi.kanban.boards")`, `:153`); `/reload` adopts (`ensureBoard(ctx, "adopt")`, `:821`) |
| No-pane fallback | `index.ts` uses a compact widget (no herdr, tiny pane, no bun, failed launch — checked after `LAUNCH_CHECK_MS` 1500, `:117`). `deactivateTool()` (`:467`) handles print/json sessions |
| The viewer process | `board.ts`: shebang, plain bun, args from `lib.ts` `parseBoardArgs` (`:1637`, returns a usage `string`, exit 2) |
| Linked-run badges + child `todo` counts | `runs.ts` is the only reader of `subagent-runs/<id>/meta.json` (through `../subagent-herdr/rundir.js`). `readRunTodos` opens the transcript once and `fstat`s it once; every decision uses that one fd and size. The pure steps are exported and tested directly: `memoDecision` (`:141`), `eofBoundary` (`:219`), `scanRegion` (`:280`), `readLadder` (`:379`, 32 KB → 512 KB → `EVIDENCE_TAIL_BYTES` 4 MB). It keeps a `size:mtimeMs` cache and an append-only `scannedTo` memo, and the counts come from `lib/todo.ts` `latestTodoCounts`. A `meta.json` whose status is not in `RUN_STATUSES` reads as `unknown`. The counts are advisory and never move a card |
| Pane geometry | `lib.ts` `decideSplit` (`:1322`) |
| `/kanban` + tool argument parsing | `lib.ts` `parseCommand` (`:1445`) → `opFromParams` (`:1513`), plus `prepareToolArgs` (`:1598`) on pi's `prepareArguments` seam (`index.ts:636`), which runs **before** pi validates `op` against the literal union — that ordering is why the shim exists at all, because an `op` it cannot fold dies in pi's generic dump instead of this module's prose. Its `op` rule is `unwrapQuotes` → trim → lowercase → every run of whitespace or `-` becomes `_` (the same fold `parseColumn` does for columns; no declared op literal contains a space, so nothing legitimate is lost). `gate.test.ts` pins that the registered tool definition still carries the hook — the runtime has one call site — and that the schema's properties are exactly the parameters the shim repairs. All three functions repair every string argument first: `unwrapQuotes` (`:204`) for `id`/`column`/`run_id` and for the `/kanban` verb (it is echoed into the `Unknown subcommand` refusal, which reaches `ctx.ui.notify`), `unwrapFreeText` (`:216`) for `title`/`titles`/`note`; `TOKEN_PARAMS` (`:1576`) and `FREE_TEXT_PARAMS` (`:1574`) are that table. Pane verbs: show/open/close/restart/help |
| What the pane draws | `lib.ts` `renderFrame` (`:1211`), `compactLines` (`:1255`, max 8 cards, hosts through its last argument). `board.ts` restores the terminal in `restore()` (`:148`) on every exit |
| The Hosts section (cross-session) | `lib.ts` `hostsBody` + `HOST_GLYPH`/`HOST_TONE`/`HOSTS_SHOWN` (6): drawn ABOVE Changed Files, so the board's own paging carries it — not a fixed header. `index.ts` `refreshHosts`/`HOSTS_POLL_MS` (5 s)/`TUNNEL_STATE_EVENT` read `../lib/tunnel-states.ts` `readMergedTunnelStates(tunnelStatesDir())` and republish the projection only when the rows changed. The merge: one row per host, best state wins (ready > connecting > installing > building > refused > down > idle), ties by `writtenAt`, a host in no live file is omitted (never shown down), liveness by pid. `board.ts` passes `projection.hosts` through and never reads a file |
| Cross-extension events | `../changed-files.ts` ↔ `CHANGED_FILES_EVENT`, `kanban:pane` (live flag), `lib/todo.ts` `RUN_TODOS_EVENT`, `lib/tunnel-states.ts` `TUNNEL_STATE_EVENT` (pi-remote → kanban; the states file is the payload, the event only says "read it") |

## CONVENTIONS

- **One writer.** Only `index.ts` (the orchestrator's pi) mutates state. `board.ts` only reads a disposable
  `projection.json` in `$XDG_RUNTIME_DIR/pi-kanban/<pid>-*` (tmpdir fallback). It never lives under `agent/`,
  because that directory is synced by Nextcloud. User edits go through `/kanban`, never through the pane.
- **Parallel calls compose in call order.** Ops apply to the in-memory state synchronously, before any `await`.
  `/kanban` edits made while a response is streaming are picked up by the `turn_end`/`agent_settled` repair.
- **Orchestrator only.** The factory returns immediately when `PI_SUBAGENT_RUN_ID` is set, and `gate.test.ts`
  pins this. That gate is also what keeps `dynamic-prompt.ts`'s board section out of a child's prompt.
- **No WIP limit.** Several cards may be `in_progress` (unlike `lib/todo.ts`).
- **Refuse, don't repair.** `add` cannot target `blocked`, and a blank `column` refuses on `add` as
  well as on `move` rather than falling through to the backlog default. `move` to blocked requires a
  note. A blank note on `move` keeps the existing note, and leaving `blocked` drops the blocker
  note. Cards are never auto-moved.
  `nextId` only increases, so ids are never reused.
- **One repair, at the parameter seam.** `prepareToolArgs` (pi's `prepareArguments`, so it runs before
  pi validates `op`, which is a union of literals), `parseCommand` and `opFromParams` strip a quote
  pair a model wrapped a bare value in (`id: "\"k16\""` is what a model that escapes its own JSON
  sends). The two policies differ on purpose: `unwrapQuotes` peels aggressively and is safe for the
  token fields `id`/`column`/`run_id` and for the two bare words `op` and the `/kanban` verb: each
  has to match a pattern or a literal, so a legitimate quote inside one is impossible.
  `unwrapFreeText` peels a layer only when no quote character occurs
  inside it, because a title or note cut open at the head quote (`"yes" or "no"` → `yes" or "no`) is
  what gets stored, drawn and persisted. A bare pair is content in both: `unwrapQuotes('""')` is the
  two quote characters it was sent as, so `note: '""'` does **not** clear a note — the tool promises
  `''` for that. Both trim. Token fields are additionally `cleanText`ed at this funnel, since they
  are interpolated into refusals, and `findCard` names the id shape when a mangled id still arrives.
  This is parameter normalisation, the one place input is repaired rather than refused — `applyOp`
  still refuses every op whose semantics it cannot honour.
- **`cleanText` strips C0/C1 control characters (including ESC and `U+009B`)** from titles, notes and agent
  names, because they are drawn into a raw terminal.
- `lib.ts` imports `@earendil-works/pi-tui` width helpers, the two id patterns from `../lib/run-identity.js`, a *type* from `../subagent-herdr/rundir.js`, a *type* from `../lib/remote-config.js` (the default host whose `remoteCwd` the board shows as the session cwd), and `TUNNEL_STATE_NAMES` + `type TunnelStateName` from `../lib/tunnel-states.js` (the merge's rank table and the projection's state field) — nothing else.

## COMMANDS

```sh
bun test agent/extensions/kanban/lib.test.ts agent/extensions/kanban/gate.test.ts agent/extensions/kanban/async-suppression.test.ts
bun test agent/extensions/kanban/publish.test.ts   # alone: mock.module("node:fs") is process-wide; check.sh §3 isolates it
cd agent/extensions/kanban && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json   # tests not in include
```

`async-suppression.test.ts` calls `mock.module("./lib.js", …)`, so it snapshots `realLibExports` before mocking (`:22-25`) — a later snapshot would recurse.

## ANTI-PATTERNS

- Giving `board.ts` any write path (inbox, marker, lock). That second writer is why the old `plan` extension was deleted.
- File-watching `projection.json`. An atomic rename replaces the inode, so the viewer watches the **directory** and also polls every 1 s.
- Replacing `replaceSync` with a bare `rename`. On Windows, `rename` throws EPERM while the target exists.
- Gating the settle guard on `event.context.canContinue`. It reads `false` at handler time.
- Treating a lower `revision` as stale in the viewer. A rewind lowers it legitimately, so only a lower projection `seq` is stale.
- Exiting `board.ts` without restoring the terminal (alt screen, cursor, raw mode, autowrap).
