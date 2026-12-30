/**
 * Extension-side accessor for the remote-resource-view bridge.
 *
 * Core (K and S) and this extension are loaded through different module
 * graphs, so the provider and runtime hooks live on `globalThis` under
 * `Symbol.for("pi.remoteResourceView.v1")`. This module deliberately does
 * not import `pi-remote/index.ts` (or core): it reads and writes the same
 * global store, so registration works in either extension-load order.
 *
 * Snapshot lifecycle state lives in `remote-resource-lifecycle.ts`, bound
 * here through `registerRemoteResourceLifecycle` when the extension
 * registers a provider together with its lifecycle. Without a bound
 * lifecycle the bridge falls back to the raw provider, so K/S callers that
 * only register a provider keep their previous behaviour.
 */

import {
	isRemoteResourceSnapshotFor,
	refreshProviderSnapshot,
	type RemoteResourcePrepareInput,
	type RemoteRefreshReason,
	type RemoteResourceProvider,
	type RemoteResourceRuntimeHooks,
	type RemoteResourceSnapshot,
	type RemoteSnapshotLifecycle,
} from "./remote-resource-lifecycle.js";

export const REMOTE_RESOURCE_VIEW_SYMBOL = Symbol.for("pi.remoteResourceView.v1");

export {
	createRemoteResourceErrorSnapshot,
	createRemoteSnapshotLifecycle,
	isRemoteResourceSnapshotFor,
	isStaleRemoteResourceSnapshot,
	isValidRemoteResourceSnapshot,
	makeRemoteResourceSnapshotKey,
	parseRemoteResourceSnapshotTarget,
	refreshProviderSnapshot,
	type RemotePrepareCallbacks,
	type RemoteRefreshReason,
	type RemoteResourceDiagnostic,
	type RemoteResourcePrepareInput,
	type RemoteResourceProvider,
	type RemoteResourceRefreshEnv,
	type RemoteResourceRuntimeHooks,
	type RemoteResourceSkill,
	type RemoteResourceSnapshot,
	type RemoteSnapshotLifecycle,
	type RemoteSnapshotLifecycleEffects,
	type RemoteSnapshotTarget,
} from "./remote-resource-lifecycle.js";

interface RemoteResourceStore {
	provider?: RemoteResourceProvider;
	runtimeHooks?: RemoteResourceRuntimeHooks;
	/** Monotonic epoch bumped on every environment switch; refreshes capture it and discard if it moved. */
	switchGeneration?: number;
	lifecycleEntry?: {
		provider: RemoteResourceProvider;
		lifecycle: RemoteSnapshotLifecycle;
	};
}

function getStore(): RemoteResourceStore {
	const existing = (globalThis as unknown as Record<symbol, unknown>)[REMOTE_RESOURCE_VIEW_SYMBOL];
	if (typeof existing === "object" && existing !== null) {
		return existing as RemoteResourceStore;
	}
	const created: RemoteResourceStore = {};
	(globalThis as unknown as Record<symbol, unknown>)[REMOTE_RESOURCE_VIEW_SYMBOL] = created;
	return created;
}

/** Remote mode is a non-local `PI_REMOTE_ENV`; `remoteAgent` config alone is local-first. */
export function isRemoteResourceMode(): boolean {
	const value = process.env.PI_REMOTE_ENV;
	return value !== undefined && value !== "" && value !== "local";
}

export function registerRemoteResourceLifecycle(
	provider: RemoteResourceProvider,
	lifecycle: RemoteSnapshotLifecycle,
): void {
	const store = getStore();
	store.provider = provider;
	store.lifecycleEntry = { provider, lifecycle };
}

export function getRemoteResourceLifecycle(): RemoteSnapshotLifecycle | undefined {
	const store = getStore();
	return store.provider !== undefined && store.lifecycleEntry?.provider === store.provider
		? store.lifecycleEntry.lifecycle
		: undefined;
}

export function registerRemoteResourceProvider(provider: RemoteResourceProvider): void {
	const store = getStore();
	store.provider = provider;
	if (store.lifecycleEntry?.provider !== provider) {
		delete store.lifecycleEntry;
	}
}

