# Runtime Enforcements (design)

Date: 2026-12-22 · Size: project · Status: approved

## Intent & why

Subagents run with isolated context windows and no awareness of host-level restrictions the user imposes dynamically — for example, while a live inference engine is serving a model, running `python3 benchmark.py` directly contends for GPU/system resources instead of stopping `inference-engine.service`, running the benchmark, and restarting the service.

This feature lets the orchestrator impose both:

1. **Agent-level guidance:** locally generated skills injected into the orchestrator and newly spawned subagents so agents learn active rules up front.
2. **Application-level hard enforcement:** a `tool_call` gate on `bash`, `powershell`, and `on_halt` (including nested `codemode` calls) that blocks offending commands before execution and tells the agent what to run instead.

Rules are self-contained TypeScript modules executed strictly at runtime (including under Pi-Bolt, with no `pi-bolt compile` step) and managed through an orchestrator-only tool plus a `/enforcements` slash command.

## Goals

- Support global rules in `~/.pi/agent/enforcements/` (via `agentDir()` from `agent/extensions/lib/layout.ts`, respecting `PI_CODING_AGENT_DIR`) and repo-local rules in `<ROOT>/.pi/agent/enforcements/`.
- Gate repo-local rules behind the same project-trust conjunction as `agent/extensions/lib/project-layer.ts` (`isProjectTrusted() && hasTrustRequiringProjectResources(cwd)` via `TrustRequiringSnapshot`) — running `.ts` code from an untrusted or agent-only repo is forbidden.
- Use a single rule format: self-contained `.ts` modules exporting metadata (`enforcement`) and `check(call, helpers)`. No separate declarative JSON/YAML rule grammar.
- Provide a reusable `checkPrePost` helper (built on `agent/extensions/lib/shell-tokens.ts`) so common pre-condition / command / post-condition rules (e.g., stop service → benchmark → start service) are concise and ignore prose mentions in `echo`/`grep`/quotes.
- Transpile and load rules strictly at runtime via `Bun.Transpiler({ loader: "ts" })` + `data:text/javascript;base64,…` dynamic `import()`, reloading live whenever a rule's content changes — verified on local Pi-Bolt (`1.6.0 / Pi-Bolt 1.3.1, win32-x64, JIT off`) without requiring `pi-bolt compile`.
- Intercept `bash`, `powershell`, and `on_halt` via pi's `tool_call` hook (which `_beforeToolCall` runs before execution for both top-level and `codemode` nested calls) in the orchestrator and every subagent.
- Fail **closed** per rule on syntax/load/runtime errors: block the command, name the broken rule and error, and explain how to fix/disable it.
- On a broken rule inside a **subagent** (which cannot edit enforcements): pause the subagent, notify the orchestrator via the existing `report` notice mechanism, defer `child-done.ts` closure so the pane stays alive and idle when the turn ends, and resume the subagent automatically once the orchestrator fixes, disables, or removes that rule.
- Provide an orchestrator-only `enforcement` tool (`list`, `upsert`, `enable`, `disable`, `remove`, `test`) and an orchestrator-only `/enforcements` slash command. Neither is registered when `PI_SUBAGENT_RUN_ID` is set.
- Generate one local `SKILL.md` per rule outside `agent/skills/` (so runtime rules never dirty the tracked skills library or trip `skill-catalogue.test.ts`), inject active enforcement skills into the orchestrator prompt (`dynamic-prompt.ts`) and newly spawned subagents' system prompts (`subagent-herdr/index.ts`), regardless of each agent's `skills:` allowlist.

## Non-goals / anti-goals

- No Python subprocess checkers (rejected: Windows `python3` resolves to the Microsoft Store stub, subprocess startup runs on every shell call, and pi already runs on bun).
- No declarative JSON/YAML rule format alongside TypeScript (one uniform `.ts` format).
- No `pi-bolt compile` requirement when adding, editing, or toggling rules.
- No automatic command rewriting (`event.input` mutation): pi performs no re-validation after a handler mutates `event.input`, so guards block and instruct — matching `sleep-guard.ts` and `firecrawl-cli.ts`.
- No writing generated skills into `agent/skills/` or `<ROOT>/.pi/skills/`.
- No repo-local shadowing or disabling of a global rule with the same id.
- No widening of `NOTICE_RE` in `subagent-herdr/rundir.ts` for broken-rule notifications (reuse `report`).
- No claim that in-process JS execution can forcibly preempt a synchronous infinite loop inside a broken rule (caught throws and load errors fail closed; infinite-loop preemption is out of scope for in-process execution).
- No interception of human-typed `user_bash` (`!cmd`) — only agent tool calls (`bash`, `powershell`, `on_halt`).
- No modification of already-running subagents' system prompts (running children pick up updated *filter checks* on their next tool call; generated skill injection applies to newly spawned children and subsequent orchestrator turns).

