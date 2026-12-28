## Goal

For kanban card **k24**, produce a fail-closed virtual remote-resource view in the custom Pi 1.11.0 core built into Pi-Bolt, with matching stock pi 1.4.0 packaging, exposing global local installation resources plus remote-B context/skills through `/skill:`, model reads, and `/` autocomplete without ever falling back to local project A.

## Assumptions

- `K` = `/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent`; `S` = `/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent`.
- Verified compatibility is retained: Pi-Bolt **1.7.3 / Pi 1.11.0 / linux-x64-jit**, Bun runtime **1.5.1**, `K/package.json` version `1.11.0`, and `S/package.json` version `1.4.0`. `K/src/pi-bolt-compile.ts` `buildExecutable` bundles `K/src/main.ts`, so edited K core files are compiled into the executable.
- Stock launch-path preservation is retained: `/home/joseph/.bun/bin/pi` remains the shim to `dist/bundle/cli.js`; `S` is symlinked/identical to the global package. No clean 1.4.0 source rebuild is assumed because the published package lacks its workspace sources. `S/dist` files are hardlinked in the global cache; every edit uses staged copy-plus-`mv` replacement, never in-place mutation.
- Remote bootstrap semantics are unchanged: only non-local `PI_REMOTE_ENV` or an explicit environment switch enters remote mode; `remoteAgent` configuration alone starts local-first. The one-time local-A `.pi/settings.json` read for `remoteAgent` bootstrap remains allowed.
- Local exceptions remain exactly `agentDir`, the exact local user `~/.agents` installation, and metadata-declared global-user package roots outside `localCwd`; `projectPiDir` is not a general exception.
- For tool-driven switches, `set_environment` will not call `AgentSession.reload()`; remote targets use direct bridge commit/invalidation, local targets use a loader-only reload hook. `/remote-env` command handlers may call `ctx.reload()` only after `await ctx.waitForIdle()`.
- **Resolved scope decisions (advisor-recommended, user proceed-with-all):**
  1. Non-JIT `/home/joseph/.pi-bolt/pi-bolt-linux-x64/pi` (1.7.2) is out of scope. This plan targets only the live JIT 1.7.3 path and stock 1.4.0; if 1.7.2 is later required, obtain a matching 1.7.2 kit/runtime rather than editing `kit.json`.
  2. `auto-update` remains unchanged in this work. Current `pi-bolt update --self` can replace the patched executable; preserving/re-applying custom-core patches across upstream updates is a separate follow-up.
- No files were edited during this revision.

## Plan

### Task 1 — Establish the bridge contract, stock-safe staging, and local-A containment

**Files:**
- Create `K/src/core/remote-resource-bridge.ts`.
- Create `S/dist/core/remote-resource-bridge.js`, `S/dist/core/remote-resource-bridge.d.ts`, `S/dist/bundle/chunks/remote-resource-bridge.js`.
- Create `agent/extensions/lib/remote-resource-view.ts`.
- Modify `K/src/core/settings-manager.ts`, `K/src/core/trust-manager.ts`, `K/src/core/package-manager.ts`, `K/src/core/skills.ts`.
- Modify `S/dist/core/settings-manager.js`, `S/dist/core/trust-manager.js`, `S/dist/core/package-manager.js`, `S/dist/core/skills.js`, and their `.d.ts` files.
- Test: create `agent/extensions/pi-remote/core-bridge.test.ts`.

