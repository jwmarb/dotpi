# Extension-Side Remote Snapshot Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deepen only the extension-side remote snapshot lifecycle behind the existing `globalThis` / effects seam, preserving K/S behavior and all commit/invalidate timing.

**Architecture:** Add `agent/extensions/lib/remote-resource-lifecycle.ts` as a pure, effects-injected lifecycle module. Keep `agent/extensions/lib/remote-resource-view.ts` as the K/S-compatible `globalThis` bridge, delegating to a provider-bound lifecycle when present and falling back to raw providers otherwise. Make `agent/extensions/pi-remote/resource-view.ts` create one lifecycle and expose it through a provider adapter; leave `agent/extensions/pi-remote/index.ts` and `switchGeneration` untouched.

**Tech Stack:** TypeScript interpreted by pi / Bun; `bun:test`; existing `Symbol.for("pi.remoteResourceView.v1")` global store; no new runtime dependencies.

**Spec:** The user-approved 2026-12-29 grilling decisions are the design authority; no separate spec file exists.

## Global Constraints

- Preserve K/S package copies: do not edit `/home/joseph/.pi-bolt`, `/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent`, or any `.pibolt-plugins` copy.
- Behavior unchanged: prepare/commit/invalidate order, error snapshots, target resolution, and `switchGeneration` bumps in `agent/extensions/pi-remote/index.ts` stay as they are.
- No new epoch guard: the lifecycle must not capture, compare, or bump `switchGeneration`.
- No new ports: no herdr, disk, or clock ports; lifecycle behavior comes only through `RemoteSnapshotLifecycleEffects`.
- Work in place on `master` at `c1f014f`; no worktree.
- No root `package.json` / `tsconfig`; use explicit test paths; do not edit files outside `/home/joseph/.pi`.
- Effects-object injection is the house shape: lifecycle state lives in `createRemoteSnapshotLifecycle(effects)`, not in module-global mutable state.
- Long commands use `on_halt`; `bash scripts/check.sh` runs unpiped.

## Review Focus

1. **Pre-resolution prepare failure reuses stale `lastTarget`.** If `discover` throws before `onTargetResolved`, `current()` must become an empty error snapshot with `cwd: ""` and `lastTarget` must not change. Pinned by Task 1, `prepareRaw pre-resolution error does not reuse lastTarget`.
2. **K/S raw-provider registration leaves a stale lifecycle bound.** If K or S calls `registerRemoteResourceProvider` or `clearRemoteResourceProvider`, the lib must unbind any prior lifecycle. Pinned by Task 2, `lib lifecycle binding is unbound by a K or S raw provider registration`.
3. **Successful prepare incorrectly commits.** `prepareRaw` success must return a snapshot without setting `current()`; only `commit()` may publish it. Pinned by Task 1, `prepareRaw success does not commit but records resolved target`, and Task 3, `paired factory provider and lifecycle share one state instance`.
4. **Invalid or stale refresh result is returned/committed.** `refresh` must fail closed with `"invalid remote resource snapshot"` or `"stale remote resource snapshot"` and invalidate, never returning the bad snapshot as current. Pinned by Task 1, `refresh rejects invalid and stale prepareRaw results`.
5. **Live-cwd gating is lost.** `currentCwd()` must follow `liveTarget` only for local/unset/current-host envs and return `undefined` for another host. Pinned by Task 1, `currentCwd gates by remoteEnvHost`, and the existing `resource-view-lifecycle.test.ts` publish-invalidation tests.

---

## Files

### Create

- `agent/extensions/lib/remote-resource-lifecycle.ts` — effects-injected snapshot lifecycle, identity/validity helpers, and raw-provider fallback.
- `agent/extensions/lib/remote-resource-lifecycle.test.ts` — fake-effects unit tests for prepare/commit/invalidate/validity/reset.

### Modify

- `agent/extensions/lib/remote-resource-view.ts` — thin K/S-compatible `globalThis` bridge; re-export lifecycle types/helpers; add provider-bound lifecycle delegation.
- `agent/extensions/pi-remote/resource-view.ts` — lifecycle-backed provider adapter and paired factory.
- `agent/extensions/pi-remote/core-bridge.test.ts` — add lib-only lifecycle-binding tests; keep K/S assertions unchanged.
- `agent/extensions/pi-remote/resource-view.test.ts` — add one paired-factory state-sharing test.
- `agent/extensions/lib/AGENTS.md` — add the new lifecycle module to the lib inventory.

