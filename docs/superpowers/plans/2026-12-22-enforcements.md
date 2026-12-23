# Runtime Enforcements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add runtime-executed TypeScript enforcement rules (global and trust-gated repo-local) that generate agent guidance skills, block offending `bash`/`powershell`/`on_halt` calls before execution under both plain `pi` and Pi-Bolt without compiling, pause subagents on broken rules until the orchestrator fixes them, and expose an orchestrator-only `enforcement` tool plus `/enforcements` command.

**Architecture:** One pure core module (`agent/extensions/lib/enforcements.ts`) owns discovery, trust-aware merging, `Bun.Transpiler` + `data:` URL loading/caching, `checkPrePost` and tokenizer helpers, `state.json` toggling, `SKILL.md` sync, prompt rendering, and the `globalThis` `Symbol.for` bridge hooks. One top-level extension (`agent/extensions/enforcements.ts`) loads in the orchestrator and every subagent to hook `tool_call` and (orchestrator-only) register `enforcement` and `/enforcements`. Minimal wiring in `subagent-herdr/rundir.ts`, `subagent-herdr/child-done.ts`, `subagent-herdr/index.ts`, and `dynamic-prompt.ts` handles the cross-process pause marker, turn deferral, grandchild-to-root reporting, prompt injection, and resume delivery.

**Tech Stack:** TypeScript (strict ESM, `.js` sibling imports), Bun runtime (`bun test`, `Bun.Transpiler` via local structural type), `@earendil-works/pi-coding-agent` + `typebox`, `tsc -p tsconfig.json` (`subagent-herdr/node_modules/.bin/tsc`).

**Spec:** `docs/superpowers/specs/2026-12-22-enforcements-design.md`

## Global Constraints

- Global rules live in `<agentDir>/enforcements/` (`agentDir()` from `agent/extensions/lib/layout.ts`, respecting `PI_CODING_AGENT_DIR`). Project rules live in `<cwd>/.pi/agent/enforcements/`.
- Project rules load **only** when `isProjectTrusted && hasTrustRequiringProjectResources(cwd)` is true (via `TrustRequiringSnapshot` reset on every `session_start`, matching `agent/extensions/lib/project-layer.ts`).
- Single rule format: self-contained `<id>.ts` (`id` matches `/^[a-z][a-z0-9_-]{0,63}$/` and equals filename stem). No declarative JSON/YAML rule grammar and no Python subprocesses.
- Load rules strictly at runtime via `new Bun.Transpiler({ loader: "ts" }).transformSync(src)` + `import("data:text/javascript;base64," + base64)`. Access `Bun.Transpiler` through a local structural type so `tsc -p tsconfig.json` succeeds without `@types/bun`.
- Cache key is `(canonicalAbsPath, contentSha256)`; re-read file text on each evaluation so same-millisecond edits reload immediately without `pi-bolt compile`.
- Reject runtime `import` declarations (static `import … from …` and dynamic `import(…)`) while allowing `import type`.
- Guarded tools: `"bash"`, `"powershell"`, `"on_halt"` (including nested `codemode` calls). Never mutate `event.input` to rewrite commands; never intercept `user_bash`.
- Fail **closed** per enabled rule on transpile, import-rejection, validation, throw, or malformed verdict errors. Disabled rules are not executed during `tool_call` (still show load errors in `list`/`/enforcements`).
- Union (additive) across global + trusted project roots; **global wins on `id` collision** with a loud collision error; project `state.json` can never disable or enable a global rule. Join all blocking reasons into one refusal.
- Generated skills live at `<enforcementsDir>/generated-skills/<id>/SKILL.md` — never inside `agent/skills/` or `<cwd>/.pi/skills/`.
- `agent/extensions/lib/enforcements.ts` imports no pi package and nothing from `subagent-herdr/`; update `agent/extensions/AGENTS.md`'s `lib/` table so `lib/module-graph.test.ts` stays green.
- Never widen `NOTICE_RE` in `subagent-herdr/rundir.ts` (reuse `report`).
- Escape `<result>` → `&lt;result&gt;` in all rule-authored text (`name`, `description`, `skill`) injected into child prompts, and keep framing text free of `<result>`, so `requiresResultBlock` is never triggered accidentally.
- Cross-extension hooks use `globalThis` + `Symbol.for(...)` (`Symbol.for("dotpi.enforcements.resume")`, `Symbol.for("dotpi.enforcements.report")`), matching `agent/extensions/lib/on-halt-watches.ts`.
- Never settle or close a foreign (grandchild) run record during resume; only update/delete `enforcement-paused.json` and call `sendPrompt(rec.paneId, ...)`.
- Leave unrelated dirty files (`agent/agents/worker.md`, `agent/settings.json`) untouched; commit only explicit paths for this feature.

## Review Focus