**Interfaces:**
```ts
const REMOTE_RESOURCE_VIEW_SYMBOL = Symbol.for("pi.remoteResourceView.v1");

type RemoteRefreshReason =
  | "startup" | "reload" | "switch" | "turn" | "skill-input" | "extend";

interface RemoteResourceSnapshot {
  key: string;                 // `${mode}\0${host ?? ""}\0${cwd}`
  cwd: string;
  skills: Skill[];
  contextFiles: Array<{ path: string; content: string }>;
  skillContents: Map<string, string>;
  diagnostics: ResourceDiagnostic[];
  projectResourcesPresent: boolean;
  remoteAllowedRoots: readonly string[];
  remoteAllowedFiles: readonly string[];
  error?: string;
}

interface RemotePrepareCallbacks {
  loadLocal: () => Promise<{
    skills: Skill[];
    diagnostics: ResourceDiagnostic[];
    contextFiles: Array<{ path: string; content: string }>;
  }>;
  parseSkillContent: (
    filePath: string,
    content: string,
    source: { source: string; scope?: "user" | "project" | "temporary"; origin?: "package" | "top-level"; baseDir?: string },
  ) => { skill: Skill | null; diagnostics: ResourceDiagnostic[] };
  ignoreRulesFromContent: (content: string, prefix: string) => string[];
}

interface RemoteResourcePrepareInput extends RemotePrepareCallbacks {
  reason: RemoteRefreshReason;
  target?: { host: string; cwd: string };
}

interface RemoteResourceProvider {
  prepare(input: RemoteResourcePrepareInput): Promise<RemoteResourceSnapshot>;
  current(): RemoteResourceSnapshot | undefined;
  commit(snapshot: RemoteResourceSnapshot): void;
  invalidate(reason: string): void;
  skillContent(filePath: string): string | undefined;
  isRemoteRequested(): boolean;
  currentCwd(): string | undefined;
  allowLocalResource(path: string, metadata?: unknown): boolean;
  registerGlobalResourceRoot(root: string): void;
}

interface RemoteResourceRuntimeHooks {
  prepareCallbacks(): RemotePrepareCallbacks;
  captureLocalSnapshot(): RemoteResourceSnapshot;
  reloadLocalResources(): Promise<void>;
  rebuildSystemPrompt(): void;
}
```
`DefaultResourceLoader` registers `RemoteResourceRuntimeHooks`; `AgentSession` supplies `rebuildSystemPrompt`. Core exports `register/get/clearRemoteResourceProvider`, `refreshRemoteResourceSnapshot(input)`, `prepareRemoteResourceSnapshot({ reason, target })`, and `isRemoteResourceMode()`.

**Steps:**
- [ ] **Step 1: Write failing tests** in `core-bridge.test.ts`: provider registration/accessor works in either extension-load order; missing provider with non-local `PI_REMOTE_ENV` rejects with `remote resource view not bootstrapped`; local mode returns `undefined`; stale key returns an empty error snapshot; `SettingsManager.create/reload/setProjectTrusted` performs no local-A project-settings read; `hasTrustRequiringProjectResources` performs no `existsSync`/ancestor walk; `PackageManager.resolve` excludes project A packages/skills.
- [ ] **Step 2: Run red:** `cd /home/joseph/.pi && bun test agent/extensions/pi-remote/core-bridge.test.ts`.
- [ ] **Step 3: Stage stock safely before any S edit.** Record `readlink -f /home/joseph/.bun/bin/pi`, `stat -c '%i %h %n'` on every target under `S/dist`, and back up `S/dist` outside the package. For every later S change, copy a staged file outside the package and replace the target with `mv` so the inode/link count changes and Bun's hardlinked cache is not mutated. Confirm the shim still resolves to `dist/bundle/cli.js`.
- [ ] **Step 4: Implement the bridge and accessor.** Create the K/S bridge files and the bundle shim with `export * from "../../core/remote-resource-bridge.js"`; create `lib/remote-resource-view.ts` using the same global symbol without importing `pi-remote/index.ts`. Implement snapshot key validation, error snapshot construction, direct commit/invalidation, and runtime hooks.
- [ ] **Step 5: Refactor shared parsers and ignore rules.** Export `parseSkillContent(filePath, content, source)` from `skills.ts`/`skills.js` by refactoring `loadSkillFromFile`; export `ignoreRulesFromContent(content, prefix)` from `package-manager.ts`/`package-manager.js` by refactoring `addIgnoreRules`. Preserve existing local behavior and diagnostics.
- [ ] **Step 6: Contain local-A settings, trust, and packages.** In `SettingsManager.create/fromStorageWithPaths/setProjectTrusted/reload`, force `projectTrusted: false` in non-local mode, clear project settings, skip project revisions, and reload global settings only. In `hasTrustRequiringProjectResources`, return `provider.current().projectResourcesPresent` or `false`; never call `existsSync` or walk ancestors in remote mode. In `PackageManager.resolve/resolveExtensionSources/resolvePackageSources/collectPackageResources/resolveLocalEntries/addAutoDiscoveredResources`, use empty project settings/packages, force project trust false in auto-discovery, and filter every local path through `allowLocalResource`; never stat/read rejected paths. Register only approved global-user package roots.
- [ ] **Step 7: Run green and typecheck** the focused test plus K/S module smoke imports.

### Task 2 — Add discovery-only ancestor allowance, virtual path policy, `ensureReady`, and `preserveReady`