### No changes

- `agent/extensions/pi-remote/index.ts` — verify only; switch timing and `switchGeneration` are already correct.
- `agent/extensions/pi-remote/resource-view-lifecycle.test.ts`, `remote-resource-policy.test.ts`, `resource-read.test.ts`, `remote-autocomplete.test.ts`, `switch-refresh-generation.test.ts`, `startup-order.test.ts`, `skill-input.test.ts`, `e2e/resource-view.test.ts` — regression only.
- All K/S, stock-package, Pi-Bolt, and `.pibolt-plugins` copies — preservation only.

## Task 1: Effects-injected lifecycle module

**Interfaces:**

- Consumes: none from repo code; defines the shared snapshot domain types.
- Produces: `RemoteSnapshotTarget`, `RemoteSnapshotLifecycleEffects`, `RemoteSnapshotLifecycle`, `RemoteResourceRefreshEnv`, all moved snapshot types, and `createRemoteSnapshotLifecycle`, `refreshProviderSnapshot`, `makeRemoteResourceSnapshotKey`, `createRemoteResourceErrorSnapshot`, `parseRemoteResourceSnapshotTarget`, `isRemoteResourceSnapshotFor`, `isValidRemoteResourceSnapshot`, `isStaleRemoteResourceSnapshot`.

- [ ] **Write the failing lifecycle tests.** Create `agent/extensions/lib/remote-resource-lifecycle.test.ts` with this fake-effects harness:

  ```ts
  import { describe, expect, test } from "bun:test";
  import {
    createRemoteResourceErrorSnapshot,
    createRemoteSnapshotLifecycle,
    makeRemoteResourceSnapshotKey,
    refreshProviderSnapshot,
    type RemoteResourcePrepareInput,
    type RemoteResourceSnapshot,
    type RemoteSnapshotLifecycleEffects,
  } from "./remote-resource-lifecycle.js";

  const callbacks = {
    loadLocal: async () => ({ skills: [], diagnostics: [], contextFiles: [] }),
    parseSkillContent: () => ({ skill: null, diagnostics: [] }),
    ignoreRulesFromContent: () => [],
  };

  function snapshotFor(host: string, cwd: string, overrides: Partial<RemoteResourceSnapshot> = {}): RemoteResourceSnapshot {
    return {
      key: makeRemoteResourceSnapshotKey("remote", host, cwd),
      cwd,
      skills: [],
      contextFiles: [],
      skillContents: new Map<string, string>(),
      diagnostics: [],
      projectResourcesPresent: false,
      remoteAllowedRoots: [],
      remoteAllowedFiles: [],
      ...overrides,
    };
  }

  function fakeEffects(overrides: Partial<RemoteSnapshotLifecycleEffects> = {}): RemoteSnapshotLifecycleEffects {
    return {
      isRemoteMode: () => true,
      remoteEnvHost: () => "devhost",
      discover: async (input, onTargetResolved) => {
        const target = input.target ?? { host: "devhost", cwd: "/srv/a" };
        onTargetResolved(target);
        return snapshotFor(target.host, target.cwd);
      },
      ...overrides,
    };
  }
  ```

