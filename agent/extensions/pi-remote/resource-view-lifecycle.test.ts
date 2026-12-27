/**
 * Task 5 switch lifecycle: `switchEnvironment` is async and serialized,
 * prepares the target snapshot before moving the environment, commits only
 * after invalidating, never calls `ctx.reload()` for tool switches, local
 * switches reload through the bridge hooks, `/remote-env` reloads only
 * after idle, `session_shutdown` invalidates on reload while keeping the
 * provider/tunnel, and `before_agent_start` uses the bridge cwd with no
 * `cfg.localCwd` fallback.
 *
 * Run from the repo root:
 *   TMPDIR=$HOME/.cache/remote-resource-view-task5/tmp PI_CODING_AGENT_DIR="$PWD/agent" \
 *     bun test agent/extensions/pi-remote/resource-view-lifecycle.test.ts
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
	clearRemoteResourceProvider,
	clearRemoteResourceRuntimeHooks,
	getRemoteResourceProvider,
	makeRemoteResourceSnapshotKey,
	registerRemoteResourceProvider,
	registerRemoteResourceRuntimeHooks,
	type RemoteResourceSnapshot,
} from "../lib/remote-resource-view.js";
import { currentEnv, currentEnvHost, resetEnvForTesting, setEnv } from "../lib/remote-env.js";

const INDEX_TS = "/home/joseph/.pi/.worktrees/remote-resource-view/agent/extensions/pi-remote/index.ts";

type AnyModule = Record<string, any>;

let piRemote: AnyModule;
let importCounter = 0;

const savedRemoteEnv: string | undefined = process.env.PI_REMOTE_ENV;

async function importIndex(): Promise<AnyModule> {
	return (await import(`./index.js?lifecycle=${importCounter++}`)) as AnyModule;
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

function makeSnapshot(host: string, cwd: string): AnyModule {
	return {
		key: makeRemoteResourceSnapshotKey("remote", host, cwd),
		cwd,
		skills: [{ name: `${host}-skill`, description: "S.", filePath: `${cwd}/SKILL.md`, baseDir: cwd, sourceInfo: {}, disableModelInvocation: false }],
		contextFiles: [{ path: `${cwd}/AGENTS.md`, content: `${host}-CONTEXT` }],
		skillContents: new Map<string, string>(),
		diagnostics: [],
		projectResourcesPresent: true,
		remoteAllowedRoots: [],
		remoteAllowedFiles: [],
	};
}

function makeFakeProvider(order: string[]): AnyModule {
	let current: AnyModule | undefined;
	return {
		prepare: async () => makeSnapshot("devhost", "/srv/b/proj"),
		current: () => current,
		commit: (snap: AnyModule) => {
			order.push(`commit:${snap.cwd}`);
			current = snap;
		},
		invalidate: (reason: string) => {
			order.push(`invalidate:${reason}`);
			current = {
				key: makeRemoteResourceSnapshotKey("remote", "devhost", "/srv/b/proj"),
				cwd: "/srv/b/proj",
				skills: [],
				contextFiles: [],
				skillContents: new Map(),
				diagnostics: [{ type: "error", message: reason }],
				projectResourcesPresent: false,
				remoteAllowedRoots: [],
				remoteAllowedFiles: [],
				error: reason,
			};
		},
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => current?.cwd,
		allowLocalResource: () => false,
		registerGlobalResourceRoot: () => {},
	};
}

beforeAll(async () => {
	piRemote = await importIndex();
});

afterEach(() => {
	if (savedRemoteEnv === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = savedRemoteEnv;
	resetEnvForTesting();
	clearRemoteResourceProvider();
	clearRemoteResourceRuntimeHooks();
});

describe("switchEnvironment (async, serialized, prepare-before-move)", () => {
	test("remote switch prepares, invalidates, moves, commits, and refreshes autocomplete without reload", async () => {
		resetEnvForTesting();
		const order: string[] = [];
		const provider = makeFakeProvider(order);
		registerRemoteResourceProvider(provider);
		let refreshAutocompleteCalls = 0;
		let reloadCalls = 0;
		const ui = {
			refreshAutocomplete: () => {
				refreshAutocompleteCalls++;
			},
			reload: () => {
				reloadCalls++;
			},
		};
		await piRemote.switchEnvironment(makeConfig(), "devhost", fakePi(), () => {}, ui, {
			gateTarget: async () => "/srv/b/proj",
			prepareTarget: async (target: AnyModule) => {
				order.push(`prepare:${target.host}:${target.cwd}`);
				return makeSnapshot(target.host, target.cwd);
			},
		});
		expect(order).toEqual(["prepare:devhost:/srv/b/proj", "invalidate:switch", "commit:/srv/b/proj"]);
		expect(currentEnv()).toBe("devhost");
		expect(process.env.PI_REMOTE_ENV).toBe("devhost");
		expect(getRemoteResourceProvider()?.current()?.cwd).toBe("/srv/b/proj");
		expect(refreshAutocompleteCalls).toBe(1);
		expect(reloadCalls).toBe(0);
	});

	test("failed preparation leaves the old environment and snapshot untouched", async () => {
		resetEnvForTesting();
		const order: string[] = [];
		const provider = makeFakeProvider(order);
		registerRemoteResourceProvider(provider);
		const previous = makeSnapshot("prodhost", "/srv/p/proj");
		provider.commit(previous);
		await expect(
			piRemote.switchEnvironment(makeConfig(), "devhost", fakePi(), () => {}, undefined, {
				gateTarget: async () => "/srv/b/proj",
				prepareTarget: async () => {
					throw new Error("tunnel down");
				},
			}),
		).rejects.toThrow("tunnel down");
		expect(currentEnv()).toBe("local");
		expect(process.env.PI_REMOTE_ENV).not.toBe("devhost");
		expect(getRemoteResourceProvider()?.current()).toBe(previous);
	});

	test("default preparation restores the previous snapshot when the bridge prepare fails", async () => {
		resetEnvForTesting();
		let stored: AnyModule | undefined;
		let prepareCalls = 0;
		const failingProvider: AnyModule = {
			prepare: async () => {
				prepareCalls++;
				return { ...makeSnapshot("devhost", "/srv/b/proj"), error: "prepare failed" };
			},
			current: () => stored,
			commit: (snap: AnyModule) => {
				stored = snap;
			},
			invalidate: (reason: string) => {
				stored = { ...makeSnapshot("devhost", "/srv/b/proj"), error: reason };
			},
			skillContent: () => undefined,
			isRemoteRequested: () => true,
			currentCwd: () => stored?.cwd,
			allowLocalResource: () => false,
			registerGlobalResourceRoot: () => {},
		};
		const previous = makeSnapshot("prodhost", "/srv/p/proj");
		stored = previous;
		registerRemoteResourceProvider(failingProvider);
		registerRemoteResourceRuntimeHooks({
			prepareCallbacks: () => ({ loadLocal: async () => ({ skills: [], diagnostics: [], contextFiles: [] }), parseSkillContent: () => ({ skill: null, diagnostics: [] }), ignoreRulesFromContent: () => [] }),
			captureLocalSnapshot: () => makeSnapshot("devhost", "/srv/b/proj"),
			reloadLocalResources: async () => {},
			rebuildSystemPrompt: () => {},
		});
		await expect(
			piRemote.switchEnvironment(makeConfig(), "devhost", fakePi(), () => {}, undefined, { gateTarget: async () => "/srv/b/proj" }),
		).rejects.toThrow("prepare failed");
		expect(prepareCalls).toBe(1);
		expect(currentEnv()).toBe("local");
		expect(failingProvider.current()).toBe(previous);
	});

	test("concurrent switches serialize: the second prepares only after the first commits", async () => {
		resetEnvForTesting();
		const order: string[] = [];
		registerRemoteResourceProvider(makeFakeProvider(order));
		const slowPrepare = async (target: AnyModule) => {
			order.push(`prepare-start:${target.host}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
			order.push(`prepare-end:${target.host}`);
			return makeSnapshot(target.host, "/srv/x");
		};
		await Promise.all([
			piRemote.switchEnvironment(makeConfig(), "devhost", fakePi(), () => {}, undefined, { gateTarget: async () => "/srv/x", prepareTarget: slowPrepare }),
			piRemote.switchEnvironment(makeConfig(), "prodhost", fakePi(), () => {}, undefined, { gateTarget: async () => "/srv/x", prepareTarget: slowPrepare }),
		]);
		expect(order.indexOf("prepare-start:prodhost")).toBeGreaterThan(order.indexOf("prepare-end:devhost"));
	});

	test("local switch uses bridge reloadLocalResources + rebuildSystemPrompt, not ctx.reload", async () => {
		resetEnvForTesting();
		let reloadLocal = 0;
		let rebuild = 0;
		let invalidateReasons: string[] = [];
		const provider = makeFakeProvider([]);
		const baseInvalidate = provider.invalidate;
		provider.invalidate = (reason: string) => {
			invalidateReasons.push(reason);
			baseInvalidate(reason);
		};
		registerRemoteResourceProvider(provider);
		registerRemoteResourceRuntimeHooks({
			prepareCallbacks: () => ({ loadLocal: async () => ({ skills: [], diagnostics: [], contextFiles: [] }), parseSkillContent: () => ({ skill: null, diagnostics: [] }), ignoreRulesFromContent: () => [] }),
			captureLocalSnapshot: () => makeSnapshot("devhost", "/srv/b/proj"),
			reloadLocalResources: async () => {
				reloadLocal++;
			},
			rebuildSystemPrompt: () => {
				rebuild++;
			},
		});
		let reloadCalls = 0;
		await piRemote.switchEnvironment(makeConfig(), "local", fakePi(), () => {}, { reload: () => { reloadCalls++; } });
		expect(currentEnv()).toBe("local");
		expect(reloadLocal).toBe(1);
		expect(rebuild).toBe(1);
		expect(reloadCalls).toBe(0);
		expect(invalidateReasons).toContain("switch:local");
	});
});

describe("/remote-env reload and lifecycle handlers", () => {
	test("reloadAfterRemoteEnvCommand waits for idle then reloads, catching failure into an error snapshot", async () => {
		const order: string[] = [];
		registerRemoteResourceProvider(makeFakeProvider(order));
		const okCtx = {
			waitForIdle: async () => {
				order.push("waitForIdle");
			},
			reload: async () => {
				order.push("reload");
			},
		};
		await piRemote.reloadAfterRemoteEnvCommand(okCtx);
		expect(order).toEqual(["waitForIdle", "reload"]);
		expect(order.some((entry) => entry.startsWith("invalidate"))).toBe(false);
	});

	test("reload failure invalidates the snapshot instead of throwing", async () => {
		const order: string[] = [];
		registerRemoteResourceProvider(makeFakeProvider(order));
		await piRemote.reloadAfterRemoteEnvCommand({
			waitForIdle: async () => {},
			reload: async () => {
				throw new Error("reload boom");
			},
		});
		expect(order.some((entry) => entry.startsWith("invalidate:reload-boom") || entry.includes("reload boom"))).toBe(true);
		expect(getRemoteResourceProvider()?.current()?.error).toBeTruthy();
	});

	test("factory registers the resource-view provider before tool registration", () => {
		const source = readFileSync(INDEX_TS, "utf-8");
		expect(source).toContain("registerRemoteResourceViewProvider(cfg)");
		expect(source.indexOf("registerRemoteResourceViewProvider(cfg)")).toBeLessThan(source.indexOf("registerBash(pi, cfg)"));
		expect(source).toContain("startAll(onState, { preserveReady: true })");
		expect(source).not.toContain("ctx.reload()");
	});

	test("session_shutdown invalidates on reload but keeps the provider; clears on quit", async () => {
		const mod = await importIndex();
		const handlers = new Map<string, (...args: any[]) => unknown>();
		const tools: AnyModule[] = [];
		const commands = new Map<string, unknown>();
		const mockPi: AnyModule = {
			registerTool: (tool: AnyModule) => {
				tools.push(tool);
			},
			registerCommand: (name: string, def: unknown) => {
				commands.set(name, def);
			},
			on: (name: string, fn: (...args: any[]) => unknown) => {
				handlers.set(name, fn);
			},
			getActiveTools: () => [],
			setActiveTools: () => {},
			events: { emit: () => {} },
		};
		mod.default(mockPi);
		// The factory registered the real provider; replace it with a fake for assertions.
		const order: string[] = [];
		registerRemoteResourceProvider(makeFakeProvider(order));
		const shutdown = handlers.get("session_shutdown");
		expect(shutdown).toBeTypeOf("function");
		await shutdown?.({ reason: "reload" }, { ui: { notify: () => {}, setStatus: () => {} } });
		expect(order.some((entry) => entry.startsWith("invalidate:reload"))).toBe(true);
		expect(getRemoteResourceProvider()).toBeDefined();
		await shutdown?.({ reason: "quit" }, { ui: { notify: () => {}, setStatus: () => {} } });
		expect(getRemoteResourceProvider()).toBeUndefined();
	});

	test("before_agent_start uses the bridge current cwd (no cfg.localCwd fallback) and refreshes autocomplete", async () => {
		const mod = await importIndex();
		const handlers = new Map<string, (...args: any[]) => unknown>();
		const mockPi: AnyModule = {
			registerTool: () => {},
			registerCommand: () => {},
			on: (name: string, fn: (...args: any[]) => unknown) => {
				handlers.set(name, fn);
			},
			getActiveTools: () => ["bash"],
			setActiveTools: () => {},
			getAllTools: () => [],
			events: { emit: () => {} },
		};
		mod.default(mockPi);
		const provider = makeFakeProvider([]);
		provider.commit(makeSnapshot("hornet.lan", "/srv/bridge/cwd"));
		registerRemoteResourceProvider(provider);
		resetEnvForTesting();
		process.env.PI_REMOTE_ENV = "hornet.lan";
		// Move the slot to the remote host without touching tunnels.
		const { setEnv } = await import("../lib/remote-env.js");
		setEnv("hornet.lan");
		let refreshes = 0;
		const event: AnyModule = { systemPromptOptions: { cwd: "/local/placeholder", sections: {} } };
		const ctx = {
			ui: {
				notify: () => {},
				setStatus: () => {},
				refreshAutocomplete: () => {
					refreshes++;
				},
			},
		};
		const handler = handlers.get("before_agent_start");
		expect(handler).toBeTypeOf("function");
		await handler?.(event, ctx);
		expect(event.systemPromptOptions.cwd).toBe("/srv/bridge/cwd");
		expect(refreshes).toBe(1);
	});
});

describe("publishRemoteCwdEnv invalidation", () => {
	test("invalidates only when host/cwd changes outside a switch and no valid snapshot matches", () => {
		const order: string[] = [];
		let reportedCwd = "/srv/one";
		const provider = makeFakeProvider(order);
		provider.currentCwd = () => reportedCwd;
		registerRemoteResourceProvider(provider);
		resetEnvForTesting();
		setEnv("devhost");
		provider.commit(makeSnapshot("devhost", "/srv/one"));
		order.length = 0;
		piRemote.publishRemoteCwdEnv();
		expect(order).toEqual([]);
		// Cwd moves and the committed snapshot no longer matches: invalidate once.
		reportedCwd = "/srv/two";
		piRemote.publishRemoteCwdEnv();
		expect(order.some((entry) => entry.startsWith("invalidate:"))).toBe(true);
	});
});
