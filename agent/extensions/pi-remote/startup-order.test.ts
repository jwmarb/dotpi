/**
 * Task 4 startup order: remote bootstrap before `session_start`, fail-closed
 * provider gating, `includeAncestors: false`, `extendResources` guards, and
 * K/S resource-loader parity using each runtime's actual APIs.
 *
 * Run from the repo root:
 *   PI_CODING_AGENT_DIR="$PWD/agent" bun test agent/extensions/pi-remote/startup-order.test.ts
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";

const K_ROOT = "/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/core";
const S_ROOT = "/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent/dist/core";
const INDEX_TS = "/home/joseph/.pi/.worktrees/remote-resource-view/agent/extensions/pi-remote/index.ts";

type AnyModule = Record<string, any>;
type AnyLoader = Record<string, any>;

let kLoader: AnyModule;
let sLoader: AnyModule;
let kBridge: AnyModule;
let sBridge: AnyModule;
let kSession: AnyModule;
let sSession: AnyModule;
let remoteEnvLib: AnyModule;
let piRemoteIndex: AnyModule;
let remoteTunnelLib: AnyModule;

const savedRemoteEnv: string | undefined = process.env.PI_REMOTE_ENV;

function setRemoteEnv(value: string | undefined): void {
	if (value === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = value;
}

function clearRegistries(): void {
	for (const bridge of [kBridge, sBridge]) {
		bridge?.clearRemoteResourceProvider?.();
		bridge?.clearRemoteResourceRuntimeHooks?.();
	}
}

beforeAll(async () => {
	kLoader = await import(`${K_ROOT}/resource-loader.ts`);
	sLoader = await import(`${S_ROOT}/resource-loader.js`);
	kBridge = await import(`${K_ROOT}/remote-resource-bridge.ts`);
	sBridge = await import(`${S_ROOT}/remote-resource-bridge.js`);
	kSession = await import(`${K_ROOT}/agent-session.ts`);
	sSession = await import(`${S_ROOT}/agent-session.js`);
	remoteEnvLib = await import("../lib/remote-env.js");
	piRemoteIndex = await import(INDEX_TS);
	remoteTunnelLib = await import("../lib/remote-tunnel.js");
});

afterEach(() => {
	setRemoteEnv(savedRemoteEnv);
	clearRegistries();
});

function loaderModuleFor(name: "K" | "S"): AnyModule {
	return name === "K" ? kLoader : sLoader;
}
function bridgeFor(name: "K" | "S"): AnyModule {
	return name === "K" ? kBridge : sBridge;
}
function sessionModuleFor(name: "K" | "S"): AnyModule {
	return name === "K" ? kSession : sSession;
}

function skillContent(name: string, description: string): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;
}

function writeFile(path: string, content: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
}

interface Fixture {
	root: string;
	cwd: string;
	agentDir: string;
	aSkillPath: string;
	globalSkillPath: string;
	globalPromptPath: string;
	globalThemePath: string;
	aPromptPath: string;
	aThemePath: string;
}

function makeFixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "startup-order-"));
	const cwd = join(root, "a", "proj");
	const agentDir = join(root, "agent");
	writeFile(join(agentDir, "AGENTS.md"), "GLOBAL-CONTEXT");
	writeFile(join(root, "a", "AGENTS.md"), "PARENT-CONTEXT");
	writeFile(join(cwd, "AGENTS.md"), "A-CONTEXT");
	const globalSkillPath = join(agentDir, "skills", "global-skill", "SKILL.md");
	writeFile(globalSkillPath, skillContent("global-skill", "Global local skill."));
	const globalPromptPath = join(agentDir, "prompts", "global-prompt.md");
	writeFile(globalPromptPath, "---\ndescription: Global local prompt.\n---\nGlobal prompt body.\n");
	const globalThemePath = join(agentDir, "themes", "global-theme.json");
	// A bare {accent} theme fails token resolution; reuse the repo's real
	// tokyo-night theme (renamed) so the fixture is a loadable theme.
	const themeJson = JSON.parse(readFileSync(join(process.cwd(), "agent/themes/tokyo-night.json"), "utf-8")) as AnyModule;
	writeFile(globalThemePath, JSON.stringify({ ...themeJson, name: "global-theme" }));
	const aSkillPath = join(cwd, ".pi", "skills", "a-skill", "SKILL.md");
	writeFile(aSkillPath, skillContent("a-skill", "Project A skill."));
	const aPromptPath = join(cwd, ".pi", "prompts", "a-prompt.md");
	writeFile(aPromptPath, "---\ndescription: Project A prompt.\n---\nA prompt body.\n");
	const aThemePath = join(cwd, ".pi", "themes", "a-theme.json");
	writeFile(aThemePath, JSON.stringify({ name: "a-theme", colors: { accent: "#000000" } }));
	return { root, cwd, agentDir, aSkillPath, globalSkillPath, globalPromptPath, globalThemePath, aPromptPath, aThemePath };
}

function cleanup(fixture: Fixture): void {
	rmSync(fixture.root, { recursive: true, force: true });
}

interface FakeProvider {
	provider: AnyModule;
	calls: { prepareReasons: string[]; prepareInputs: AnyModule[]; invalidate: string[]; commit: AnyModule[] };
	currentSnapshot: () => AnyModule | undefined;
}

function makeFakeProvider(fixture: Fixture, options: { failPrepare?: string } = {}): FakeProvider {
	const calls: FakeProvider["calls"] = { prepareReasons: [], prepareInputs: [], invalidate: [], commit: [] };
	let current: AnyModule | undefined;
	const provider: AnyModule = {
		prepare: async (input: AnyModule) => {
			calls.prepareReasons.push(input.reason);
			calls.prepareInputs.push(input);
			if (options.failPrepare) throw new Error(options.failPrepare);
			const local = await input.loadLocal();
			const snapshot: AnyModule = {
				key: "remote\u0000devhost\u0000/srv/b/proj",
				cwd: "/srv/b/proj",
				skills: [
					...local.skills,
					{
						name: "b-skill",
						description: "Remote B skill.",
						filePath: "/srv/b/skills/b-skill/SKILL.md",
						baseDir: "/srv/b/skills/b-skill",
						sourceInfo: {},
						disableModelInvocation: false,
					},
				],
				contextFiles: [...local.contextFiles, { path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }],
				skillContents: new Map<string, string>(),
				diagnostics: local.diagnostics,
				projectResourcesPresent: true,
				remoteAllowedRoots: [],
				remoteAllowedFiles: [],
			};
			return snapshot;
		},
		current: () => current,
		commit: (snapshot: AnyModule) => {
			calls.commit.push(snapshot);
			current = snapshot;
		},
		invalidate: (reason: string) => {
			calls.invalidate.push(reason);
			current = kBridge.createRemoteResourceErrorSnapshot("/srv/b/proj", reason, "devhost");
		},
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => "/srv/b/proj",
		allowLocalResource: (p: string) => {
			const normalized = p.split(sep).join(sep);
			if (normalized === fixture.agentDir || normalized.startsWith(`${fixture.agentDir}${sep}`)) return true;
			const agentsHome = join(homedir(), ".agents");
			return normalized === agentsHome || normalized.startsWith(`${agentsHome}${sep}`);
		},
		registerGlobalResourceRoot: () => {},
	};
	return { provider, calls, currentSnapshot: () => current };
}

function makeLoader(
	loaderModule: AnyModule,
	fixture: Fixture,
	options: { extensionFactories?: unknown[] } = {},
): AnyLoader {
	return new loaderModule.DefaultResourceLoader({
		cwd: fixture.cwd,
		agentDir: fixture.agentDir,
		...(options.extensionFactories ? { extensionFactories: options.extensionFactories } : {}),
	});
}
function skillNames(loader: AnyLoader): string[] {
	return loader.getSkills().skills.map((s: AnyModule) => s.name);
}

function agentContexts(loader: AnyLoader): string[] {
	return loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content);
}

describe("loadProjectContextFiles includeAncestors (K and S)", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: includeAncestors:false reads only the global agent-dir context`, () => {
			const mod = loaderModuleFor(name);
			const fixture = makeFixture();
			try {
				const files = mod.loadProjectContextFiles({ cwd: fixture.cwd, agentDir: fixture.agentDir, includeAncestors: false });
				expect(files.map((f: AnyModule) => f.content), name).toEqual(["GLOBAL-CONTEXT"]);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: includeAncestors:true (and omitted) keep ancestor walk root-first`, () => {
			const mod = loaderModuleFor(name);
			const fixture = makeFixture();
			try {
				const explicit = mod.loadProjectContextFiles({ cwd: fixture.cwd, agentDir: fixture.agentDir, includeAncestors: true });
				expect(explicit.map((f: AnyModule) => f.content), name).toEqual(["GLOBAL-CONTEXT", "PARENT-CONTEXT", "A-CONTEXT"]);
				const omitted = mod.loadProjectContextFiles({ cwd: fixture.cwd, agentDir: fixture.agentDir });
				expect(omitted.map((f: AnyModule) => f.content), name).toEqual(["GLOBAL-CONTEXT", "PARENT-CONTEXT", "A-CONTEXT"]);
			} finally {
				cleanup(fixture);
			}
		});
	}
});

describe("remote startup bootstrap (K and S)", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: missing provider after the pre-pass fails closed before the main package/resource resolution`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				bridge.clearRemoteResourceProvider?.();
				const loader = makeLoader(loaderModule, fixture);
				let resolveCalls = 0;
				let preTrustCalls = 0;
				const pm = (loader as AnyLoader).packageManager;
				const originalResolve = pm.resolve.bind(pm);
				pm.resolve = (...args: unknown[]) => {
					resolveCalls++;
					return originalResolve(...args);
				};
				const originalPreTrust = loader.loadProjectTrustExtensions.bind(loader);
				loader.loadProjectTrustExtensions = (...args: unknown[]) => {
					preTrustCalls++;
					return originalPreTrust(...args);
				};
				await expect(loader.reload()).rejects.toThrow("remote resource view not bootstrapped");
				// The unconditional global-extension pre-pass runs first (it may
				// register a provider); only then does the fail-closed check throw,
				// before the main package/resource resolution. The pre-pass itself
				// resolves once, so exactly one resolve call proves reloadResources /
				// the shared body never ran.
				expect(preTrustCalls, name).toBe(1);
				expect(resolveCalls, name).toBe(1);
				expect(skillNames(loader), name).toEqual([]);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: extension factory registering a provider during the pre-pass bootstraps remote reload`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				bridge.clearRemoteResourceProvider?.();
				expect(bridge.getRemoteResourceProvider?.(), name).toBeUndefined();
				const { provider, calls } = makeFakeProvider(fixture);
				let factoryCalls = 0;
				const factory = (): void => {
					factoryCalls++;
					bridge.registerRemoteResourceProvider(provider);
				};
				const loader = makeLoader(loaderModule, fixture, { extensionFactories: [factory] });
				await loader.reload();
				// The factory ran only in the pre-pass (the final set reuses the
				// preloaded inline extension), and by then the provider existed.
				expect(factoryCalls, name).toBeGreaterThanOrEqual(1);
				expect(calls.prepareReasons, name).toEqual(["startup"]);
				expect(skillNames(loader), name).toContain("global-skill");
				expect(skillNames(loader), name).toContain("b-skill");
				expect(skillNames(loader), name).not.toContain("a-skill");
				expect(agentContexts(loader), name).toContain("B-CONTEXT");
				expect(agentContexts(loader), name).not.toContain("A-CONTEXT");
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: reload bootstraps global extensions without resolveProjectTrust and uses only global/B resources`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider, calls } = makeFakeProvider(fixture);
				bridge.registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				let preTrustCalls = 0;
				const originalPreTrust = loader.loadProjectTrustExtensions.bind(loader);
				loader.loadProjectTrustExtensions = (...args: unknown[]) => {
					preTrustCalls++;
					return originalPreTrust(...args);
				};
				await loader.reload();
				expect(preTrustCalls, name).toBe(1);
				expect(calls.prepareReasons, name).toEqual(["startup"]);
				expect(calls.commit.length, name).toBeGreaterThan(0);
				expect(skillNames(loader), name).toContain("global-skill");
				expect(skillNames(loader), name).toContain("b-skill");
				expect(skillNames(loader), name).not.toContain("a-skill");
				expect(agentContexts(loader), name).toContain("GLOBAL-CONTEXT");
				expect(agentContexts(loader), name).toContain("B-CONTEXT");
				expect(agentContexts(loader), name).not.toContain("A-CONTEXT");
				await loader.reload();
				expect(calls.prepareReasons, name).toEqual(["startup", "reload"]);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: stale/mismatched provider snapshot is rejected by getSkills/getAgentsFiles`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider } = makeFakeProvider(fixture);
				bridge.registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				await loader.reload();
				expect(skillNames(loader), name).toContain("b-skill");
				const staleFor = (host: string, cwd: string, marker: string): AnyModule => ({
					key: `remote\u0000${host}\u0000${cwd}`,
					cwd,
					skills: [{ name: "stale-skill", description: "Stale.", filePath: "/stale/SKILL.md", baseDir: "/stale", sourceInfo: {}, disableModelInvocation: false }],
					contextFiles: [{ path: "/stale/AGENTS.md", content: marker }],
					skillContents: new Map(),
					diagnostics: [],
					projectResourcesPresent: true,
					remoteAllowedRoots: [],
					remoteAllowedFiles: [],
				});
				// Wrong cwd (provider.currentCwd() is /srv/b/proj).
				provider.commit(staleFor("devhost", "/srv/other", "STALE-CWD"));
				expect(skillNames(loader), name).not.toContain("stale-skill");
				expect(skillNames(loader), name).toContain("b-skill");
				expect(agentContexts(loader), name).not.toContain("STALE-CWD");
				expect(agentContexts(loader), name).toContain("B-CONTEXT");
				// Wrong host, right cwd.
				provider.commit(staleFor("otherhost", "/srv/b/proj", "STALE-HOST"));
				expect(skillNames(loader), name).not.toContain("stale-skill");
				expect(agentContexts(loader), name).not.toContain("STALE-HOST");
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: failed remote refresh does not retain the new extensionsResult`, async () => {
			const loaderModule = loaderModuleFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider } = makeFakeProvider(fixture, { failPrepare: "tunnel down" });
				bridgeFor(name).registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				const before = (loader as AnyLoader).extensionsResult;
				await expect(loader.reload()).rejects.toThrow("tunnel down");
				expect((loader as AnyLoader).extensionsResult, name).toBe(before);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: provider failure installs an empty error state and throws`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider } = makeFakeProvider(fixture, { failPrepare: "tunnel down" });
				bridge.registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				await expect(loader.reload()).rejects.toThrow("tunnel down");
				expect(skillNames(loader), name).toEqual([]);
				expect(agentContexts(loader), name).toEqual([]);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: local mode is unchanged — ancestors and global skills load without a provider`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv(undefined);
				bridge.clearRemoteResourceProvider?.();
				const loader = makeLoader(loaderModule, fixture);
				await loader.reload();
				expect(skillNames(loader), name).toContain("global-skill");
				expect(agentContexts(loader), name).toContain("GLOBAL-CONTEXT");
				expect(agentContexts(loader), name).toContain("A-CONTEXT");
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: prepareCallbacks expose the shared parsers and loadLocal stays global-only`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider, calls } = makeFakeProvider(fixture);
				bridge.registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				await loader.reload();
				const input = calls.prepareInputs[0]!;
				expect(typeof input.parseSkillContent, name).toBe("function");
				expect(typeof input.ignoreRulesFromContent, name).toBe("function");
				expect(input.parseSkillContent("/srv/b/SKILL.md", skillContent("parsed", "Parsed."), { source: "local" }).skill?.name, name).toBe("parsed");
				expect(Array.isArray(input.ignoreRulesFromContent("ignored.txt\n", "")), name).toBe(true);
				// loadLocal ran inside the fake provider's prepare: only the global skill, no A.
				const local = await input.loadLocal();
				expect(local.skills.map((s: AnyModule) => s.name), name).toContain("global-skill");
				expect(local.skills.map((s: AnyModule) => s.name), name).not.toContain("a-skill");
				expect(local.contextFiles.map((f: AnyModule) => f.content), name).toEqual(["GLOBAL-CONTEXT"]);
			} finally {
				cleanup(fixture);
			}
		});
	}
});

describe("extendResources guards (K and S)", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: remote extendResources drops A skills/prompts/themes, records metadata, invalidates`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider, calls } = makeFakeProvider(fixture);
				bridge.registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				await loader.reload();
				const before = skillNames(loader);
				loader.extendResources({
					skillPaths: [{ path: fixture.aSkillPath, metadata: { source: "extension:test", scope: "temporary", origin: "top-level" } }],
					promptPaths: [{ path: join(fixture.cwd, ".pi", "prompts", "a-prompt.md"), metadata: { source: "extension:test", scope: "temporary", origin: "top-level" } }],
					themePaths: [{ path: join(fixture.cwd, ".pi", "themes", "a.json"), metadata: { source: "extension:test", scope: "temporary", origin: "top-level" } }],
				});
				expect(skillNames(loader), name).toEqual(before);
				expect(skillNames(loader), name).not.toContain("a-skill");
				expect((loader as AnyLoader).lastSkillPaths, name).not.toContain(fixture.aSkillPath);
				expect(calls.invalidate.length, name).toBeGreaterThan(0);
				const promptDiagnostics = (loader as AnyLoader).promptDiagnostics ?? [];
				const themeDiagnostics = (loader as AnyLoader).themeDiagnostics ?? [];
				expect(promptDiagnostics.some((d: AnyModule) => d.path !== undefined), name).toBe(true);
				expect(themeDiagnostics.some((d: AnyModule) => d.path !== undefined), name).toBe(true);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: remote extendResources retains approved global skill paths and invalidates`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider, calls } = makeFakeProvider(fixture);
				bridge.registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				await loader.reload();
				loader.extendResources({
					skillPaths: [{ path: fixture.globalSkillPath, metadata: { source: "extension:test", scope: "temporary", origin: "top-level" } }],
				});
				expect((loader as AnyLoader).lastSkillPaths, name).toContain(fixture.globalSkillPath);
				expect(calls.invalidate.length, name).toBeGreaterThan(0);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: remote extendResources retains approved global prompts/themes, drops A, and dedupes diagnostics on repeat`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const { provider } = makeFakeProvider(fixture);
				bridge.registerRemoteResourceProvider(provider);
				const loader = makeLoader(loaderModule, fixture);
				await loader.reload();
				const meta = { source: "extension:test", scope: "temporary", origin: "top-level" };
				const call = (): void =>
					loader.extendResources({
						promptPaths: [
							{ path: fixture.aPromptPath, metadata: meta },
							{ path: fixture.globalPromptPath, metadata: meta },
						],
						themePaths: [
							{ path: fixture.aThemePath, metadata: meta },
							{ path: fixture.globalThemePath, metadata: meta },
						],
					});
				call();
				expect(loader.getPrompts().prompts.map((p: AnyModule) => p.name), name).toContain("global-prompt");
				expect(loader.getPrompts().prompts.map((p: AnyModule) => p.name), name).not.toContain("a-prompt");
				expect(loader.getThemes().themes.map((t: AnyModule) => t.name), name).toContain("global-theme");
				expect(loader.getThemes().themes.map((t: AnyModule) => t.name), name).not.toContain("a-theme");
				expect((loader as AnyLoader).lastPromptPaths, name).toContain(fixture.globalPromptPath);
				expect((loader as AnyLoader).lastThemePaths, name).toContain(fixture.globalThemePath);
				const promptDrops = (): AnyModule[] =>
					(loader.getPrompts().diagnostics as AnyModule[]).filter((d) => d.path === fixture.aPromptPath);
				const themeDrops = (): AnyModule[] =>
					(loader.getThemes().diagnostics as AnyModule[]).filter((d) => d.path === fixture.aThemePath);
				expect(promptDrops().length, name).toBe(1);
				expect(promptDrops()[0].type, name).toBe("warning");
				expect(promptDrops()[0].message, name).toContain("prompt path dropped");
				expect(themeDrops().length, name).toBe(1);
				expect(themeDrops()[0].message, name).toContain("theme path dropped");
				// Repeat call: no diagnostic accumulation, no duplicate retained paths.
				call();
				expect(promptDrops().length, name).toBe(1);
				expect(themeDrops().length, name).toBe(1);
				expect((loader as AnyLoader).lastPromptPaths.filter((p: string) => p === fixture.globalPromptPath).length, name).toBe(1);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: local extendResources still loads the added skill`, async () => {
			const loaderModule = loaderModuleFor(name);
			const bridge = bridgeFor(name);
			const fixture = makeFixture();
			try {
				setRemoteEnv(undefined);
				bridge.clearRemoteResourceProvider?.();
				const loader = makeLoader(loaderModule, fixture);
				await loader.reload();
				loader.extendResources({
					skillPaths: [{ path: fixture.aSkillPath, metadata: { source: "extension:test", scope: "temporary", origin: "top-level" } }],
				});
				expect(skillNames(loader), name).toContain("a-skill");
			} finally {
				cleanup(fixture);
			}
		});
	}
});

describe("AgentSession.extendResourcesFromExtensions guard (K and S)", () => {
	function fakeSession(
		sessionModule: AnyModule,
		order: string[],
		refresh: AnyModule["refreshRemoteSnapshot"],
		options: { hasHandlers?: boolean; discovery?: AnyModule; includeRefresh?: boolean } = {},
	): AnyModule {
		const session: AnyModule = Object.create(sessionModule.AgentSession.prototype);
		const runner: AnyModule = {
			hasHandlers: () => options.hasHandlers ?? true,
			emitResourcesDiscover: async () => {
				order.push("discover");
				return options.discovery ?? {
					skillPaths: [{ path: "/ext/skill", extensionPath: "/ext/ext.ts" }],
					promptPaths: [],
					themePaths: [],
				};
			},
		};
		session._extensionRunner = runner;
		session._isReloading = false;
		session._toolRegistry = new Map();
		session.getActiveToolNames = () => [];
		session._rebuildSystemPrompt = () => {
			order.push("rebuild");
		};
		session._resourceLoader = {
			extendResources: () => {
				order.push("extendResources");
			},
			...(options.includeRefresh === false ? {} : { refreshRemoteSnapshot: refresh }),
		};
		return session;
	}

	for (const name of ["K", "S"] as const) {
		test(`${name}: remote mode awaits a fresh extend snapshot before rebuilding`, async () => {
			setRemoteEnv("devhost");
			const order: string[] = [];
			const session = fakeSession(sessionModuleFor(name), order, async (reason: string) => {
				order.push(`refresh:${reason}`);
				return { skills: [], contextFiles: [] };
			});
			await session.extendResourcesFromExtensions("startup");
			expect(order, name).toEqual(["discover", "extendResources", "refresh:extend", "rebuild"]);
		});

		test(`${name}: local mode does not refresh the remote snapshot`, async () => {
			setRemoteEnv(undefined);
			const order: string[] = [];
			const session = fakeSession(sessionModuleFor(name), order, async (reason: string) => {
				order.push(`refresh:${reason}`);
				return undefined;
			});
			await session.extendResourcesFromExtensions("startup");
			expect(order, name).toEqual(["discover", "extendResources", "rebuild"]);
		});

		test(`${name}: remote mode with no resources_discover handlers still refreshes and rebuilds`, async () => {
			setRemoteEnv("devhost");
			const order: string[] = [];
			const session = fakeSession(
				sessionModuleFor(name),
				order,
				async (reason: string) => {
					order.push(`refresh:${reason}`);
					return { skills: [], contextFiles: [] };
				},
				{ hasHandlers: false },
			);
			await session.extendResourcesFromExtensions("startup");
			expect(order, name).toEqual(["refresh:extend", "rebuild"]);
		});

		test(`${name}: remote mode with empty discovery still refreshes and rebuilds`, async () => {
			setRemoteEnv("devhost");
			const order: string[] = [];
			const session = fakeSession(
				sessionModuleFor(name),
				order,
				async (reason: string) => {
					order.push(`refresh:${reason}`);
					return { skills: [], contextFiles: [] };
				},
				{ discovery: { skillPaths: [], promptPaths: [], themePaths: [] } },
			);
			await session.extendResourcesFromExtensions("startup");
			expect(order, name).toEqual(["discover", "refresh:extend", "rebuild"]);
		});

		test(`${name}: local mode with no handlers does neither refresh nor rebuild`, async () => {
			setRemoteEnv(undefined);
			const order: string[] = [];
			const session = fakeSession(
				sessionModuleFor(name),
				order,
				async (reason: string) => {
					order.push(`refresh:${reason}`);
					return undefined;
				},
				{ hasHandlers: false },
			);
			await session.extendResourcesFromExtensions("startup");
			expect(order, name).toEqual([]);
		});

		test(`${name}: remote mode with a loader missing refreshRemoteSnapshot fails closed`, async () => {
			setRemoteEnv("devhost");
			const order: string[] = [];
			const session = fakeSession(sessionModuleFor(name), order, async () => undefined, { includeRefresh: false });
			await expect(session.extendResourcesFromExtensions("startup")).rejects.toThrow("has no refreshRemoteSnapshot");
			expect(order, name).not.toContain("rebuild");
		});

		test(`${name}: remote no-handler mode with a loader missing refreshRemoteSnapshot fails closed`, async () => {
			setRemoteEnv("devhost");
			const order: string[] = [];
			const session = fakeSession(sessionModuleFor(name), order, async () => undefined, {
				hasHandlers: false,
				includeRefresh: false,
			});
			await expect(session.extendResourcesFromExtensions("startup")).rejects.toThrow("has no refreshRemoteSnapshot");
			expect(order, name).toEqual([]);
		});

		test(`${name}: a failing extend refresh prevents rebuilding from stale resources`, async () => {
			setRemoteEnv("devhost");
			const order: string[] = [];
			const session = fakeSession(sessionModuleFor(name), order, async () => {
				order.push("refresh:extend");
				throw new Error("snapshot failed");
			});
			await expect(session.extendResourcesFromExtensions("startup")).rejects.toThrow("snapshot failed");
			expect(order, name).not.toContain("rebuild");
		});
	}
});

describe("extension factory startup seeding", () => {
	// Cross-reference: session_start calls startAll(onState, { preserveReady: true })
	// (asserted below) so a tunnel an early ensureReady already started stays up
	// when the factory-seeded session starts; factory seeding itself is gated
	// by shouldSeedFactoryEnv, tested behaviorally below.
	test("pi-remote factory seeds the environment before tool registration and session_start", () => {
		const source = readFileSync(INDEX_TS, "utf-8");
		const initIndex = source.indexOf("initEnv(cfg)");
		const publishIndex = source.indexOf("publishEnvVar()");
		const registerIndex = source.indexOf("registerBash(pi, cfg)");
		const sessionStartIndex = source.indexOf('pi.on("session_start"');
		expect(initIndex).toBeGreaterThanOrEqual(0);
		expect(initIndex).toBeLessThan(registerIndex);
		expect(publishIndex).toBeGreaterThanOrEqual(0);
		expect(publishIndex).toBeLessThan(sessionStartIndex);
		expect(source).toContain("startAll(onState, { preserveReady: true })");
	});

	test("initEnv/publishEnvVar seed a known host before resource reload would run", () => {
		remoteEnvLib.resetEnvForTesting();
		setRemoteEnv("devhost");
		const cfg = { default: "devhost", hosts: { devhost: { name: "devhost", target: "user@devhost" } }, localCwd: "/tmp/a" };
		expect(remoteEnvLib.initEnv(cfg)).toBe("devhost");
		remoteEnvLib.publishEnvVar();
		expect(process.env.PI_REMOTE_ENV).toBe("devhost");
	});

	test("shouldSeedFactoryEnv predicate: known host only (unknown, unset, local, unconfigured)", () => {
		const cfg: AnyModule = {
			default: "devhost",
			hosts: { devhost: { name: "devhost", target: "user@devhost" } },
			localCwd: "/tmp/a",
		};
		expect(piRemoteIndex.shouldSeedFactoryEnv(cfg, "devhost")).toBe(true);
		expect(piRemoteIndex.shouldSeedFactoryEnv(cfg, "no-such-host")).toBe(false);
		expect(piRemoteIndex.shouldSeedFactoryEnv(cfg, undefined)).toBe(false);
		expect(piRemoteIndex.shouldSeedFactoryEnv(cfg, "")).toBe(false);
		expect(piRemoteIndex.shouldSeedFactoryEnv(cfg, "local")).toBe(false);
		expect(piRemoteIndex.shouldSeedFactoryEnv(undefined, "devhost")).toBe(false);
	});

	test("factory behaviorally seeds only for a known host; unknown/unset leave the var untouched", () => {
		const realCfg = remoteTunnelLib.remoteConfig?.();
		if (!realCfg) return; // inert configuration: nothing to seed
		const knownHost = Object.keys(realCfg.hosts)[0]!;
		const mockPi: AnyModule = {
			registerTool: () => {},
			registerCommand: () => {},
			on: () => {},
		};
		const factory = piRemoteIndex.default as (pi: AnyModule) => void;
		// Known host: seeded (slot + published var) before registration returns.
		remoteEnvLib.resetEnvForTesting();
		setRemoteEnv(knownHost);
		factory(mockPi);
		expect(process.env.PI_REMOTE_ENV).toBe(knownHost);
		expect(remoteEnvLib.currentEnvHost()).toBe(knownHost);
		// Unknown var: factory must not init/publish — the var is left as-is.
		remoteEnvLib.resetEnvForTesting();
		setRemoteEnv("no-such-host-xyz");
		factory(mockPi);
		expect(process.env.PI_REMOTE_ENV).toBe("no-such-host-xyz");
		// Unset: still unset.
		remoteEnvLib.resetEnvForTesting();
		setRemoteEnv(undefined);
		factory(mockPi);
		expect(process.env.PI_REMOTE_ENV).toBeUndefined();
	});
});

describe("S 1.4 parity (no 1.11-only methods invented)", () => {
	test("Task 5 adds reloadResources to S resource-loader; _currentBaseSystemPromptOptions stays K-only", () => {
		const resourceLoaderSource = readFileSync(`${S_ROOT}/resource-loader.js`, "utf-8");
		const agentSessionSource = readFileSync(`${S_ROOT}/agent-session.js`, "utf-8");
		// Real method definition (not a bare substring), delegating to reload().
		expect(resourceLoaderSource).toMatch(/async reloadResources\(\) \{\s*return this\.reload\(\);/);
		const dts = readFileSync(`${S_ROOT}/resource-loader.d.ts`, "utf-8");
		const classSection = dts.slice(dts.indexOf("export declare class DefaultResourceLoader"));
		expect(classSection).toContain("reloadResources(): Promise<void>;");
		// S _prepareRun assigns this._baseSystemPromptOptions directly; the
		// K-only helper must not appear as a method definition or assignment
		// (a prose mention in a comment is not proof of the method).
		const prepareRun = agentSessionSource.slice(agentSessionSource.indexOf("async _prepareRun"), agentSessionSource.indexOf("async _prepareRun") + 3000);
		expect(prepareRun).toContain("this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({");
		expect(prepareRun).not.toContain("_currentBaseSystemPromptOptions");
		expect(agentSessionSource).not.toMatch(/_currentBaseSystemPromptOptions\s*\(/);
		expect(resourceLoaderSource).toContain("refreshRemoteSnapshot");
		expect(agentSessionSource).toContain("refreshRemoteSnapshot");
	});


	test("S resource-loader.d.ts: refreshRemoteSnapshot required on DefaultResourceLoader, setRemoteRebuildSystemPrompt declared", () => {
		const dts = readFileSync(`${S_ROOT}/resource-loader.d.ts`, "utf-8");
		const classSection = dts.slice(dts.indexOf("export declare class DefaultResourceLoader"));
		expect(classSection).toContain("refreshRemoteSnapshot(reason:");
		expect(classSection).not.toContain("refreshRemoteSnapshot?:");
		expect(classSection).toContain("setRemoteRebuildSystemPrompt(rebuild: () => void): void;");
		expect(classSection).toContain("private remoteRebuildSystemPrompt?;");
	});
});
