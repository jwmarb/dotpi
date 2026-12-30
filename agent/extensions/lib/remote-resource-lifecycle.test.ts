import { describe, expect, test } from "bun:test";
import {
	createRemoteResourceErrorSnapshot,
	createRemoteSnapshotLifecycle,
	makeRemoteResourceSnapshotKey,
	refreshProviderSnapshot,
	type RemotePrepareCallbacks,
	type RemoteResourcePrepareInput,
	type RemoteResourceProvider,
	type RemoteResourceRefreshEnv,
	type RemoteResourceSnapshot,
	type RemoteSnapshotLifecycleEffects,
} from "./remote-resource-lifecycle.js";

const callbacks: RemotePrepareCallbacks = {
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

const refreshEnv: RemoteResourceRefreshEnv = {
	isRemoteMode: () => true,
	remoteEnvHost: () => "devhost",
};

function fakeProvider(overrides: Partial<RemoteResourceProvider> = {}): RemoteResourceProvider {
	return {
		prepare: async () => snapshotFor("devhost", "/srv/a"),
		current: () => undefined,
		commit: () => {},
		invalidate: () => {},
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => "/srv/a",
		allowLocalResource: () => false,
		registerGlobalResourceRoot: () => {},
		...overrides,
	};
}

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
	expect(invalid.current()?.error).toBe("invalid remote resource snapshot");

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

	// A different env host does not expose the live target's cwd.
	const otherHostLifecycle = createRemoteSnapshotLifecycle(fakeEffects({ remoteEnvHost: () => "otherhost" }));
	otherHostLifecycle.setLiveTarget({ host: "devhost", cwd: "/srv/a" });
	expect(otherHostLifecycle.currentCwd()).toBeUndefined();
});

test("refresh returns undefined in local mode without a target", async () => {
	let discoverCalls = 0;
	const lifecycle = createRemoteSnapshotLifecycle(
		fakeEffects({
			isRemoteMode: () => false,
			remoteEnvHost: () => undefined,
			discover: async () => {
				discoverCalls += 1;
				return snapshotFor("devhost", "/srv/a");
			},
		}),
	);
	await expect(lifecycle.refresh({ reason: "reload", ...callbacks })).resolves.toBeUndefined();
	expect(discoverCalls).toBe(0);
	expect(lifecycle.current()).toBeUndefined();
});

test("refreshProviderSnapshot fail-closes when provider.prepare throws", async () => {
	const invalidations: string[] = [];
	const provider = fakeProvider({
		prepare: async () => { throw new Error("provider boom"); },
		invalidate: (reason) => { invalidations.push(reason); },
	});
	const input: RemoteResourcePrepareInput = { reason: "reload", ...callbacks, target: { host: "devhost", cwd: "/srv/a" } };
	const refreshed = await refreshProviderSnapshot(provider, input, refreshEnv);
	expect(refreshed?.error).toBe("provider boom");
	expect(refreshed?.cwd).toBe("/srv/a");
	expect(invalidations).toEqual(["provider boom"]);
});

test("refreshProviderSnapshot fail-closes when provider.currentCwd throws", async () => {
	const invalidations: string[] = [];
	let prepareCalls = 0;
	const provider = fakeProvider({
		prepare: async () => {
			prepareCalls += 1;
			return snapshotFor("devhost", "/srv/a");
		},
		currentCwd: () => { throw new Error("cwd boom"); },
		invalidate: (reason) => { invalidations.push(reason); },
	});
	const input: RemoteResourcePrepareInput = { reason: "reload", ...callbacks };
	const refreshed = await refreshProviderSnapshot(provider, input, refreshEnv);
	expect(refreshed?.error).toBe("cwd boom");
	expect(refreshed?.cwd).toBe("");
	expect(refreshed?.skills).toEqual([]);
	expect(prepareCalls).toBe(0);
	expect(invalidations).toEqual(["cwd boom"]);
});

test("refreshProviderSnapshot fail-closes when provider.prepare returns an invalid shape", async () => {
	const invalidations: string[] = [];
	const provider = fakeProvider({
		prepare: async () => ({} as unknown as RemoteResourceSnapshot),
		invalidate: (reason) => { invalidations.push(reason); },
	});
	const input: RemoteResourcePrepareInput = { reason: "reload", ...callbacks, target: { host: "devhost", cwd: "/srv/a" } };
	const refreshed = await refreshProviderSnapshot(provider, input, refreshEnv);
	expect(refreshed?.error).toBe("invalid remote resource snapshot");
	expect(refreshed?.skills).toEqual([]);
	expect(invalidations).toEqual(["invalid remote resource snapshot"]);
});

test("isValid checks error, host, and currentCwd", () => {
	const lifecycle = createRemoteSnapshotLifecycle(fakeEffects());
	expect(lifecycle.isValid()).toBe(false);

	lifecycle.setLiveTarget({ host: "devhost", cwd: "/srv/a" });
	lifecycle.commit(snapshotFor("devhost", "/srv/a"));
	expect(lifecycle.isValid()).toBe(true);

	// Error snapshots are never valid, even at the right host/cwd.
	lifecycle.commit(snapshotFor("devhost", "/srv/a", { error: "boom" }));
	expect(lifecycle.isValid()).toBe(false);

	// A snapshot for another host is not valid for the live target.
	lifecycle.commit(snapshotFor("otherhost", "/srv/a"));
	expect(lifecycle.isValid()).toBe(false);

	// Without a current cwd there is nothing to validate against.
	lifecycle.commit(snapshotFor("devhost", "/srv/a"));
	lifecycle.setLiveTarget(undefined);
	expect(lifecycle.isValid()).toBe(false);

	// A local/unset env host is not a remote host to validate against.
	const localLifecycle = createRemoteSnapshotLifecycle(fakeEffects({ remoteEnvHost: () => "local" }));
	localLifecycle.setLiveTarget({ host: "devhost", cwd: "/srv/a" });
	localLifecycle.commit(snapshotFor("devhost", "/srv/a"));
	expect(localLifecycle.isValid()).toBe(false);
});