- [ ] **Add the failing tests for prepare/commit/invalidate/validity.** Include these assertions:

  ```ts
  test("prepareRaw success does not commit but records resolved target", async () => {
    const lifecycle = createRemoteSnapshotLifecycle(fakeEffects());
    const snapshot = await lifecycle.prepareRaw({
      reason: "startup",
      ...callbacks,
      target: { host: "devhost", cwd: "/srv/a" },
    });
    expect(snapshot.key).toBe("remote\u0000devhost\u0000/srv/a");
    expect(lifecycle.current()).toBeUndefined();
    expect(lifecycle.getLastTarget()).toEqual({ host: "devhost", cwd: "/srv/a" });
    expect(lifecycle.getLiveTarget()).toEqual({ host: "devhost", cwd: "/srv/a" });
  });

  test("prepareRaw pre-resolution error does not reuse lastTarget", async () => {
    const lifecycle = createRemoteSnapshotLifecycle(
      fakeEffects({ discover: async () => { throw new Error("host lookup boom"); } }),
    );
    lifecycle.setLastTarget({ host: "prodhost", cwd: "/srv/p" });
    const snapshot = await lifecycle.prepareRaw({ reason: "startup", ...callbacks });
    expect(snapshot.error).toBe("host lookup boom");
    expect(snapshot.cwd).toBe("");
    expect(snapshot.skills).toEqual([]);
    expect(lifecycle.current()).toBe(snapshot);
    expect(lifecycle.getLastTarget()).toEqual({ host: "prodhost", cwd: "/srv/p" });
  });

  test("prepareRaw post-resolution error stores the resolved target", async () => {
    const lifecycle = createRemoteSnapshotLifecycle(
      fakeEffects({
        discover: async (_input, onTargetResolved) => {
          onTargetResolved({ host: "devhost", cwd: "/srv/a" });
          throw new Error("discovery boom");
        },
      }),
    );
    const snapshot = await lifecycle.prepareRaw({ reason: "startup", ...callbacks });
    expect(snapshot.error).toBe("discovery boom");
    expect(snapshot.cwd).toBe("/srv/a");
    expect(lifecycle.getLastTarget()).toEqual({ host: "devhost", cwd: "/srv/a" });
    expect(lifecycle.getLiveTarget()).toEqual({ host: "devhost", cwd: "/srv/a" });
  });

  test("refresh rejects invalid and stale prepareRaw results", async () => {
    const invalid = createRemoteSnapshotLifecycle(
      fakeEffects({ discover: async (_input, onTargetResolved) => { onTargetResolved({ host: "devhost", cwd: "/srv/a" }); return {} as RemoteResourceSnapshot; } }),
    );
    const invalidRefreshed = await invalid.refresh({ reason: "reload", ...callbacks, target: { host: "devhost", cwd: "/srv/a" } });
    expect(invalidRefreshed?.error).toBe("invalid remote resource snapshot");
    expect(invalid.current()?.skills).toEqual([]);

    const stale = createRemoteSnapshotLifecycle(
      fakeEffects({ discover: async (_input, onTargetResolved) => { onTargetResolved({ host: "devhost", cwd: "/srv/a" }); return snapshotFor("otherhost", "/srv/a"); } }),
    );
    const staleRefreshed = await stale.refresh({ reason: "reload", ...callbacks, target: { host: "devhost", cwd: "/srv/a" } });
    expect(staleRefreshed?.error).toBe("stale remote resource snapshot");
    expect(stale.current()?.error).toBe("stale remote resource snapshot");
  });

  test("commit updates lastTarget only; invalidate prefers lastTarget then current", () => {
    const lifecycle = createRemoteSnapshotLifecycle(fakeEffects());
    lifecycle.commit(snapshotFor("devhost", "/srv/a"));
    expect(lifecycle.getLastTarget()).toEqual({ host: "devhost", cwd: "/srv/a" });
    expect(lifecycle.getLiveTarget()).toBeUndefined();

    lifecycle.setLastTarget({ host: "prodhost", cwd: "/srv/p" });
    lifecycle.invalidate("switch");
    expect(lifecycle.current()?.key).toBe("remote\u0000prodhost\u0000/srv/p");

    lifecycle.setLastTarget(undefined);
    lifecycle.invalidate("again");
    expect(lifecycle.current()?.key).toBe("remote\u0000prodhost\u0000/srv/p");
  });

  test("currentCwd gates by remoteEnvHost and skillContent is error-gated", () => {
    const lifecycle = createRemoteSnapshotLifecycle(fakeEffects());
    lifecycle.setLiveTarget({ host: "devhost", cwd: "/srv/a" });
    lifecycle.commit(snapshotFor("devhost", "/srv/a", { skillContents: new Map([["/srv/a/SKILL.md", "# Skill"]]) }));
    expect(lifecycle.currentCwd()).toBe("/srv/a");
    expect(lifecycle.skillContent("./srv/a/SKILL.md")).toBe("# Skill");
    lifecycle.invalidate("boom");
    expect(lifecycle.skillContent("/srv/a/SKILL.md")).toBeUndefined();
  });
  ```

  Add these tests: `refresh returns undefined in local mode without a target`; `refreshProviderSnapshot fail-closes when provider.prepare throws`; `refreshProviderSnapshot fail-closes when provider.prepare returns an invalid shape`; `isValid checks error, host, and currentCwd`; `reset clears current, lastTarget, and liveTarget`.

