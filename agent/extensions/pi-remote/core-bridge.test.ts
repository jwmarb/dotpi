/**
 * Task 1 bridge contract: provider registration through the shared global
 * symbol, fail-closed preparation, shared skill/ignore parsers, and local-A
 * containment in SettingsManager / trust / PackageManager — for both the K
 * (Pi-Bolt 1.11.0) TypeScript sources and the S (stock 1.4.0) dist builds.
 *
 * Run from the repo root:
 *   PI_CODING_AGENT_DIR="$PWD/agent" bun test agent/extensions/pi-remote/core-bridge.test.ts
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as libBridge from "../lib/remote-resource-view.js";

const K_ROOT = "/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/core";
const S_ROOT = "/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent/dist/core";

type AnyModule = Record<string, any>;

async function loadModule<T>(path: string): Promise<T> {
	return (await import(path)) as T;
}

let kBridge: AnyModule;
let sBridge: AnyModule;
let kSettings: AnyModule;
let sSettings: AnyModule;
let kSkills: AnyModule;
let sSkills: AnyModule;
let kPackage: AnyModule;
let sPackage: AnyModule;
let kTrust: AnyModule;
let sTrust: AnyModule;

const savedEnv: { remote?: string; offline?: string } = {};
let envSavedForTest = false;

function setRemoteEnv(value: string | undefined): void {
	if (value === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = value;
}

function setOffline(value: string | undefined): void {
	if (value === undefined) delete process.env.PI_OFFLINE;
	else process.env.PI_OFFLINE = value;
}

function makeTempRoot(): string {
	return mkdtempSync(join(tmpdir(), "core-bridge-"));
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(value, null, 2));
}

function makeSnapshot(cwd: string, host: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		key: `remote\u0000${host}\u0000${cwd}`,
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

const dummyCallbacks = {
	loadLocal: async () => ({ skills: [], diagnostics: [], contextFiles: [] }),
	parseSkillContent: () => ({ skill: null, diagnostics: [] }),
	ignoreRulesFromContent: () => [],
};

function makeFakeProvider(overrides: Record<string, any> = {}): Record<string, any> {
	const calls = { prepare: [] as unknown[], invalidate: [] as string[], commit: [] as unknown[] };
	const provider: Record<string, any> = {
		calls,
		prepare: async (input: unknown) => {
			calls.prepare.push(input);
			return makeSnapshot("/srv/a", "devhost");
		},
		current: () => undefined,
		commit: (snapshot: unknown) => {
			calls.commit.push(snapshot);
		},
		invalidate: (reason: string) => {
			calls.invalidate.push(reason);
		},
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => "/srv/a",
		allowLocalResource: () => false,
		registerGlobalResourceRoot: () => {},
		...overrides,
	};
	return provider;
}

function clearAllRegistries(): void {
	libBridge.clearRemoteResourceProvider();
	libBridge.clearRemoteResourceRuntimeHooks?.();
	kBridge.clearRemoteResourceProvider?.();
	kBridge.clearRemoteResourceRuntimeHooks?.();
	sBridge.clearRemoteResourceProvider?.();
	sBridge.clearRemoteResourceRuntimeHooks?.();
}

beforeAll(async () => {
	kBridge = await loadModule(`${K_ROOT}/remote-resource-bridge.ts`);
	sBridge = await loadModule(`${S_ROOT}/remote-resource-bridge.js`);
	kSettings = await loadModule(`${K_ROOT}/settings-manager.ts`);
	sSettings = await loadModule(`${S_ROOT}/settings-manager.js`);
	kSkills = await loadModule(`${K_ROOT}/skills.ts`);
	sSkills = await loadModule(`${S_ROOT}/skills.js`);
	kPackage = await loadModule(`${K_ROOT}/package-manager.ts`);
	sPackage = await loadModule(`${S_ROOT}/package-manager.js`);
	kTrust = await loadModule(`${K_ROOT}/trust-manager.ts`);
	sTrust = await loadModule(`${S_ROOT}/trust-manager.js`);
});

afterEach(() => {
	setRemoteEnv(savedEnv.remote);
	envSavedForTest = false;
	setOffline(savedEnv.offline);
	clearAllRegistries();
});

function withEnv(value: string | undefined): void {
	if (!envSavedForTest) {
		savedEnv.remote = process.env.PI_REMOTE_ENV;
		envSavedForTest = true;
	}
	setRemoteEnv(value);
}
describe("provider registration through the shared global symbol", () => {
	test("registering via K is visible via S and the extension lib, and vice versa", () => {
		withEnv(undefined);
		clearAllRegistries();
		const provider = makeFakeProvider();

		kBridge.registerRemoteResourceProvider(provider);
		expect(sBridge.getRemoteResourceProvider()).toBe(provider);
		expect(libBridge.getRemoteResourceProvider()).toBe(provider);

		clearAllRegistries();
		sBridge.registerRemoteResourceProvider(provider);
		expect(kBridge.getRemoteResourceProvider()).toBe(provider);
		expect(libBridge.getRemoteResourceProvider()).toBe(provider);

		clearAllRegistries();
		libBridge.registerRemoteResourceProvider(provider);
		expect(kBridge.getRemoteResourceProvider()).toBe(provider);
		expect(sBridge.getRemoteResourceProvider()).toBe(provider);
	});

	test("clear removes the provider from every accessor", () => {
		clearAllRegistries();
		kBridge.registerRemoteResourceProvider(makeFakeProvider());
		expect(libBridge.getRemoteResourceProvider()).toBeDefined();
		libBridge.clearRemoteResourceProvider();
		expect(kBridge.getRemoteResourceProvider()).toBeUndefined();
		expect(sBridge.getRemoteResourceProvider()).toBeUndefined();
	});

	test("isRemoteResourceMode is true only for a non-local PI_REMOTE_ENV", () => {
		for (const [bridge, name] of [
			[kBridge, "K"],
			[sBridge, "S"],
			[libBridge, "lib"],
		] as const) {
			withEnv(undefined);
			expect(bridge.isRemoteResourceMode(), name).toBe(false);
			withEnv("local");
			expect(bridge.isRemoteResourceMode(), name).toBe(false);
			withEnv("");
			expect(bridge.isRemoteResourceMode(), name).toBe(false);
			withEnv("devhost");
			expect(bridge.isRemoteResourceMode(), name).toBe(true);
		}
	});
});

describe("lib lifecycle binding", () => {
	test("lib lifecycle binding is unbound by a K or S raw provider registration", async () => {
		clearAllRegistries();
		const lifecycleCalls: string[] = [];
		const boundSnapshot = makeSnapshot("/srv/bound", "devhost");
		const refreshedSnapshot = makeSnapshot("/srv/refreshed", "devhost");
		const lifecycle = {
			current: () => boundSnapshot,
			commit: (snapshot: unknown) => { lifecycleCalls.push(`commit:${(snapshot as { cwd: string }).cwd}`); },
			invalidate: (reason: string) => { lifecycleCalls.push(`invalidate:${reason}`); },
			isValid: () => true,
			currentCwd: () => undefined,
			observeLiveCwd: () => {},
			getLastTarget: () => undefined,
			setLastTarget: () => {},
			getLiveTarget: () => undefined,
			setLiveTarget: () => {},
			skillContent: () => undefined,
			reset: () => {},
			refresh: async (input: { reason: string }) => { lifecycleCalls.push(`refresh:${input.reason}`); return refreshedSnapshot; },
			prepareRaw: async () => { throw new Error("unused"); },
		} as unknown as AnyModule;
		const boundProvider = makeFakeProvider();
		libBridge.registerRemoteResourceLifecycle(boundProvider, lifecycle);
		expect(libBridge.getRemoteResourceLifecycle()).toBe(lifecycle);

		// While bound, every accessor delegates to the lifecycle, not the raw provider.
		expect(libBridge.getRemoteResourceSnapshot()).toBe(boundSnapshot);
		expect(libBridge.currentRemoteResourceSnapshotIsValid()).toBe(true);
		libBridge.commitRemoteResourceSnapshot(makeSnapshot("/srv/commit", "devhost"));
		libBridge.invalidateRemoteResourceSnapshot("bound invalidate");
		await expect(
			libBridge.refreshRemoteResourceSnapshot({
				reason: "reload",
				...dummyCallbacks,
				target: { host: "devhost", cwd: "/srv/a" },
			}),
		).resolves.toBe(refreshedSnapshot);
		expect(lifecycleCalls).toEqual(["commit:/srv/commit", "invalidate:bound invalidate", "refresh:reload"]);

		const rawProvider = makeFakeProvider();
		kBridge.registerRemoteResourceProvider(rawProvider);
		expect(libBridge.getRemoteResourceProvider()).toBe(rawProvider);
		expect(libBridge.getRemoteResourceLifecycle()).toBeUndefined();
		libBridge.invalidateRemoteResourceSnapshot("raw only");
		expect(rawProvider.calls.invalidate).toEqual(["raw only"]);
		expect(lifecycleCalls).toEqual(["commit:/srv/commit", "invalidate:bound invalidate", "refresh:reload"]);

		sBridge.clearRemoteResourceProvider();
		expect(libBridge.getRemoteResourceLifecycle()).toBeUndefined();
	});
});

describe("prepareRemoteResourceSnapshot / refreshRemoteResourceSnapshot", () => {
	test("missing provider with non-local PI_REMOTE_ENV rejects with 'remote resource view not bootstrapped'", async () => {
		withEnv("devhost");
		clearAllRegistries();
		await expect(kBridge.prepareRemoteResourceSnapshot({ reason: "startup" })).rejects.toThrow(
			"remote resource view not bootstrapped",
		);
		await expect(sBridge.prepareRemoteResourceSnapshot({ reason: "startup" })).rejects.toThrow(
			"remote resource view not bootstrapped",
		);
		await expect(libBridge.prepareRemoteResourceSnapshot({ reason: "startup" })).rejects.toThrow(
			"remote resource view not bootstrapped",
		);
		await expect(
			kBridge.refreshRemoteResourceSnapshot({ reason: "startup", ...dummyCallbacks }),
		).rejects.toThrow("remote resource view not bootstrapped");
	});

	test("local mode returns undefined without a provider", async () => {
		withEnv("local");
		clearAllRegistries();
		await expect(kBridge.prepareRemoteResourceSnapshot({ reason: "startup" })).resolves.toBeUndefined();
		await expect(sBridge.prepareRemoteResourceSnapshot({ reason: "startup" })).resolves.toBeUndefined();
		await expect(libBridge.prepareRemoteResourceSnapshot({ reason: "startup" })).resolves.toBeUndefined();
		await expect(kBridge.refreshRemoteResourceSnapshot({ reason: "startup", ...dummyCallbacks })).resolves.toBeUndefined();
	});

	test("a stale key returns an empty error snapshot instead of the stale snapshot", async () => {
		withEnv("devhost");
		clearAllRegistries();
		const provider = makeFakeProvider({
			prepare: async () => makeSnapshot("/srv/a", "otherhost"),
		});
		kBridge.registerRemoteResourceProvider(provider);
		kBridge.registerRemoteResourceRuntimeHooks({ prepareCallbacks: () => dummyCallbacks });

		const snapshot = await kBridge.prepareRemoteResourceSnapshot({
			reason: "startup",
			target: { host: "devhost", cwd: "/srv/a" },
		});
		expect(snapshot.error).toBeTruthy();
		expect(snapshot.skills).toEqual([]);
		expect(snapshot.contextFiles).toEqual([]);
		expect(snapshot.skillContents.size).toBe(0);
		expect(snapshot.projectResourcesPresent).toBe(false);
		expect(snapshot.remoteAllowedRoots).toEqual([]);
		expect(snapshot.remoteAllowedFiles).toEqual([]);
		expect(provider.calls.invalidate.length).toBeGreaterThan(0);
	});

	test("refresh with explicit callbacks returns a well-keyed provider snapshot", async () => {
		withEnv("devhost");
		clearAllRegistries();
		const provider = makeFakeProvider();
		sBridge.registerRemoteResourceProvider(provider);
		const snapshot = await sBridge.refreshRemoteResourceSnapshot({ reason: "reload", ...dummyCallbacks });
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.key).toBe("remote\u0000devhost\u0000/srv/a");
		expect(provider.calls.prepare).toHaveLength(1);
	});
});

describe("shared parsers", () => {
	test("parseSkillContent parses a valid SKILL.md in K and S", () => {
		const content = "---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n";
		for (const [mod, name] of [
			[kSkills, "K"],
			[sSkills, "S"],
		] as const) {
			const result = mod.parseSkillContent("/srv/a/demo/SKILL.md", content, {
				source: "local",
				scope: "project",
				baseDir: "/srv/a/demo",
			});
			expect(result.skill?.name, name).toBe("demo-skill");
			expect(result.skill?.description, name).toBe("Demo skill.");
			expect(result.skill?.baseDir, name).toBe("/srv/a/demo");
			expect(result.diagnostics, name).toEqual([]);
		}
	});

	test("parseSkillContent returns null with a diagnostic for a description-less SKILL.md", () => {
		const content = "---\nname: demo-skill\n---\n# Demo\n";
		for (const mod of [kSkills, sSkills]) {
			const result = mod.parseSkillContent("/srv/a/demo/SKILL.md", content, { source: "local" });
			expect(result.skill).toBeNull();
			expect(result.diagnostics.length).toBeGreaterThan(0);
		}
	});

	test("ignoreRulesFromContent prefixes rules and skips comments/blank lines", () => {
		expect(kPackage.ignoreRulesFromContent("foo.txt\n# comment\n\n!keep.txt\n", "")).toEqual([
			"foo.txt",
			"!keep.txt",
		]);
		expect(sPackage.ignoreRulesFromContent("foo.txt\n# comment\n\n!keep.txt\n", "")).toEqual(["foo.txt", "!keep.txt"]);
	});

	test("ignoreRulesFromContent preserves each runtime's prefix behavior", () => {
		expect(kPackage.ignoreRulesFromContent("foo.txt\n", "sub/")).toEqual(["sub/**/foo.txt"]);
		expect(sPackage.ignoreRulesFromContent("foo.txt\n", "sub/")).toEqual(["sub/foo.txt"]);
	});
});