**Files:**
- Modify `agent/extensions/lib/remote-config.ts`, `agent/extensions/lib/remote-tunnel.ts`.
- Test: create `agent/extensions/pi-remote/remote-resource-policy.test.ts`.

**Interfaces:**
```ts
withRemoteDiscoveryAllowance<T>(
  host: string,
  input: { exact: readonly string[]; skillRoots?: readonly string[] },
  fn: (allowExact: (path: string) => void) => Promise<T>,
): Promise<T>;

ensureReady(host?: string): Promise<RemoteOps>;
startAll(onState: (s: TunnelState) => void, options?: { preserveReady?: boolean }): Promise<void>;

mapVirtualResourcePath(cfg: RemoteConfig, host: RemoteHostConfig, absPath: string, liveCwd: string): PathDecision;
registerGlobalResourceRoot(cfg: RemoteConfig, root: string): void;
withPendingRemoteTarget<T>(target: { host: string; cwd: string }, fn: () => Promise<T>): Promise<T>;
```
The discovery allowance is a per-host active set of normalized exact paths, plus exact ancestor `.agents/skills` roots for directory enumeration only. `buildOps.gate` checks the active exact allowance before `mapPath`; directory traversal uses classified `{ kind: "remote", path }` readdir and registers every child path with `allowExact` before `readFile`/`stat`/`access`/`isDirectory`. `withRemoteDiscoveryAllowance` clears its entry in `finally`; no allowance becomes part of `remoteAllowedRoots`.

**Steps:**
- [ ] **Step 1: Write failing policy tests:** during `withRemoteDiscoveryAllowance`, discovery of exact ancestor `AGENTS.md`, `.git` metadata, and `.agents/skills` succeeds through `buildOps`; after success or rejection, arbitrary ancestor/sibling-prefix reads fail; `..` escapes fail; allowance is host-scoped; `ensureReady` initializes `deps.statesDir` before `startAll` and later `startAll({ preserveReady: true })` does not restart a ready tunnel; out-of-root and legacy local-mode behavior remain unchanged.
- [ ] **Step 2: Run red:** `bun test agent/extensions/pi-remote/remote-resource-policy.test.ts`.
- [ ] **Step 3: Implement the allowance and policy.** Add the active allowance/helper and `buildOps.gate` check in `remote-tunnel.ts`. Add `mapVirtualResourcePath` and committed-root/file checks in `remote-config.ts`: reject overlap/`..`; allow committed remote paths under the live cwd, snapshot skill baseDirs, or exact snapshot context files; allow only registered global-local roots; map `localCwd`-relative paths into the live cwd and re-check; reject `projectPiDir` as a general exception. Dispatch from `mapPath`/`classifyAbsolute` only when remote/pending-target mode is active. Add `withPendingRemoteTarget` and clear it in `finally`.
- [ ] **Step 4: Implement `ensureReady` and `preserveReady`.** `ensureReady` sets `deps.statesDir = tunnelStatesDir()` when undefined (same as `startAll`), returns ready ops, otherwise awaits existing `installHost` (or starts it), rechecks readiness, and throws the existing `tunnelUnavailable` error; no local fallback. `startAll(..., { preserveReady: true })` skips hosts whose tunnel is already `ready` with a live child.
- [ ] **Step 5: Run green** and existing `remote-config.test.ts`/`remote-tunnel.test.ts`/legacy `ls.test.ts` tests.

### Task 3 — Implement real remote-B discovery and merge in the provider

**Files:**
- Create `agent/extensions/pi-remote/resource-view.ts`.
- Test: create `agent/extensions/pi-remote/resource-view.test.ts`.

**Interfaces:**
```ts
export function createRemoteResourceProvider(config: RemoteConfig): RemoteResourceProvider;
export function resetRemoteResourceViewForTesting(): void;
```
`prepare` uses only `RemoteOps` over the tunnel plus `ensureReady`, `withPendingRemoteTarget`, and `withRemoteDiscoveryAllowance`; it never calls local `fs` for remote-B paths.

