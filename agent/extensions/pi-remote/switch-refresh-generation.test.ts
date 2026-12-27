/**
 * Switch/refresh generation guard + tool-switch loader sync (k25 Task 5 review).
 *
 * A refresh started on the old host that resolves after a switch commits must
 * discard its old-host snapshot and return the current (new-host) snapshot,
 * never overwrite it. A tool switch must also sync the committed snapshot
 * into the loader's own skills/agentsFiles state (not only the provider),
 * so `getSkills()` / `/` autocomplete stay on the target after the provider
 * is gone.
 *
 * Run from the repo root:
 *   TMPDIR=$HOME/.cache/remote-resource-view-task5/tmp PI_CODING_AGENT_DIR="$PWD/agent" \
 *     bun test agent/extensions/pi-remote/switch-refresh-generation.test.ts
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { currentEnv, resetEnvForTesting, setEnv } from "../lib/remote-env.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const K_CORE = "/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/core";
const S_CORE = "/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent/dist/core";

type AnyModule = Record<string, any>;

let kLoader: AnyModule;
let sLoader: AnyModule;
let kBridge: AnyModule;
let sBridge: AnyModule;
let piRemote: AnyModule;
let importCounter = 0;

const savedRemoteEnv: string | undefined = process.env.PI_REMOTE_ENV;

function setRemoteEnv(value: string | undefined): void {
	if (value === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = value;
}

beforeAll(async () => {
	kLoader = await import(`${K_CORE}/resource-loader.ts`);
	sLoader = await import(`${S_CORE}/resource-loader.js`);
	kBridge = await import(`${K_CORE}/remote-resource-bridge.ts`);
	sBridge = await import(`${S_CORE}/remote-resource-bridge.js`);
	piRemote = await import(`./index.js?generation=${importCounter++}`);
});

afterEach(() => {
	setRemoteEnv(savedRemoteEnv);
	for (const bridge of [kBridge, sBridge]) {
		bridge?.clearRemoteResourceProvider?.();
		bridge?.clearRemoteResourceRuntimeHooks?.();
	}
	resetEnvForTesting();
});

function writeFile(path: string, content: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
}

function makeFixture(): { root: string; cwd: string; agentDir: string } {
	const root = mkdtempSync(join(tmpdir(), "switch-generation-"));
	const cwd = join(root, "a", "proj");
	const agentDir = join(root, "agent");
	writeFile(join(agentDir, "AGENTS.md"), "GLOBAL-CONTEXT");
	writeFile(join(agentDir, "skills", "global-skill", "SKILL.md"), "---\nname: global-skill\ndescription: Global.\n---\nGlobal body.\n");
	return { root, cwd, agentDir };
}

function cleanup(fixture: { root: string }): void {
	rmSync(fixture.root, { recursive: true, force: true });
}

function makeSnapshot(host: string, cwd: string, skillName: string, context: string): AnyModule {
	return {
		key: `remote\u0000${host}\u0000${cwd}`,
		cwd,
		skills: [{ name: skillName, description: `${skillName}.`, filePath: `${cwd}/SKILL.md`, baseDir: cwd, sourceInfo: {}, disableModelInvocation: false }],
		contextFiles: [{ path: `${cwd}/AGENTS.md`, content: context }],
		skillContents: new Map<string, string>(),
		diagnostics: [],
		projectResourcesPresent: true,
		remoteAllowedRoots: [],
		remoteAllowedFiles: [],
	};
}

function makeConfig(): AnyModule {
	return {
		default: "devhost",
		hosts: {
			devhost: { name: "devhost", target: "u@devhost" },
			prodhost: { name: "prodhost", target: "u@prodhost" },
		},
		localCwd: "/local/a",
	};
}

function fakePi(): AnyModule {
	const active = ["bash", "read", "edit", "grep", "find"];
	return {
		getActiveTools: () => [...active],
		setActiveTools: (next: string[]) => {
			active.splice(0, active.length, ...next);
		},
		events: { emit: () => {}, on: () => {} },
	};
}

describe("switch/refresh generation guard", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: old-host refresh resolving after a switch commit returns current snapshot and does not overwrite loader state`, async () => {
			const fixture = makeFixture();
			try {
				const loaderModule = name === "K" ? kLoader : sLoader;
				const bridge = name === "K" ? kBridge : sBridge;
				setRemoteEnv("devhost");
				let current: AnyModule | undefined;
				let releasePrepare!: () => void;
				const prepareGate = new Promise<void>((resolve) => {
					releasePrepare = resolve;
				});
				const oldSnapshot = makeSnapshot("devhost", "/srv/b/proj", "b-only", "B-CONTEXT");
				const provider: AnyModule = {
					prepare: async () => {
						await prepareGate;
						return oldSnapshot;
					},
					current: () => current,
					commit: (snap: AnyModule) => {
						current = snap;
					},
					invalidate: () => {},
					skillContent: () => undefined,
					isRemoteRequested: () => true,
					currentCwd: () => current?.cwd ?? "/srv/b/proj",
					allowLocalResource: () => false,
					registerGlobalResourceRoot: () => {},
				};
				bridge.registerRemoteResourceProvider(provider);
				const loader = new loaderModule.DefaultResourceLoader({ cwd: fixture.cwd, agentDir: fixture.agentDir });
				const refreshPromise = loader.refreshRemoteSnapshot("turn");
				const newSnapshot = makeSnapshot("prodhost", "/srv/p/proj", "p-only", "P-CONTEXT");
				await piRemote.switchEnvironment(makeConfig(), "prodhost", fakePi(), () => {}, undefined, {
					gateTarget: async () => "/srv/p/proj",
					prepareTarget: async (target: AnyModule) => {
						expect(target).toEqual({ host: "prodhost", cwd: "/srv/p/proj" });
						return newSnapshot;
					},
				});
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("p-only");
				releasePrepare();
				const refreshed = await refreshPromise;
				expect(refreshed).toBe(newSnapshot);
				expect(provider.current()).toBe(newSnapshot);
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("p-only");
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).not.toContain("b-only");
				bridge.clearRemoteResourceProvider();
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("p-only");
				expect(loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content)).toContain("P-CONTEXT");
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: tool switch syncs the committed snapshot into loader getSkills/getAgentsFiles`, async () => {
			const fixture = makeFixture();
			try {
				const loaderModule = name === "K" ? kLoader : sLoader;
				const bridge = name === "K" ? kBridge : sBridge;
				setRemoteEnv("devhost");
				let current: AnyModule | undefined;
				const provider: AnyModule = {
					prepare: async () => makeSnapshot("devhost", "/srv/b/proj", "b-only", "B-CONTEXT"),
					current: () => current,
					commit: (snap: AnyModule) => {
						current = snap;
					},
					invalidate: (reason: string) => {
						current = bridge.createRemoteResourceErrorSnapshot("/srv/b/proj", reason, "devhost");
					},
					skillContent: () => undefined,
					isRemoteRequested: () => true,
					currentCwd: () => current?.cwd,
					allowLocalResource: () => false,
					registerGlobalResourceRoot: () => {},
				};
				bridge.registerRemoteResourceProvider(provider);
				const loader = new loaderModule.DefaultResourceLoader({ cwd: fixture.cwd, agentDir: fixture.agentDir });
				await loader.reload();
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("b-only");
				let refreshes = 0;
				await piRemote.switchEnvironment(makeConfig(), "prodhost", fakePi(), () => {}, {
					refreshAutocomplete: () => {
						refreshes++;
					},
				}, {
					gateTarget: async () => "/srv/p/proj",
					prepareTarget: async () => makeSnapshot("prodhost", "/srv/p/proj", "p-only", "P-CONTEXT"),
				});
				expect(refreshes).toBe(1);
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("p-only");
				expect(loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content)).toContain("P-CONTEXT");
				bridge.clearRemoteResourceProvider();
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("p-only");
				expect(loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content)).toContain("P-CONTEXT");
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: post-commit setStatus failure rolls back loader, provider, env, and generation`, async () => {
			const fixture = makeFixture();
			try {
				const loaderModule = name === "K" ? kLoader : sLoader;
				const bridge = name === "K" ? kBridge : sBridge;
				setRemoteEnv("devhost");
				resetEnvForTesting();
				setEnv("devhost");
				let current: AnyModule | undefined;
				let lastTarget: { host: string; cwd: string } | undefined;
				let liveTarget: { host: string; cwd: string } | undefined = { host: "devhost", cwd: "/srv/b/proj" };
				const previous = makeSnapshot("devhost", "/srv/b/proj", "b-only", "B-CONTEXT");
				const newSnapshot = makeSnapshot("prodhost", "/srv/p/proj", "p-only", "P-CONTEXT");
				const provider: AnyModule = {
					prepare: async () => previous,
					current: () => current,
					commit: (snap: AnyModule) => {
						current = snap;
						const parts = snap.key.split("\u0000");
						if (parts.length === 3) lastTarget = { host: parts[1], cwd: snap.cwd };
					},
					invalidate: (reason: string) => {
						current = bridge.createRemoteResourceErrorSnapshot("/srv/b/proj", reason, "devhost");
					},
					skillContent: () => undefined,
					isRemoteRequested: () => true,
					currentCwd: () => current?.cwd,
					getLastTarget: () => (lastTarget ? { ...lastTarget } : undefined),
					setLastTarget: (target: { host: string; cwd: string } | undefined) => {
						lastTarget = target ? { ...target } : undefined;
					},
					getLiveTarget: () => (liveTarget ? { ...liveTarget } : undefined),
					setLiveTarget: (target: { host: string; cwd: string } | undefined) => {
						liveTarget = target ? { ...target } : undefined;
					},
					allowLocalResource: () => false,
					registerGlobalResourceRoot: () => {},
				};
				bridge.registerRemoteResourceProvider(provider);
				provider.commit(previous);
				const loader = new loaderModule.DefaultResourceLoader({ cwd: fixture.cwd, agentDir: fixture.agentDir });
				loader.applyRemoteSnapshot(previous);
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("b-only");
				expect(loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content)).toContain("B-CONTEXT");
				const generationBefore = bridge.getRemoteResourceSwitchGeneration();
				await expect(
					piRemote.switchEnvironment(makeConfig(), "prodhost", fakePi(), () => {
						throw new Error("status boom");
					}, undefined, {
						gateTarget: async () => "/srv/p/proj",
						prepareTarget: async () => {
							// Like the real provider, preparation moves liveTarget first.
							provider.setLiveTarget({ host: "prodhost", cwd: "/srv/p/proj" });
							return newSnapshot;
						},
					}),
				).rejects.toThrow("status boom");
				expect(currentEnv()).toBe("devhost");
				expect(process.env.PI_REMOTE_ENV).toBe("devhost");
				expect(provider.current()).toBe(previous);
				expect(provider.getLastTarget()).toEqual({ host: "devhost", cwd: "/srv/b/proj" });
				expect(provider.getLiveTarget()).toEqual({ host: "devhost", cwd: "/srv/b/proj" });
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("b-only");
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).not.toContain("p-only");
				expect(loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content)).toContain("B-CONTEXT");
				expect(loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content)).not.toContain("P-CONTEXT");
				// Pre-move bump, post-commit bump, and the rollback bump.
				expect(bridge.getRemoteResourceSwitchGeneration()).toBe(generationBefore + 3);
			} finally {
				cleanup(fixture);
			}
		});
	}
});