describe("SettingsManager local-A containment", () => {
	function fixture(): { root: string; cwd: string; agentDir: string } {
		const root = makeTempRoot();
		const cwd = join(root, "projectA");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		return { root, cwd, agentDir };
	}

	for (const name of ["K", "S"] as const) {
		test(`${name}: create in remote mode loads no project settings`, () => {
			const mod = name === "K" ? kSettings : sSettings;
			withEnv("devhost");
			const { root, cwd, agentDir } = fixture();
			try {
				writeJson(join(agentDir, "settings.json"), { defaultProvider: "global-provider" });
				writeJson(join(cwd, ".pi", "settings.json"), {
					defaultProvider: "a-provider",
					packages: ["npm:a-only"],
				});
				const manager = mod.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
				expect(manager.isProjectTrusted()).toBe(false);
				expect(manager.getProjectSettings()).toEqual({});
				expect(manager.getSettings().defaultProvider).toBe("global-provider");
				expect(manager.drainErrors().filter((e: { scope: string }) => e.scope === "project")).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: create in remote mode does not surface a malformed project file`, () => {
			const mod = name === "K" ? kSettings : sSettings;
			withEnv("devhost");
			const { root, cwd, agentDir } = fixture();
			try {
				writeJson(join(agentDir, "settings.json"), {});
				writeFileSync(join(cwd, ".pi", "settings.json"), "{ not json");
				const manager = mod.SettingsManager.create(cwd, agentDir);
				expect(manager.isProjectTrusted()).toBe(false);
				expect(manager.drainErrors().filter((e: { scope: string }) => e.scope === "project")).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: reload in remote mode clears project settings and loads global only`, async () => {
			const mod = name === "K" ? kSettings : sSettings;
			withEnv(undefined);
			const { root, cwd, agentDir } = fixture();
			try {
				writeJson(join(agentDir, "settings.json"), { defaultProvider: "global-provider" });
				writeJson(join(cwd, ".pi", "settings.json"), { defaultProvider: "a-provider" });
				const manager = mod.SettingsManager.create(cwd, agentDir);
				expect(manager.getProjectSettings().defaultProvider).toBe("a-provider");

				withEnv("devhost");
				writeFileSync(join(cwd, ".pi", "settings.json"), "{ not json");
				await manager.reload();
				expect(manager.isProjectTrusted()).toBe(false);
				expect(manager.getProjectSettings()).toEqual({});
				expect(manager.getSettings().defaultProvider).toBe("global-provider");
				expect(manager.drainErrors().filter((e: { scope: string }) => e.scope === "project")).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: setProjectTrusted(true) in remote mode stays untrusted and reads nothing`, () => {
			const mod = name === "K" ? kSettings : sSettings;
			withEnv("devhost");
			const { root, cwd, agentDir } = fixture();
			try {
				writeJson(join(agentDir, "settings.json"), {});
				writeFileSync(join(cwd, ".pi", "settings.json"), "{ not json");
				const manager = mod.SettingsManager.create(cwd, agentDir);
				manager.setProjectTrusted(true);
				expect(manager.isProjectTrusted()).toBe(false);
				expect(manager.getProjectSettings()).toEqual({});
				expect(manager.drainErrors().filter((e: { scope: string }) => e.scope === "project")).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: local mode still loads project settings (control)`, () => {
			const mod = name === "K" ? kSettings : sSettings;
			withEnv("local");
			const { root, cwd, agentDir } = fixture();
			try {
				writeJson(join(agentDir, "settings.json"), {});
				writeJson(join(cwd, ".pi", "settings.json"), { defaultProvider: "a-provider" });
				const manager = mod.SettingsManager.create(cwd, agentDir);
				expect(manager.isProjectTrusted()).toBe(true);
				expect(manager.getProjectSettings().defaultProvider).toBe("a-provider");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});

describe("hasTrustRequiringProjectResources local-A containment", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: remote mode does not walk local A resources`, () => {
			const mod = name === "K" ? kTrust : sTrust;
			withEnv("devhost");
			clearAllRegistries();
			const root = makeTempRoot();
			try {
				mkdirSync(join(root, ".pi"), { recursive: true });
				writeFileSync(join(root, ".pi", "settings.json"), "{}");
				expect(mod.hasTrustRequiringProjectResources(root)).toBe(false);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: remote mode answers from the provider snapshot`, () => {
			const mod = name === "K" ? kTrust : sTrust;
			withEnv("devhost");
			clearAllRegistries();
			const provider = makeFakeProvider({ current: () => makeSnapshot("/srv/a", "devhost", { projectResourcesPresent: true }) });
			kBridge.registerRemoteResourceProvider(provider);
			expect(mod.hasTrustRequiringProjectResources("/some/local/path")).toBe(true);
			kBridge.clearRemoteResourceProvider();
			expect(mod.hasTrustRequiringProjectResources("/some/local/path")).toBe(false);
		});

		test(`${name}: local mode still detects project resources (control)`, () => {
			const mod = name === "K" ? kTrust : sTrust;
			withEnv("local");
			const root = makeTempRoot();
			try {
				mkdirSync(join(root, ".pi"), { recursive: true });
				writeFileSync(join(root, ".pi", "settings.json"), "{}");
				expect(mod.hasTrustRequiringProjectResources(root)).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});

describe("PackageManager local-A containment", () => {
	function fixture(): { root: string; cwd: string; agentDir: string } {
		const root = makeTempRoot();
		const cwd = join(root, "projectA");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".pi", "a-pkg", "extensions"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "a-pkg", "skills"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(cwd, ".pi", "a-pkg", "extensions", "a-ext.ts"), "export {};\n");
		writeFileSync(join(cwd, ".pi", "a-pkg", "skills", "a-pkg-skill.md"), "# A pkg skill\n");
		writeFileSync(join(cwd, ".pi", "a-skill.md"), "# A skill\n");
		writeFileSync(join(agentDir, "global-skill.md"), "# Global skill\n");
		writeJson(join(cwd, ".pi", "settings.json"), { packages: ["./a-pkg"], skills: ["./a-skill.md"] });
		writeJson(join(agentDir, "settings.json"), { skills: ["./global-skill.md"] });
		return { root, cwd, agentDir };
	}

	for (const name of ["K", "S"] as const) {
		test(`${name}: resolve in remote mode excludes project A packages and skills`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			savedEnv.offline = process.env.PI_OFFLINE;
			setOffline("1");
			const { root, cwd, agentDir } = fixture();
			try {
				withEnv(undefined);
				const manager = settingsMod.SettingsManager.create(cwd, agentDir);
				withEnv("devhost");
				const pm = new packageMod.DefaultPackageManager({ cwd, agentDir, settingsManager: manager });
				const resolved = await pm.resolve();
				const paths = [...resolved.extensions, ...resolved.skills, ...resolved.prompts, ...resolved.themes].map(
					(r: { path: string }) => r.path,
				);
				expect(paths.some((p) => p.includes("a-pkg"))).toBe(false);
				expect(paths.some((p) => p.includes("a-skill.md"))).toBe(false);
				expect(paths.some((p) => p.includes("global-skill.md"))).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: resolve in local mode includes project A resources (control)`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			savedEnv.offline = process.env.PI_OFFLINE;
			setOffline("1");
			const { root, cwd, agentDir } = fixture();
			try {
				withEnv("local");
				const manager = settingsMod.SettingsManager.create(cwd, agentDir);
				const pm = new packageMod.DefaultPackageManager({ cwd, agentDir, settingsManager: manager });
				const resolved = await pm.resolve();
				const paths = [...resolved.extensions, ...resolved.skills].map((r: { path: string }) => r.path);
				expect(paths.some((p) => p.includes("a-pkg"))).toBe(true);
				expect(paths.some((p) => p.includes("a-skill.md"))).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});

describe("snapshot hardening (reviewer warnings)", () => {
	for (const name of ["K", "S", "lib"] as const) {
		test(`${name}: provider.prepare throwing returns an empty error snapshot`, async () => {
			const bridge = name === "K" ? kBridge : name === "S" ? sBridge : libBridge;
			withEnv("devhost");
			clearAllRegistries();
			const provider = makeFakeProvider({
				prepare: async () => {
					throw new Error("prepare boom");
				},
			});
			bridge.registerRemoteResourceProvider(provider);
			bridge.registerRemoteResourceRuntimeHooks({ prepareCallbacks: () => dummyCallbacks });
			const viaRefresh = await bridge.refreshRemoteResourceSnapshot({ reason: "reload", ...dummyCallbacks });
			expect(viaRefresh?.error).toBe("prepare boom");
			expect(viaRefresh?.skills).toEqual([]);
			expect(viaRefresh?.contextFiles).toEqual([]);
			expect(viaRefresh?.skillContents).toBeInstanceOf(Map);
			expect(viaRefresh?.skillContents.size).toBe(0);
			expect(viaRefresh?.projectResourcesPresent).toBe(false);
			expect(viaRefresh?.remoteAllowedRoots).toEqual([]);
			expect(viaRefresh?.remoteAllowedFiles).toEqual([]);
			const viaPrepare = await bridge.prepareRemoteResourceSnapshot({ reason: "startup" });
			expect(viaPrepare?.error).toBe("prepare boom");
		});

		test(`${name}: invalid prepare results become empty error snapshots, never a raw TypeError`, async () => {
			const bridge = name === "K" ? kBridge : name === "S" ? sBridge : libBridge;
			const valid = makeSnapshot("/srv/a", "devhost");
			const invalidResults: unknown[] = [
				undefined,
				null,
				"nope",
				42,
				{},
				{ ...valid, key: 123 },
				{ ...valid, cwd: 123 },
				{ ...valid, skills: {} },
				{ ...valid, contextFiles: "nope" },
				{ ...valid, skillContents: {} },
				{ ...valid, diagnostics: "nope" },
				{ ...valid, remoteAllowedRoots: "nope" },
				{ ...valid, remoteAllowedFiles: {} },
				{ ...valid, projectResourcesPresent: "yes" },
			];
			for (const invalid of invalidResults) {
				withEnv("devhost");
				clearAllRegistries();
				const provider = makeFakeProvider({ prepare: async () => invalid });
				bridge.registerRemoteResourceProvider(provider);
				const snapshot = await bridge.refreshRemoteResourceSnapshot({ reason: "reload", ...dummyCallbacks });
				expect(snapshot?.error, JSON.stringify(invalid)).toBe("invalid remote resource snapshot");
				expect(snapshot?.skills, JSON.stringify(invalid)).toEqual([]);
				expect(snapshot?.skillContents, JSON.stringify(invalid)).toBeInstanceOf(Map);
				expect(provider.calls.invalidate, JSON.stringify(invalid)).toEqual(["invalid remote resource snapshot"]);
			}
		});

		test(`${name}: throwing provider.currentCwd returns an error snapshot instead of rejecting`, async () => {
			const bridge = name === "K" ? kBridge : name === "S" ? sBridge : libBridge;
			withEnv("devhost");
			clearAllRegistries();
			const provider = makeFakeProvider({
				currentCwd: () => {
					throw new Error("cwd boom");
				},
			});
			bridge.registerRemoteResourceProvider(provider);
			const snapshot = await bridge.refreshRemoteResourceSnapshot({ reason: "reload", ...dummyCallbacks });
			expect(snapshot?.error).toBe("cwd boom");
			expect(snapshot?.skills).toEqual([]);
			expect(provider.calls.prepare).toEqual([]);
			expect(provider.calls.invalidate).toEqual(["cwd boom"]);
		});


		test(`${name}: throwing invalidate does not escape refresh error handling`, async () => {
			const bridge = name === "K" ? kBridge : name === "S" ? sBridge : libBridge;
			withEnv("devhost");
			clearAllRegistries();
			const provider = makeFakeProvider({
				prepare: async () => {
					throw new Error("prepare boom");
				},
				invalidate: () => {
					throw new Error("invalidate boom");
				},
			});
			bridge.registerRemoteResourceProvider(provider);
			const snapshot = await bridge.refreshRemoteResourceSnapshot({ reason: "reload", ...dummyCallbacks });
			expect(snapshot?.error).toBe("prepare boom");
			expect(snapshot?.skills).toEqual([]);

			clearAllRegistries();
			const staleProvider = makeFakeProvider({
				prepare: async () => makeSnapshot("/srv/a", "otherhost"),
				invalidate: () => {
					throw new Error("invalidate boom");
				},
			});
			bridge.registerRemoteResourceProvider(staleProvider);
			const stale = await bridge.refreshRemoteResourceSnapshot({
				reason: "reload",
				target: { host: "devhost", cwd: "/srv/a" },
				...dummyCallbacks,
			});
			expect(stale?.error).toBe("stale remote resource snapshot");
			expect(stale?.skills).toEqual([]);
		});

		test(`${name}: throwing invalidate does not escape invalidateRemoteResourceSnapshot`, () => {
			const bridge = name === "K" ? kBridge : name === "S" ? sBridge : libBridge;
			clearAllRegistries();
			bridge.registerRemoteResourceProvider(
				makeFakeProvider({
					invalidate: () => {
						throw new Error("invalidate boom");
				},
				}),
			);
			expect(() => bridge.invalidateRemoteResourceSnapshot("boom")).not.toThrow();
		});

		test(`${name}: prepare/refresh with explicit target while PI_REMOTE_ENV is local`, async () => {
			const bridge = name === "K" ? kBridge : name === "S" ? sBridge : libBridge;
			withEnv("local");
			clearAllRegistries();
			const provider = makeFakeProvider();
			bridge.registerRemoteResourceProvider(provider);
			bridge.registerRemoteResourceRuntimeHooks({ prepareCallbacks: () => dummyCallbacks });
			const prepared = await bridge.prepareRemoteResourceSnapshot({
				reason: "startup",
				target: { host: "devhost", cwd: "/srv/a" },
			});
			expect(prepared?.error).toBeUndefined();
			expect(prepared?.key).toBe("remote\u0000devhost\u0000/srv/a");
			const refreshed = await bridge.refreshRemoteResourceSnapshot({
				reason: "reload",
				target: { host: "devhost", cwd: "/srv/a" },
				...dummyCallbacks,
			});
			expect(refreshed?.error).toBeUndefined();
			expect(refreshed?.key).toBe("remote\u0000devhost\u0000/srv/a");
			clearAllRegistries();
			await expect(
				bridge.prepareRemoteResourceSnapshot({
					reason: "startup",
					target: { host: "devhost", cwd: "/srv/a" },
				}),
			).rejects.toThrow("remote resource view not bootstrapped");
		});
	}

	test("withEnv preserves the original PI_REMOTE_ENV across nested calls", () => {
		process.env.PI_REMOTE_ENV = "orig-keep";
		withEnv("devhost");
		expect(process.env.PI_REMOTE_ENV).toBe("devhost");
		withEnv("local");
		expect(process.env.PI_REMOTE_ENV).toBe("local");
		expect(savedEnv.remote).toBe("orig-keep");
		setRemoteEnv(savedEnv.remote);
		expect(process.env.PI_REMOTE_ENV).toBe("orig-keep");
	});
});

describe("parseSkillContent object-form source overrides", () => {
	test("explicit baseDir different from dirname wins for skill.baseDir and sourceInfo.baseDir", () => {
		const content = "---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n";
		for (const [mod, name] of [
			[kSkills, "K"],
			[sSkills, "S"],
		] as const) {
			const result = mod.parseSkillContent("/srv/a/demo/SKILL.md", content, {
				source: "local",
				baseDir: "/explicit/base",
			});
			expect(result.skill?.baseDir, name).toBe("/explicit/base");
			expect(result.skill?.sourceInfo?.baseDir, name).toBe("/explicit/base");
			expect(result.skill?.name, name).toBe("demo-skill");
		}
	});

	test("explicit scope/origin/baseDir overrides are honoured", () => {
		const content = "---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n";
		for (const [mod, name] of [
			[kSkills, "K"],
			[sSkills, "S"],
		] as const) {
			const result = mod.parseSkillContent("/srv/a/demo/SKILL.md", content, {
				source: "local",
				scope: "temporary",
				origin: "package",
				baseDir: "/explicit/base",
			});
			expect(result.skill?.baseDir, name).toBe("/explicit/base");
			expect(result.skill?.sourceInfo?.baseDir, name).toBe("/explicit/base");
			expect(result.skill?.sourceInfo?.scope, name).toBe("temporary");
			expect(result.skill?.sourceInfo?.origin, name).toBe("package");
		}
	});

	test("object form without baseDir keeps dirname as baseDir but honours scope", () => {
		const content = "---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n";
		for (const [mod, name] of [
			[kSkills, "K"],
			[sSkills, "S"],
		] as const) {
			const result = mod.parseSkillContent("/srv/a/demo/SKILL.md", content, {
				source: "user",
				scope: "project",
			});
			expect(result.skill?.baseDir, name).toBe("/srv/a/demo");
			expect(result.skill?.sourceInfo?.baseDir, name).toBe("/srv/a/demo");
			expect(result.skill?.sourceInfo?.scope, name).toBe("project");
		}
	});
});

describe("PackageManager provider gating (reviewer warnings)", () => {
	function fixture(): { root: string; cwd: string; agentDir: string } {
		const root = makeTempRoot();
		const cwd = join(root, "projectA");
		const agentDir = join(root, "agent");
		mkdirSync(join(cwd, ".pi", "pkg", "extensions"), { recursive: true });
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "pkg", "extensions", "pkg-ext.ts"), "export {};\n");
		writeFileSync(join(agentDir, "extensions", "global-ext.ts"), "export {};\n");
		return { root, cwd, agentDir };
	}

	function makePackageManager(packageMod: AnyModule, settingsMod: AnyModule, cwd: string, agentDir: string) {
		withEnv(undefined);
		const manager = settingsMod.SettingsManager.create(cwd, agentDir);
		return new packageMod.DefaultPackageManager({ cwd, agentDir, settingsManager: manager });
	}

	function writeGlobalPackages(agentDir: string, packages: string[]): void {
		writeJson(join(agentDir, "settings.json"), { packages });
	}

	function makeNpmPackage(agentDir: string, name: string): string {
		const dir = join(agentDir, "npm", "node_modules", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "ext.ts"), "export {};\n");
		writeJson(join(dir, "package.json"), { name, version: "1.0.0", pi: { extensions: ["./ext.ts"] } });
		return dir;
	}

	function allowsAgentDir(agentDir: string) {
		return (path: string): boolean => path === agentDir || path.startsWith(`${agentDir}/`);
	}

	for (const name of ["K", "S"] as const) {
		test(`${name}: provider denial of npm/git install paths skips installMissing before version/exists checks`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			savedEnv.offline = process.env.PI_OFFLINE;
			setOffline(undefined);
			const { root, cwd, agentDir } = fixture();
			try {
				writeGlobalPackages(agentDir, ["npm:denied-pkg@1.0.0", "git:https://github.com/example/denied-repo"]);
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				const allowCalls: string[] = [];
				const provider = makeFakeProvider({
					allowLocalResource: (path: string) => {
						allowCalls.push(path);
						return false;
					},
				});
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(provider);
				const onMissingCalls: string[] = [];
				const resolved = await pm.resolve(async (source: string) => {
					onMissingCalls.push(source);
					return "skip" as const;
				});
				expect(onMissingCalls).toEqual([]);
				expect(resolved.extensions).toEqual([]);
				expect(allowCalls.some((p) => p.includes("denied-pkg"))).toBe(true);
				expect(allowCalls.some((p) => p.includes("denied-repo"))).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: provider denial prevents a pre-existing npm package from being collected`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			const { root, cwd, agentDir } = fixture();
			try {
				writeGlobalPackages(agentDir, ["npm:denied-pkg@1.0.0"]);
				makeNpmPackage(agentDir, "denied-pkg");
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(makeFakeProvider({ allowLocalResource: () => false }));
				const resolved = await pm.resolve();
				expect(resolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("denied-pkg"))).toBe(false);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: allowed npm package is collected and its root is registered as global`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			const { root, cwd, agentDir } = fixture();
			try {
				writeGlobalPackages(agentDir, ["npm:allowed-pkg@1.0.0"]);
				const installedPath = makeNpmPackage(agentDir, "allowed-pkg");
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				const registered: string[] = [];
				const provider = makeFakeProvider({
					allowLocalResource: allowsAgentDir(agentDir),
					registerGlobalResourceRoot: (root: string) => {
						registered.push(root);
					},
				});
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(provider);
				const resolved = await pm.resolve();
				expect(resolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("allowed-pkg"))).toBe(true);
				expect(registered).toContain(installedPath);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: split-allow npm: managed candidate allowed but legacy global install denied is not collected`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			savedEnv.offline = process.env.PI_OFFLINE;
			setOffline(undefined);
			const { root, cwd, agentDir } = fixture();
			try {
				const legacyRoot = join(root, "global", "node_modules");
				const legacyDir = join(legacyRoot, "split-pkg");
				mkdirSync(legacyDir, { recursive: true });
				writeFileSync(join(legacyDir, "ext.ts"), "export {};\n");
				writeJson(join(legacyDir, "package.json"), { name: "split-pkg", version: "1.0.0", pi: { extensions: ["./ext.ts"] } });
				writeGlobalPackages(agentDir, ["npm:split-pkg@1.0.0"]);
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				// Stub global-root discovery to a known legacy root (package
				// manager "npm" short-circuits the pnpm subprocess), so the
				// test exercises the gate on the legacy candidate, not a real
				// `npm root -g` run.
				(pm as any).getPackageManagerName = () => "npm";
				(pm as any).getGlobalNpmRoot = () => legacyRoot;
				const allowCalls: string[] = [];
				const provider = makeFakeProvider({
					allowLocalResource: (path: string) => {
						allowCalls.push(path);
						return path === agentDir || path.startsWith(`${agentDir}/`);
					},
				});
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(provider);
				const onMissingCalls: string[] = [];
				const resolved = await pm.resolve(async (source: string) => {
					onMissingCalls.push(source);
					return "skip" as const;
				});
				// The denied legacy install is never collected; the allowed
				// managed candidate is missing, so installMissing is consulted
				// for the managed path (not the legacy one).
				expect(onMissingCalls).toEqual(["npm:split-pkg@1.0.0"]);
				expect(resolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("split-pkg"))).toBe(false);
				expect(allowCalls).toContain(join(agentDir, "npm", "node_modules", "split-pkg"));
				expect(allowCalls).toContain(legacyDir);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: split-allow npm: allowed legacy global install is still collected`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			const { root, cwd, agentDir } = fixture();
			try {
				const legacyRoot = join(root, "global", "node_modules");
				const legacyDir = join(legacyRoot, "split-pkg");
				mkdirSync(legacyDir, { recursive: true });
				writeFileSync(join(legacyDir, "ext.ts"), "export {};\n");
				writeJson(join(legacyDir, "package.json"), { name: "split-pkg", version: "1.0.0", pi: { extensions: ["./ext.ts"] } });
				writeGlobalPackages(agentDir, ["npm:split-pkg@1.0.0"]);
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				(pm as any).getPackageManagerName = () => "npm";
				(pm as any).getGlobalNpmRoot = () => legacyRoot;
				const allowCalls: string[] = [];
				const provider = makeFakeProvider({
					allowLocalResource: (path: string) => {
						allowCalls.push(path);
						return (
							path === agentDir ||
							path.startsWith(`${agentDir}/`) ||
							path === legacyRoot ||
							path.startsWith(`${legacyRoot}/`)
						);
					},
				});
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(provider);
				const onMissingCalls: string[] = [];
				const resolved = await pm.resolve(async (source: string) => {
					onMissingCalls.push(source);
					return "skip" as const;
				});
				expect(onMissingCalls).toEqual([]);
				expect(resolved.extensions.map((r: { path: string }) => r.path)).toContain(join(legacyDir, "ext.ts"));
				expect(allowCalls).toContain(legacyDir);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});


		test(`${name}: denied npm package registers no global resource root`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			const { root, cwd, agentDir } = fixture();
			try {
				writeGlobalPackages(agentDir, ["npm:denied-pkg@1.0.0"]);
				makeNpmPackage(agentDir, "denied-pkg");
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				const registered: string[] = [];
				const provider = makeFakeProvider({
					allowLocalResource: () => false,
					registerGlobalResourceRoot: (root: string) => {
						registered.push(root);
					},
				});
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(provider);
				await pm.resolve();
				expect(registered).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: resolveExtensionSources excludes local-scope sources in remote mode`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			const { root, cwd, agentDir } = fixture();
			try {
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(makeFakeProvider({ allowLocalResource: () => true }));
				const localScope = await pm.resolveExtensionSources([join(cwd, ".pi", "pkg")], { local: true });
				expect(localScope.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("pkg-ext"))).toBe(false);
				clearAllRegistries();
				kBridge.registerRemoteResourceProvider(makeFakeProvider({ allowLocalResource: () => false }));
				const defaultScope = await pm.resolveExtensionSources([join(cwd, ".pi", "pkg")]);
				expect(defaultScope.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("pkg-ext"))).toBe(false);
				withEnv("local");
				const localControl = await pm.resolveExtensionSources([join(cwd, ".pi", "pkg")], { local: true });
				expect(localControl.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("pkg-ext"))).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: no-provider fallback allows agentDir but denies local-A paths`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			const { root, cwd, agentDir } = fixture();
			try {
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				withEnv("devhost");
				clearAllRegistries();
				const globalResolved = await pm.resolveExtensionSources([join(agentDir, "extensions", "global-ext.ts")]);
				expect(globalResolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("global-ext"))).toBe(true);
				const localResolved = await pm.resolveExtensionSources([join(cwd, ".pi", "pkg", "extensions", "pkg-ext.ts")]);
				expect(localResolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("pkg-ext"))).toBe(false);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test(`${name}: auto-discovery does not walk a provider-denied user extensions dir`, async () => {
			const settingsMod = name === "K" ? kSettings : sSettings;
			const packageMod = name === "K" ? kPackage : sPackage;
			const { root, cwd, agentDir } = fixture();
			try {
				mkdirSync(join(agentDir, "extensions"), { recursive: true });
				writeFileSync(join(agentDir, "extensions", "ext-a.ts"), "export {};\n");
				writeFileSync(join(agentDir, "extensions", "ext-b.ts"), "export {};\n");
				const pm = makePackageManager(packageMod, settingsMod, cwd, agentDir);
				withEnv("devhost");
				kBridge.registerRemoteResourceProvider(
					makeFakeProvider({ allowLocalResource: (path: string) => path !== join(agentDir, "extensions") }),
				);
				const resolved = await pm.resolve();
				expect(resolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("ext-a"))).toBe(false);
				expect(resolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("ext-b"))).toBe(false);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	// K-only: S getGitInstallPath is pure (no earlier-port probing), so only
	// K can return an earlier-port checkout. The primary candidate is
	// agentDir/git/github.com+8443/...; the earlier checkout is
	// agentDir/git/github.com/... with a port-bearing origin URL.
	function makeEarlierGitCheckout(agentDir: string, name = "earlier-repo"): string {
		const earlierDir = join(agentDir, "git", "github.com", "example", name);
		mkdirSync(join(earlierDir, ".git"), { recursive: true });
		mkdirSync(join(earlierDir, "extensions"), { recursive: true });
		writeFileSync(
			join(earlierDir, ".git", "config"),
			'[remote "origin"]\n\turl = https://github.com:8443/example/earlier-repo\n',
		);
		writeFileSync(join(earlierDir, "extensions", "ext.ts"), "export {};\n");
		writeJson(join(earlierDir, "package.json"), { name, version: "1.0.0", pi: { extensions: ["./extensions/ext.ts"] } });
		return earlierDir;
	}

	test("K: split-allow git: primary candidate allowed but earlier-port checkout denied is not collected", async () => {
		savedEnv.offline = process.env.PI_OFFLINE;
		setOffline(undefined);
		const { root, cwd, agentDir } = fixture();
		try {
			const earlierDir = makeEarlierGitCheckout(agentDir);
			writeGlobalPackages(agentDir, ["git:https://github.com:8443/example/earlier-repo"]);
			const pm = makePackageManager(kPackage, kSettings, cwd, agentDir);
			const allowCalls: string[] = [];
			const provider = makeFakeProvider({
				allowLocalResource: (path: string) => {
					allowCalls.push(path);
					return (path === agentDir || path.startsWith(`${agentDir}/`)) && !path.startsWith(`${earlierDir}/`) && path !== earlierDir;
				},
			});
			withEnv("devhost");
			kBridge.registerRemoteResourceProvider(provider);
			const onMissingCalls: string[] = [];
			const resolved = await pm.resolve(async (source: string) => {
				onMissingCalls.push(source);
				return "skip" as const;
			});
			expect(onMissingCalls).toEqual(["git:https://github.com:8443/example/earlier-repo"]);
			expect(resolved.extensions.map((r: { path: string }) => r.path).some((p) => p.includes("earlier-repo"))).toBe(false);
			expect(allowCalls).toContain(join(agentDir, "git", "github.com+8443", "example", "earlier-repo"));
			expect(allowCalls).toContain(earlierDir);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("K: split-allow git: allowed earlier-port checkout is still collected", async () => {
		const { root, cwd, agentDir } = fixture();
		try {
			const earlierDir = makeEarlierGitCheckout(agentDir);
			writeGlobalPackages(agentDir, ["git:https://github.com:8443/example/earlier-repo"]);
			const pm = makePackageManager(kPackage, kSettings, cwd, agentDir);
			const allowCalls: string[] = [];
			const provider = makeFakeProvider({
				allowLocalResource: (path: string) => {
					allowCalls.push(path);
					return allowsAgentDir(agentDir)(path);
				},
			});
			withEnv("devhost");
			kBridge.registerRemoteResourceProvider(provider);
			const onMissingCalls: string[] = [];
			const resolved = await pm.resolve(async (source: string) => {
				onMissingCalls.push(source);
				return "skip" as const;
			});
			expect(onMissingCalls).toEqual([]);
			expect(resolved.extensions.map((r: { path: string }) => r.path)).toContain(join(earlierDir, "extensions", "ext.ts"));
			expect(allowCalls).toContain(earlierDir);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});


});

describe("bridge API exported from package roots", () => {
	const expected = [
		"REMOTE_RESOURCE_VIEW_SYMBOL",
		"clearRemoteResourceProvider",
		"clearRemoteResourceRuntimeHooks",
		"commitRemoteResourceSnapshot",
		"createRemoteResourceErrorSnapshot",
		"getRemoteResourceProvider",
		"getRemoteResourceRuntimeHooks",
		"getRemoteResourceSnapshot",
		"invalidateRemoteResourceSnapshot",
		"isRemoteResourceMode",
		"isRemoteResourceSnapshotFor",
		"makeRemoteResourceSnapshotKey",
		"prepareRemoteResourceSnapshot",
		"refreshRemoteResourceSnapshot",
		"registerRemoteResourceProvider",
		"registerRemoteResourceRuntimeHooks",
	] as const;

	test("K src/index.ts and S dist/index.js + dist/core/index.js export the bridge API", async () => {
		for (const [path, name] of [
			["/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/index.ts", "K"],
			[`${S_ROOT}/../index.js`, "S package root"],
			[`${S_ROOT}/index.js`, "S core index"],
		] as const) {
			const mod = (await loadModule(path)) as AnyModule;
			for (const key of expected) {
				expect(mod[key], `${name} export ${key}`).toBeDefined();
			}
		}
	});
});