## Constraints & measured repo facts

- **Pi-Bolt runtime loading (measured locally on `1.6.0 / Pi-Bolt 1.3.1, win32-x64, JIT off`):**
  - `import(pathToFileURL(p).href + "?v=2")` ignores query-string cache busting under Pi-Bolt and returns the stale module.
  - `new Bun.Transpiler({ loader: "ts" }).transformSync(src)` followed by `import("data:text/javascript;base64," + base64)` succeeds with JIT off and picks up edits live.
  - Because `data:` URLs cannot resolve relative imports, rule modules must be self-contained; shared helpers arrive as the second argument to `check(call, helpers)`.
  - Linux compiled Pi-Bolt builds have not yet been probed; runtime tests should verify plain pi and local Pi-Bolt.
- **`tool_call` interception (verified in `pi-coding-agent/dist/core/agent-session.js` `_beforeToolCall` and `runner.js` `emitToolCall`):**
  - Fires asynchronously before execution for `bash`, `powershell`, and custom tools (`on_halt`), including nested calls made via `codemode`.
  - Returning `{ block: true, reason }` short-circuits and prevents execution.
- **Project trust-bypass trap (`agent/extensions/lib/project-layer.ts`):**
  - `hasTrustRequiringProjectResources(cwd)` does not treat `.pi/agent/enforcements/` as trust-requiring. A repo containing only `.pi/agent/enforcements/` returns `isProjectTrusted() === true` with no prompt.
  - Loading repo-local rules therefore requires `ctx.isProjectTrusted() && trustSnapshot.get(ctx.cwd)` (reset on every `session_start`). When repo-local rule files exist but the gate is closed, emit a warning notice explaining that `.pi/settings.json` (even `{}`) + trust approval / `--approve` is required.
- **Subagent completion handshake (`agent/extensions/subagent-herdr/child-done.ts`, `rundir.ts`):**
  - Any clean `agent_end` currently writes the `.exit` sidecar, sends `done`, closes the pane, and shuts down the child unless `effects.pendingSpawns().length > 0`.
  - `NOTICE_RE` accepts only `report | done | stalled`. Broken-rule alerts reuse `report`.
  - `run-dir` paths and marker schemas belong in `subagent-herdr/rundir.ts` (one owner per format).
- **Live-tree invariants (`agent/extensions/lib/module-graph.test.ts`, `agent/extensions/AGENTS.md`):**
  - Top-level `agent/extensions/*.ts` files are auto-loaded by pi; tests live in `agent/extensions/lib/*.test.ts`.
  - New `lib/*.ts` modules must be free of pi-package imports, acyclic, and listed in `agent/extensions/AGENTS.md`'s `lib/` table with exact consumer lists.
  - Cross-extension in-process state in pi uses `globalThis` keyed by `Symbol.for(...)` (see `agent/extensions/lib/on-halt-watches.ts`), because pi loads each extension with its own jiti instance (`moduleCache: false`).

## Approaches considered

1. **Top-level extension + `lib/` core + generated skills under `enforcements/` *(chosen)*.**
   - `agent/extensions/lib/enforcements.ts`: pure discovery, trust-aware root merging, `Bun.Transpiler` + `data:` URL loader/cache, `checkPrePost` and shell-tokenizer helper bundle, `state.json` toggle reader/writer, rule validation, and `SKILL.md` renderer/sync.
   - `agent/extensions/enforcements.ts`: auto-loaded in orchestrator and children; `tool_call` gate for `bash`/`powershell`/`on_halt`; orchestrator-only `enforcement` tool and `/enforcements` command.
   - Minimal wiring in `subagent-herdr/rundir.ts` (pause marker path/shape), `subagent-herdr/child-done.ts` (pause deferral on `onAgentEnd`/`complete`), `subagent-herdr/index.ts` (inject active enforcement skills into spawned children + resume paused children when a rule is fixed/disabled/removed), and `dynamic-prompt.ts` (inject active enforcement skills into the orchestrator prompt).
   - Generated skills stored in `<enforcementsDir>/generated-skills/<id>/SKILL.md`, keeping `agent/skills/` clean.
   - *Trade-off:* touches 4 existing files (3 beyond the initial sketch once `rundir.ts` owns the pause marker contract), in return for matching every repo convention and avoiding git noise in `agent/skills/`.