export function getRemoteResourceProvider(): RemoteResourceProvider | undefined {
	return getStore().provider;
}

export function clearRemoteResourceProvider(): void {
	const store = getStore();
	delete store.provider;
	delete store.lifecycleEntry;
}

export function registerRemoteResourceRuntimeHooks(hooks: RemoteResourceRuntimeHooks): void {
	getStore().runtimeHooks = hooks;
}

export function getRemoteResourceRuntimeHooks(): RemoteResourceRuntimeHooks | undefined {
	return getStore().runtimeHooks;
}

export function clearRemoteResourceRuntimeHooks(): void {
	delete getStore().runtimeHooks;
}

export function getRemoteResourceSnapshot(): RemoteResourceSnapshot | undefined {
	const lifecycle = getRemoteResourceLifecycle();
	return lifecycle ? lifecycle.current() : getRemoteResourceProvider()?.current();
}

export function getRemoteResourceSwitchGeneration(): number {
	return getStore().switchGeneration ?? 0;
}

export function bumpRemoteResourceSwitchGeneration(): number {
	const next = (getStore().switchGeneration ?? 0) + 1;
	getStore().switchGeneration = next;
	return next;
}

/** Whether the provider holds a non-error snapshot for exactly the current host/cwd. */
export function currentRemoteResourceSnapshotIsValid(): boolean {
	const lifecycle = getRemoteResourceLifecycle();
	if (lifecycle) return lifecycle.isValid();
	const provider = getRemoteResourceProvider();
	if (!provider) return false;
	const host = process.env.PI_REMOTE_ENV;
	if (!host || host === "local") return false;
	const snapshot = provider.current();
	if (!snapshot || snapshot.error) return false;
	const expectedCwd = provider.currentCwd?.();
	if (expectedCwd === undefined) return false;
	return isRemoteResourceSnapshotFor(snapshot, host, expectedCwd);
}

export function commitRemoteResourceSnapshot(snapshot: RemoteResourceSnapshot): void {
	const lifecycle = getRemoteResourceLifecycle();
	if (lifecycle) {
		lifecycle.commit(snapshot);
		return;
	}
	getRemoteResourceProvider()?.commit(snapshot);
}

export function invalidateRemoteResourceSnapshot(reason: string): void {
	try {
		const lifecycle = getRemoteResourceLifecycle();
		if (lifecycle) {
			lifecycle.invalidate(reason);
			return;
		}
		getRemoteResourceProvider()?.invalidate(reason);
	} catch {
		// A throwing lifecycle or provider must not escape invalidation: callers fail closed on the error snapshot instead.
	}
}

export async function refreshRemoteResourceSnapshot(
	input: RemoteResourcePrepareInput,
): Promise<RemoteResourceSnapshot | undefined> {
	if (!isRemoteResourceMode() && !input.target) return undefined;
	const lifecycle = getRemoteResourceLifecycle();
	if (lifecycle) return lifecycle.refresh(input);
	const provider = getRemoteResourceProvider();
	if (!provider) throw new Error("remote resource view not bootstrapped");
	return refreshProviderSnapshot(provider, input, {
		isRemoteMode: isRemoteResourceMode,
		remoteEnvHost: () => process.env.PI_REMOTE_ENV || undefined,
	});
}

export async function prepareRemoteResourceSnapshot(request: {
	reason: RemoteRefreshReason;
	target?: { host: string; cwd: string };
}): Promise<RemoteResourceSnapshot | undefined> {
	if (!isRemoteResourceMode() && !request.target) return undefined;
	if (!getRemoteResourceProvider()) throw new Error("remote resource view not bootstrapped");
	const hooks = getRemoteResourceRuntimeHooks();
	if (!hooks) throw new Error("remote resource view not bootstrapped");
	return refreshRemoteResourceSnapshot({
		...hooks.prepareCallbacks(),
		reason: request.reason,
		target: request.target,
	});
}
