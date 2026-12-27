# Task 3 report — k25 (remote-resource-view)

Branch: `remote-resource-view`, on top of `9caf593` ("fix(remote-resource-view): close Task 2 review warnings (k25)").

Work was test-first: `agent/extensions/pi-remote/resource-view.test.ts` was written against the missing module first (red: `Cannot find module './resource-view.js'`), then `agent/extensions/pi-remote/resource-view.ts` was implemented until green.

## What changed

### `agent/extensions/pi-remote/resource-view.ts` (new)

- `createRemoteResourceProvider(config: RemoteConfig, deps?)` — the second parameter is an optional test seam (`ensureReady` override); production defaults to `ensureReady` from `../lib/remote-tunnel.js`. `resetRemoteResourceViewForTesting()` clears every created provider's committed state.
- `prepare` resolves the host from `input.target`, a non-local `PI_REMOTE_ENV`, or `config.default`; gets ops via `ensureReady`, the live cwd via `input.target.cwd` or `ops.cwd()`, then discovers inside `withPendingRemoteTarget` + `withRemoteDiscoveryAllowance`, registering every exact path with `allowExact` before the stat/read that touches it. No local `fs` is used for B paths; global-local resources come only from `input.loadLocal`.
- B `.pi/settings.json` is read only for skill overrides (explicit file/dir entries rank 0; `!`/`+`/`-`/glob patterns filter auto-discovery with core `isEnabledByOverrides` semantics). `packages` and every other key are ignored — B packages are never installed.
- Skill collection ports core `collectSkillEntries`: SKILL.md early return, `.pi` root loose Markdown in, `.agents` root loose Markdown out, subdirectory loose Markdown in for `.agents`, dot-directory and `node_modules` skipping, and `.gitignore`/`.ignore`/`.fdignore` rules via `input.ignoreRulesFromContent` with a local pattern matcher. Ancestor `.agents/skills` walks up to the remote git root (ported `findGitPaths` using remote stat/read) or `/`, excluding the remote global `~/.agents/skills` (home via a RemoteOps `printf '%s' "$HOME"` exec).
- Context files port `loadProjectContextFiles`/`findShadowedContextFile`: candidate precedence `AGENTS.override.md` > `AGENTS.md` > `AGENTS.MD` > `CLAUDE.md` > `CLAUDE.MD`, one file per directory, root-first order, worktree shadow suppression via remote `realpath` canonicalization.
- Merge is first-name-wins by rank: B settings 0, B auto 1, global user settings 2, global user auto 3, global packages 4 (global rank inferred from `sourceInfo`: `origin: "package"` → 4, `scope: "user"` + `source: "local"` → 2, otherwise 3). Losers produce `collision` diagnostics with `winnerPath`/`loserPath`/`name`. Raw B `SKILL.md` bytes are retained in `skillContents`.
- Fail-closed: only `not_found` is optional absence (missing skill roots, context candidates, settings file). Malformed settings JSON, permission errors, tunnel/ensureReady failures, exec/realpath failures, and throwing `parseSkillContent` all abort, call `invalidate`, and store/return an empty error snapshot — never the previous one. Every discovered skill and context path is canonicalized with `realpath --` and must land in the live cwd, a discovered skill baseDir, or be an exact context file.
- Commit state: `remoteAllowedRoots` = live cwd + discovered skill baseDirs; `remoteAllowedFiles` = exact discovered context files; `projectResourcesPresent` from B skills/context. `prepare` does not commit; `commit` stores. `skillContent` reads only the committed snapshot's retained map. `allowLocalResource` accepts only `agentDir`, the exact local `~/.agents`, and registered global roots (`registerGlobalResourceRoot` delegates to `remote-config`).

### `agent/extensions/pi-remote/resource-view.test.ts` (new, 23 tests)

Fake `RemoteOps` over an in-memory POSIX tree (including symlink-following stat/realpath and coded `not_found`/`permission` errors), with stub `parseSkillContent`/`ignoreRulesFromContent` callbacks. Covers A/B/global markers and rank order, collision diagnostics, commit/skillContent, invalidation replacing a committed snapshot, settings patterns and malformed settings, context precedence/root-first/worktree shadowing, loose-Markdown and ignore rules, git-root stopping, remote-home exclusion, symlink and sibling-prefix canonical escapes, tunnel/permission/parse aborts, clean empty success, and local allowance.

## Checks

- `PI_CODING_AGENT_DIR="$PWD/agent" bun test agent/extensions/pi-remote/resource-view.test.ts` → **23 pass, 0 fail** (108 expect() calls).
- Ad-hoc `tsc --noEmit --strict … resource-view.ts resource-view.test.ts` → clean for `resource-view.ts`; the test file had only the `bun:test` type-declaration gap from the ad-hoc invocation (the repo tsconfigs do not typecheck test files).
- `cd agent/extensions && ./subagent-herdr/node_modules/.bin/tsc -p tsconfig.json` → exit 0.
- `cd agent/extensions/pi-remote && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json` → exit 0.
- Neighboring suites (`resource-view`, `remote-resource-policy`, `lib/remote-config`, `lib/remote-tunnel`, `ls`, `core-bridge`) → **300 pass, 0 fail** (1625 expect() calls).