**Steps:**
- [ ] **Step 1: Write failing discovery tests:** A/B/global markers; B settings entries rank 0, B `.pi`/`.agents` auto rank 1, global user settings rank 2, global user auto rank 3, global packages rank 4; first-name-wins with `winnerPath`/`loserPath` diagnostics; B context candidate precedence `AGENTS.override.md` > `AGENTS.md` > `AGENTS.MD` > `CLAUDE.md` > `CLAUDE.MD`, root-first ancestors, one file per directory, worktree shadow suppression; `.gitignore`/`.ignore`/`.fdignore`, dot-directory and `node_modules` skipping, `.pi` root loose Markdown included / `.agents` root loose Markdown excluded / subdirectory loose Markdown included; canonical `realpath --` rejects symlink and sibling-prefix escapes; only `not_found` is optional absence; malformed JSON, permission, tunnel, and parse errors abort and invalidate.
- [ ] **Step 2: Run red:** `bun test agent/extensions/pi-remote/resource-view.test.ts`.
- [ ] **Step 3: Implement discovery.** Read B `.pi/settings.json` only for skill overrides; do not install B packages. Discover B `.pi/skills` and applicable ancestor `.agents/skills` stopping at remote git root or `/`, excluding remote global `~/.agents/skills`. Port `collectSkillEntries` and `findGitPaths`/`findShadowedContextFile` semantics using remote stat/read/exec calls; register every exact path with `allowExact` before I/O; canonicalize every discovered path and allow only live cwd, discovered skill baseDirs, or exact context files after commit. Build global-local resources through `input.loadLocal` only; retain raw B `SKILL.md` bytes in `skillContents`.
- [ ] **Step 4: Commit fail-closed state.** Set `remoteAllowedRoots` to live cwd plus discovered skill baseDirs and `remoteAllowedFiles` to exact discovered context files; set `projectResourcesPresent`; on any failure call `invalidate` and store an empty error snapshot, never the previous snapshot. `skillContent` returns only retained remote content; `allowLocalResource` accepts only approved global roots.
- [ ] **Step 5: Run green.**

### Task 4 — Bootstrap startup before `session_start`, guard `extendResources`, and add K/S resource-loader parity

**Files:**
- Modify `K/src/core/resource-loader.ts`, `K/src/core/agent-session.ts`, `K/src/core/package-manager.ts`.
- Modify `S/dist/core/resource-loader.js`, `S/dist/core/agent-session.js`, `S/dist/core/package-manager.js`, and corresponding `.d.ts` files.
- Test: create `agent/extensions/pi-remote/startup-order.test.ts`.

**Interfaces:**
```ts
ResourceLoader.refreshRemoteSnapshot?(
  reason: RemoteRefreshReason,
  target?: { host: string; cwd: string },
): Promise<RemoteResourceSnapshot | undefined>;

loadProjectContextFiles(options: { cwd: string; agentDir: string; includeAncestors?: boolean }): Array<{ path: string; content: string }>;
```
`includeAncestors: false` skips `findShadowedContextFile` and the entire ancestor walk and reads only global agent-dir context.

**Steps:**
- [ ] **Step 1: Write failing startup tests:** in remote mode, provider registration seeds `initEnv(cfg)` and `publishEnvVar()` at extension-factory load before resource reload; `DefaultResourceLoader.reload` bootstraps global extensions even without `resolveProjectTrust`; missing provider fails closed before package/resource reads; startup never reads A before `session_start`/`startAll`; `extendResources` with A project paths does not call `updateSkillsFromPaths` or read A; approved global-local skill paths are retained and invalidated; `extendResourcesFromExtensions` awaits a fresh B snapshot before rebuilding the prompt; `startAll({preserveReady:true})` skips a tunnel started by early `ensureReady`; local mode is unchanged.
- [ ] **Step 2: Run red:** `bun test agent/extensions/pi-remote/startup-order.test.ts`.
- [ ] **Step 3: Implement K bootstrapping.** In `DefaultResourceLoader.reload`, when remote is requested, run the global-extension `loadProjectTrustExtensions()` pre-pass unconditionally (no user trust callback), require a registered provider before package/resource resolution, and never load project-A settings/resources. In `reloadResources`, after global/local package filtering, set `lastSkillPaths` to approved global paths, call `refreshRemoteSnapshot("startup"/"reload")`, commit/assign snapshot fields, and skip local `updateSkillsFromPaths`/`loadProjectContextFiles`; on failure install empty error state and throw. Add `includeAncestors` behavior to `loadProjectContextFiles`. Register runtime hooks in the loader. In `extendResources`, remote mode filters entries before normalization/stat, keeps only `allowLocalResource` global paths, records metadata without `updateSkillsFromPaths`, drops prompts/themes with diagnostics, and invalidates the snapshot.
- [ ] **Step 4: Implement exact S 1.4 parity—not 1.11 method names.** Patch `S/dist/core/resource-loader.js` inline `reload` (1.4 has no `reloadResources`), its `extendResources` at the existing method, `getSkills`/`getAgentsFiles`, and `loadProjectContextFiles` directly. Patch `S/dist/core/agent-session.js:extendResourcesFromExtensions` to refresh before `_rebuildSystemPrompt`; do not invent `_currentBaseSystemPromptOptions`, `reloadResources`, or `getSharedContext` in 1.4. Patch `S/dist/core/package-manager.js` as in Task 1 and `skills.js` exports. Keep local branches byte-equivalent.
- [ ] **Step 5: Implement K/S `AgentSession.extendResourcesFromExtensions` guard** so remote mode always awaits `refreshRemoteSnapshot("extend")` before rebuilding the base prompt, and never rebuilds from stale local-A `this.skills`/`this.agentsFiles`.
- [ ] **Step 6: Run green and both core module smoke imports.**

