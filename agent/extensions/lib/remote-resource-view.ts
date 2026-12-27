/**
 * Extension-side accessor for the remote-resource-view bridge.
 *
 * Core (K and S) and this extension are loaded through different module
 * graphs, so the provider and runtime hooks live on `globalThis` under
 * `Symbol.for("pi.remoteResourceView.v1")`. This module deliberately does
 * not import `pi-remote/index.ts` (or core): it reads and writes the same
 * global store, so registration works in either extension-load order.
 *
 * The `Skill` / `ResourceDiagnostic` shapes are declared structurally here;
 * core's own definitions are the same shapes, and the bridge only moves
 * values between the two graphs.
 */

export const REMOTE_RESOURCE_VIEW_SYMBOL = Symbol.for("pi.remoteResourceView.v1");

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

export interface RemoteResourcePrepareInput extends RemotePrepareCallbacks {
	reason: RemoteRefreshReason;
	target?: { host: string; cwd: string };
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
	getLastTarget?(): { host: string; cwd: string } | undefined;
	setLastTarget?(target: { host: string; cwd: string } | undefined): void;
	getLiveTarget?(): { host: string; cwd: string } | undefined;
	setLiveTarget?(target: { host: string; cwd: string } | undefined): void;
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

interface RemoteResourceStore {
	provider?: RemoteResourceProvider;
	runtimeHooks?: RemoteResourceRuntimeHooks;
	/** Monotonic epoch bumped on every environment switch; refreshes capture it and discard if it moved. */
	switchGeneration?: number;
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

export function makeRemoteResourceSnapshotKey(mode: string, host: string | undefined, cwd: string): string {
	return `${mode}\u0000${host ?? ""}\u0000${cwd}`;
}

export function createRemoteResourceErrorSnapshot(
	cwd: string,
	error: string,
	host: string | undefined = process.env.PI_REMOTE_ENV || undefined,
): RemoteResourceSnapshot {
	return {
		key: makeRemoteResourceSnapshotKey("remote", host, cwd),
		cwd,
		skills: [],
		contextFiles: [],
		skillContents: new Map<string, string>(),
		diagnostics: [{ type: "error", message: error }],
		projectResourcesPresent: false,
		remoteAllowedRoots: [],
		remoteAllowedFiles: [],
		error,
	};
}

/** Whether `snapshot` is a non-error snapshot for exactly `host` at `cwd`. */
export function isRemoteResourceSnapshotFor(snapshot: RemoteResourceSnapshot, host: string, cwd: string): boolean {
	return (
		!snapshot.error &&
		snapshot.cwd === cwd &&
		snapshot.key === makeRemoteResourceSnapshotKey("remote", host, cwd)
	);
}

export function registerRemoteResourceProvider(provider: RemoteResourceProvider): void {
	getStore().provider = provider;
}

export function getRemoteResourceProvider(): RemoteResourceProvider | undefined {
	return getStore().provider;
}

export function clearRemoteResourceProvider(): void {
	delete getStore().provider;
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
	return getRemoteResourceProvider()?.current();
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
	const provider = getRemoteResourceProvider();
	if (!provider) return false;
	const host = process.env.PI_REMOTE_ENV;
	if (!host || host === "local") return false;
	const snapshot = provider.current();
	if (!snapshot || snapshot.error) return false;
	const expectedCwd = provider.currentCwd?.();
	return expectedCwd !== undefined
		? isRemoteResourceSnapshotFor(snapshot, host, expectedCwd)
		: isRemoteResourceSnapshotFor(snapshot, host, snapshot.cwd);
}

export function commitRemoteResourceSnapshot(snapshot: RemoteResourceSnapshot): void {
	getRemoteResourceProvider()?.commit(snapshot);
}

export function invalidateRemoteResourceSnapshot(reason: string): void {
	try {
		getRemoteResourceProvider()?.invalidate(reason);
	} catch {
		// A throwing provider must not escape invalidation: callers fail closed on the error snapshot instead.
	}
}

function isValidRemoteResourceSnapshot(value: unknown): value is RemoteResourceSnapshot {
	if (typeof value !== "object" || value === null) return false;
	const snapshot = value as Record<string, unknown>;
	return (
		typeof snapshot.key === "string" &&
		typeof snapshot.cwd === "string" &&
		Array.isArray(snapshot.skills) &&
		Array.isArray(snapshot.contextFiles) &&
		snapshot.skillContents instanceof Map &&
		Array.isArray(snapshot.diagnostics) &&
		Array.isArray(snapshot.remoteAllowedRoots) &&
		Array.isArray(snapshot.remoteAllowedFiles) &&
		typeof snapshot.projectResourcesPresent === "boolean"
	);
}

function safeInvalidate(provider: RemoteResourceProvider, reason: string): void {
	try {
		provider.invalidate(reason);
	} catch {
		// Invalidation failure must not mask the fail-closed error snapshot.
	}
}

function isStaleSnapshot(
	snapshot: RemoteResourceSnapshot,
	expectedHost: string,
	expectedCwd: string | undefined,
): boolean {
	if (expectedCwd !== undefined) {
		return (
			snapshot.cwd !== expectedCwd ||
			snapshot.key !== makeRemoteResourceSnapshotKey("remote", expectedHost, expectedCwd)
		);
	}
	const parts = snapshot.key.split("\u0000");
	return parts.length !== 3 || parts[0] !== "remote" || parts[1] !== expectedHost || parts[2] !== snapshot.cwd;
}

export async function refreshRemoteResourceSnapshot(
	input: RemoteResourcePrepareInput,
): Promise<RemoteResourceSnapshot | undefined> {
	if (!isRemoteResourceMode() && !input.target) return undefined;
	const provider = getRemoteResourceProvider();
	if (!provider) throw new Error("remote resource view not bootstrapped");
	const expectedHost = input.target?.host ?? process.env.PI_REMOTE_ENV ?? "";
	let expectedCwd: string | undefined;
	let snapshot: RemoteResourceSnapshot;
	try {
		expectedCwd = input.target?.cwd ?? provider.currentCwd();
		snapshot = await provider.prepare(input);
		if (!isValidRemoteResourceSnapshot(snapshot)) {
			throw new Error("invalid remote resource snapshot");
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		safeInvalidate(provider, message);
		return createRemoteResourceErrorSnapshot(expectedCwd ?? "", message, expectedHost);
	}
	if (!snapshot.error && isStaleSnapshot(snapshot, expectedHost, expectedCwd)) {
		safeInvalidate(provider, "stale remote resource snapshot");
		return createRemoteResourceErrorSnapshot(
			expectedCwd ?? snapshot.cwd,
			"stale remote resource snapshot",
			expectedHost,
		);
	}
	return snapshot;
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