- [ ] **Run the red check.** Run via `on_halt`:

  ```sh
  bun test agent/extensions/lib/remote-resource-lifecycle.test.ts
  ```

  Expected: FAIL because `agent/extensions/lib/remote-resource-lifecycle.ts` / `createRemoteSnapshotLifecycle` does not exist yet.

- [ ] **Implement `agent/extensions/lib/remote-resource-lifecycle.ts`.** Define every new type/function with exactly these signatures:

  ```ts
  export type RemoteRefreshReason = "startup" | "reload" | "switch" | "turn" | "skill-input" | "extend";

  export interface RemoteResourceDiagnostic {
    type: "warning" | "error" | "collision";
    message: string;
    path?: string;
    collision?: Record<string, unknown>;
  }

  export interface RemoteResourceSkill {
    name: string;
    description: string;
    filePath: string;
    baseDir: string;
    sourceInfo: Record<string, unknown>;
    disableModelInvocation: boolean;
  }

  export interface RemoteResourceSnapshot {
    key: string;
    cwd: string;
    skills: RemoteResourceSkill[];
    contextFiles: Array<{ path: string; content: string }>;
    skillContents: Map<string, string>;
    diagnostics: RemoteResourceDiagnostic[];
    projectResourcesPresent: boolean;
    remoteAllowedRoots: readonly string[];
    remoteAllowedFiles: readonly string[];
    error?: string;
  }

  export interface RemotePrepareCallbacks {
    loadLocal: () => Promise<{
      skills: RemoteResourceSkill[];
      diagnostics: RemoteResourceDiagnostic[];
      contextFiles: Array<{ path: string; content: string }>;
    }>;
    parseSkillContent: (
      filePath: string,
      content: string,
      source: {
        source: string;
        scope?: "user" | "project" | "temporary";
        origin?: "package" | "top-level";
        baseDir?: string;
      },
    ) => { skill: RemoteResourceSkill | null; diagnostics: RemoteResourceDiagnostic[] };
    ignoreRulesFromContent: (content: string, prefix: string) => string[];
  }

  export interface RemoteSnapshotTarget {
    host: string;
    cwd: string;
  }

  export interface RemoteResourcePrepareInput extends RemotePrepareCallbacks {
    reason: RemoteRefreshReason;
    target?: RemoteSnapshotTarget;
  }

  export interface RemoteResourceProvider {
    prepare(input: RemoteResourcePrepareInput): Promise<RemoteResourceSnapshot>;
    current(): RemoteResourceSnapshot | undefined;
    commit(snapshot: RemoteResourceSnapshot): void;
    invalidate(reason: string): void;
    skillContent(filePath: string): string | undefined;
    isRemoteRequested(): boolean;
    currentCwd(): string | undefined;
    observeLiveCwd?(host: string, cwd: string): void;
    getLastTarget?(): RemoteSnapshotTarget | undefined;
    setLastTarget?(target: RemoteSnapshotTarget | undefined): void;
    getLiveTarget?(): RemoteSnapshotTarget | undefined;
    setLiveTarget?(target: RemoteSnapshotTarget | undefined): void;
    allowLocalResource(path: string, metadata?: unknown): boolean;
    registerGlobalResourceRoot(root: string): void;
  }

  export interface RemoteResourceRuntimeHooks {
    prepareCallbacks(): RemotePrepareCallbacks;
    captureLocalSnapshot(): RemoteResourceSnapshot;
    reloadLocalResources(): Promise<void>;
    rebuildSystemPrompt(): void;
    applyRemoteSnapshot?(snapshot: RemoteResourceSnapshot): void;
  }

  export interface RemoteSnapshotLifecycleEffects {
    isRemoteMode(): boolean;
    remoteEnvHost(): string | undefined;
    discover(
      input: RemoteResourcePrepareInput,
      onTargetResolved: (target: RemoteSnapshotTarget) => void,
    ): Promise<RemoteResourceSnapshot>;
  }

  export interface RemoteResourceRefreshEnv {
    isRemoteMode(): boolean;
    remoteEnvHost(): string | undefined;
  }

  export interface RemoteSnapshotLifecycle {
    refresh(input: RemoteResourcePrepareInput): Promise<RemoteResourceSnapshot | undefined>;
    prepareRaw(input: RemoteResourcePrepareInput): Promise<RemoteResourceSnapshot>;
    current(): RemoteResourceSnapshot | undefined;
    commit(snapshot: RemoteResourceSnapshot): void;
    invalidate(reason: string): void;
    isValid(): boolean;
    currentCwd(): string | undefined;
    observeLiveCwd(host: string, cwd: string): void;
    getLastTarget(): RemoteSnapshotTarget | undefined;
    setLastTarget(target: RemoteSnapshotTarget | undefined): void;
    getLiveTarget(): RemoteSnapshotTarget | undefined;
    setLiveTarget(target: RemoteSnapshotTarget | undefined): void;
    skillContent(filePath: string): string | undefined;
    reset(): void;
  }

  export function makeRemoteResourceSnapshotKey(
    mode: string,
    host: string | undefined,
    cwd: string,
  ): string;

  export function createRemoteResourceErrorSnapshot(
    cwd: string,
    error: string,
    host?: string,
  ): RemoteResourceSnapshot;

  export function parseRemoteResourceSnapshotTarget(
    snapshot: RemoteResourceSnapshot | undefined,
  ): RemoteSnapshotTarget | undefined;

  export function isRemoteResourceSnapshotFor(
    snapshot: RemoteResourceSnapshot,
    host: string,
    cwd: string,
  ): boolean;

  export function isValidRemoteResourceSnapshot(value: unknown): value is RemoteResourceSnapshot;

  export function isStaleRemoteResourceSnapshot(
    snapshot: RemoteResourceSnapshot,
    expectedHost: string,
    expectedCwd: string | undefined,
  ): boolean;

  export function createRemoteSnapshotLifecycle(
    effects: RemoteSnapshotLifecycleEffects,
  ): RemoteSnapshotLifecycle;

  export function refreshProviderSnapshot(
    provider: RemoteResourceProvider,
    input: RemoteResourcePrepareInput,
    env: RemoteResourceRefreshEnv,
  ): Promise<RemoteResourceSnapshot | undefined>;
  ```

  Behavior: `createRemoteResourceErrorSnapshot` defaults an omitted host to `process.env.PI_REMOTE_ENV || undefined`. `parseRemoteResourceSnapshotTarget` returns a target only when `key` splits into exactly three `\u0000`-separated parts, part 0 is `"remote"`, and part 2 equals `snapshot.cwd`. `prepareRaw` calls `effects.discover(input, onTargetResolved)`; `onTargetResolved` sets `lastTarget`, `liveTarget`, and the remembered resolved target; errors store an error snapshot using the resolved target when present and `cwd: ""` when absent, without validating shape or committing on success. `refresh` returns `undefined` when `!effects.isRemoteMode() && !input.target`; otherwise it resolves `expectedCwd` from `input.target?.cwd ?? currentCwd()`, calls `prepareRaw`, fail-closes invalid shapes with `"invalid remote resource snapshot"`, fail-closes non-error stale snapshots with `"stale remote resource snapshot"`, and never captures or checks `switchGeneration`. `commit` sets `current` and `lastTarget` only. `invalidate` uses `lastTarget ?? parseRemoteResourceSnapshotTarget(current)`. `currentCwd` returns `liveTarget.cwd` only when `effects.remoteEnvHost()` is unset, `"local"`, or equal to `liveTarget.host`. `skillContent` normalizes with `path.posix.normalize` and is error-gated. `refreshProviderSnapshot` mirrors `refresh` but uses `provider.prepare` / `provider.currentCwd` and swallows provider invalidation errors.