### Task 5 — Refresh before `/skill:` expansion, add autocomplete refresh, and make switches fail closed

**Files:**
- Modify `K/src/core/agent-session.ts`, `K/src/core/extensions/runner.ts`, `K/src/core/extensions/types.ts`, `K/src/modes/interactive/interactive-mode.ts`.
- Modify `S/dist/core/agent-session.js`, `S/dist/core/extensions/runner.js`, `S/dist/core/extensions/types.d.ts`, `S/dist/modes/interactive/interactive-mode.js`.
- Modify `agent/extensions/pi-remote/index.ts`, `agent/extensions/pi-remote/resource-view.ts`, `agent/extensions/lib/remote-resource-view.ts`.
- Test: create `agent/extensions/pi-remote/skill-input.test.ts`, `remote-autocomplete.test.ts`, `resource-view-lifecycle.test.ts`.

**Interfaces:**
```ts
interface ExtensionUIContext {
  refreshAutocomplete?(): void; // K/S implementation provided by InteractiveMode; no-op elsewhere
}
```
`switchEnvironment` becomes async and serialized; provider `prepare` accepts `target`; direct bridge commit/invalidation is used by all switches. No tool handler calls `ctx.reload()`.

**Steps:**
- [ ] **Step 1: Write failing input tests:** invalidate a snapshot, then submit direct `/skill:b-only` and queued steering/follow-up `/skill:b-only`; both refresh the keyed snapshot before expansion and expand B body/location/baseDir without any A read; `/skill:a-only` and unknown names are not expanded from local disk; global local skill still expands; local mode retains original `readFileSync` behavior. Add attached-text coverage for K `_expandWithAttachedText`.
- [ ] **Step 2: Write failing autocomplete/lifecycle tests:** `set_environment` tool switch during a streaming turn succeeds without `AgentSession.reload` creating a streaming error; `/` autocomplete and the next `/skill:` expansion show the target environment; `/remote-env` command can reload after idle; failed preparation leaves the old environment/snapshot untouched; reload/down-tunnel leaves an error snapshot, never A; local switch restores local resources; `session_shutdown(reason:"reload")` invalidates while preserving provider/tunnel; `preserveReady` avoids restart.
- [ ] **Step 3: Run red:** `bun test agent/extensions/pi-remote/skill-input.test.ts agent/extensions/pi-remote/remote-autocomplete.test.ts agent/extensions/pi-remote/resource-view-lifecycle.test.ts`.
- [ ] **Step 4: Implement K/S input refresh.** Add `_ensureRemoteResourceSnapshot(reason)` and call it before `_expandWithAttachedText` in K `prompt`, before `_expandSkillCommand` in K `_preparePrompt` and `_queueUserInput`, and before `_expandSkillCommand` in S `prompt`/`_queueUserInput`. In K `_prepareRun`, refresh before `_currentBaseSystemPromptOptions`/`emitBeforeAgentStart`, replace `this._baseSystemPromptOptions` with normalized options carrying snapshot `cwd/skills/contextFiles`; in S `_prepareRun`, refresh before `selectedToolsBefore` and assign normalized options directly to `this._baseSystemPromptOptions` (no `_currentBaseSystemPromptOptions`). In `_expandSkillCommand`, use `snapshot.skillContents` for remote skills; permit `readFileSync` only for `allowLocalResource(skill.filePath)` in global-local mode; otherwise emit `skill_expansion` and return the original text without a local read.
- [ ] **Step 5: Implement K/S runner and autocomplete parity.** K `extensions/runner.ts:getSharedContext` `cwd` getter and default `getSystemPromptOptionsFn`; S `extensions/runner.js:createContext` `get cwd()` and default `getSystemPromptOptionsFn` (1.4 has `createContext`, not `getSharedContext`). Update `isProjectTrusted` in `_bindExtensionCore` to return false on missing/error snapshot and the valid remote snapshot trust value otherwise. Add optional `refreshAutocomplete` to the UI type, no-op implementations, and `InteractiveMode.createExtensionUIContext` calling existing `setupAutocompleteProvider()` (K and S).
- [ ] **Step 6: Implement switch lifecycle.** In `pi-remote/index.ts` factory top, call `initEnv(cfg); publishEnvVar();` and register the provider before tool registration. Make `switchEnvironment` async and serialized. Prepare target snapshot (with pending target override) before moving env; on failure leave old env/snapshot unchanged. On success invalidate, `setEnv`, publish env/state/cwd, commit snapshot, apply active set, and call `ctx.ui.refreshAutocomplete?.()`; never call `ctx.reload()` from `set_environment`. For `/remote-env` only, after direct switch use `await ctx.waitForIdle(); await ctx.reload()` and catch reload failure into an error snapshot. For tool local switches, use `bridge.reloadLocalResources()` plus `rebuildSystemPrompt()` rather than `AgentSession.reload`. Update `publishRemoteCwdEnv` to invalidate only when host/cwd changes outside a switch and no valid matching snapshot exists; update `session_shutdown` to invalidate on `reason: "reload"` while keeping provider/tunnel, clear on other reasons; `session_start` uses `startAll(..., { preserveReady: true })`; `before_agent_start` uses bridge current cwd with no remote `cfg.localCwd` fallback and refreshes autocomplete when available.
- [ ] **Step 7: Run green.**

