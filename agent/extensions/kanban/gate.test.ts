/**
 * The orchestrator/subagent split: `kanban` for the human's pi, `todo` for a
 * spawned child — decided by `PI_SUBAGENT_RUN_ID`, inside each factory.
 *
 * Run from the repo root: `bun test agent/extensions/kanban/`
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import todo from "../todo.js";
import kanban from "./index.js";
import { FREE_TEXT_PARAMS, TOKEN_PARAMS } from "./lib.js";

interface ToolStub {
	name: string;
	execute?: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => unknown;
	/** pi's `prepareArguments` seam (`lib.ts`'s `prepareToolArgs`), when the tool declares one. */
	prepareArguments?: (args: unknown) => unknown;
	/** The TypeBox parameter schema the tool registered with. */
	parameters?: unknown;
}

interface Registered {
	tools: string[];
	toolObjs: ToolStub[];
	commands: string[];
	events: string[];
	handlers: Record<string, (...args: unknown[]) => unknown>;
}

/** A stub API that records what a factory registers, and nothing else. */
function stubApi(): { api: ExtensionAPI; seen: Registered } {
	const seen: Registered = { tools: [], toolObjs: [], commands: [], events: [], handlers: {} };
	const api = {
		registerTool: (tool: ToolStub) => {
			seen.tools.push(tool.name);
			seen.toolObjs.push(tool);
		},
		registerCommand: (name: string) => seen.commands.push(name),
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			seen.events.push(event);
			seen.handlers[event] = handler;
		},
	} as unknown as ExtensionAPI;
	return { api, seen };
}

const saved = process.env.PI_SUBAGENT_RUN_ID;
const savedRootSessionId = process.env.PI_SUBAGENT_ROOT_SESSION_ID;
afterEach(() => {
	if (saved === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
	else process.env.PI_SUBAGENT_RUN_ID = saved;
	if (savedRootSessionId === undefined) delete process.env.PI_SUBAGENT_ROOT_SESSION_ID;
	else process.env.PI_SUBAGENT_ROOT_SESSION_ID = savedRootSessionId;
});

describe("role gate", () => {
	test("the orchestrator gets kanban and no todo", () => {
		delete process.env.PI_SUBAGENT_RUN_ID;
		const k = stubApi();
		kanban(k.api);
		expect(k.seen.tools).toEqual(["kanban"]);
		expect(k.seen.commands).toEqual(["kanban"]);
		expect(k.seen.events).toContain("agent_before_settle");

		const t = stubApi();
		todo(t.api);
		expect(t.seen).toEqual({ tools: [], commands: [], events: [], toolObjs: [], handlers: {} });
	});

	test("the registered kanban tool carries the argument seam over its whole schema", () => {
		delete process.env.PI_SUBAGENT_RUN_ID;
		const k = stubApi();
		kanban(k.api);
		const def = k.seen.toolObjs.find((t) => t.name === "kanban")!;
		// `lib.test.ts` can only reach `prepareToolArgs` itself. The one call site in the
		// runtime is pi's `agent-loop.js`, so if pi renames or stops calling the hook the
		// suite has to notice here — otherwise it stays green while models get pi's
		// validation dump instead of this module's refusals.
		expect(typeof def.prepareArguments).toBe("function");
		// Quotes in the values, not in the JSON nesting: exactly what a model sends.
		expect(def.prepareArguments!({ op: '"drop"', id: '"k3"' })).toEqual({ op: "drop", id: "k3" });
		// The repair lists are the schema's, so a future string parameter cannot join one
		// side of the table and silently escape repair.
		const props = Object.keys((def.parameters as { properties: Record<string, unknown> }).properties).sort();
		expect(props).toEqual([...TOKEN_PARAMS, ...FREE_TEXT_PARAMS, "op", "titles"].sort());
	});

	test("a spawned subagent gets todo and no kanban", () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-a3f1";
		const k = stubApi();
		kanban(k.api);
		expect(k.seen).toEqual({ tools: [], commands: [], events: [], toolObjs: [], handlers: {} });

		const t = stubApi();
		todo(t.api);
		expect(t.seen.tools).toEqual(["todo"]);
		expect(t.seen.commands).toEqual(["todos"]);
		// No settle guard in a child: completion is child-done's, on agent_end.
		expect(t.seen.events).not.toContain("agent_before_settle");
	});

	test("the settle guard holds the turn open while cards are unaccounted", async () => {
		delete process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_ROOT_SESSION_ID;
		const k = stubApi();
		kanban(k.api);

		// One card on the board: the guard must not let the turn settle.
		const tool = k.seen.toolObjs.find((t) => t.name === "kanban");
		await tool!.execute!("t1", { op: "add", titles: ["a card"] }, undefined, undefined, { hasUI: false });

		const result = (await k.seen.handlers["agent_before_settle"]({
			outcome: "completed",
			entries: [],
		})) as { entries: Array<{ type: string; customType?: string }>; continue: boolean } | undefined;
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "kanban-reminder" });
	});
});