1. **Nested rule failure inside a `bash` command that also contains prose/quoted `import` or `benchmark.py`:** `echo "import fs from 'node:fs'"` in a rule's string literal or `echo "python3 benchmark.py"` in a shell command must not false-positive (test in Task 1: runtime-import rejection ignores string/comment literals via `Bun.Transpiler` scan or comment/string-aware check, and `checkPrePost` ignores quoted/echo/grep prose).
2. **Enabling a rule whose `.ts` file declares `enabled: false` (or disabling one with `enabled: true`):** `state.json` uses `{ disabled: string[], enabled: string[] }` so both directions work cleanly without editing the `.ts` file (test in Task 1).
3. **Rule `check()` returns `undefined`, a string, `{ kind: "allow", extra: ... }`, or throws a non-Error value:** treated as a malformed verdict / runtime error and fails closed (test in Task 1).
4. **Malformed/corrupt `enforcement-paused.json` or `state.json` on disk:** `state.json` falls back safely without crashing tool execution (and malformed `enforcement-paused.json` logs/treats cleanly — wait: for `enforcement-paused.json`, a corrupt file should NOT crash `child-done.ts`; treat unreadable/corrupt JSON as `{ paused: [] }` so a torn write never wedges a child permanently, while atomic temp+rename prevents torn writes in the first place — test in Task 2).
5. **Subagent calls `subagent_done` or ends turn while paused, then parent fixes one of two broken rules, then fixes the second:** marker trims from 2→1 with no wake prompt on the first fix; deletes marker **before** calling `sendPrompt` on the second fix; `subagent_done` never consumes `MAX_REFUSED_COMPLETIONS` (tests in Tasks 2 & 4).

---

### File Structure

- Create: `agent/extensions/lib/enforcements.ts` — pure enforcement core (paths, canonicalization, state, rule validation, runtime import guard, `Bun.Transpiler` + `data:` loader/cache, `checkPrePost` + tokenizer helpers, evaluation, `SKILL.md` sync, prompt rendering, `globalThis` `Symbol.for` bridge helpers).
- Create: `agent/extensions/lib/enforcements.test.ts` — unit tests for `lib/enforcements.ts`.
- Create: `agent/extensions/enforcements.ts` — top-level extension (`tool_call` guard, `session_start` trust snapshot reset + warning, orchestrator-only `enforcement` tool + `/enforcements` command).
- Create: `agent/extensions/lib/enforcements-ext.test.ts` — unit tests for `agent/extensions/enforcements.ts` with a fake pi API.
- Modify: `agent/extensions/subagent-herdr/rundir.ts` — `enforcement-paused.json` path, types, and atomic read/merge/remove/delete helpers.
- Modify: `agent/extensions/subagent-herdr/child-done.ts` — `rootNoticeRoute`, `pausedRules` deferral on `onAgentEnd`/`complete`, and registering `Symbol.for("dotpi.enforcements.report")`.
- Modify: `agent/extensions/subagent-herdr/index.ts` — inject `## Active Enforcements` in `launchRegisteredRun` (with `<result>` escaped) and register `Symbol.for("dotpi.enforcements.resume")`.
- Modify: `agent/extensions/dynamic-prompt.ts` — add `enforcementsSection?: string` to `buildOrchestratorPrompt` and populate it in `before_agent_start`.
- Modify: `agent/extensions/subagent-herdr/rundir.test.ts`, `agent/extensions/subagent-herdr/child-done.test.ts`, `agent/extensions/subagent-herdr/wake.test.ts`, `agent/extensions/lib/dynamic-prompt.test.ts` — targeted tests for the new seams.
- Modify: `agent/extensions/AGENTS.md` (add `enforcements.ts` row + `lib/enforcements.ts` row with exact consumer list) and `.gitignore` (ignore `agent/enforcements/generated-skills/`).

---

### Task 1: Pure Enforcement Core (`agent/extensions/lib/enforcements.ts`)

**Files:**
- Create: `agent/extensions/lib/enforcements.ts`
- Test: `agent/extensions/lib/enforcements.test.ts`