- [ ] **Run the green check.** Run via `on_halt`:

  ```sh
  bun test agent/extensions/lib/remote-resource-lifecycle.test.ts
  ```

  Expected: PASS.

- [ ] **Commit.**

  ```sh
  git add agent/extensions/lib/remote-resource-lifecycle.ts agent/extensions/lib/remote-resource-lifecycle.test.ts
  git commit -m "feat: add effects-injected remote snapshot lifecycle"
  ```

## Task 2: Provider-bound bridge delegation

**Interfaces:**

- Consumes: Task 1 lifecycle types/functions; existing `REMOTE_RESOURCE_VIEW_SYMBOL`, `RemoteResourceProvider`, `RemoteResourceRuntimeHooks`, switch-generation functions, and `prepareRemoteResourceSnapshot` / `refreshRemoteResourceSnapshot` behavior.
- Produces: `registerRemoteResourceLifecycle`, `getRemoteResourceLifecycle`, and the provider-identity binding contract below.

- [ ] **Write the failing binding tests.** Add to `agent/extensions/pi-remote/core-bridge.test.ts`:

  ```ts
  test("lib lifecycle binding is unbound by a K or S raw provider registration", async () => {
    clearAllRegistries();
    const lifecycleCalls: string[] = [];
    const lifecycle = {
      current: () => undefined,
      commit: (snapshot: unknown) => { lifecycleCalls.push(`commit:${(snapshot as { cwd: string }).cwd}`); },
      invalidate: (reason: string) => { lifecycleCalls.push(`invalidate:${reason}`); },
      isValid: () => false,
      currentCwd: () => undefined,
      observeLiveCwd: () => {},
      getLastTarget: () => undefined,
      setLastTarget: () => {},
      getLiveTarget: () => undefined,
      setLiveTarget: () => {},
      skillContent: () => undefined,
      reset: () => {},
      refresh: async () => undefined,
      prepareRaw: async () => { throw new Error("unused"); },
    } as unknown as AnyModule;
    const boundProvider = makeFakeProvider();
    libBridge.registerRemoteResourceLifecycle(boundProvider, lifecycle);
    expect(libBridge.getRemoteResourceLifecycle()).toBe(lifecycle);

    const rawProvider = makeFakeProvider();
    kBridge.registerRemoteResourceProvider(rawProvider);
    expect(libBridge.getRemoteResourceProvider()).toBe(rawProvider);
    expect(libBridge.getRemoteResourceLifecycle()).toBeUndefined();
    libBridge.invalidateRemoteResourceSnapshot("raw only");
    expect(rawProvider.calls.invalidate).toEqual(["raw only"]);
    expect(lifecycleCalls).toEqual([]);

    sBridge.clearRemoteResourceProvider();
    expect(libBridge.getRemoteResourceLifecycle()).toBeUndefined();
  });
  ```

