/**
 * Task 5 skill-input refresh: direct and queued `/skill:` submissions refresh
 * the keyed remote snapshot before expansion, remote skills expand from
 * `snapshot.skillContents` (never a local read), global-local skills may use
 * `readFileSync` only when `allowLocalResource` permits, and local mode
 * retains the original `readFileSync` behavior. K and S parity.
 *
 * Run from the repo root:
 *   TMPDIR=$HOME/.cache/remote-resource-view-task5/tmp PI_CODING_AGENT_DIR="$PWD/agent" \
 *     bun test agent/extensions/pi-remote/skill-input.test.ts
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const K_ROOT = "/home/joseph/.pi-bolt/kits/1.7.3/pi-bolt-kit-linux-x64/tree/packages/coding-agent/src/core";
const S_ROOT = "/home/joseph/.pi/node_modules/@earendil-works/pi-coding-agent/dist/core";

type AnyModule = Record<string, any>;

let kSession: AnyModule;
let sSession: AnyModule;
let kLoader: AnyModule;
let sLoader: AnyModule;
let kBridge: AnyModule;
let sBridge: AnyModule;

const savedRemoteEnv: string | undefined = process.env.PI_REMOTE_ENV;

function setRemoteEnv(value: string | undefined): void {
	if (value === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = value;
}

beforeAll(async () => {
	kSession = await import(`${K_ROOT}/agent-session.ts`);
	sSession = await import(`${S_ROOT}/agent-session.js`);
	kBridge = await import(`${K_ROOT}/remote-resource-bridge.ts`);
	sBridge = await import(`${S_ROOT}/remote-resource-bridge.js`);
	kLoader = await import(`${K_ROOT}/resource-loader.ts`);
	sLoader = await import(`${S_ROOT}/resource-loader.js`);
});

afterEach(() => {
	setRemoteEnv(savedRemoteEnv);
	for (const bridge of [kBridge, sBridge]) {
		bridge?.clearRemoteResourceProvider?.();
		bridge?.clearRemoteResourceRuntimeHooks?.();
	}
});

function writeFile(path: string, content: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
}

function skillContent(name: string, description: string, body: string): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
}

interface Fixture {
	root: string;
	agentDir: string;
	globalSkillPath: string;
	aSkillPath: string;
}

function makeFixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "skill-input-"));
	const agentDir = join(root, "agent");
	const globalSkillPath = join(agentDir, "skills", "global-skill", "SKILL.md");
	writeFile(globalSkillPath, skillContent("global-skill", "Global local skill.", "GLOBAL-LOCAL-BODY"));
	const aSkillPath = join(root, "a", "proj", ".pi", "skills", "a-only", "SKILL.md");
	writeFile(aSkillPath, skillContent("a-only", "Project A skill.", "A-LOCAL-SENTINEL"));
	return { root, agentDir, globalSkillPath, aSkillPath };
}

function cleanup(fixture: Fixture): void {
	rmSync(fixture.root, { recursive: true, force: true });
}

const B_SKILL = {
	name: "b-only",
	description: "Remote B skill.",
	filePath: "/srv/b/skills/b-only/SKILL.md",
	baseDir: "/srv/b/skills/b-only",
	sourceInfo: {},
	disableModelInvocation: false,
};
const GLOBAL_SKILL = (fixture: Fixture) => ({
	name: "global-skill",
	description: "Global local skill.",
	filePath: fixture.globalSkillPath,
	baseDir: join(fixture.agentDir, "skills", "global-skill"),
	sourceInfo: {},
	disableModelInvocation: false,
});
const A_SKILL = (fixture: Fixture) => ({
	name: "a-only",
	description: "Project A skill.",
	filePath: fixture.aSkillPath,
	baseDir: join(fixture.root, "a", "proj", ".pi", "skills", "a-only"),
	sourceInfo: {},
	disableModelInvocation: false,
});

interface FakeProviderState {
	currentSnapshot: () => AnyModule | undefined;
	provider: AnyModule;
}

/** A provider whose only valid snapshot is the fresh B snapshot; the loader starts stale. */
function makeFakeProvider(fixture: Fixture): FakeProviderState {
	let current: AnyModule | undefined;
	const snapshot: AnyModule = {
		key: "remote\u0000devhost\u0000/srv/b/proj",
		cwd: "/srv/b/proj",
		skills: [B_SKILL, GLOBAL_SKILL(fixture), A_SKILL(fixture)],
		contextFiles: [{ path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }],
		skillContents: new Map<string, string>([
			[B_SKILL.filePath, skillContent("b-only", "Remote B skill.", "B-REMOTE-BODY")],
		]),
		diagnostics: [],
		projectResourcesPresent: true,
		remoteAllowedRoots: [],
		remoteAllowedFiles: [],
	};
	const provider: AnyModule = {
		prepare: async () => snapshot,
		current: () => current,
		commit: (snap: AnyModule) => {
			current = snap;
		},
		invalidate: (reason: string) => {
			current = kBridge.createRemoteResourceErrorSnapshot("/srv/b/proj", reason, "devhost");
		},
		skillContent: (filePath: string) => current?.skillContents?.get(filePath),
		isRemoteRequested: () => true,
		currentCwd: () => "/srv/b/proj",
		allowLocalResource: (p: string) => p === fixture.agentDir || p.startsWith(`${fixture.agentDir}/`),
		registerGlobalResourceRoot: () => {},
	};
	return { currentSnapshot: () => current, provider };
}