**Interfaces:**
- Consumes: `agentDir` from `./layout.js`; `ASSIGNMENT`, `HEREDOC`, `commandWord`, `tokenize`, `type Token` from `./shell-tokens.js`.
- Produces:
  - Constants: `ENFORCEMENT_TOOLS = ["bash", "powershell", "on_halt"] as const`, `ENFORCEMENT_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/`, `GENERATED_SKILLS_DIR = "generated-skills"`, `STATE_FILE = "state.json"`, `RESUME_HOOK_KEY = Symbol.for("dotpi.enforcements.resume")`, `REPORT_HOOK_KEY = Symbol.for("dotpi.enforcements.report")`.
  - Types:
    - `EnforcementToolName = (typeof ENFORCEMENT_TOOLS)[number]`
    - `EnforcementScope = "global" | "project"`
    - `EnforcementVerdict = { readonly kind: "allow" } | { readonly kind: "block"; readonly reason: string }`
    - `EnforcementCall = { readonly toolName: EnforcementToolName; readonly command: string; readonly cwd: string; readonly host?: string; readonly isSubagent: boolean; readonly runId?: string; readonly agent?: string }`
    - `EnforcementMeta = { readonly id: string; readonly name: string; readonly description: string; readonly enabled?: boolean; readonly tools?: readonly EnforcementToolName[]; readonly skill?: string }`
    - `CheckPrePostOptions = { readonly target: (segment: readonly Token[], rawSegment: string) => boolean; readonly pre: (segment: readonly Token[], rawSegment: string) => boolean; readonly post: (segment: readonly Token[], rawSegment: string) => boolean; readonly reason: string; readonly requireOrder?: boolean; readonly requireAnd?: boolean; readonly onUnbalanced?: "allow" | "block" }`
    - `EnforcementHelpers = { readonly tokenize: typeof tokenize; readonly commandWord: typeof commandWord; readonly HEREDOC: typeof HEREDOC; readonly ASSIGNMENT: typeof ASSIGNMENT; readonly basename: (text: string) => string; readonly checkPrePost: (command: string, opts: CheckPrePostOptions) => EnforcementVerdict }`
    - `EnforcementState = { enabled: string[]; disabled: string[] }`
    - `EnforcementRoot = { readonly scope: EnforcementScope; readonly dir: string }`
    - `DiscoveredEnforcement = { readonly id: string; readonly scope: EnforcementScope; readonly rulePath: string; readonly canonicalPath: string; readonly skillPath?: string; readonly status: "enabled" | "disabled" | "broken" | "shadowed"; readonly enabled: boolean; readonly meta?: EnforcementMeta; readonly error?: string; readonly shadowedBy?: string }`
    - `EnforcementFailure = { readonly ruleId: string; readonly scope: EnforcementScope; readonly rulePath: string; readonly canonicalPath: string; readonly error: string }`
    - `EnforcementEvalResult = { readonly kind: "allow" } | { readonly kind: "block"; readonly reason: string; readonly blockedRules: readonly string[]; readonly failures: readonly EnforcementFailure[] }`
    - `EnforcementResumeRequest = { readonly ruleId: string; readonly scope: EnforcementScope; readonly canonicalPath: string; readonly action: "fixed" | "disabled" | "removed" }`
    - `EnforcementResumeReport = { readonly resumed: string[]; readonly stillPaused: Array<{ runId: string; remaining: string[] }>; readonly failed: Array<{ runId: string; error: string }> }`
    - `EnforcementResumeHook = (req: EnforcementResumeRequest) => Promise<EnforcementResumeReport>`
    - `EnforcementReportHook = (message: string, opts?: { directToRoot?: boolean }) => boolean`
  - Functions:
    - `canonicalRulePath(p: string): string` (`realpathSync` with `resolve` fallback)
    - `globalEnforcementsDir(profileDir?: string): string` (`join(profileDir ?? agentDir(), "enforcements")`)
    - `projectEnforcementsDir(cwd: string): string` (`join(cwd, ".pi", "agent", "enforcements")`)
    - `enforcementRoots(opts: { profileDir: string; cwd: string; projectTrusted: boolean }): EnforcementRoot[]` (returns global + project if trusted and distinct realpath)
    - `hasProjectEnforcementFiles(cwd: string): boolean` (true if `<cwd>/.pi/agent/enforcements` contains any `*.ts` file)
    - `generatedSkillPath(dir: string, id: string): string` (`join(dir, GENERATED_SKILLS_DIR, id, "SKILL.md")`)
    - `readEnforcementState(dir: string): EnforcementState` (returns `{ enabled: [], disabled: [] }` on missing/corrupt JSON)
    - `writeEnforcementState(dir: string, state: EnforcementState): void` (atomic temp+rename write)
    - `setRuleToggle(dir: string, id: string, enabled: boolean | "clear"): EnforcementState` (`enabled: true` adds to `enabled` and removes from `disabled`; `false` adds to `disabled` and removes from `enabled`; `"clear"` removes from both)
    - `rejectRuntimeImports(source: string): string | undefined` (scans with `Bun.Transpiler` or comment/string-stripping lexer; rejects static `import … from` / `import "…"` / `export … from` and dynamic `import(`, allowing `import type` and `import` inside strings/comments)
    - `validateEnforcementSource(id: string, source: string): Promise<{ ok: true; meta: EnforcementMeta; check: (call: EnforcementCall, helpers: EnforcementHelpers) => unknown } | { ok: false; error: string }>` (runs `rejectRuntimeImports`, transpiles via `Bun.Transpiler({ loader: "ts" })`, imports via `data:text/javascript;base64,…`, validates `enforcement` and `check`)
    - `checkPrePost(command: string, opts: CheckPrePostOptions): EnforcementVerdict` (splits with `tokenize` + tracks actual joiner operators `&&` / `;` / `||` / `|` / `\n` between segments so `requireAnd: true` rejects `stop; bench && start` while allowing `stop && bench && start`)
    - `discoverEnforcements(roots: readonly EnforcementRoot[]): Promise<DiscoveredEnforcement[]>` (additive merge, global wins on `id` collision marking project rule `"shadowed"`, caches loaded modules by `(canonicalPath, sha256)`, never throws)
    - `evaluateEnforcements(roots: readonly EnforcementRoot[], call: EnforcementCall): Promise<EnforcementEvalResult>` (skips disabled/shadowed/non-matching-tool rules; catches throws & malformed verdicts per rule; collects all blocks + failures; joins refusal text)
    - `renderRuleSkill(meta: EnforcementMeta): string` (YAML frontmatter `name`/`description` + body `meta.skill ?? meta.description`)
    - `syncRuleSkill(dir: string, meta: EnforcementMeta): string` (atomic write-if-changed to `generatedSkillPath(dir, meta.id)`)
    - `removeRuleSkill(dir: string, id: string): void` (`rmSync(dirname(generatedSkillPath(dir, id)), { recursive: true, force: true })`)
    - `syncAllSkills(roots: readonly EnforcementRoot[]): Promise<DiscoveredEnforcement[]>` (syncs enabled valid rules, removes stale/disabled generated skill dirs inside each root's `generated-skills/`)
    - `escapeResultTag(text: string): string` (replaces `/<result>/gi` with `&lt;result&gt;`)
    - `renderEnforcementsSection(rules: readonly DiscoveredEnforcement[], opts: { forChild: boolean; canRead?: boolean }): string` (`""` when no enabled valid rules; for children escapes `<result>` in `name`/`description`/`skill`, includes inline guidance when `canRead === false`, and never contains `<result>` in framing)
    - `clearEnforcementsCache(): void`
    - `registerEnforcementResumeHook(hook: EnforcementResumeHook): void` / `invokeEnforcementResume(req: EnforcementResumeRequest): Promise<EnforcementResumeReport>`
    - `registerEnforcementReportHook(hook: EnforcementReportHook): void` / `invokeEnforcementReport(message: string, opts?: { directToRoot?: boolean }): boolean`

- [ ] **Step 1: Write failing tests in `agent/extensions/lib/enforcements.test.ts`**

Cover:
1. `enforcementRoots`: untrusted project excluded; trusted distinct project included; project whose realpath equals profile collapses to global only; `hasProjectEnforcementFiles` detects `*.ts` under `.pi/agent/enforcements/`.
2. `rejectRuntimeImports`: rejects `import fs from "node:fs"`, `import "side-effect"`, `export { x } from "./y"`, `await import("./z")`; allows `import type { Token } from "./types"`, `const s = 'import fs from "node:fs"'`, and `// import fs from "node:fs"`.
3. `validateEnforcementSource`: accepts valid rule; rejects mismatched `id`, invalid `id` chars, missing `name`/`description`, bad `tools` entry, missing `check` function, syntax error.
4. `discoverEnforcements` + live reload cache: editing a rule file changes its sha256 and reloads the new `check` immediately; unchanged file reuses cached module; global rule shadows same-id project rule with status `"shadowed"` and `shadowedBy`; project `state.json` cannot disable global rule; `state.json` `enabled`/`disabled` overrides `enforcement.enabled: false` and `true` (Review Focus #2); corrupt `state.json` falls back to `{ enabled: [], disabled: [] }`.
5. `checkPrePost`: blocks bare `python3 benchmark.py`; allows `sudo -S < ~/sudo-paswrd.txt systemctl stop inference-engine.service && python3 benchmark.py && sudo -S < ~/sudo-paswrd.txt systemctl start inference-engine.service`; rejects wrong order (`start && bench && stop`); rejects `;` when `requireAnd: true` and allows when `requireAnd: false`; ignores `echo "python3 benchmark.py"` and `grep benchmark.py foo.txt` (Review Focus #1); handles unbalanced quotes per `onUnbalanced`.
6. `evaluateEnforcements`: joins multiple rule block reasons; skips disabled rules even when broken; skips rules whose `tools` excludes `call.toolName`; fails closed when an enabled rule throws Error, throws non-Error (`"boom"`), or returns `undefined` / string / `{ kind: "allow", extra: 1 }` (Review Focus #3).
7. `syncRuleSkill` / `removeRuleSkill` / `syncAllSkills`: writes `generated-skills/<id>/SKILL.md` only when changed, deletes on disable/remove, never touches `agent/skills/`.
8. `renderEnforcementsSection`: returns `""` when empty; escapes `<result>` and `<RESULT>` to `&lt;result&gt;` for `forChild: true` in `name`, `description`, and `skill`; includes inline guidance when `canRead: false`; framing never contains `<result>`.
9. `registerEnforcementResumeHook` / `invokeEnforcementResume` and `registerEnforcementReportHook` / `invokeEnforcementReport` use `globalThis` `Symbol.for`.

- [ ] **Step 2: Run the failing test suite**

Run: `bun test agent/extensions/lib/enforcements.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `agent/extensions/lib/enforcements.ts`**

Notes that prevent subtle bugs:
- Access `Bun.Transpiler` via `(globalThis as { Bun?: { Transpiler?: BunTranspilerCtor } }).Bun?.Transpiler`; throw a clear error if absent.
- Use `new Bun.Transpiler({ loader: "ts" }).scanImports(source)`: verified on Bun 1.4.5 that it catches static `import`, side-effect `import`, `export … from`, dynamic `import()`, and `require()`, while returning `[]` for `import type`, string literals, and comments. Reject whenever `scanImports(source).length > 0`.
- Encode UTF-8 JS output via `Buffer.from(js, "utf-8").toString("base64")` and import `` `data:text/javascript;base64,${b64}` ``.
- In `checkPrePost`, do a small separator-preserving split alongside `tokenize` (or scan joiners outside quotes/escapes) so `requireAnd` inspects the actual operator (`&&` vs `;` vs `||` vs `|` vs `\n`) between adjacent segments.
- Strict verdict check: `v !== null && typeof v === "object"` with either `(v.kind === "allow" && Object.keys(v).length === 1)` or `(v.kind === "block" && typeof v.reason === "string" && v.reason.length > 0 && Object.keys(v).length === 2)`.
- `renderRuleSkill` formats YAML frontmatter safely using `JSON.stringify` for `name` and `description` so quotes/colons/newlines never break YAML parsing.
- `escapeResultTag` uses `/<result>/gi` → `"&lt;result&gt;"`.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test agent/extensions/lib/enforcements.test.ts`
Expected: PASS (all tests green).

- [ ] **Step 5: Commit**

```bash
git add -- agent/extensions/lib/enforcements.ts agent/extensions/lib/enforcements.test.ts
git commit -m "feat(enforcements): add pure runtime enforcement core" -- agent/extensions/lib/enforcements.ts agent/extensions/lib/enforcements.test.ts
```

---

### Task 2: Pause Marker Contract & `child-done.ts` Deferral

**Files:**
- Modify: `agent/extensions/subagent-herdr/rundir.ts`
- Modify: `agent/extensions/subagent-herdr/child-done.ts`
- Modify: `agent/extensions/subagent-herdr/rundir.test.ts`
- Modify: `agent/extensions/subagent-herdr/child-done.test.ts`

**Interfaces:**
- Consumes: `registerEnforcementReportHook` from `../lib/enforcements.js`; existing `parseAncestry`, `ANCESTRY_ENV`, `formatNotice`, `ancestorLabel`, `reportsPath`, `formatReportLine`, `NoticeRoute` in `rundir.ts` / `child-done.ts`.
- Produces (from `agent/extensions/subagent-herdr/rundir.ts`):
  - `ENFORCEMENT_PAUSED_FILE = "enforcement-paused.json"`
  - `EnforcementPausedEntry = { readonly ruleId: string; readonly scope: "global" | "project"; readonly rulePath: string; readonly error: string; readonly toolName: string; readonly pausedAt: number }`
  - `EnforcementPausedState = { readonly paused: readonly EnforcementPausedEntry[] }`
  - `enforcementPausedPath(runDirPath: string): string`
  - `readEnforcementPaused(runDirPath: string): EnforcementPausedState` (returns `{ paused: [] }` on missing, corrupt JSON, or invalid shape; filters malformed items safely)
  - `writeEnforcementPaused(runDirPath: string, state: EnforcementPausedState): void` (atomic temp+rename; deletes file when `state.paused.length === 0`)
  - `recordEnforcementPause(runDirPath: string, entry: EnforcementPausedEntry): { state: EnforcementPausedState; added: boolean }` (keys by `entry.rulePath`; if an entry with same `rulePath` and same `error` exists, returns `added: false`; if same `rulePath` with different `error`, updates it and returns `added: true`; otherwise appends and returns `added: true`; writes atomically)
  - `removeEnforcementPauseByPath(runDirPath: string, canonicalRulePath: string): { matched: boolean; remaining: readonly EnforcementPausedEntry[]; cleared: boolean }` (removes entries whose `rulePath === canonicalRulePath`; if non-empty remaining writes trimmed file; if empty deletes marker file and returns `cleared: true`; throws on fs write/unlink failure so caller reports it loudly)
- Produces (from `agent/extensions/subagent-herdr/child-done.ts`):
  - `rootNoticeRoute(env: NodeJS.ProcessEnv, kind: NoticeKind, message: string): NoticeRoute | undefined` (if `PI_SUBAGENT_PARENT_PANE` unset → `undefined`; parses `PI_SUBAGENT_ANCESTRY`; if `head && head.pane === parentPane && head.runId !== ""` and a root entry with `runId === "" && agent === ""` exists in `chain.slice(1)`, routes directly to that root pane with `reroute` unset or wait — keep `formatNotice(runId, agent, kind, message)` clean so `NOTICE_RE` stays unchanged and `fallbacks: []`; otherwise falls back to `{ pane: parentPane, notice: formatNotice(...), fallbacks: [] }`)
  - `ChildDoneEffects.pausedRules?: () => readonly EnforcementPausedEntry[]` (optional; default in `createNodeEffects` reads `readEnforcementPaused(env.PI_SUBAGENT_RUN_DIR)` when `PI_SUBAGENT_RUN_DIR` is set)
  - `pausedRulesGuidance(paused: readonly EnforcementPausedEntry[]): string` (names each `ruleId`, tells child not to retry/call `subagent_done`, write a brief waiting note and end its turn)
  - `handshake.report(message, runDir, opts?: { directToRoot?: boolean }): ChildReportOutcome` (routes via `rootNoticeRoute` when `opts?.directToRoot` is true)
  - Factory registers `registerEnforcementReportHook((message, opts) => handshake.report(message, process.env.PI_SUBAGENT_RUN_DIR, opts).kind === "delivered")`.

- [ ] **Step 1: Write failing tests in `rundir.test.ts` and `child-done.test.ts`**

In `rundir.test.ts`:
- `recordEnforcementPause`: writes atomically, deduplicates identical `(rulePath, error)`, updates changed error on same `rulePath`, stores multiple distinct `rulePath`s in `paused` array.
- `readEnforcementPaused`: missing file or corrupt JSON returns `{ paused: [] }` (Review Focus #4).
- `removeEnforcementPauseByPath`: trims one of two entries returning `{ matched: true, remaining: [other], cleared: false }` and keeps file; removing last entry deletes file and returns `{ matched: true, remaining: [], cleared: true }`; non-matching `rulePath` returns `{ matched: false, ... }` leaving file untouched.

In `child-done.test.ts`:
- `rootNoticeRoute`: grandchild with verified ancestry (`head.pane === parentPane`, `head.runId !== ""`, last entry `{ pane: "p-root", runId: "", agent: "" }`) targets `p-root`; spoofed/mismatched `head.pane` ignores chain and falls back to `PI_SUBAGENT_PARENT_PANE`; direct child targets `PI_SUBAGENT_PARENT_PANE`.
- `onAgentEnd` with non-empty `pausedRules()`: writes no `.exit` sidecar, sends no `done` notice, sends no nudge, does not close pane or call `shutdown`.
- `complete()` (`subagent_done`) with non-empty `pausedRules()`: returns `{ kind: "no-answer", guidance }` naming every paused `ruleId`, and does **not** increment `refusedCompletions` even when called `MAX_REFUSED_COMPLETIONS + 2` times (Review Focus #5).
- `report(msg, runDir, { directToRoot: true })` sends via `rootNoticeRoute` and still appends to `reports.jsonl`.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/subagent-herdr/child-done.test.ts`
Expected: FAIL (missing exports/behavior).

- [ ] **Step 3: Implement changes in `rundir.ts` and `child-done.ts`**

- In `rundir.ts`: use `renameSync` over a `${path}.${process.pid}.${Date.now()}.tmp` temp file in `writeEnforcementPaused`; delete with `rmSync(..., { force: true })` when empty; inside `removeEnforcementPauseByPath`, let unlink/write errors throw rather than swallowing them (so parent resume reports failures explicitly).
- In `child-done.ts`: check `pausedRules` before `pendingSpawns` in both `complete()` (when `!signalled`) and `onAgentEnd()` (when `!signalled && sessionFile`). Keep `pausedRules` optional so existing tests keep compiling untouched. Register `registerEnforcementReportHook` inside the default export factory.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/subagent-herdr/child-done.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- agent/extensions/subagent-herdr/rundir.ts agent/extensions/subagent-herdr/child-done.ts agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/subagent-herdr/child-done.test.ts
git commit -m "feat(subagent-herdr): pause child completion on broken enforcement rules" -- agent/extensions/subagent-herdr/rundir.ts agent/extensions/subagent-herdr/child-done.ts agent/extensions/subagent-herdr/rundir.test.ts agent/extensions/subagent-herdr/child-done.test.ts
```

---

### Task 3: Top-Level Extension (`agent/extensions/enforcements.ts`)

**Files:**
- Create: `agent/extensions/enforcements.ts`
- Create: `agent/extensions/lib/enforcements-ext.test.ts`

**Interfaces:**
- Consumes: `hasTrustRequiringProjectResources`, `isToolCallEventType`, `type ExtensionAPI` from `@earendil-works/pi-coding-agent`; `Type` from `typebox`; `agentDir` from `./lib/layout.js`; `TrustRequiringSnapshot` from `./lib/project-layer.js`; `currentEnvHost` from `./lib/remote-env.js`; core functions/types from `./lib/enforcements.js`; `recordEnforcementPause`, `readEnforcementPaused` from `./subagent-herdr/rundir.js`.
- Produces:
  - Default export `function (pi: ExtensionAPI): void`
  - Tool `enforcement` (orchestrator only, skipped when `process.env.PI_SUBAGENT_RUN_ID` is set):
    - `op`: `"list" | "upsert" | "enable" | "disable" | "remove" | "test"`
    - `scope?`: `"global" | "project"` (default `"global"`)
    - `id?`: string
    - `code?`: string
    - `command?`: string
    - `toolName?`: `"bash" | "powershell" | "on_halt"` (default `"bash"`)
    - `host?`: string
  - Slash command `/enforcements` (orchestrator only): `list` (default), `enable <id> [global|project]`, `disable <id> [global|project]`, `remove <id> [global|project]`.
  - `tool_call` handler covering `"bash"`, `"powershell"`, `"on_halt"` in both orchestrator and subagents.

- [ ] **Step 1: Write failing tests in `agent/extensions/lib/enforcements-ext.test.ts`**

Using a fake `ExtensionAPI` + temp `PI_CODING_AGENT_DIR` (saving and restoring `PI_CODING_AGENT_DIR`, `PI_SUBAGENT_RUN_ID`, `PI_SUBAGENT_RUN_DIR`, `PI_SUBAGENT_AGENT` in `afterEach`):
1. `tool_call` blocks bare `bash`, `powershell`, and `on_halt` calls matching an active rule, ignores non-matching tools (`read`) and non-string `command`, and passes `host: event.input.host ?? currentEnvHost()` into `call`.
2. Project trust-bypass trap: repo with **only** `.pi/agent/enforcements/foo.ts` (and `hasTrustRequiringProjectResources` mocked false) does NOT load `foo.ts` and emits a warning notice at `session_start` naming `.pi/settings.json`.
3. `session_start` resets `TrustRequiringSnapshot` so a mid-session `.pi/settings.json` creation cannot silently open the gate.
4. Broken rule in orchestrator (`PI_SUBAGENT_RUN_ID` unset): fails closed with `{ block: true, reason }` naming rule id, path, error, and `enforcement` / `/enforcements`.
5. Broken rule in subagent (`PI_SUBAGENT_RUN_ID` + `PI_SUBAGENT_RUN_DIR` set): writes `<runDir>/enforcement-paused.json`, calls `invokeEnforcementReport` once with `{ directToRoot: true }` (deduped on repeat call with same `(rulePath, error)`), returns `{ block: true, reason }` telling child not to retry and to end its turn.
6. Already-paused subagent calling another `bash`/`powershell`/`on_halt` while `enforcement-paused.json` is non-empty stays blocked naming the paused rule(s).
7. When `PI_SUBAGENT_RUN_ID` is set, neither `enforcement` tool nor `/enforcements` command is registered.
8. `enforcement` tool `upsert`: validates before writing (rejects invalid source without writing file); valid source writes atomically, syncs `generated-skills/<id>/SKILL.md`, invokes `invokeEnforcementResume({ ruleId, scope, canonicalPath, action: "fixed" })`, and includes resume report in response.
9. `enforcement` tool `disable` / `enable` / `remove`: updates `state.json`, removes/syncs skill, invokes `invokeEnforcementResume` on `disable` and `remove`; refuses disabling a global rule via `scope: "project"`.
10. `enforcement` tool `test`: dry-runs `command` against active rules (or single `id`) without mutating disk or executing the command.
11. `/enforcements` command handles `""`/`list`, `enable`, `disable`, `remove`, and bad usage cleanly.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test agent/extensions/lib/enforcements-ext.test.ts`
Expected: FAIL (file not found).

- [ ] **Step 3: Implement `agent/extensions/enforcements.ts`**

Important wiring details:
- Read `event.input?.host` (string) else `currentEnvHost()` from `./lib/remote-env.js`.
- Check tool name via `isToolCallEventType("bash", event) || isToolCallEventType("powershell", event) || event.toolName === "on_halt"`.
- In `tool_call`, compute active roots using `ctx.isProjectTrusted()` + `trustSnapshot.get(ctx.cwd)` (when `ctx` provides them; safely false if absent).
- For `upsert` with `scope: "project"`: write under `projectEnforcementsDir(ctx.cwd)` only after warning/checking trust (refuse `upsert`/`enable`/`disable`/`remove` with `scope: "project"` if project trust gate is closed, explaining `.pi/settings.json` + trust approval so an orchestrator cannot write code into an untrusted project dir and assume it runs).
- For `upsert` with `scope: "global"`: write to `globalEnforcementsDir(agentDir())`.
- Use atomic temp+rename when writing `<id>.ts` in `upsert`.
- Share one `applyToggle` / `applyRemove` / `applyUpsert` helper between the `enforcement` tool and `/enforcements` command so both always sync skills and invoke `invokeEnforcementResume`.
- On `session_start` (orchestrator, `startup`/`new`/`reload`), call `clearEnforcementsCache()` on `reload` and emit the project-trust warning if `hasProjectEnforcementFiles(ctx.cwd)` and the trust gate is closed (via `ctx.ui.notify(..., "warning")` or `console.error`).
- Export nothing that breaks pi auto-loading; keep `default` as the `ExtensionAPI` entry point.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test agent/extensions/lib/enforcements-ext.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- agent/extensions/enforcements.ts agent/extensions/lib/enforcements-ext.test.ts
git commit -m "feat(enforcements): add tool_call guard, enforcement tool, and /enforcements command" -- agent/extensions/enforcements.ts agent/extensions/lib/enforcements-ext.test.ts
```

---

### Task 4: Prompt Injection & Parent Resume Hook

**Files:**
- Modify: `agent/extensions/dynamic-prompt.ts`
- Modify: `agent/extensions/subagent-herdr/index.ts`
- Modify: `agent/extensions/lib/dynamic-prompt.test.ts`
- Modify: `agent/extensions/subagent-herdr/wake.test.ts`

**Interfaces:**
- Consumes: `discoverEnforcements`, `enforcementRoots`, `syncAllSkills`, `renderEnforcementsSection`, `registerEnforcementResumeHook`, `type EnforcementResumeRequest`, `type EnforcementResumeReport` from `agent/extensions/lib/enforcements.js`; `removeEnforcementPauseByPath` from `agent/extensions/subagent-herdr/rundir.js`; existing `listRunCandidates`, `runDirBasesOf`, `sendPrompt`, `rootsForRun` in `subagent-herdr/index.ts`.
- Produces:
  - `buildOrchestratorPrompt` optional field `enforcementsSection?: string` (empty/absent renders nothing — byte-identical when unused).
  - `launchRegisteredRun` appends `renderEnforcementsSection(rules, { forChild: true, canRead })` after `appendSkillCatalogue` and before `appendCardBrief` / `writeFileSync(promptPath, promptBody)`.
  - `registerEnforcementResumeHook` wired in `subagent-herdr/index.ts` default export factory (orchestrator only, `!process.env.PI_SUBAGENT_RUN_ID`).

- [ ] **Step 1: Write failing tests in `dynamic-prompt.test.ts` and `wake.test.ts`**

In `dynamic-prompt.test.ts`:
- `buildOrchestratorPrompt` without `enforcementsSection` (or with `""`) is byte-identical to prior output.
- `buildOrchestratorPrompt` with a non-empty `enforcementsSection` renders `## Active Enforcements` before `## Project Context`.

In `wake.test.ts`:
- Resume hook registered via `registerEnforcementResumeHook`:
  1. Scans all `running` runs on disk (`listRunCandidates(runDirBasesOf(runsDir(agentDir())))`), including a **grandchild** run whose `ownerPane` belongs to another pane (does NOT settle/close it).
  2. Matches canonical `rulePath`: fixing `/repoA/.pi/agent/enforcements/foo.ts` does NOT touch or wake a child paused on `/repoB/.pi/agent/enforcements/foo.ts`.
  3. Partial trim: child paused on rules A and B — resolving A trims marker to `[B]`, sends **no** prompt, reports `stillPaused`; resolving B deletes marker **before** calling `sendPrompt` (verify order in mock), sends wake prompt naming B and action, reports `resumed` (Review Focus #5).
  4. `sendPrompt` failure or marker error lands in `failed` array rather than silently succeeding.
- `launchRegisteredRun` prompt injection: active enforcement rule with `<result>` in `name`, `description`, and `skill` appears in `system-prompt.md` under `## Active Enforcements` with `<result>` escaped to `&lt;result&gt;`, and `requiresResultBlock(systemPrompt)` returns `false`, even for an agent with no `skills:` frontmatter.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test agent/extensions/lib/dynamic-prompt.test.ts agent/extensions/subagent-herdr/wake.test.ts`
Expected: FAIL on new tests.

- [ ] **Step 3: Implement wiring in `dynamic-prompt.ts` and `subagent-herdr/index.ts`**

- In `dynamic-prompt.ts`: in `before_agent_start`, compute `eRoots = enforcementRoots({ profileDir: agentDir(), cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() && trustSnapshot.get(ctx.cwd) })`, call `await syncAllSkills(eRoots)` (wrapped in try/catch so a prompt error never breaks a turn), and pass `enforcementsSection: renderEnforcementsSection(rules, { forChild: false })` into `buildOrchestratorPrompt`. Insert `${enforcementsSection}` cleanly into the template (emitting `""` when blank).
- In `subagent-herdr/index.ts`:
  - In `launchRegisteredRun`: compute `eRoots` from `roots` (`rootsForRun` already gives `projectDir` + trust): `projectDir = roots.projectDir`, `eCwd = projectDir ? dirname(projectDir) : rec.cwd`, `projectTrusted = projectDir !== undefined`. Call `syncAllSkills(eRoots)` (try/catch — failing costs the enforcement section, never the launch), render `renderEnforcementsSection(rules, { forChild: true, canRead })`, and append when non-empty.
  - In default export factory (only when `!process.env.PI_SUBAGENT_RUN_ID`): call `registerEnforcementResumeHook(async (req) => { ... })`. Always scan fresh via `listRunCandidates(runDirBasesOf(runsDir(agentDir())))` (not cached `runCandidateScan`, not import-time `RUNS_DIR`), filter `rec.status === "running"`, call `removeEnforcementPauseByPath(dir, req.canonicalPath)`, skip if `!matched`, record `stillPaused` if `!cleared`, else (marker already deleted) call `sendPrompt(rec.paneId, wakeText)` (if `rec.paneId` missing, push to `failed`). Catch per-run fs errors into `failed`.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test agent/extensions/lib/dynamic-prompt.test.ts agent/extensions/subagent-herdr/wake.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- agent/extensions/dynamic-prompt.ts agent/extensions/subagent-herdr/index.ts agent/extensions/lib/dynamic-prompt.test.ts agent/extensions/subagent-herdr/wake.test.ts
git commit -m "feat(enforcements): inject active skills and resume paused subagents" -- agent/extensions/dynamic-prompt.ts agent/extensions/subagent-herdr/index.ts agent/extensions/lib/dynamic-prompt.test.ts agent/extensions/subagent-herdr/wake.test.ts
```

---

### Task 5: Repo Docs, `.gitignore`, Full Checks, and Live Plain-Pi + Pi-Bolt Smoke Tests

**Files:**
- Modify: `agent/extensions/AGENTS.md`
- Modify: `.gitignore`

**Interfaces:**
- Consumes: all files created/modified in Tasks 1–4.
- Produces: green `module-graph.test.ts`, green targeted `bun test` suites, green `tsc -p tsconfig.json` across all 5 scopes, and verified smoke-test evidence under both plain `pi` and local `pi-bolt`.

- [ ] **Step 1: Update `agent/extensions/AGENTS.md` and `.gitignore`**

- Add `enforcements.ts` row in `## WHERE TO LOOK` table.
- Add `enforcements.ts` row in `## lib/ — module → consumers` table listing its exact consumer set (verified by `module-graph.test.ts` — expected: `dynamic-prompt, enforcements, subagent-herdr`).
- Add `agent/enforcements/generated-skills/` to `.gitignore` with a brief comment (derived artifact rebuilt from `<id>.ts`).

- [ ] **Step 2: Run full test & typecheck suites**

Run:
```bash
bun test agent/extensions/lib/enforcements.test.ts agent/extensions/lib/enforcements-ext.test.ts agent/extensions/lib/module-graph.test.ts agent/extensions/lib/dynamic-prompt.test.ts agent/extensions/subagent-herdr/
cd agent/extensions && subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/model-fallback && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/ralph-loop && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/kanban && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
```
Expected: all suites PASS (note any pre-existing Windows-only `/bin/sh` or load-gate skips honestly) and all 5 `tsc` scopes exit 0.

- [ ] **Step 3: Live smoke test under plain `pi` AND local `pi-bolt` (`win32-x64, JIT off`)**

In a temp `PI_CODING_AGENT_DIR` (or temp probe extension calling `enforcements.ts` handlers with a throwaway rule in `<tmpDir>/enforcements/stop-inference-engine.ts`), run both plain `pi --mode rpc --no-session --offline` and `/c/Users/diept/.pi-bolt/pi-bolt-win32-x64/pi-bolt --mode rpc --no-session --offline`:
1. Confirm `stop-inference-engine.ts` loads at runtime with zero compile step.
2. Confirm `python3 benchmark.py` is **blocked** with the stop/run/start guidance.
3. Confirm `sudo -S < ~/sudo-paswrd.txt systemctl stop inference-engine.service && python3 benchmark.py && sudo -S < ~/sudo-paswrd.txt systemctl start inference-engine.service` is **allowed**.
4. Edit the rule file in place (e.g., change the refusal reason) and confirm the next call immediately reflects the new message (live reload under Pi-Bolt without recompiling).
5. Clean up temp files completely.

- [ ] **Step 4: Commit docs & `.gitignore`**

```bash
git add -- agent/extensions/AGENTS.md .gitignore
git commit -m "docs(enforcements): register module graph entries and ignore generated skills" -- agent/extensions/AGENTS.md .gitignore
```