2. **Directory extension (`agent/extensions/enforcements/`) writing skills into `agent/skills/`.**
   - Avoids editing `dynamic-prompt.ts` by letting pi's native skill loader discover generated skills inside `agent/skills/`.
   - Still requires editing `subagent-herdr/child-done.ts`, `subagent-herdr/index.ts`, and `rundir.ts` for pause/resume and forced child skill injection.
   - *Rejected:* temporary runtime guardrails pollute the tracked `agent/skills/` directory governed by `skill-catalogue.test.ts` and require gitignore/cleanup gymnastics.

3. **External watcher / Python subprocess checkers.**
   - *Rejected:* unnecessary subprocess latency, Windows `python3` Store stub hazard, and violates the repo's avoidance of external supervisors/polling loops.

## Design

### Directory layout & precedence

- Global: `<agentDir>/enforcements/` (`~/.pi/agent/enforcements/` by default, via `layout.ts`'s `agentDir()`).
- Project: `<cwd>/.pi/agent/enforcements/` (loaded only when `isProjectTrusted() && trustSnapshot.get(cwd)` is true).
- Inside each enforcements dir:
  - `<id>.ts` — rule module (`id` matches `/^[a-z][a-z0-9_-]{0,63}$/`, matching filename stem).
  - `state.json` — `{ "disabled": ["<id>", ...] }`, atomic temp+rename write. Toggling via `state.json` enables/disables any `.ts` rule cleanly without regex-editing arbitrary TypeScript.
  - `generated-skills/<id>/SKILL.md` — derived artifact regenerated from the rule's metadata whenever rules are written, toggled, removed, or discovered on disk with stale/missing skill output.
- Precedence:
  - **Union (additive):** all enabled rules from both global and trusted project roots run.
  - **Global wins on id collision:** if a project rule declares an `id` already present globally, the global rule stays active, the project rule is ignored with a loud collision error surfaced in `list`/`/enforcements`/notices, and a project `state.json` can never disable a global rule.
  - **Multiple blocks:** evaluate every enabled rule and join all `block` reasons in one refusal message so an agent violating two rules can fix both in one round trip.

### Rule module contract

Each `<id>.ts` file is self-contained (no runtime `import` statements; `import type` is erased by transpilation):

```ts
export const enforcement = {
  id: "stop-inference-engine",
  name: "Stop inference engine before benchmarking",
  description: "Stop inference-engine.service before benchmark.py and restart it afterward.",
  enabled: true, // optional default when not listed in state.json (default true)
  tools: ["bash", "powershell", "on_halt"], // optional allowlist (default: all 3)
  skill: "Markdown guidance for agents…", // optional; falls back to description
};

export function check(call: EnforcementCall, helpers: EnforcementHelpers): EnforcementVerdict {
  return helpers.checkPrePost(call.command, {
    target: (seg) => /* ... */,
    pre: (seg) => /* ... */,
    post: (seg) => /* ... */,
    reason: "Run: sudo -S < ~/sudo-paswrd.txt systemctl stop inference-engine.service && python3 benchmark.py && sudo -S < ~/sudo-paswrd.txt systemctl start inference-engine.service",
  });
}
```

- `EnforcementCall`:
  - `toolName`: `"bash" | "powershell" | "on_halt"`
  - `command`: `string`
  - `cwd`: `string`
  - `host?`: `string` (explicit `event.input.host`, else `currentEnvHost()` from `lib/remote-env.ts` when remote)
  - `isSubagent`: `boolean` (`Boolean(process.env.PI_SUBAGENT_RUN_ID)`)
  - `runId?`: `string`
  - `agent?`: `string`
- `EnforcementVerdict`: `{ kind: "allow" } | { kind: "block"; reason: string }`.
- `EnforcementHelpers`:
  - Shell tokenizer exports from `lib/shell-tokens.ts`: `tokenize`, `commandWord`, `HEREDOC`, `ASSIGNMENT`, plus `basename` helper.
  - `checkPrePost(command, opts)`: splits `command` via `tokenize` (handling quotes, heredocs, and `&&` / `;` / `||` / `|` / newlines), finds segments matching `target`, and verifies there is a matching `pre` segment before each target (defaulting to strict `&&` chain or configurable `requireAnd`) and a matching `post` segment after it. Unbalanced quotes or non-matching segments are passed through cleanly (or configurable `onUnbalanced: "allow" | "block"` — builder's call, defaulting to `"allow"` to match `shell-tokens.ts`'s contract unless the rule explicitly checks raw text).
- Module validation checks: `enforcement` is an object with valid `id` (matching filename stem), non-empty `name` and `description`, optional `boolean` `enabled`, optional string array `tools` (subset of `["bash", "powershell", "on_halt"]`), optional string `skill`, and exported `check` is a function.
- Runtime cache key: `(absPath, contentSha256)`. Re-reading file text on each `tool_call` (tiny dir scan + fast string hash) guarantees live edits are always picked up immediately — even if filesystem mtime granularity matches within the same millisecond — while avoiding repeated transpilation/import when unchanged.
- Runtime import rejection: before transpiling/importing, reject static/dynamic runtime `import` declarations (allowing `import type`) with a clear validation error so rules fail cleanly with an actionable message rather than a cryptic `data:` URL error.

### Enforcement execution & fail-closed behavior

- `agent/extensions/enforcements.ts` registers a `tool_call` handler for `bash`, `powershell`, and `on_halt`.
- Non-string `event.input?.command` is ignored (pi validates arguments before `tool_call`).
- For each active root (global, plus project when trust gate passes):
  - Read rules and `state.json`. Skip rules disabled by `state.json` (or `enforcement.enabled === false` when not explicitly overridden in `state.json` — builder decides exact `enabled` vs `disabled` shape, e.g., `state.json` holding `{ enabled?: string[], disabled?: string[] }` so toggling a rule whose file says `enabled: false` works without editing the `.ts` file!).
  - Wait: what if a **disabled** rule has a syntax error? Disabled rules are NOT executed on `tool_call` (so disabling a broken rule immediately unblocks work and resumes paused subagents!). They still surface their load error in `list` / `/enforcements`.
  - If an **enabled** rule fails to transpile, fails validation, throws in `check()`, or returns a malformed verdict:
    - **Fail closed** for that rule.
    - In the **orchestrator**: return `{ block: true, reason }` naming the rule id, file path, error message, and instructions to fix/disable/remove it via `enforcement` or `/enforcements`.
    - In a **subagent** (`PI_SUBAGENT_RUN_ID` + `PI_SUBAGENT_RUN_DIR` set): follow the pause/notify/resume flow below.

### Subagent broken-rule pause & resume flow

1. **Cross-process marker (owned by `subagent-herdr/rundir.ts`):**
   - Path: `<runDir>/enforcement-paused.json`.
   - Schema: `{ paused: Array<{ ruleId: string, scope: "global" | "project", rulePath: string, error: string, toolName: string, pausedAt: number }> }`, where `rulePath` is canonicalized (`realpathSync` with `resolve` fallback) so two repos sharing a `ruleId` never collide.
   - Presence of this file (with a non-empty `paused` list) is the single source of truth shared between `enforcements.ts` (child), `child-done.ts` (child), and `subagent-herdr/index.ts` (parent/root orchestrator).
2. **When one or more enabled rules error inside a subagent:**
   - Merge every failing rule from this `tool_call` into `<runDir>/enforcement-paused.json` (keyed by canonical `rulePath`, deduplicating unchanged `(rulePath, error)` entries) and write atomically.
   - Notify the **root orchestrator** (only process with the `enforcement` tool / `/enforcements` command) once per newly recorded `(rulePath, error)` entry, reusing the existing `report` notice format (`appendReport` to `reports.jsonl` + detached `herdr agent prompt`). For a nested grandchild, pick the root orchestrator entry (`runId === ""` and `agent === ""` in `PI_SUBAGENT_ANCESTRY`, only when `chain[0].pane === PI_SUBAGENT_PARENT_PANE` — matching `noticeRoute`'s anti-spoofing rule), falling back to `PI_SUBAGENT_PARENT_PANE` for direct children or when no valid ancestry chain is stamped. Include `runId`, `ruleId`, `scope`, `rulePath`, and the error.
   - Return `{ block: true, reason }` listing every broken rule and instructing the subagent: *do not retry or invoke more tools; write a brief status note saying you are paused waiting for the orchestrator to fix the broken rule(s), then end your turn.*
3. **While `<runDir>/enforcement-paused.json` exists with non-empty `paused`:**
   - `child-done.ts` `onAgentEnd`: returns early (no `.exit` sidecar, no `done` notice, no nudge, no pane close, no shutdown) — identical to the `pendingSpawns().length > 0` deferral.
   - `child-done.ts` `complete` (`subagent_done`): refuses with unbounded guidance naming every paused `ruleId` and instructing the child to end its turn and wait (does not burn `MAX_REFUSED_COMPLETIONS`).
   - Subsequent `bash`/`powershell`/`on_halt` calls from the paused child stay blocked while any paused entry remains (if the user edits a `.ts` file manually on disk, the orchestrator can still resume with `subagent_tasks` `message`; the builder decides whether a manual fix re-evaluates and removes its entry on the next check or waits for explicit resume).
4. **Resuming paused subagents:**
   - Whenever the orchestrator fixes (`upsert` passing validation), disables (`disable`), or removes (`remove`) a rule via the `enforcement` tool or `/enforcements`, it invokes a process-wide resume hook published on `globalThis` under `Symbol.for("dotpi.enforcements.resume")` (mirroring `lib/on-halt-watches.ts`), passing the rule's canonical `rulePath` and action.
   - `subagent-herdr/index.ts` registers that hook: it scans **all** live `running` run records on disk (including grandchildren owned by an intermediate subagent pane — updating only `enforcement-paused.json` and sending a wake prompt to `rec.paneId`, never settling or closing a foreign record), filters `paused` entries matching the canonical `rulePath`:
     - If other broken rules remain in `paused`, write the trimmed `enforcement-paused.json` back, do **not** wake the child yet, and report which rule(s) it is still paused on.
     - If `paused` becomes empty, delete `enforcement-paused.json` **before** sending the prompt (so even if the child reacts immediately, `child-done.ts` is already unpaused), and deliver a wake message via `sendPrompt(rec.paneId, ...)` saying the rule(s) were fixed/disabled/removed and to resume the interrupted command/task.
   - If updating/deleting the marker or `sendPrompt` fails, report the failure explicitly in the `enforcement` tool / `/enforcements` result rather than failing silently.

### Orchestrator tool & slash command

Registered only when `!process.env.PI_SUBAGENT_RUN_ID`:

- Tool: `enforcement`
  - `op`: `"list" | "upsert" | "enable" | "disable" | "remove" | "test"`
  - `scope`: optional `"global" | "project"` (default `"global"`)
  - `id`: rule id (required for `upsert`, `enable`, `disable`, `remove`)
  - `code`: full `.ts` module source (required for `upsert`)
  - `command` / `toolName` / `host`: inputs for `test` (dry-run against active rules or a single `id`, returning verdicts and any load/validation errors without writing anything or running the command)
  - `upsert` validates (`Bun.Transpiler` + `data:` import + metadata/export check) **before** atomically writing `<id>.ts`, syncs `generated-skills/<id>/SKILL.md`, and triggers resume for paused children matching `(id, scope)`.
  - `enable` / `disable` updates `state.json` atomically, syncs/removes the generated skill (or marks active status — only active rules appear in prompts), and `disable` triggers resume for paused children matching `(id, scope)`.
  - `remove` deletes `<id>.ts`, deletes `generated-skills/<id>/`, removes `id` from `state.json`, and triggers resume for paused children matching `(id, scope)`.
- Command: `/enforcements`
  - `/enforcements` or `/enforcements list` — shows global and project rules (scope, status: enabled / disabled / broken / shadowed, description, error if any, generated skill path).
  - `/enforcements enable <id> [global|project]`
  - `/enforcements disable <id> [global|project]`
  - `/enforcements remove <id> [global|project]`
  - Also supports resuming paused children on `disable`/`remove` via the same shared function as the tool.

### Skill generation & prompt injection

- For every enabled, valid rule, sync `<enforcementsDir>/generated-skills/<id>/SKILL.md` with YAML frontmatter (`name`, `description`) and body (`enforcement.skill ?? enforcement.description`), atomically writing only when content differs (matching `pi-bolt-host.ts`'s `writeIfChanged`).
- On `remove` or `disable`, remove `<enforcementsDir>/generated-skills/<id>/` (or simply filter injection to enabled rules and delete on `remove`/`disable` so disk matches prompt state).
- **`dynamic-prompt.ts`:** discovers active enforcement skills across global + trusted project roots and renders a concise `## Active Enforcements` section in the orchestrator prompt listing each rule's name, description, scope, and `SKILL.md` path (empty string when no active rules exist, leaving prompts byte-identical when unused).
- **`subagent-herdr/index.ts`:** in `launchRegisteredRun`, after `appendSkillCatalogue` and before writing `system-prompt.md`, appends an `## Active Enforcements` section listing every active enforcement rule (name, description, scope, and `SKILL.md` path, or inline guidance if the child has no read tool) regardless of the agent's `skills:` frontmatter. Escape `<result>` (e.g. `<result>` → `&lt;result&gt;`) in all rule-authored text (`name`, `description`, `skill`) injected into the child prompt, and keep the section framing free of `<result>`, so `requiresResultBlock` (`systemPrompt.includes("<result>")` in `rundir.ts`) can never be triggered accidentally by an enforcement rule.

### Left to the builder

- Exact `state.json` schema (`{ disabled: string[], enabled: string[] }` vs `{ disabled: string[] }` plus handling `enforcement.enabled: false` defaults).
- Exact `checkPrePost` option surface (supporting at minimum `target`, `pre`, `post`, `reason`, optional `requireOrder`, and optional `requireAnd` / segment-joiner check).
- Exact formatting of the `enforcement` tool's parameters/output and `/enforcements` notification text.
- Whether `enforcements.ts` invokes `child-done.ts`'s `report` path by sharing a small helper from `rundir.ts` (preferred — avoids duplicating `reports.jsonl` append + detached `herdr agent prompt` logic) or via a `globalThis` callback registered by `child-done.ts`.
- Updating `agent/extensions/AGENTS.md`'s `lib/` module table so `lib/module-graph.test.ts` stays green, and checking whether `agent/enforcements/generated-skills/` (and `state.json`?) should be gitignored or left user-local.
- Test coverage layout in `agent/extensions/lib/enforcements.test.ts` (and minimal targeted tests in `subagent-herdr/child-done.test.ts`, `subagent-herdr/wake.test.ts`, and `lib/dynamic-prompt.test.ts`).

### Verification plan

- Unit tests (`lib/enforcements.test.ts`): discovery & trust gating (including the agent-only trust-bypass trap), global-over-project collision refusal, `Bun.Transpiler` + `data:` reload on content change, runtime `import` rejection, metadata/export validation, `checkPrePost` ordering (`&&`, `;`, quotes, `echo`/`grep` false positives), `state.json` toggling, fail-closed error handling, multiple-rule block joining, `SKILL.md` sync, and `enforcement` tool / `/enforcements` command handlers with fake pi API.
- Subagent handshake tests (`child-done.test.ts`, `wake.test.ts`): pause marker with one or multiple broken rules defers `onAgentEnd` and refuses `subagent_done` without spending `MAX_REFUSED_COMPLETIONS`; broken rule sends `report` notice (and routes nested grandchildren to the root orchestrator when ancestry head matches parent pane); parent resume hook matches canonical `rulePath` (never waking a different repo sharing `ruleId`), trims partial entries without waking until empty, deletes the marker before sending the wake prompt, and covers grandchild runs without settling/closing foreign records; `launchRegisteredRun` injects `## Active Enforcements` with `<result>` escaped so `requiresResultBlock` stays `false`.
- Prompt tests (`dynamic-prompt.test.ts`): `## Active Enforcements` appears only when rules are active and stays byte-identical when empty.
- Live runtime check: `scripts/check.sh` (or targeted `bun test` + `tsc -p tsconfig.json` scopes on Windows) plus a real smoke test under **both** plain `pi` and local `pi-bolt` (`1.6.0 / Pi-Bolt 1.3.1, win32-x64, JIT off`) proving a rule loads, blocks bare `python3 benchmark.py`, allows `stop && benchmark && start`, and reloads live after editing without `pi-bolt compile`.