interface FakeSession {
	session: AnyModule;
	refreshCalls: string[];
	errors: AnyModule[];
	started: AnyModule[];
	queued: Array<{ kind: string; text: string }>;
	loader: AnyModule;
	provider: FakeProviderState;
}

/**
 * A prototype session whose loader starts with a STALE skill set (no b-only)
 * and whose `refreshRemoteSnapshot` swaps in the fresh B snapshot. Expansion
 * can only succeed if it runs after the refresh.
 */
function makeFakeSession(moduleName: "K" | "S", fixture: Fixture): FakeSession {
	const Session = moduleName === "K" ? kSession.AgentSession : sSession.AgentSession;
	const session: AnyModule = Object.create(Session.prototype);
	const refreshCalls: string[] = [];
	const errors: AnyModule[] = [];
	const started: AnyModule[] = [];
	const queued: Array<{ kind: string; text: string }> = [];
	const { provider } = makeFakeProvider(fixture);
	const freshSkills = [B_SKILL, GLOBAL_SKILL(fixture), A_SKILL(fixture)];
	const staleSkills = [GLOBAL_SKILL(fixture), A_SKILL(fixture)];
	let skills = staleSkills;
	const loader: AnyModule = {
		getSkills: () => ({ skills, diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getAppendSystemPrompt: () => [],
		refreshRemoteSnapshot: async (reason: string) => {
			refreshCalls.push(reason);
			skills = freshSkills;
			const snap: AnyModule = {
				key: "remote\u0000devhost\u0000/srv/b/proj",
				cwd: "/srv/b/proj",
				skills: freshSkills,
				contextFiles: [{ path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }],
				skillContents: new Map([[B_SKILL.filePath, skillContent("b-only", "Remote B skill.", "B-REMOTE-BODY")]]),
				diagnostics: [],
				projectResourcesPresent: true,
				remoteAllowedRoots: [],
				remoteAllowedFiles: [],
			};
			provider.commit(snap);
			return snap;
		},
	};
	session._resourceLoader = loader;
	session._extensionRunner = {
		hasHandlers: () => false,
		emitError: (err: AnyModule) => {
			errors.push(err);
		},
		getCommand: () => undefined,
	};
	session._emit = () => {};
	session._isEmittingAgentSettled = false;
	session._isAgentRunActive = false;
	session._abortCount = 0;
	session._runCount = 0;
	session._promptPreflightCount = 0;
	session._disposed = false;
	session._pendingNextTurnMessages = [];
	session._steeringMessages = [];
	session._followUpMessages = [];
	session._queuedMessagesWithImages = new Set();
	session._checkCompaction = async () => false;
	session._findLastAssistantMessage = () => undefined;
	session._normalizePromptImages = async (images: unknown) => ({ hints: [], images: images ?? [] });
	session._preparePromptAndToolLoadout = () => undefined;
	session.getActiveToolNames = () => [];
	session._validateModelAndAuth = async () => {};
	session._startRun = async (trigger: AnyModule) => {
		started.push(trigger);
	};
	session._queueSteer = async (text: string) => {
		queued.push({ kind: "steer", text });
	};
	session._queueFollowUp = async (text: string) => {
		queued.push({ kind: "followUp", text });
	};
	session._modelRuntime = { hasConfiguredAuth: () => true, checkAuth: async () => undefined };
	session.agent = { state: { model: { provider: "test-provider", id: "test-model", name: "Test" } }, steer: () => {}, followUp: () => {} };
	(kBridge.registerRemoteResourceProvider ?? sBridge.registerRemoteResourceProvider)(provider);
	return { session, refreshCalls, errors, started, queued, loader, provider };
}

describe("remote /skill: input refresh (K and S)", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: direct prompt refreshes before expansion and expands B from snapshot`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const fake = makeFakeSession(name, fixture);
				await fake.session.prompt("/skill:b-only extra-args");
				expect(fake.refreshCalls, name).toEqual(["skill-input"]);
				expect(fake.started, name).toHaveLength(1);
				const promptText: string = fake.started[0].prompt;
				expect(promptText, name).toContain("B-REMOTE-BODY");
				expect(promptText, name).toContain(`location="${B_SKILL.filePath}"`);
				expect(promptText, name).toContain(`References are relative to ${B_SKILL.baseDir}.`);
				expect(promptText, name).toContain("extra-args");
				expect(promptText, name).not.toContain("A-LOCAL-SENTINEL");
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: queued steer/followUp refresh before expansion`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const fake = makeFakeSession(name, fixture);
				await fake.session.steer("/skill:b-only");
				await fake.session.followUp("/skill:b-only");
				expect(fake.refreshCalls, name).toEqual(["skill-input", "skill-input"]);
				expect(fake.queued, name).toEqual([
					{ kind: "steer", text: expect.stringContaining("B-REMOTE-BODY") },
					{ kind: "followUp", text: expect.stringContaining("B-REMOTE-BODY") },
				]);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: /skill:a-only is not expanded from local disk`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const fake = makeFakeSession(name, fixture);
				await fake.session.prompt("/skill:a-only");
				expect(fake.started, name).toHaveLength(1);
				expect(fake.started[0].prompt, name).toBe("/skill:a-only");
				expect(fake.started[0].prompt, name).not.toContain("A-LOCAL-SENTINEL");
				expect(fake.errors, name).toHaveLength(1);
				expect(fake.errors[0].event, name).toBe("skill_expansion");
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: unknown skill passes through unchanged`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const fake = makeFakeSession(name, fixture);
				await fake.session.prompt("/skill:no-such-skill");
				expect(fake.started[0].prompt, name).toBe("/skill:no-such-skill");
				expect(fake.errors, name).toEqual([]);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: global local skill still expands via readFileSync`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const fake = makeFakeSession(name, fixture);
				await fake.session.prompt("/skill:global-skill");
				expect(fake.started[0].prompt, name).toContain("GLOBAL-LOCAL-BODY");
				expect(fake.started[0].prompt, name).toContain(`location="${fixture.globalSkillPath}"`);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: local mode retains readFileSync and does not refresh`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv(undefined);
				const fake = makeFakeSession(name, fixture);
				// Local loader returns the A skill file; no remote refresh may run.
				fake.loader.getSkills = () => ({ skills: [A_SKILL(fixture)], diagnostics: [] });
				const expanded = fake.session._expandSkillCommand("/skill:a-only");
				expect(expanded, name).toContain("A-LOCAL-SENTINEL");
				expect(fake.refreshCalls, name).toEqual([]);
			} finally {
				cleanup(fixture);
			}
		});
	}
});