### Task 6 — Route model reads and extension scans through the virtual view

**Files:**
- Modify `agent/extensions/pi-better-edit/src/remote-ops.ts`, `src/read.ts`, `src/file-content/loader.ts`.
- Modify `agent/extensions/lib/project-layer.ts`, `agent/extensions/lib/enforcements.ts`, `agent/extensions/subagent-herdr/index.ts`.
- Test: create `agent/extensions/pi-remote/resource-read.test.ts`.

**Interfaces:** add `resolveRemoteReadPath(file, cwd, host)` in `remote-ops.ts`; it expands remote `@`/`~`, tries live cwd then exactly one discovered skill baseDir candidate, rejects ambiguity/escapes, and canonicalizes remotely before returning an absolute path.

**Steps:**
- [ ] **Step 1: Write failing tests:** B `SKILL.md` and relative B reference return B bytes with zero A reads; ambiguous skill-candidate references and symlink escapes fail; image reads use `createReadTool(cwd, { operations: remoteOps() })` in remote mode and local mode is unchanged; `fileSnap` uses remote stat; `resourceRoots`/`enforcementRoots` return profile-only roots in remote mode; `subagent-herdr` `session_start` does not `readdirSync` local A `.pi/agents`; `before_agent_start` catalogue remains sourced from normalized prompt options.
- [ ] **Step 2: Run red:** `bun test agent/extensions/pi-remote/resource-read.test.ts`.
- [ ] **Step 3: Implement reads and scans.** Use the resolver in `read.ts` before `toCwd`/`prepareFile`; pass remote ops to builtin image read; use remote stat in `file-content/loader.ts`. In `project-layer.ts:resourceRoots` and `enforcements.ts:enforcementRoots`, return profile/global roots only whenever remote mode is requested or active. In `subagent-herdr/index.ts:session_start`, set `hasProjectAgentFiles` false in remote mode instead of reading `ctx.cwd/.pi/agents`. Do not edit core `tools/read.*` or `path-utils.*` in either runtime.
- [ ] **Step 4: Run green** plus `pi-better-edit` typecheck.

### Task 7 — Prove stock bundle parity and both real-tunnel launch paths; compile last

**Files:**
- Create `agent/extensions/pi-remote/e2e/resource-view.test.ts`.
- Modify `S/dist/bundle/chunks/chunk-MM3LKT73.js`, `S/dist/bundle/chunks/chunk-INGZIYBC.js`; keep `S/dist/bundle/chunks/remote-resource-bridge.js` as the re-export shim.
- No edit to `K/src/pi-bolt-compile.ts`; no edit to stock package metadata.