- [ ] **Run the red check.** Run via `on_halt`:

  ```sh
  bun test agent/extensions/pi-remote/core-bridge.test.ts
  ```

  Expected: FAIL in the new binding test because `registerRemoteResourceLifecycle` / `getRemoteResourceLifecycle` are missing or a stale lifecycle remains bound.

- [ ] **Refactor `agent/extensions/lib/remote-resource-view.ts`.** Re-export the moved types/helpers from `./remote-resource-lifecycle.js`; keep `REMOTE_RESOURCE_VIEW_SYMBOL`, `isRemoteResourceMode`, provider/runtime-hook accessors, and `getRemoteResourceSwitchGeneration` / `bumpRemoteResourceSwitchGeneration` unchanged. Add exactly this binding contract:

  ```ts
  interface RemoteResourceStore {
    provider?: RemoteResourceProvider;
    runtimeHooks?: RemoteResourceRuntimeHooks;
    switchGeneration?: number;
    lifecycleEntry?: {
      provider: RemoteResourceProvider;
      lifecycle: RemoteSnapshotLifecycle;
    };
  }

  export function registerRemoteResourceLifecycle(
    provider: RemoteResourceProvider,
    lifecycle: RemoteSnapshotLifecycle,
  ): void;

  export function getRemoteResourceLifecycle(): RemoteSnapshotLifecycle | undefined;
  ```

  Behavior: `registerRemoteResourceLifecycle` sets both `store.provider` and `store.lifecycleEntry`. `getRemoteResourceLifecycle` returns `store.lifecycleEntry.lifecycle` only when `store.provider !== undefined && store.lifecycleEntry?.provider === store.provider`. `registerRemoteResourceProvider(provider)` deletes `store.lifecycleEntry` when `store.lifecycleEntry?.provider !== provider`. `clearRemoteResourceProvider()` deletes both `store.provider` and `store.lifecycleEntry`. Delegate `getRemoteResourceSnapshot` to `lifecycle.current()`, `currentRemoteResourceSnapshotIsValid` to `lifecycle.isValid()`, `commitRemoteResourceSnapshot` to `lifecycle.commit`, `invalidateRemoteResourceSnapshot` to `lifecycle.invalidate`, and `refreshRemoteResourceSnapshot` to `lifecycle.refresh` when bound; otherwise use the existing provider fallback / `refreshProviderSnapshot`. Preserve `prepareRemoteResourceSnapshot` guards and `"remote resource view not bootstrapped"` errors.

