# agent/extensions — local pi extensions auto-loaded at startup

pi loads every top-level `*.ts` here as an independent extension. There is no manifest: `settings.json`
`extensions` only toggles builtins. pi enters a subdirectory only through its `index.ts`. `lib/` has none, so it is the
shared helper layer and never an extension. `kanban/`, `model-fallback/`, `ralph-loop/` and `subagent-herdr/` each
have their own AGENTS.md.

## WHERE TO LOOK

| File | Registers / owns |
|---|---|
| `ask-user.ts` | `questionnaire` tool: TUI option list + free-text fallback |
| `changed-files.ts` | `/changed-files`, `/diff`: session change widget (emits the event kanban listens to) |
| `display-file.ts` | `display_file` tool: spawns the platform opener detached |
| `dynamic-prompt.ts` | `before_agent_start`: replaces pi's system prompt — and renders the `## Environment` section (the environment axis's every-turn channel, read from `lib/remote-env.ts` + `lib/remote-tunnel.ts`: the forced prompt SUPPRESSES the sections pi-remote writes). Registers no tool. |
| `firecrawl-cli.ts` | `tool_call` guard that refuses, before the shell sees them, a keyless `firecrawl search` with no `--sources` and the positional `firecrawl search alexandria "…"` (`bash` and `powershell`; allow-when-uncertain, never a rewrite). The `loadDotenv` + `FIRECRAWL_API_URL`/quiet-defaults plumbing is why the file exists at all. The decision is the pure `guardFirecrawlSearch` in `lib/firecrawl-search.ts`. Registers no tool. |
| `git-hooks.ts` | On the `session_start` reason `startup` only (`:37`): arms `core.hooksPath`, then runs `setup-deps.ps1` on Windows or `setup-deps.sh` |
| `init.ts` | `/init`: deterministic AGENTS.md tiering. Its `NESTED_LINE_RANGE` constant is the line budget these files obey |
| `litellm.ts` | `async`. Fetches the model catalog at load and registers nothing if the host is unreachable. The pure `buildModels`/`thinkingLevelMapFor` are tested in `lib/litellm.test.ts`, and a reply with no `data` now warns |
| `local.ts` | Host shim: re-points the builtin `openai` provider at a LAN host. It is tracked and loads on every machine |
| `on-halt.ts` | `on_halt` tool: background `bash -c` watch; wakes the agent with an `[on_halt]` steer message on exit/error/timeout. The state machine is `createWatchdog` behind `HaltEffects`, tested in `lib/on-halt.test.ts`. Remote mode: with `remoteAgent` configured, the watched command runs through the target host's tunnel (`createRemoteHaltEffects` over `lib/remote-tunnel.ts` — the exec op, timeout riding the tunnel), the schema gains an optional `host` parameter, and the wake names the host; a down host or an active refusal errors the watch loudly and never spawns locally. The watchdog pick follows the ENVIRONMENT (`lib/remote-env.ts`): a local environment answers locally (the wake carries no host label); a remote environment answers the environment's host, and the per-call `host` overrides one watch. Inert without configuration. Publishes each live watch id through the optional `HaltEffects.onWatch`/`onSettle` hooks into `lib/on-halt-watches.ts`, wired in `activate()` into both the local and the per-host effects bags |
| `pi-bolt-host.ts` | No-op unless compiled. Under Pi-Bolt it gives pi-blackhole a resolvable host package |
| `sessions.ts` | `/sessions`: the session list from pi's `SessionManager.list()` — the environment-tag writer (`tagLiveSessionEnv`, INERT without `remoteAgent`) and the environment-filtered resume view (the modal filters by the current environment, Ctrl-A shows all; a cross-environment resume carries the environment through `switchSession`'s `withSession` — pi is stale after the replacement, so the move and the re-tag ride the replacement's own ctx) |
| `sleep.ts` | `sleep` tool: bounded pause, edge-triggered wake. Minimal template (`:185` → `:186`). Host-independent in remote mode — a pure local timer, no process, filesystem or network touchpoint; its early-wake picks up `[on_halt]` wakes from remote watches (T15 ruling) |
| `sleep-guard.ts` | `tool_call` guard that refuses, before the shell sees them, a `sleep` in a `bash`/`powershell` command line (any duration, both shells; fails open, never a rewrite). The decision is the pure `guardShellSleep` in `lib/sleep-guard.ts`. Registers no tool. |
| `startup-fetch.ts` | `/fetch`, `/builtin-header`: neofetch-style header. Reads `settings.json` `startupFetch` through `lib/settings.ts` (so a project `.pi/settings.json` overrides it) and writes it with `patchSettingsKey` (global file only) |
| `todo.ts` | `todo` tool + `/todos`. **Registered only in a subagent child** (`PI_SUBAGENT_RUN_ID`, `:166`) |
| `auto-update/` | `/update` + `pi_update` tool. `index.ts` owns the check decision — `compareSemver` (semver prerelease order) and `planUpdateCheck`, tested in `lib/auto-update.test.ts`; a failed check is reported as an error, never as "up to date". `status.ts` owns the vocabulary shared by every update surface — `UpdateStatus`, `describeUpdate`, and the memoised check factory `createUpdateStatusMemo` (`CHECK_INTERVAL_MS`), tested in its own `lib/auto-update-status.test.ts` — the decision only: each surface writes its own sentence |
| `pi-better-edit/` | `read`/`edit`/`undo_last_edit` — vendored upstream v2.22.3 (MIT) from the npm tarball, replacing the removed `npm:pi-better-edit` package (co-registering a package-owned name locally is boot-fatal, so the two copies never share a load path). Carries the pi-remote operations seam (`src/remote-ops.ts` over `lib/remote-tunnel.ts`): remote I/O through the tunnels with `(host, path)` store keying, inert without `remoteAgent` settings. Its own `AGENTS.md` carries the provenance, the seam's file list and the upgrade recipe |
| `pi-remote/` | `bash`/`write`/`grep`/`find` with an optional `host` parameter, routed by the CURRENT ENVIRONMENT (`lib/remote-env.ts` — `local` the unconditional default, or a named host): a local environment runs the built-ins' local ops, a remote one the per-host tunnels (`lib/remote-tunnel.ts` — the single policy gate, no silent local fallback); the `host` parameter is a one-call override that never moves the environment; the `set_environment` tool + `/remote-env` command move it; the `remote_agents` prompt section (leading with the env headline), the footer status line (the `env:` token), `user_bash` on the environment's tunnel, the `[env …]` line on every routed result, and the ownership self-check that refuses remote mode when an incumbent wins a routed name (re-checked every run). Inert without `remoteAgent.hosts`. Its own `AGENTS.md` carries the measured rulings |
| `trade-journal/` | `trade_journal` tool. `AGENTIC_TRADING_JOURNAL` overrides the journal dir |