**Steps:**
- [ ] **Step 1: Write the failing real-tunnel test.** Seed distinct local-A markers (`A_CONTEXT`, `A_SKILL`, collision files), global local skill marker, remote-B markers (`B_CONTEXT`, `B_SKILL`, ancestor context/skill, collision/reference files), and B2 cwd. Test startup before `session_start`, prompt markers, direct and queued `/skill:`, `/` autocomplete/RPC commands, model reads, ancestor discovery, reload/switch, down-tunnel failure without A fallback, and local-mode restoration. Launch real `PI_TEST_BIN` children with an executable temp `ssh` shim prepended to `PATH` that invokes `/usr/bin/ssh -F "$PI_REMOTE_E2E_SSH_CONFIG" "$@"` and strips the legacy `-n <file>` pair; inherit `PI_REMOTE_E2E_SSH_CONFIG`, `PI_REMOTE_E2E_PROJECT`, and agent/project env.
- [ ] **Step 2: Run red against the unpatched stock launch path:** `PI_TEST_BIN=/home/joseph/.bun/bin/pi bash agent/extensions/pi-remote/e2e/run.sh` (expected to fail because the stock bundle still uses local-A skill reads/old session/loader/runner paths).
- [ ] **Step 3: Apply hardlink-safe stock bundle parity.** Ensure all `S/dist/core` edits from Tasks 1–6 and `S/dist/modes/interactive/interactive-mode.js` are present, then port their semantic sections into `chunk-MM3LKT73.js` (AgentSession `_prepareRun`/expansion/queue, resource-loader `reload`/`extendResources`/getters, package manager, skills parsers, ExtensionRunner `createContext`/default prompt options, InteractiveMode autocomplete refresh) and `chunk-INGZIYBC.js` (trust). Import the shim with `import ... from "./remote-resource-bridge.js"`. Reverify hardlink replacement and shim resolution.
- [ ] **Step 4: Preflight and compile after all extension edits/typechecks.** Verify `K`/runtime versions (`Pi-Bolt 1.7.3`, `Pi 1.11.0`, Bun `1.5.1`), run all extension typechecks, then build a fresh candidate with `pi compile --kit /home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64 --runtime ... --out <new-empty-dir>`; verify candidate `--version`. Install only after candidate e2e passes. Re-run e2e with both required launch paths:
  `PI_TEST_BIN=/home/joseph/.pi-bolt/pi-bolt-linux-x64-jit/pi bash agent/extensions/pi-remote/e2e/run.sh` and `PI_TEST_BIN=/home/joseph/.bun/bin/pi bash agent/extensions/pi-remote/e2e/run.sh`. Confirm `/home/joseph/.bun/bin/pi --version` still reports `1.4.0`. Make no extension edits after `pi compile`.
- [ ] **Step 5: Run the final project gate:** `cd /home/joseph/.pi && ./scripts/check.sh`.

## New Files

- `K/src/core/remote-resource-bridge.ts` — core bridge contract, provider registry, snapshot refresh, runtime hooks.
- `S/dist/core/remote-resource-bridge.js` and `.d.ts` — stock unbundled bridge.
- `S/dist/bundle/chunks/remote-resource-bridge.js` — stock bundle shim re-exporting `../../core/remote-resource-bridge.js`.
- `agent/extensions/lib/remote-resource-view.ts` — order-independent extension accessor for the global symbol.
- `agent/extensions/pi-remote/resource-view.ts` — RemoteOps discovery, merge, invalidation, and skill-content retention.
- `agent/extensions/pi-remote/core-bridge.test.ts`
- `agent/extensions/pi-remote/remote-resource-policy.test.ts`
- `agent/extensions/pi-remote/resource-view.test.ts`
- `agent/extensions/pi-remote/startup-order.test.ts`
- `agent/extensions/pi-remote/skill-input.test.ts`
- `agent/extensions/pi-remote/remote-autocomplete.test.ts`
- `agent/extensions/pi-remote/resource-read.test.ts`
- `agent/extensions/pi-remote/resource-view-lifecycle.test.ts`
- `agent/extensions/pi-remote/e2e/resource-view.test.ts`

## Verification