- [ ] **Run the green check.** Run via `on_halt`:

  ```sh
  bun test agent/extensions/pi-remote/core-bridge.test.ts agent/extensions/lib/remote-resource-lifecycle.test.ts
  ```

  Expected: PASS, including the pre-existing K/S/lib snapshot-hardening cases.

- [ ] **Commit.**

  ```sh
  git add agent/extensions/lib/remote-resource-view.ts agent/extensions/pi-remote/core-bridge.test.ts
  git commit -m "feat: bind remote snapshot lifecycle to bridge"
  ```

## Task 3: Lifecycle-backed provider adapter

**Interfaces:**

- Consumes: Task 1 lifecycle; Task 2 `registerRemoteResourceLifecycle`; existing `RemoteConfig`, `RemoteOps`, `ensureReady`, `withPendingRemoteTarget`, `withRemoteDiscoveryAllowance`, and `discoverRemoteB`.
- Produces: `createRemoteResourceProviderAndLifecycle`, and a `createRemoteResourceProvider` adapter that delegates state to one lifecycle.

- [ ] **Write the failing paired-factory test.** Add to `agent/extensions/pi-remote/resource-view.test.ts`:

  ```ts
  test("paired factory provider and lifecycle share one state instance", async () => {
    const tree = new FakeTree().file("/srv/a/proj/.pi/skills/one/SKILL.md", skillContent("one", "One."));
    const { provider, lifecycle } = createRemoteResourceProviderAndLifecycle(cfg(), {
      ensureReady: async () => makeFakeOps(tree, "/home/u", "/srv/a/proj"),
    });
    const input = { reason: "startup" as const, ...makeCallbacks(), target: { host: "devbox", cwd: "/srv/a/proj" } };
    const snapshot = await provider.prepare(input);
    expect(lifecycle.current()).toBeUndefined();
    provider.commit(snapshot);
    expect(lifecycle.current()).toBe(snapshot);
    lifecycle.invalidate("paired");
    expect(provider.current()?.error).toBe("paired");
  });
  ```

  Import `createRemoteResourceProviderAndLifecycle` from `./resource-view.js`.

- [ ] **Run the red check.** Run via `on_halt`:

  ```sh
  bun test agent/extensions/pi-remote/resource-view.test.ts
  ```

  Expected: FAIL because `createRemoteResourceProviderAndLifecycle` does not exist yet.

- [ ] **Refactor `agent/extensions/pi-remote/resource-view.ts`.** Add:

  ```ts
  export function createRemoteResourceProviderAndLifecycle(
    config: RemoteConfig,
    deps: RemoteResourceViewDeps = {},
  ): { provider: RemoteResourceProvider; lifecycle: RemoteSnapshotLifecycle };
  ```

  Implement it by creating `createRemoteSnapshotLifecycle` with effects `isRemoteMode: isRemoteResourceMode`, `remoteEnvHost: () => process.env.PI_REMOTE_ENV`, and `discover` containing the current host/`ops.cwd()` resolution plus `withPendingRemoteTarget` + `withRemoteDiscoveryAllowance` + `discoverRemoteB` body. Call `onTargetResolved({ host: hostName, cwd: liveCwd })` only after `liveCwd` is normalized and validated absolute. Register `lifecycle.reset` in `createdProviders`. Keep `createRemoteResourceProvider(config, deps)` as a wrapper returning `.provider`. Delegate provider `prepare` to `lifecycle.prepareRaw`; delegate `current`, `commit`, `invalidate`, `skillContent`, `currentCwd`, `observeLiveCwd`, `get/setLastTarget`, and `get/setLiveTarget` to the same lifecycle. Leave `allowLocalResource` and `registerGlobalResourceRoot` on the provider. Change `registerRemoteResourceViewProvider(config)` to use the paired factory and call `registerRemoteResourceLifecycle(provider, lifecycle)` atomically. Do not change `ensureReady`, `discoverRemoteB`, prepare ordering, or error-message text.

