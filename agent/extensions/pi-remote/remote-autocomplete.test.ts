/**
 * Task 5 autocomplete refresh seam and runner parity: `ExtensionUIContext`
 * gains optional `refreshAutocomplete`, no-op UI contexts implement it,
 * `InteractiveMode.createExtensionUIContext` rebuilds the autocomplete
 * provider, and the runner `cwd` / default `getSystemPromptOptionsFn` follow
 * a valid remote snapshot (K `getSharedContext`, S `createContext`).
 *
 * Run from the repo root:
 *   TMPDIR=$HOME/.cache/remote-resource-view-task5/tmp PI_CODING_AGENT_DIR="$PWD/agent" \
 *     bun test agent/extensions/pi-remote/remote-autocomplete.test.ts
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const K_CORE = "/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/core";
const S_CORE = "/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent/dist/core";
const K_INTERACTIVE = "/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/modes/interactive/interactive-mode.ts";
const S_INTERACTIVE = "/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js";

type AnyModule = Record<string, any>;

let kRunner: AnyModule;
let sRunner: AnyModule;
let kBridge: AnyModule;
let sBridge: AnyModule;

const savedRemoteEnv: string | undefined = process.env.PI_REMOTE_ENV;

function setRemoteEnv(value: string | undefined): void {
	if (value === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = value;
}

beforeAll(async () => {
	kRunner = await import(`${K_CORE}/extensions/runner.ts`);
	sRunner = await import(`${S_CORE}/extensions/runner.js`);
	kBridge = await import(`${K_CORE}/remote-resource-bridge.ts`);
	sBridge = await import(`${S_CORE}/remote-resource-bridge.js`);
});

afterEach(() => {
	setRemoteEnv(savedRemoteEnv);
	for (const bridge of [kBridge, sBridge]) {
		bridge?.clearRemoteResourceProvider?.();
		bridge?.clearRemoteResourceRuntimeHooks?.();
	}
});

function makeProvider(snapshot: AnyModule | undefined): AnyModule {
	return {
		prepare: async () => snapshot,
		current: () => snapshot,
		commit: () => {},
		invalidate: () => {},
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => snapshot?.cwd,
		allowLocalResource: () => false,
		registerGlobalResourceRoot: () => {},
	};
}

function validSnapshot(): AnyModule {
	return {
		key: "remote\u0000devhost\u0000/srv/b/proj",
		cwd: "/srv/b/proj",
		skills: [{ name: "b-only", description: "B.", filePath: "/srv/b/SKILL.md", baseDir: "/srv/b", sourceInfo: {}, disableModelInvocation: false }],
		contextFiles: [{ path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }],
		skillContents: new Map(),
		diagnostics: [],
		projectResourcesPresent: true,
		remoteAllowedRoots: [],
		remoteAllowedFiles: [],
	};
}

function makeRunner(moduleName: "K" | "S", cwd: string): AnyModule {
	const Runner = moduleName === "K" ? kRunner.ExtensionRunner : sRunner.ExtensionRunner;
	const runtime: AnyModule = {
		mcpServers: { setChangeListener: () => {}, list: () => [] },
		pendingProviderRegistrations: [],
		pendingNativeProviderRegistrations: [],
		pendingVirtualModelRegistrations: [],
	};
	return new Runner([], runtime, cwd, {}, {});
}

function bindMinimal(runner: AnyModule, contextActions: AnyModule): void {
	runner.bindCore(
		{
			sendMessage: () => {},
			sendUserMessage: () => {},
			appendEntry: () => {},
			appendUsage: () => {},
			setSessionName: () => {},
			getSessionName: () => undefined,
			setLabel: () => {},
			getActiveTools: () => [],
			getAllTools: () => [],
			getSettings: () => ({}),
			setActiveTools: () => {},
			refreshTools: () => {},
			getCommands: () => [],
			setModel: async () => false,
			getThinkingLevel: () => "off",
			setThinkingLevel: () => {},
		},
		{
			getModel: () => undefined,
			getScopedModels: () => [],
			isIdle: () => true,
			isProjectTrusted: () => false,
			getSignal: () => undefined,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => undefined,
			compact: () => {},
			getSystemPrompt: () => "",
			...contextActions,
		},
	);
}

describe("runner cwd / default prompt options follow the remote snapshot", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: valid snapshot drives ctx.cwd and default getSystemPromptOptions`, () => {
			setRemoteEnv("devhost");
			(name === "K" ? kBridge : sBridge).registerRemoteResourceProvider(makeProvider(validSnapshot()));
			const runner = makeRunner(name, "/local/a");
			bindMinimal(runner, {});
			const ctx = runner.createContext();
			expect(ctx.cwd, name).toBe("/srv/b/proj");
			const options = runner.createCommandContext().getSystemPromptOptions();
			expect(options.cwd, name).toBe("/srv/b/proj");
			expect(options.skills.map((s: AnyModule) => s.name), name).toEqual(["b-only"]);
			expect(options.contextFiles, name).toEqual([{ path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }]);
		});

		test(`${name}: missing/error snapshot falls back to the runner cwd`, () => {
			setRemoteEnv("devhost");
			(name === "K" ? kBridge : sBridge).registerRemoteResourceProvider(makeProvider({ ...validSnapshot(), error: "down" }));
			const runner = makeRunner(name, "/local/a");
			bindMinimal(runner, {});
			expect(runner.createContext().cwd, name).toBe("/local/a");
			expect(runner.createCommandContext().getSystemPromptOptions().cwd, name).toBe("/local/a");
			(name === "K" ? kBridge : sBridge).clearRemoteResourceProvider();
			expect(runner.createContext().cwd, name).toBe("/local/a");
		});

		test(`${name}: local mode ignores the provider snapshot`, () => {
			setRemoteEnv(undefined);
			(name === "K" ? kBridge : sBridge).registerRemoteResourceProvider(makeProvider(validSnapshot()));
			const runner = makeRunner(name, "/local/a");
			bindMinimal(runner, {});
			expect(runner.createContext().cwd, name).toBe("/local/a");
		});
	}
});

describe("refreshAutocomplete seam", () => {
	test("K/S UI types declare optional refreshAutocomplete", () => {
		const kTypes = readFileSync(`${K_CORE}/extensions/types.ts`, "utf-8");
		const sTypes = readFileSync(`${S_CORE}/extensions/types.d.ts`, "utf-8");
		expect(kTypes).toContain("refreshAutocomplete?(): void;");
		expect(sTypes).toContain("refreshAutocomplete?(): void;");
	});

	test("K/S runner no-op UI contexts implement refreshAutocomplete", () => {
		const kRunnerSource = readFileSync(`${K_CORE}/extensions/runner.ts`, "utf-8");
		const sRunnerSource = readFileSync(`${S_CORE}/extensions/runner.js`, "utf-8");
		expect(kRunnerSource).toContain("refreshAutocomplete: () => {},");
		expect(sRunnerSource).toContain("refreshAutocomplete: () => { },");
	});

	test("K/S InteractiveMode.createExtensionUIContext rebuilds autocomplete on refresh", () => {
		const kInteractive = readFileSync(K_INTERACTIVE, "utf-8");
		const sInteractive = readFileSync(S_INTERACTIVE, "utf-8");
		expect(kInteractive).toContain("refreshAutocomplete: () => {");
		expect(kInteractive).toContain("this.setupAutocompleteProvider();");
		expect(sInteractive).toContain("refreshAutocomplete: () => {");
		expect(sInteractive).toContain("this.setupAutocompleteProvider();");
	});

	for (const name of ["K", "S"] as const) {
		test(`${name}: a UI context's refreshAutocomplete survives setUIContext wrapping`, () => {
			const runner = makeRunner(name, "/local/a");
			let refreshes = 0;
			const ui: AnyModule = {
				select: async () => undefined,
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
				onTerminalInput: () => () => {},
				setStatus: () => {},
				setWorkingMessage: () => {},
				setWorkingVisible: () => {},
				setWorkingIndicator: () => {},
				setHiddenThinkingLabel: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setHeader: () => {},
				setTitle: () => {},
				custom: async () => undefined,
				pasteToEditor: () => {},
				setEditorText: () => {},
				getEditorText: () => "",
				editor: async () => undefined,
				addAutocompleteProvider: () => {},
				setEditorComponent: () => {},
				getEditorComponent: () => undefined,
				get theme() {
					return {};
				},
				getAllThemes: () => [],
				getTheme: () => undefined,
				setTheme: () => ({ success: false, error: "test" }),
				getToolsExpanded: () => false,
				setToolsExpanded: () => {},
				refreshAutocomplete: () => {
					refreshes++;
				},
			};
			runner.setUIContext(ui, "interactive");
			expect(typeof runner.getUIContext().refreshAutocomplete, name).toBe("function");
			runner.getUIContext().refreshAutocomplete();
			expect(refreshes, name).toBe(1);
			runner.setUIContext(undefined, "print");
			expect(() => runner.getUIContext().refreshAutocomplete?.(), name).not.toThrow();
		});
	}
});