## lib/ — module → consumers (no AGENTS.md of its own, by decision)

| Module | Owns · imported by |
|---|---|
| `layout.ts` | Agent-dir path resolution. Never throws · dynamic-prompt, git-hooks, kanban, model-fallback, pi-bolt-host, ralph-loop, startup-fetch, subagent-herdr |
| `settings.ts` | The load-safe `settings.json` seam. Reads merge project `.pi/settings.json` over the agent file with a **whole-object replace per key**; `{}` and never a throw. The one writer, `patchSettingsKey`, targets the **global file only** and writes it atomically (`<file>.<pid>.tmp` + `renameSync`), so a project's own key is never copied into the user's config — and a project pin therefore shadows those writes · model-fallback, startup-fetch |
| `project-layer.ts` | `projectRoots` (pi's two facts) + `TrustRequiringSnapshot` as the entry points, `resourceRoots` the low-level form; project-first agents/skills dirs for a cwd (`cwd/.pi`, trust-bypass rationale in its header) · dynamic-prompt, subagent-herdr |
| `agents.ts` | `agents/*.md` + SKILL.md list grammar, lineage · dynamic-prompt, ralph-loop, subagent-herdr |
| `runtime.ts` | Pi-Bolt detection, `piExecutable()` · auto-update, kanban, ralph-loop, subagent-herdr, startup-fetch, pi-bolt-host |
| `widget.ts` | `fitLines`/`fittedWidget`/`frame` · changed-files, kanban, model-fallback, sessions, todo |
| `todo.ts` | Todo model, `RUN_TODOS_EVENT` (the kanban ↔ herdr progress channel), and the one newest-snapshot walk `latestTodoCounts`/`latestTodoCountsOfEntries` · todo, kanban, subagent-herdr |
| `prompt-inputs.ts` | `derivePromptInputs`, the only prompt builder's inputs, plus the `QUESTIONNAIRE_TOOL`/`SUBAGENT_TOOL`/`KANBAN_TOOL` names · dynamic-prompt |
| `mcp-config.ts` | `synthesizeMcpServersSection` + the `mcp.json` reader — the indirect-MCP-servers note a forced prompt cannot get from core · dynamic-prompt |
| `skill-tree.ts` | Skill walker — the one place that knows skills live under a category · subagent-herdr |
| `skill-activation.ts` | Skill-owned tool gating · dynamic-prompt |
| `dotenv.ts` | `.env` parser · firecrawl-cli, litellm |
| `shell-tokens.ts` | the one tokenizer for a shell command line — `tokenize` into argv segments the way a shell would read them, the `Token` shape, `HEREDOC`, `ASSIGNMENT`, and the `commandWord` walk both guards share (each passes its own sets, so the policy stays at the call site); a `null` return means the quoting never closed, so it is undecidable and the caller must allow; no policy, imports no pi package; its only importers are lib modules (`firecrawl-search.ts`, `sleep-guard.ts`), and a lib-internal importer is not a consumer, so the consumer list is empty on purpose — tested in `lib/shell-tokens.test.ts` · |
| `firecrawl-search.ts` | the keyless-`--sources` gate decision — `guardFirecrawlSearch(command, {hasApiKey, hasApiUrl})`, which judges the argv segments `lib/shell-tokens.ts` tokenizes the way a shell would read them, allow-when-uncertain by design, tested in `lib/firecrawl-search.test.ts`; neither refusal text is exported · firecrawl-cli |
| `sleep-guard.ts` | the `sleep`-in-a-tool-call gate decision — `guardShellSleep(command)`, which refuses a sleep command word at any duration (both shells, passthrough wrappers, assignment prefixes, loop and branch control words, interpreter inline programs) and allows everything else; no env parameter, leans toward blocking by design, tested in `lib/sleep-guard.test.ts`; the refusal text is not exported · sleep-guard |
| `git-env.ts` | git env scrub · changed-files, init |
| `skill-categories.ts` | Category grouping for the skills catalogue · dynamic-prompt |
| `startup-images.ts` | Inline-image helpers for the startup header · startup-fetch |
| `distro-logos.ts` | Logo arrays — **generated** art, do not hand-edit · startup-fetch |
| `trade-journal-store.ts` | The journal grammar, kept here rather than inside the extension · trade-journal |
| `run-identity.ts` | The run record's identity grammar — `RUN_ID_PATTERN` (joined into a path, so strict) and `CARD_ID_PATTERN` — and nothing else · kanban, subagent-herdr |
| `wait-budget.ts` | The wait rules two tools share — `validateTimeout(timeout, limitSeconds)`, whose limit is a parameter because one exported name used to mean two numbers, and the 0.1 s-resolution elapsed pair `elapsedSeconds`/`formatElapsed`. Imports nothing, owns no timer · on-halt, sleep |
| `on-halt-watches.ts` | The pending-watch registry the completion loop reads — a process-wide `Set<string>` on `globalThis` under `Symbol.for("dotpi.on-halt.watches")` (pi loads each extension through its own module cache, so only `globalThis` is shared), with `trackWatch`/`releaseWatch`/`pendingWatchIds` and the `resetWatchesForTesting` seam; zero imports · on-halt, ralph-loop |
| `remote-env.ts` | the environment axis — `local` (the machine pi runs on, the unconditional default: NO settings key, decision 1) or a named host from `remoteAgent`; the per-process slot (`currentEnv`/`currentEnvHost` — `undefined` is the local signal every consumer understands), the `PI_REMOTE_ENV` descendant channel (`publishEnvVar`, validated against the config at `initEnv`), `resolveEnvName` (the `local, dev, prod` grammar), and the display renderers — `envLabel` (the `[env …]` line; the vendored trio's `stampEnvLine` reads it), `envHeadline`/`envPromptSection` (the prompt's `## Environment` source; `envHeadline` also leads `remote-config`'s prompt section), `statusEnvToken` (the status prefix). Pure and dependency-free by construction: `remote-config.ts` imports its prompt text, so it imports nothing from `lib/` (the module-graph cycle check) and takes the structural `EnvConfig`; tested in `lib/remote-env.test.ts` · dynamic-prompt, kanban, on-halt, pi-remote, pi-better-edit, sessions |
| `session-env.ts` | the session environment-tagging grammar — the `pi-session-env` custom entry (the AUTHORITY, appended by pi through `appendCustomEntry`) and the `.session-env.json` sidecar index in the session dir (a CACHE for fast listing, invisible to pi's `listSessionsFromDir` which keeps only `.jsonl`): the tag shape (`SessionEnvTag {env, host?, at?, legacy?}` — a session with no tag is local, marked legacy), the load-safe index read + the atomic 0600 write with dead-key pruning, the tail recovery (`recoverTagFromSessionFile` — last entry wins), the env filter and row-token width (`filterSessionsByEnv`, `envColumnWanted`), the resume decision (`resumePlanFor`: same env ⇒ resume, known env ⇒ switch-then-resume, unknown ⇒ ask), and the `SESSION_ENV_EVENT` announce (`session-env:changed`, pi-remote → sessions — the one event the pair shares; the resume's own move rides `switchSession`'s `withSession`, not an event, because pi is stale after the replacement). Imports `LOCAL_ENV` from `remote-env.ts` only (a lib-internal import is not a consumer); importers outside `lib/` join the consumer list as they land · sessions, pi-remote |
| `remote-protocol.ts` | the wire contract both sides of pi-remote share — frame constants (`MAX_DATA_BYTES`, `MAX_SINGLE_FRAME_BYTES`, `PROTOCOL_VERSION` 3, `AGENT_VERSION` 0.3.0), the `cwd` op (`RequestFrame` union + `ResultFrame.cwd`), NDJSON reader, `SENTINEL`, `RemoteOps` (incl. `cwd`/`setCwd`), pi's exec exit contract; tested in `lib/remote-protocol.test.ts`; the consumers are the three the plan names — pi-remote, pi-better-edit, on-halt (`module-graph.test.ts` re-derives the set from the tree, recursively; a lib-internal importer is not a consumer) · pi-remote, pi-better-edit, on-halt |
| `remote-config.ts` | the pi-remote policy layer — the `remoteAgent` settings shape as a LIST (`["user@host", "user:password@host"]`, first element primary, the host part names the host; the legacy map migrates with `remoteCwd` as the seed cwd), `parseTarget`, `resolveHost`, the `mapPath` path policy over the target's DYNAMIC base (agent dir + project `.pi` stay local, out-of-root names the live cwd + the cd remedy), `fileKey`, the ssh argv (`mux`/`serve`; key = `BatchMode`, password = the three password options), `askpassEnv` (the per-host askpass pair), `trackCwd` (the cd decision from the command text), `controlPathFor` (hashed on the ssh target, W5), staleness, `checkOwnership`, `pruneLocalSearchTools`/`restoreLocalSearchTools` (the active-set rule and its inverse — the environment axis switches between them), prompt/status text (the section LEADS with `lib/remote-env.ts`'s headline; the status line carries the `env:` token); tested in `lib/remote-config.test.ts`; importers outside `lib/` join the consumer list as they land — `module-graph.test.ts` re-derives the set from the tree, recursively; a lib-internal importer is not a consumer · kanban, pi-remote |
| `remote-tunnel.ts` | the pi-remote host registry — per-host install pipeline (build-if-stale, `ensureMaster` the key-then-password ControlMaster probe, version probe, stdin push, serve + `ping`), the cwd client (adopt a get / replay a set at connect, the `PI_REMOTE_CWD` descendant-inherit seed, `remoteCwds`/`remoteCwdOf`/`remoteHomeOf` mirrors), the request pump (monotonic ids, data frames, cancel on abort, bounded op timeout W11), exponential-backoff reconnect, `opsFor` as the single path-policy gate over `mapPath`'s dynamic base, `stopAll` (ends serve channels only — the machine-scoped master is shared, rev 5), `selfCheck`/`setRefusal`/`isRemoteActive`, `appendLog`; the states file's `env` field (schema v3) carries `currentEnv()`; tested in `lib/remote-tunnel.test.ts`; importers outside `lib/` join the consumer list as they land — `module-graph.test.ts` re-derives the set from the tree, recursively; a lib-internal importer is not a consumer · dynamic-prompt, kanban, on-halt, pi-better-edit, pi-remote, sessions |
| `tunnel-states.ts` | the cross-session states file — the `<pid>.json` grammar every pi-remote process publishes to (`$XDG_RUNTIME_DIR/pi-remote/tunnels`, agent-dir `cache/` fallback, never a world-writable `/tmp`), the atomic 0600 write, and the merge that turns N files into one row per host (rank ready > connecting > installing > building > refused > down > idle, ties by `writtenAt`, a host in no live file omitted); schema v3 — a file's `env` (the writer's current environment) feeds the merged `here` mark (decision 3: the board's `(here)`), and a row's `cwd` is a DISPLAY MIRROR only (the agent's cwd dies with the agent; the tunnel's mirror is the master); tested in `lib/tunnel-states.test.ts`; importers outside `lib/` join the consumer list as they land — `module-graph.test.ts` re-derives the set from the tree, recursively; a lib-internal importer is not a consumer · kanban, pi-remote |
| `analytics.ts` | the analytics engine's transcript reader, task segmenter and wall-time segmenter — `parseTranscript(path)` over session JSONL into `TranscriptEntry[]`: `session`/`model_change`/`message`/`toolResult`/`compaction`/`custom`+`custom_message` typed variants (session carries `cwd?`, user messages carry `text?`, messages carry `toolCalls?` — the toolCall refs linking a toolResult to its message, toolResults carry `toolCallId?`/`runId?` — the `details.task` sidecar key), a malformed or truncated line (crash tail) or a type outside the union becoming `unknown` with the raw line — never a throw; the single reader of the format (the anti-goal forbids a second parser); `segmentTasks(entries)` splits the entries into `Task[]` — one per genuine user request, merged across the `WAKE_PREFIXES` wakes it causes, up to the next genuine request or session end; `segmentTime(task)` splits a task's wall time into segments — the model/tool `durationMs` spans, each `subagent` call to its child's `.exit` read through `subagent-herdr/rundir.ts` (capped at the task end), the compaction deltas — a union with subagent > model > tool precedence, `gapMs` the unattributed remainder; the metrics and opportunities build on its output; importers outside `lib/` join the consumer list as they land — `module-graph.test.ts` re-derives the set from the tree · |

The lib graph has no cycles, and neither that claim nor this table is kept by hand:
`lib/module-graph.test.ts` re-derives both from the live tree (modules from
`ls agent/extensions/lib/*.ts`, suites from `find agent/extensions -name '*.test.ts'`). Suite
names do not map 1:1 to modules —
`skill-catalogue.test.ts` walks the live tree, and
`dynamic-prompt.test.ts`/`sessions.test.ts`/`sleep.test.ts`/`init.test.ts`/`changed-files.test.ts`/`startup-fetch.test.ts`
test top-level files through `../<name>.js`.

## CONVENTIONS

- **Default export is the entry point**: `export default function (pi: ExtensionAPI) { … }`. All registration goes
  inside it. A directory extension splits `lib.ts` (pure, tested) from `index.ts` (wiring). Make it a directory for
  interface or locality, not merely to get a test, because `lib/` can already host one.
- **Import siblings with `.js`** (`./lib/widget.js`), as `moduleResolution: "bundler"` expects.
  `lib/startup-fetch.test.ts`'s `.ts` imports are the lone outlier.
- **No hand-maintained totals in these files.** A count nobody checks is a lie with a stale
  date: point at the discovery command instead (`ls agent/extensions/lib/*.ts`,
  `find agent/extensions -name '*.test.ts'`, `wc -l`). A numeral is welcome only where it is
  the contract itself, and then it is name-referenced to the constant that owns it.
- **`lib/` imports no pi package.** `widget.ts` → `pi-tui` is the one exception. A throw there is a startup failure
  with no diagnostic, so `layout.ts` never throws and `dotenv.ts` defers `requireEnv`.
- **Registration happens at load, before the session API exists.** A setting a registration depends on is read from
  disk at import. `getActiveTools`/`setActiveTools` are not on every event's API (`dynamic-prompt.ts:134-140`), a tool
  gained mid-run appears on the **next** run, and there is **no `unregisterTool`**.
- **`dynamic-prompt.ts` states grading exactly once per install.** With a grader installed that statement
  lives in `## Quality Pass` (one pass per deliverable), and the planning and delegation sections only point
  at it. In a no-grader install there is no Quality Pass, so the single statement is the delegation
  section's "No child's diff comes graded in this install…" The receipt-meaning clause (a receipt is
  evidence, never a verdict) moves with the install: Quality Pass when it is emitted, the delegation
  paragraph when it is not. No agent body self-grades (pinned in `subagent-herdr/lib.test.ts`); every
  grader phrase derives from the filtered `graders` roster, and every `worker`/receipt phrase is gated on
  `hasWorker`.
- **Sibling imports resolve through the realpath.**
- **Typecheck:** `tsconfig.json`'s `include` is `*.ts` + `lib/*.ts`, so no subdirectory is named there — but tsc still
  checks what an included file imports: `startup-fetch.ts` pulls `auto-update/index.ts` and `auto-update/status.ts`
  into the program, while `trade-journal/index.ts`, imported by nothing, is genuinely unchecked. The check is
  `tsc -p tsconfig.json --listFilesOnly`, not this sentence. Its `paths` is a literal relative
  `../../../../.bun/install/global/…` — a climb that misses at the current depth, so what resolves is the
  repo-root link (root `AGENTS.md` › COMMANDS measures it); `typeRoots` borrows `subagent-herdr/node_modules/@types`.

## ANTI-PATTERNS

- **`*.test.ts` at this level.** pi auto-loads it (`bun:test`) and will not start.
- **Real work at module top level**, or session work (tool state, transcript) at load time.
- **Importing a pi package from `lib/`.**
- **Rebuilding a list from the session branch inside `execute`.** Parallel tool batches replay the same stale branch.