1. **Focused unit tests (all six corrections):**
   ```sh
   cd /home/joseph/.pi
   bun test \
     agent/extensions/pi-remote/core-bridge.test.ts \
     agent/extensions/pi-remote/remote-resource-policy.test.ts \
     agent/extensions/pi-remote/resource-view.test.ts \
     agent/extensions/pi-remote/startup-order.test.ts \
     agent/extensions/pi-remote/skill-input.test.ts \
     agent/extensions/pi-remote/remote-autocomplete.test.ts \
     agent/extensions/pi-remote/resource-read.test.ts \
     agent/extensions/pi-remote/resource-view-lifecycle.test.ts
   ```
   Assertions must cover: tool-driven `set_environment` during streaming updates autocomplete and subsequent `/skill:` with no `ctx.reload`; ancestor candidates/`.git`/`.agents/skills` discover through `buildOps` and arbitrary later reads fail; direct and queued `/skill` refresh invalidated snapshots before expansion; `extendResources` never updates local-A skills; stock 1.4 `agent-session.js`/`resource-loader.js`/`runner.js` behavior (using actual 1.4 APIs, not 1.11 method names); local mode unchanged.
2. **Typechecks:**
   ```sh
   cd /home/joseph/.pi/agent/extensions && subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
   cd /home/joseph/.pi/agent/extensions/pi-remote && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
   cd /home/joseph/.pi/agent/extensions/pi-better-edit && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
   ```
3. **Stock and Pi-Bolt real-tunnel e2e:**
   ```sh
   cd /home/joseph/.pi
   PI_TEST_BIN=/home/joseph/.pi-bolt/pi-bolt-linux-x64-jit/pi bash agent/extensions/pi-remote/e2e/run.sh
   PI_TEST_BIN=/home/joseph/.bun/bin/pi bash agent/extensions/pi-remote/e2e/run.sh
   ```
   Both pass; `/home/joseph/.bun/bin/pi --version` still reports `1.4.0`; Pi-Bolt reports `1.7.3` / Pi `1.11.0`.
4. **Final gate:** `cd /home/joseph/.pi && ./scripts/check.sh`.

## Self-review against the approved design

- **Intent/goals covered:** virtual remote view (Tasks 1–3), global-local plus B union (Task 3), context/skill discovery (Tasks 2–4), `/skill:` expansion (Task 5), model reads (Task 6), `/` autocomplete (Task 5), fail-closed tunnel failures (Tasks 2–5).
- **Non-goals preserved:** no full VFS, no remote process launch, no mount/sync, no skill script execution or `tools:` privilege escalation, no writes added; local-mode branches remain unchanged.
- **Constraints covered:** one-time A settings bootstrap only; global installation exceptions narrowed; custom Pi 1.11 core plus stock 1.4 bridge; configured remote cwd is explicit read permission; no local fallback; refresh/invalidation on host/cwd/reload.
- **Architecture mapping:** classified virtual path/operation layer (Tasks 2, 6), filtered prompt inputs (Task 4), pre-expansion skill refresh/expansion (Task 5), model reads (Task 6), refresh/invalidation (Task 5), autocomplete seam (Task 5), stock parity/build/e2e (Task 7).
- **Security covered:** tunnel-only remote reads, exact discovery allowance with `finally` cleanup, canonical realpath escape checks, no shared remote cache, untrusted remote skill content remains prompt content.
- **Remaining gaps are explicit, not hidden:** clean 1.4 rebuild is unavailable; stock bundle edits are fragile; non-JIT 1.7.2 is explicitly out of scope and auto-update behavior is intentionally unchanged, per the advisor-recommended rulings.

## Risks

- **Hardlink/bundle fragility:** stock 1.4 bundle chunks are minified generated artifacts; staged replace and e2e proof are mandatory. Rollback is restoring the backed-up `S/dist` atomically.
- **Build/update drift:** `pi-bolt update --self` can overwrite the custom-core executable; auto-update is intentionally unchanged (a future /update or compile script can overwrite the patches). Do not edit `kit.json` or claim a clean stock rebuild.
- **Lifecycle race risk:** startup resource reload runs before `session_start`; `ensureReady`, provider seeding, `preserveReady`, and `extendResources` guards must remain together. Any path that calls full `AgentSession.reload` from a tool will hit the streaming guard.
- **Security boundary:** discovery-only ancestor allowance must never become a persistent committed root; committed roots are only live cwd plus discovered skill baseDirs, with exact context files. Symlink, sibling-prefix, `..`, stale-key, and down-tunnel tests must stay green.
- **Performance:** remote discovery and canonicalization require multiple tunnel round trips; retain only process-local keyed snapshots and coalesced refresh, with no shared persistent cache.