describe("K _expandWithAttachedText refresh", () => {
	test("attached text refreshes first, then expands B with the attachment as args", async () => {
		const fixture = makeFixture();
		try {
			setRemoteEnv("devhost");
			const fake = makeFakeSession("K", fixture);
			await fake.session.prompt("/skill:b-only", { attachedText: "ATTACHED-TEXT" });
			// Refreshed before _expandWithAttachedText and again before _preparePrompt's expansion.
			expect(fake.refreshCalls).toEqual(["skill-input", "skill-input"]);
			expect(fake.started).toHaveLength(1);
			expect(fake.started[0].prompt).toContain("B-REMOTE-BODY");
			expect(fake.started[0].prompt).toContain("ATTACHED-TEXT");
		} finally {
			cleanup(fixture);
		}
	});

	test("_prepareRun replaces the base with normalized snapshot cwd/skills/contextFiles before before_agent_start", async () => {
		const fixture = makeFixture();
		try {
			setRemoteEnv("devhost");
			const fake = makeFakeSession("K", fixture);
			const normalize = kSession.normalizeBuildSystemPromptOptions ?? (await import(`${K_ROOT}/system-prompt.ts`)).normalizeBuildSystemPromptOptions;
			fake.session._baseSystemPromptOptions = normalize({ cwd: fixture.root, skills: [], contextFiles: [] });
			fake.session.agent = { state: { model: { id: "m1", name: "M1", provider: "p1" } } };
			let seenBase: AnyModule | undefined;
			fake.session._extensionRunner.emitBeforeAgentStart = async (_trigger: unknown, base: AnyModule) => {
				seenBase = base;
				return { systemPromptOptions: base, messages: [] };
			};
			await fake.session._prepareRun({ messageType: "user", prompt: "hello", images: undefined });
			expect(fake.refreshCalls).toEqual(["turn"]);
			expect(seenBase?.cwd).toBe("/srv/b/proj");
			expect(seenBase?.skills.map((s: AnyModule) => s.name)).toContain("b-only");
			expect(seenBase?.contextFiles).toEqual([{ path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }]);
			expect(fake.session._baseSystemPromptOptions.cwd).toBe("/srv/b/proj");
		} finally {
			cleanup(fixture);
		}
	});
});

