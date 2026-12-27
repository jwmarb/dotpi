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
	setOffline(savedEnv.offline);
	clearAllRegistries();
});

function withEnv(value: string | undefined): void {
	savedEnv.remote = process.env.PI_REMOTE_ENV;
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