- [ ] **Update the lib inventory.** Add a `remote-resource-lifecycle.ts` row to `agent/extensions/lib/AGENTS.md` describing it as the effects-injected lifecycle module owning snapshot identity/validity, with no `globalThis` state.

- [ ] **Run the green check.** Run via `on_halt`:

  ```sh
  bun test agent/extensions/pi-remote/resource-view.test.ts agent/extensions/pi-remote/resource-view-lifecycle.test.ts agent/extensions/pi-remote/remote-resource-policy.test.ts agent/extensions/pi-remote/resource-read.test.ts agent/extensions/pi-remote/remote-autocomplete.test.ts agent/extensions/pi-remote/switch-refresh-generation.test.ts agent/extensions/pi-remote/startup-order.test.ts agent/extensions/pi-remote/skill-input.test.ts
  ```

  Expected: PASS with no edits to `agent/extensions/pi-remote/index.ts`.

- [ ] **Commit.**

  ```sh
  git add agent/extensions/pi-remote/resource-view.ts agent/extensions/pi-remote/resource-view.test.ts agent/extensions/lib/AGENTS.md
  git commit -m "refactor: back remote resource provider with lifecycle"
  ```

## Task 4: Final verification

**Interfaces:**

- Consumes: Tasks 1–3.
- Produces: verified, preservation-checked state; no production code.

- [ ] **Run the affected suites.** Run via `on_halt`:

  ```sh
  bun test agent/extensions/lib/remote-resource-lifecycle.test.ts agent/extensions/pi-remote/core-bridge.test.ts agent/extensions/pi-remote/resource-view.test.ts agent/extensions/pi-remote/resource-view-lifecycle.test.ts agent/extensions/pi-remote/remote-resource-policy.test.ts agent/extensions/pi-remote/resource-read.test.ts agent/extensions/pi-remote/remote-autocomplete.test.ts agent/extensions/pi-remote/switch-refresh-generation.test.ts agent/extensions/pi-remote/startup-order.test.ts agent/extensions/pi-remote/skill-input.test.ts
  ```

  Expected: PASS.

- [ ] **Check the diff.** Run:

  ```sh
  git diff --check
  ```

  Expected: no output and exit 0.

- [ ] **Run the project gate unpiped.** Run via `on_halt`:

  ```sh
  bash scripts/check.sh
  ```

  Expected: exit 0.

- [ ] **Verify preservation.** Run:

  ```sh
  git status --short
  git diff --name-only
  grep -n "getRemoteResourceLifecycle\|registerRemoteResourceLifecycle" /home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/core/remote-resource-bridge.ts /home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent/dist/core/remote-resource-bridge.js
  ```

  Expected: the repo diff lists only the six files from the Files section; the K/S `grep` finds no lifecycle helpers. Do not edit K/S, stock-package, Pi-Bolt, or `.pibolt-plugins` copies if the check fails; return to the owning task instead.

- [ ] **No commit in this task.** This task only verifies; if it reveals a defect, fix it in the owning task and re-run that task’s green step before committing there.

## Risks

- A stale `lifecycleEntry` after a K/S raw-provider registration or clear would split lifecycle state; this is prevented only by the provider-identity check in `getRemoteResourceLifecycle()` and deletion in `clearRemoteResourceProvider()`.
- Moving `current`/`lastTarget`/`liveTarget` into the lifecycle changes error-storage ownership; the pre-resolution vs post-resolution `onTargetResolved` invariant must be preserved exactly or K/S `refresh` error handling can reuse a stale target.
- No new epoch guard is added and no `switchGeneration` capture is introduced; if a future change makes `refresh` generation-aware, it would alter `switch-refresh-generation.test.ts` expectations and violate the binding constraint.
