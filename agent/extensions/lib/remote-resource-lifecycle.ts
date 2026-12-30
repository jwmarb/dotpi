/**
 * Effects-injected remote snapshot lifecycle.
 *
 * All mutable state (`current`, `lastTarget`, `liveTarget`) lives in the
 * closure returned by `createRemoteSnapshotLifecycle(effects)` — there is no
 * module-global lifecycle state. Discovery, remote-mode, and env-host reads
 * arrive only through `RemoteSnapshotLifecycleEffects`; this module captures,
 * compares, and bumps no epoch guard and takes no new ports.
 *
 * `prepareRaw` is the raw discovery seam: it records the resolved target as
 * soon as discovery reports it, stores an error snapshot when discovery
 * fails, and never commits on success. `refresh` layers validity and
 * staleness fail-closing on top of it. `refreshProviderSnapshot` mirrors
 * `refresh` for a `RemoteResourceProvider` supplied by another module graph.
 */
import path from "node:path";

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
): string {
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

export function parseRemoteResourceSnapshotTarget(
	snapshot: RemoteResourceSnapshot | undefined,
): RemoteSnapshotTarget | undefined {
	if (!snapshot) return undefined;
	const parts = snapshot.key.split("\u0000");
	if (parts.length !== 3 || parts[0] !== "remote" || parts[2] !== snapshot.cwd) return undefined;
	return { host: parts[1]!, cwd: snapshot.cwd };
}

/** Whether `snapshot` is a non-error snapshot for exactly `host` at `cwd`. */
export function isRemoteResourceSnapshotFor(
	snapshot: RemoteResourceSnapshot,
	host: string,
	cwd: string,
): boolean {
	return (
		!snapshot.error &&
		snapshot.cwd === cwd &&
		snapshot.key === makeRemoteResourceSnapshotKey("remote", host, cwd)
	);
}

export function isValidRemoteResourceSnapshot(value: unknown): value is RemoteResourceSnapshot {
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

export function isStaleRemoteResourceSnapshot(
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

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function safeInvalidate(provider: RemoteResourceProvider, reason: string): void {
	try {
		provider.invalidate(reason);
	} catch {
		// Invalidation failure must not mask the fail-closed error snapshot.
	}
}

export function createRemoteSnapshotLifecycle(
	effects: RemoteSnapshotLifecycleEffects,
): RemoteSnapshotLifecycle {
	let current: RemoteResourceSnapshot | undefined;
	let lastTarget: RemoteSnapshotTarget | undefined;
	let liveTarget: RemoteSnapshotTarget | undefined;

	const errorSnapshotHost = (target: RemoteSnapshotTarget | undefined): string => {
		if (target) return target.host;
		try {
			return effects.remoteEnvHost() || "";
		} catch {
			return "";
		}
	};

	const storeErrorSnapshot = (
		reason: string,
		target: RemoteSnapshotTarget | undefined,
	): RemoteResourceSnapshot => {
		current = createRemoteResourceErrorSnapshot(target?.cwd ?? "", reason, errorSnapshotHost(target));
		return current;
	};

	const prepareRaw = async (input: RemoteResourcePrepareInput): Promise<RemoteResourceSnapshot> => {
		// Only a fully resolved {host, cwd} may build the error snapshot;
		// failures before resolution must not reuse a stale `lastTarget`.
		let resolvedTarget: RemoteSnapshotTarget | undefined;
		try {
			return await effects.discover(input, (target) => {
				resolvedTarget = { ...target };
				lastTarget = { ...target };
				liveTarget = { ...target };
			});
		} catch (error) {
			return storeErrorSnapshot(errorMessage(error), resolvedTarget);
		}
	};

	const invalidate = (reason: string): void => {
		storeErrorSnapshot(reason, lastTarget ?? parseRemoteResourceSnapshotTarget(current));
	};

	// `refresh` must fail closed even when an injected effect throws while
	// invalidating (e.g. `remoteEnvHost` throwing again via `storeErrorSnapshot`).
	const safeLifecycleInvalidate = (reason: string): void => {
		try {
			invalidate(reason);
		} catch {
			// Invalidation failure must not mask the fail-closed error snapshot.
		}
	};

	const currentCwd = (): string | undefined => {
		if (!liveTarget) return undefined;
		const envHost = effects.remoteEnvHost();
		return !envHost || envHost === "local" || envHost === liveTarget.host ? liveTarget.cwd : undefined;
	};

	const isValid = (): boolean => {
		const host = effects.remoteEnvHost();
		if (!host || host === "local") return false;
		if (!current || current.error) return false;
		const expectedCwd = currentCwd();
		if (expectedCwd === undefined) return false;
		return isRemoteResourceSnapshotFor(current, host, expectedCwd);
	};

	const refresh = async (
		input: RemoteResourcePrepareInput,
	): Promise<RemoteResourceSnapshot | undefined> => {
		if (!effects.isRemoteMode() && !input.target) return undefined;
		let expectedHost = "";
		let expectedCwd: string | undefined;
		let snapshot: RemoteResourceSnapshot;
		try {
			expectedHost = input.target?.host ?? effects.remoteEnvHost() ?? "";
			expectedCwd = input.target?.cwd ?? currentCwd();
			snapshot = await prepareRaw(input);
			if (!isValidRemoteResourceSnapshot(snapshot)) {
				throw new Error("invalid remote resource snapshot");
			}
		} catch (error) {
			const message = errorMessage(error);
			safeLifecycleInvalidate(message);
			return createRemoteResourceErrorSnapshot(expectedCwd ?? "", message, expectedHost);
		}
		if (!snapshot.error && isStaleRemoteResourceSnapshot(snapshot, expectedHost, expectedCwd)) {
			safeLifecycleInvalidate("stale remote resource snapshot");
			return createRemoteResourceErrorSnapshot(
				expectedCwd ?? snapshot.cwd,
				"stale remote resource snapshot",
				expectedHost,
			);
		}
		return snapshot;
	};

	return {
		refresh,
		prepareRaw,
		current: () => current,
		commit(snapshot: RemoteResourceSnapshot): void {
			current = snapshot;
			const target = parseRemoteResourceSnapshotTarget(snapshot);
			if (target) lastTarget = target;
		},
		invalidate,
		isValid,
		currentCwd,
		observeLiveCwd(host: string, cwd: string): void {
			if (host && cwd) liveTarget = { host, cwd };
		},
		getLastTarget: () => (lastTarget ? { ...lastTarget } : undefined),
		setLastTarget(target: RemoteSnapshotTarget | undefined): void {
			lastTarget = target ? { ...target } : undefined;
		},
		getLiveTarget: () => (liveTarget ? { ...liveTarget } : undefined),
		setLiveTarget(target: RemoteSnapshotTarget | undefined): void {
			liveTarget = target ? { ...target } : undefined;
		},
		skillContent(filePath: string): string | undefined {
			if (!current || current.error) return undefined;
			const normalized = path.posix.normalize(filePath);
			const candidates = [normalized, filePath];
			if (!path.posix.isAbsolute(normalized)) candidates.push(`/${normalized}`);
			for (const candidate of candidates) {
				const found = current.skillContents.get(candidate);
				if (found !== undefined) return found;
			}
			return undefined;
		},
		reset(): void {
			current = undefined;
			lastTarget = undefined;
			liveTarget = undefined;
		},
	};
}

export async function refreshProviderSnapshot(
	provider: RemoteResourceProvider,
	input: RemoteResourcePrepareInput,
	env: RemoteResourceRefreshEnv,
): Promise<RemoteResourceSnapshot | undefined> {
	if (!env.isRemoteMode() && !input.target) return undefined;
	const expectedHost = input.target?.host ?? env.remoteEnvHost() ?? "";
	let expectedCwd: string | undefined;
	let snapshot: RemoteResourceSnapshot;
	try {
		expectedCwd = input.target?.cwd ?? provider.currentCwd();
		snapshot = await provider.prepare(input);
		if (!isValidRemoteResourceSnapshot(snapshot)) {
			throw new Error("invalid remote resource snapshot");
		}
	} catch (error) {
		const message = errorMessage(error);
		safeInvalidate(provider, message);
		return createRemoteResourceErrorSnapshot(expectedCwd ?? "", message, expectedHost);
	}
	if (!snapshot.error && isStaleRemoteResourceSnapshot(snapshot, expectedHost, expectedCwd)) {
		safeInvalidate(provider, "stale remote resource snapshot");
		return createRemoteResourceErrorSnapshot(
			expectedCwd ?? snapshot.cwd,
			"stale remote resource snapshot",
			expectedHost,
		);
	}
	return snapshot;
}
