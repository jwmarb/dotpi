import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAIN_ENV, VIRTUAL_MODEL_API } from "./lib.ts";
import { LEASE_DIR_ENV } from "./concurrency.ts";

const dirs: string[] = [];
const originalEnv = {
	lease: process.env[LEASE_DIR_ENV],
	agent: process.env.PI_CODING_AGENT_DIR,
	chain: process.env[CHAIN_ENV],
	subagentAgent: process.env.PI_SUBAGENT_AGENT,
	subagentRunId: process.env.PI_SUBAGENT_RUN_ID,
};
let importCounter = 0;

afterEach(() => {
	for (const [key, value] of [
		[LEASE_DIR_ENV, originalEnv.lease],
		["PI_CODING_AGENT_DIR", originalEnv.agent],
		[CHAIN_ENV, originalEnv.chain],
		["PI_SUBAGENT_AGENT", originalEnv.subagentAgent],
		["PI_SUBAGENT_RUN_ID", originalEnv.subagentRunId],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function makeRouter(
	windows: Array<number | undefined>,
	chain = ["a/1", "b/2"],
	env: { agent?: string | null; runId?: string | null } = {},
) {
	const leaseDir = mkdtempSync(join(tmpdir(), "model-fallback-fit-leases-"));
	const settingsDir = mkdtempSync(join(tmpdir(), "model-fallback-fit-settings-"));
	dirs.push(leaseDir, settingsDir);
	writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ modelFallback: { chain } }));
	process.env[LEASE_DIR_ENV] = leaseDir;
	process.env.PI_CODING_AGENT_DIR = settingsDir;
	delete process.env[CHAIN_ENV];
	const agent = env.agent === undefined ? "reviewer" : env.agent;
	const runId = env.runId === undefined ? "sub-a111" : env.runId;
	if (agent === null) delete process.env.PI_SUBAGENT_AGENT;
	else process.env.PI_SUBAGENT_AGENT = agent;
	if (runId === null) delete process.env.PI_SUBAGENT_RUN_ID;
	else process.env.PI_SUBAGENT_RUN_ID = runId;

	const mod = await import(`./index.js?mf-fit=${++importCounter}`);
	let routeFn: ((request: any, ctx: any) => any) | undefined;
	mod.default({
		on: () => {},
		getSettings: () => ({}),
		registerVirtualModel: (definition: { route: typeof routeFn }) => {
			routeFn = definition.route;
		},
		registerCommand: () => {},
	} as any);
	expect(routeFn).toBeDefined();

	const physical = (id: string, contextWindow: number | undefined) => ({
		provider: "p",
		id,
		api: "openai-completions",
		...(contextWindow === undefined ? {} : { contextWindow }),
	});
	const ctx = {
		hasUI: false,
		ui: { notify: () => {}, setStatus: () => {} },
		modelRegistry: {
			getAvailable: () => chain.map((id, index) => physical(id, windows[index])),
			hasConfiguredAuth: () => true,
		},
	};
	return { routeFn: routeFn!, ctx, leaseDir };
}

function messages(marker: "system" | "inline" | "tool" | "none", markerId = "sub-a111") {
	const markerText = `worker-reviewer-task:${markerId}`;
	return [
		{
			role: "system",
			content: marker === "system" ? `${markerText}\nsystem prompt` : "system prompt",
			toolsAdded: [{ name: "read", description: "read files", parameters: { type: "object" } }],
			timestamp: 0,
		},
		{
			role: "user",
			content: [
				{
					type: "text",
					text: marker === "inline" ? `${markerText}\nReview the complete diff` : "Review the diff",
				},
			],
			timestamp: 1,
		},
		...(marker === "tool"
			? [{
				role: "tool",
				content: [{ type: "text", text: `${markerText}\ntool output` }],
				timestamp: 2,
			}]
			: []),
	];
}

describe("reviewer context fit route integration", () => {
	test("routes a marked system-prompt request to a fitting model without spending another budget step", async () => {
		const { routeFn, ctx, leaseDir } = await makeRouter([128, 1_000_000]);
		const state = { index: 1, cycles: 2, probes: 0, home: 0, probing: false };
		const result = routeFn({ reason: "retry", state, thinkingLevel: undefined, messages: messages("system") }, ctx);
		expect(result.model.id).toBe("b/2");
		expect(result.state).toMatchObject({ index: 1, cycles: 3, probes: 0, home: 0 });
		expect(readdirSync(leaseDir)).toHaveLength(1);
	});

	test("routes an inline marked request to a fitting model", async () => {
		const { routeFn, ctx } = await makeRouter([128, 1_000_000]);
		const result = routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("inline") }, ctx);
		expect(result.model.id).toBe("b/2");
	});


	test("a non-reviewer process ignores the reviewer marker in user text", async () => {
		const { routeFn, ctx } = await makeRouter([128, 1_000_000], ["a/1", "b/2"], { agent: null });
		const result = routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("inline") }, ctx);
		expect(result.model.id).toBe("a/1");
	});

	test("a reviewer process ignores the marker in tool result text", async () => {
		const { routeFn, ctx } = await makeRouter([128, 1_000_000]);
		const result = routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("tool") }, ctx);
		expect(result.model.id).toBe("a/1");
	});

	test("a reviewer process requires the exact run-id marker", async () => {
		const { routeFn, ctx } = await makeRouter([128, 1_000_000]);
		const result = routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("system", "sub-b222") }, ctx);
		expect(result.model.id).toBe("a/1");
	});

	test("accepts an exact current eight-hex reviewer marker", async () => {
		const { routeFn, ctx } = await makeRouter([128, 1_000_000], ["a/1", "b/2"], { runId: "sub-a111b2c3" });
		const result = routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("system", "sub-a111b2c3") }, ctx);
		expect(result.model.id).toBe("b/2");
	});

	test("rejects suffixed legacy and current reviewer markers", async () => {
		const legacy = await makeRouter([128, 1_000_000], ["a/1", "b/2"], { runId: "sub-a111" });
		expect(legacy.routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("system", "sub-a111-extra") }, legacy.ctx).model.id).toBe("a/1");
		const current = await makeRouter([128, 1_000_000], ["a/1", "b/2"], { runId: "sub-a111b2c3" });
		expect(current.routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("system", "sub-a111b2c3-extra") }, current.ctx).model.id).toBe("a/1");
	});

	test("fails closed when no physical window can verify the complete request", async () => {
		const { routeFn, ctx, leaseDir } = await makeRouter([128, undefined]);
		expect(() => routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("system") }, ctx)).toThrow(
			"reviewer context fit exhausted",
		);
		expect(readdirSync(leaseDir)).toEqual([]);
	});

	test("treats an unknown physical window as unknown, not unlimited", async () => {
		const { routeFn, ctx, leaseDir } = await makeRouter([undefined, 128]);
		expect(() => routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("system") }, ctx)).toThrow(
			"reviewer context fit exhausted",
		);
		expect(readdirSync(leaseDir)).toEqual([]);
	});

	test("leaves an unmarked request on the legacy route even when it exceeds the window", async () => {
		const { routeFn, ctx, leaseDir } = await makeRouter([128, 1_000_000]);
		const result = routeFn({ reason: "user", state: undefined, thinkingLevel: undefined, messages: messages("none") }, ctx);
		expect(result.model.id).toBe("a/1");
		expect(readdirSync(leaseDir)).toHaveLength(1);
	});
	test("installed Pi routes the complete oversized reviewer request without compaction", async () => {
		const { routeFn, ctx } = await makeRouter([128, 1_000_000]);
		const { AgentSession, ModelRuntime } = await import("@earendil-works/pi-coding-agent");
		const virtualModel = { provider: "fallback", id: "auto", api: VIRTUAL_MODEL_API };
		const physicalA = { provider: "p", id: "a/1", api: "openai-completions", contextWindow: 128 };
		const physicalB = { provider: "p", id: "b/2", api: "openai-completions", contextWindow: 1_000_000 };
		const available = [physicalA, physicalB];
		const runtime = {
			virtualModels: new Map([
				["fallback", new Map([["auto", { model: virtualModel, route: (request: any) => routeFn(request, ctx) }]])],
			]),
			getPhysicalModel: (provider: string, id: string) =>
				available.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: () => true,
		};
		const requestMessages = messages("system") as any[];
		requestMessages[1].content[0].text += `\n${"x".repeat(200_000)}`;
		let compactions = 0;
		const session = Object.create(AgentSession.prototype) as any;
		Object.assign(session, {
			_modelRuntime: {
				resolveModel: (model: any, requestMessages: any, options: any) =>
					ModelRuntime.prototype.resolveModel.call(runtime, model, requestMessages, options),
			},
			agent: {
				state: { model: virtualModel, thinkingLevel: undefined, messages: [], tools: [] },
				prepareRequest: async (request: any) => ({ context: request.context }),
			},
			sessionManager: {
				buildSessionProjection: () => ({ messages: requestMessages }),
				getBranch: () => [],
				getEntry: () => undefined,
				appendCustomEntry: () => "entry",
			},
			_emit: () => {},
			_exceedsCompactionThreshold: (model: any) => model.contextWindow < 1000,
			_runAutoCompaction: async () => {
				compactions++;
			},
		});
		session._installAgentRequestProjection();
		const result = await session.agent.prepareRequest({
			context: { messages: requestMessages, tools: [] },
			model: virtualModel,
			thinkingLevel: undefined,
		});
		expect(result.model).toBe(physicalB);
		expect(result.context.messages).toEqual(requestMessages);
		expect(compactions).toBe(0);
	});

});