test("reset clears current, lastTarget, and liveTarget", () => {
	const lifecycle = createRemoteSnapshotLifecycle(fakeEffects());
	lifecycle.setLiveTarget({ host: "devhost", cwd: "/srv/a" });
	lifecycle.commit(snapshotFor("devhost", "/srv/a"));
	lifecycle.reset();
	expect(lifecycle.current()).toBeUndefined();
	expect(lifecycle.getLastTarget()).toBeUndefined();
	expect(lifecycle.getLiveTarget()).toBeUndefined();
});

test("prepareRaw pre-resolution error uses effects.remoteEnvHost, not process.env", async () => {
	const previous = process.env.PI_REMOTE_ENV;
	process.env.PI_REMOTE_ENV = "envhost";
	try {
		const lifecycle = createRemoteSnapshotLifecycle(
			fakeEffects({
				remoteEnvHost: () => "effecthost",
				discover: async () => { throw new Error("host lookup boom"); },
			}),
		);
		const snapshot = await lifecycle.prepareRaw({ reason: "startup", ...callbacks });
		expect(snapshot.error).toBe("host lookup boom");
		expect(snapshot.cwd).toBe("");
		expect(snapshot.key).toBe("remote\u0000effecthost\u0000");
	} finally {
		if (previous === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = previous;
	}
});

test("prepareRaw pre-resolution error does not fall back to process.env when effect host is undefined", async () => {
	const previous = process.env.PI_REMOTE_ENV;
	process.env.PI_REMOTE_ENV = "envhost";
	try {
		const lifecycle = createRemoteSnapshotLifecycle(
			fakeEffects({
				remoteEnvHost: () => undefined,
				discover: async () => { throw new Error("host lookup boom"); },
			}),
		);
		const snapshot = await lifecycle.prepareRaw({ reason: "startup", ...callbacks });
		expect(snapshot.error).toBe("host lookup boom");
		expect(snapshot.cwd).toBe("");
		expect(snapshot.key).toBe("remote\u0000\u0000");
	} finally {
		if (previous === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = previous;
	}
});

test("prepareRaw fail-closes when discover and remoteEnvHost both throw", async () => {
	const lifecycle = createRemoteSnapshotLifecycle(
		fakeEffects({
			remoteEnvHost: () => { throw new Error("env host boom"); },
			discover: async () => { throw new Error("discover boom"); },
		}),
	);
	const snapshot = await lifecycle.prepareRaw({ reason: "startup", ...callbacks });
	expect(snapshot.error).toBe("discover boom");
	expect(snapshot.cwd).toBe("");
	expect(snapshot.key).toBe("remote\u0000\u0000");
	expect(lifecycle.current()).toBe(snapshot);
});

test("refresh fail-closes when effects.remoteEnvHost throws", async () => {
	const lifecycle = createRemoteSnapshotLifecycle(
		fakeEffects({
			remoteEnvHost: () => { throw new Error("env host boom"); },
			discover: async () => snapshotFor("devhost", "/srv/a"),
		}),
	);
	const refreshed = await lifecycle.refresh({ reason: "reload", ...callbacks });
	expect(refreshed?.error).toBe("env host boom");
	expect(refreshed?.cwd).toBe("");
	expect(refreshed?.skills).toEqual([]);
});

test("currentCwd follows liveTarget when remoteEnvHost is undefined or local", () => {
	for (const envHost of [undefined, "local"]) {
		const lifecycle = createRemoteSnapshotLifecycle(fakeEffects({ remoteEnvHost: () => envHost }));
		lifecycle.setLiveTarget({ host: "devhost", cwd: "/srv/a" });
		expect(lifecycle.currentCwd()).toBe("/srv/a");
	}
});

test("refreshProviderSnapshot fail-closes on a stale provider snapshot", async () => {
	const invalidations: string[] = [];
	const provider = fakeProvider({
		prepare: async () => snapshotFor("otherhost", "/srv/a"),
		invalidate: (reason) => { invalidations.push(reason); },
	});
	const input: RemoteResourcePrepareInput = { reason: "reload", ...callbacks, target: { host: "devhost", cwd: "/srv/a" } };
	const refreshed = await refreshProviderSnapshot(provider, input, refreshEnv);
	expect(refreshed?.error).toBe("stale remote resource snapshot");
	expect(refreshed?.cwd).toBe("/srv/a");
	expect(refreshed?.key).toBe("remote\u0000devhost\u0000/srv/a");
	expect(refreshed?.skills).toEqual([]);
	expect(invalidations).toEqual(["stale remote resource snapshot"]);
});

describe("snapshot helpers", () => {
	test("createRemoteResourceErrorSnapshot defaults the host from PI_REMOTE_ENV", () => {
		const previous = process.env.PI_REMOTE_ENV;
		process.env.PI_REMOTE_ENV = "envhost";
		try {
			const snapshot = createRemoteResourceErrorSnapshot("/srv/a", "boom");
			expect(snapshot.key).toBe("remote\u0000envhost\u0000/srv/a");
			expect(snapshot.error).toBe("boom");
			expect(snapshot.skills).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.PI_REMOTE_ENV;
			else process.env.PI_REMOTE_ENV = previous;
		}
	});
});