describe("S _prepareRun normalization", () => {
	test("refreshes before selectedToolsBefore and assigns normalized snapshot options directly", async () => {
		const fixture = makeFixture();
		try {
			setRemoteEnv("devhost");
			const fake = makeFakeSession("S", fixture);
			const { normalizeBuildSystemPromptOptions } = await import(`${S_ROOT}/system-prompt.js`);
			fake.session._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({ cwd: fixture.root, skills: [], contextFiles: [], selectedTools: ["read"] });
			let seenBase: AnyModule | undefined;
			fake.session._extensionRunner.emitBeforeAgentStart = async (_trigger: unknown, base: AnyModule) => {
				seenBase = base;
				return { systemPromptOptions: base, messages: [] };
			};
			await fake.session._prepareRun({ messageType: "user", prompt: "hello", images: undefined });
			expect(fake.refreshCalls).toEqual(["turn"]);
			expect(seenBase?.cwd).toBe("/srv/b/proj");
			expect(seenBase?.skills.map((s: AnyModule) => s.name)).toContain("b-only");
			expect(seenBase?.contextFiles).toEqual([{ path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }]);
			expect(fake.session._baseSystemPromptOptions.cwd).toBe("/srv/b/proj");
			expect(fake.session._baseSystemPromptOptions).not.toHaveProperty("_currentBaseSystemPromptOptions");
			expect(sSession.AgentSession.prototype).not.toHaveProperty("_currentBaseSystemPromptOptions");
		} finally {
			cleanup(fixture);
		}
	});
});