## Assumptions

- Global rank is inferred from `sourceInfo` because `loadLocal` returns a flat skill list (the Task 4 loader has not landed yet); `origin: "package"` → 4, user + `source: "local"` → 2, otherwise 3.
- Settings explicit entries resolve relative to B's `.pi` directory (mirroring core's `projectBaseDir`); entries containing `*`/`?` or starting `!`/`+`/`-` are patterns, not paths. Missing explicit entries produce a warning diagnostic, not an abort.
- Ancestor `.agents/skills` stopping now uses the existence-only `findGitRepoRoot` port (`findGitRepoRootRemote`: any `.git` file/dir stops the walk, no HEAD check), superseding the earlier validity-checked assumption; `findGitPathsRemote` remains HEAD-valid for worktree shadow detection only. (Fixed in the review pass on top of `6a9125a`.)
- A settings entry that is a plain `.md` file loads as a skill; a settings directory is collected with `"pi"` semantics. Skill `baseDir` is left to `parseSkillContent`'s dirname default, matching core `loadSkillFromFile`.
- `prepare` returns the stored error snapshot (same object as `provider.current()`) on failure after invalidating; on success it returns without committing, leaving `commit` to the caller.
- `isRemoteRequested()` follows the non-local `PI_REMOTE_ENV` rule from `lib/remote-resource-view.ts`; a `PI_REMOTE_ENV` of `local` falls back to `config.default` for host resolution.

## Noticed

- A symlink whose canonical target stays inside the live cwd is legitimately allowed (the live cwd is an allowed root); the sibling-prefix rejection only bites for skill roots outside the live cwd (ancestor `.agents/skills`). The test pins the ancestor case.
- `agent/extensions/AGENTS.md`'s `## lib/` table still lacks the `remote-resource-view.ts` row added in Task 1 (pre-existing `module-graph.test.ts` failure, reported by Task 2); Task 3 adds no `lib/` module, so this remains for the owning task.

## Review fix on top of `6a9125a` (k25 Task 3 warnings)

- **Settings overrides:** ported core `isEnabledByOverrides` exactly — `matchesAnyPattern` for `!` (minimatch against relative path, basename, absolute path, and for `SKILL.md` the parent's relative path/name/absolute path) and `matchesAnyExactPattern` for `+`/`-` (exact equality only, no basename/glob); bare glob/plain entries are inert via `getOverridePatterns`. Per-root `baseDir`: `.pi` for `.pi/skills`, the `.agents` directory for ancestor `.agents/skills`. Tests cover basename/relative/parent/absolute `!` forms, per-root behavior, `+`/`-` exactness, and bare-glob inertness.
- **Git roots:** split `findGitRepoRootRemote` (existence-only, for ancestor stopping) from the HEAD-valid `findGitPathsRemote` (shadow detection). Only `not_found` or malformed `gitdir:`/`commondir` return `null`; permission/other errors abort. Absolute `commondir` handled via `resolvePosix`. Tests: HEAD-less `.git` dir and file, permission on `.git` and on `commondir`, malformed `gitdir:`/`commondir`, absolute `commondir`.
- **Explicit settings:** a `.md` file entry now registers its dirname in `discoveredSkillRoots` so absolute explicit files outside the live cwd pass canonicalization; tests cover explicit directory, explicit `.md` file, and an absolute `.md` file outside the cwd.
- **Warned tests added:** real subdirectory loose Markdown without `SKILL.md` for both roots (`.pi` excluded per core, `.agents` included); shuffled `loadLocal` input pinning global-rank sort; same name at global ranks 2/3/4; `AGENTS.md` > `AGENTS.MD` and `CLAUDE.md` > `CLAUDE.MD`; ancestor context symlink escape aborts and an in-cwd context symlink is allowed.
- **Cheap suggestions:** `allowExact(dir)` before `readdir` in `collectSkillEntries`; `projectResourcesPresent` is true when B paths were discovered even if every parse yields `null`; live cwd resolved/normalized exactly once; a failed `prepare` builds its error snapshot only from the fully resolved target (no stale `lastTarget`); `globalRank` now ports core `resourcePrecedenceRank` (`builtin` 5, `package` 4, scope base 0 for `project` else 2, `local` 0 else 1), so non-user/project scopes are not collapsed to global-auto.

### Checks (review pass)

- `PI_CODING_AGENT_DIR="$PWD/agent" bun test agent/extensions/pi-remote/resource-view.test.ts` → **40 pass, 0 fail** (170 expect() calls).
- Neighboring suites (`resource-view`, `remote-resource-policy`, `lib/remote-config`, `lib/remote-tunnel`, `ls`, `core-bridge`) → **317 pass, 0 fail** (1687 expect() calls); full `agent/extensions/pi-remote/` + `remote-config`/`remote-tunnel` → **414 pass, 73 skip, 0 fail**.
- `cd agent/extensions/pi-remote && ../subagent-herdr/node_modules/.bin/tsc -p tsconfig.json` → **exit 0**.