describe("remote _prepareRun refresh failure is fail-closed (K and S)", () => {
	for (const name of ["K", "S"] as const) {
		test(`${name}: refresh error throws before before_agent_start and installs an empty error base`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const fake = makeFakeSession(name, fixture);
				const normalize = name === "K" ? (kSession.normalizeBuildSystemPromptOptions ?? (await import(`${K_ROOT}/system-prompt.ts`)).normalizeBuildSystemPromptOptions) : (await import(`${S_ROOT}/system-prompt.js`)).normalizeBuildSystemPromptOptions;
				fake.session._baseSystemPromptOptions = normalize({ cwd: fixture.root, skills: [A_SKILL(fixture)], contextFiles: [{ path: fixture.aSkillPath, content: "A-CONTEXT" }], selectedTools: ["read"] });
				fake.loader.refreshRemoteSnapshot = async () => {
					throw new Error("refresh boom");
				};
				let beforeCalls = 0;
				fake.session._extensionRunner.emitBeforeAgentStart = async () => {
					beforeCalls++;
					return { systemPromptOptions: fake.session._baseSystemPromptOptions, messages: [] };
				};
				await expect(fake.session._prepareRun({ messageType: "user", prompt: "hello", images: undefined })).rejects.toThrow("refresh boom");
				expect(beforeCalls).toBe(0);
				expect(fake.session._baseSystemPromptOptions.skills).toEqual([]);
				expect(fake.session._baseSystemPromptOptions.contextFiles).toEqual([]);
				expect(fake.session._baseSystemPromptOptions.cwd).not.toBe(fixture.root);
			} finally {
				cleanup(fixture);
			}
		});

		test(`${name}: skill-input refresh error empties the real loader and does not expand`, async () => {
			const fixture = makeFixture();
			try {
				setRemoteEnv("devhost");
				const fake = makeFakeSession(name, fixture);
				const loaderModule = name === "K" ? kLoader : sLoader;
				const bridge = name === "K" ? kBridge : sBridge;
				// Real loader, seeded with a good snapshot, so the assertions below
				// prove the loader itself empties on refresh throw — not a stub.
				const loader = new loaderModule.DefaultResourceLoader({ cwd: fixture.root, agentDir: fixture.agentDir });
				const good: AnyModule = {
					key: "remote\u0000devhost\u0000/srv/b/proj",
					cwd: "/srv/b/proj",
					skills: [B_SKILL],
					contextFiles: [{ path: "/srv/b/AGENTS.md", content: "B-CONTEXT" }],
					skillContents: new Map([[B_SKILL.filePath, skillContent("b-only", "Remote B skill.", "B-REMOTE-BODY")]]),
					diagnostics: [],
					projectResourcesPresent: true,
					remoteAllowedRoots: [],
					remoteAllowedFiles: [],
				};
				loader.applyRemoteSnapshot(good);
				expect(loader.getSkills().skills.map((s: AnyModule) => s.name)).toContain("b-only");
				expect(loader.getAgentsFiles().agentsFiles.map((f: AnyModule) => f.content)).toContain("B-CONTEXT");
				let current: AnyModule | undefined;
				const provider: AnyModule = {
					prepare: async () => {
						throw new Error("refresh boom");
					},
					current: () => current,
					commit: (snap: AnyModule) => {
						current = snap;
					},
					invalidate: () => {
						current = bridge.createRemoteResourceErrorSnapshot("/srv/b/proj", "refresh boom", "devhost");
					},
					skillContent: () => undefined,
					isRemoteRequested: () => true,
					currentCwd: () => "/srv/b/proj",
					allowLocalResource: () => false,
					registerGlobalResourceRoot: () => {},
				};
				bridge.registerRemoteResourceProvider(provider);
				bridge.registerRemoteResourceRuntimeHooks({
					prepareCallbacks: () => ({ loadLocal: async () => ({ skills: [], diagnostics: [], contextFiles: [] }), parseSkillContent: () => ({ skill: null, diagnostics: [] }), ignoreRulesFromContent: () => [] }),
					captureLocalSnapshot: () => good,
					reloadLocalResources: async () => {},
					rebuildSystemPrompt: () => {},
				});
				fake.session._resourceLoader = loader;
				await fake.session.steer("/skill:b-only");
				expect(fake.queued).toEqual([{ kind: "steer", text: "/skill:b-only" }]);
				expect(loader.getSkills().skills).toEqual([]);
				expect(loader.getSkills().diagnostics).toEqual([{ type: "error", message: "refresh boom" }]);
				expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
				expect(fake.errors).toEqual([]);
			} finally {
				cleanup(fixture);
			}
		});
	}
});
