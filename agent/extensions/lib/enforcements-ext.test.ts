/**
 * Unit tests for the top-level enforcements extension (../enforcements.ts):
 * the `tool_call` guard in orchestrator and subagent roles, the trust-gate
 * session_start warning, the subagent pause marker/report flow, the
 * orchestrator-only `enforcement` tool, and `/enforcements`.
 *
 * Run from the repo root:
 * `bun test agent/extensions/lib/enforcements-ext.test.ts`
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import enforcementsExtension from "../enforcements.js";
import {
	REPORT_HOOK_KEY,
	RESUME_HOOK_KEY,
	canonicalRulePath,
	clearEnforcementsCache,
	readEnforcementState,
	registerEnforcementReportHook,
	registerEnforcementResumeHook,
	type EnforcementResumeReport,
	type EnforcementResumeRequest,
} from "./enforcements.js";
import {
	readEnforcementPaused,
	recordEnforcementPause,
} from "../subagent-herdr/rundir.js";

type AnyFn = (...args: any[]) => any;

interface ToolDef {
	name: string;
	execute: (id: string, params: any, signal?: any, onUpdate?: any, ctx?: any) => Promise<any>;
	[key: string]: any;
}

interface CommandDef {
	handler: (args: string, ctx: any) => Promise<void>;
	[key: string]: any;
}

function fakePi() {
	const handlers = new Map<string, AnyFn[]>();
	const tools = new Map<string, ToolDef>();
	const commands = new Map<string, CommandDef>();
	const api = {
		on(name: string, handler: AnyFn) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerTool(tool: ToolDef) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, def: CommandDef) {
			commands.set(name, def);
		},
	};
	return {
		api,
		handlers,
		tools,
		commands,
		async fire(name: string, ...args: any[]) {
			const list = handlers.get(name) ?? [];
			let last: any;
			for (const h of list) last = await h(...args);
			return last;
		},
	};
}

const ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"PI_SUBAGENT_RUN_ID",
	"PI_SUBAGENT_RUN_DIR",
	"PI_SUBAGENT_AGENT",
] as const;

const savedEnv: Record<string, string | undefined> = {};

let root: string;
let agentRoot: string;
let projectDir: string;

beforeEach(() => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	for (const key of ENV_KEYS) delete process.env[key];
	clearEnforcementsCache();
	const g = globalThis as Record<symbol, unknown>;
	delete g[RESUME_HOOK_KEY];
	delete g[REPORT_HOOK_KEY];

	root = mkdtempSync(path.join(os.tmpdir(), "enforcements-ext-"));
	agentRoot = path.join(root, "agent");
	projectDir = path.join(root, "project");
	mkdirSync(agentRoot, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentRoot;
});

afterEach(() => {
	clearEnforcementsCache();
	const g = globalThis as Record<symbol, unknown>;
	delete g[RESUME_HOOK_KEY];
	delete g[REPORT_HOOK_KEY];
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

function writeGlobalRule(id: string, source: string): string {
	const dir = path.join(agentRoot, "enforcements");
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${id}.ts`);
	writeFileSync(file, source, "utf-8");
	return file;
}

function writeProjectRule(project: string, id: string, source: string): string {
	const dir = path.join(project, ".pi", "agent", "enforcements");
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${id}.ts`);
	writeFileSync(file, source, "utf-8");
	return file;
}

/** A project with `.pi/settings.json` (trust-requiring) so the trust gate can open. */
function makeTrustedProject(name = "proj-trusted"): string {
	const dir = path.join(root, name);
	mkdirSync(path.join(dir, ".pi", "agent", "enforcements"), { recursive: true });
	writeFileSync(path.join(dir, ".pi", "settings.json"), "{}", "utf-8");
	return dir;
}

function blockingRuleSource(
	id: string,
	opts: { needle?: string; enabled?: boolean; reason?: string } = {},
): string {
	const needle = JSON.stringify(opts.needle ?? "forbidden");
	const reason = JSON.stringify(opts.reason ?? `blocked by ${id}`);
	const enabledLine = opts.enabled === undefined ? "" : `  enabled: ${opts.enabled},\n`;
	return `export const enforcement = {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(`Rule ${id}`)},
  description: ${JSON.stringify(`Description for ${id}`)},
${enabledLine}};
export function check(call, helpers) {
  if (!call.command.includes(${needle})) return { kind: "allow" };
  return { kind: "block", reason: ${reason} };
}
`;
}

function detailRuleSource(id: string): string {
	return `export const enforcement = {
  id: ${JSON.stringify(id)},
  name: "Detail",
  description: "Reports call details.",
};
export function check(call, helpers) {
  if (!call.command.includes("forbidden")) return { kind: "allow" };
  return {
    kind: "block",
    reason: "tool=" + call.toolName + " host=" + (call.host ?? "local") + " cwd=" + call.cwd + " isSubagent=" + call.isSubagent,
  };
}
`;
}

function brokenRuleSource(id: string, message: string): string {
	return `export const enforcement = {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(`Broken ${id}`)},
  description: "A rule that throws in check().",
};
export function check() {
  throw new Error(${JSON.stringify(message)});
}
`;
}

function toolText(result: any): string {
	return (result?.content ?? []).map((c: any) => c?.text ?? "").join("\n");
}

describe("writeAtomicFile temp-name collision", () => {
	// Declared first so its writes are the first `writeAtomicFile` calls in this
	// file: the monotonic counter then starts at 1 and the blocked temp names
	// below are predictable under the frozen clock.
	test("same-millisecond writes use distinct monotonic temp names", async () => {
		jest.useFakeTimers();
		try {
			const pi = fakePi();
			enforcementsExtension(pi.api as never);
			const tool = pi.tools.get("enforcement")!;
			const ctx = { cwd: projectDir, isProjectTrusted: () => false };
			const enforcementsDir = path.join(agentRoot, "enforcements");
			const rulePath = path.join(enforcementsDir, "mono-rule.ts");
			const src1 = blockingRuleSource("mono-rule", { reason: "first" });
			const src2 = blockingRuleSource("mono-rule", { reason: "second" });
			// Both temp names a same-millisecond write could take: the counterless
			// `.tmp` and the first counter value `.1.tmp`. Blocking both makes the
			// second write fail without the monotonic counter and pass with it.
			const blocked = [
				`${rulePath}.${process.pid}.${Date.now()}.tmp`,
				`${rulePath}.${process.pid}.${Date.now()}.1.tmp`,
			];
			for (const b of blocked) mkdirSync(b, { recursive: true });
			let firstError: unknown;
			try {
				await tool.execute(
					"a",
					{ op: "upsert", scope: "global", id: "mono-rule", code: src1 },
					undefined,
					undefined,
					ctx,
				);
			} catch (err) {
				firstError = err;
			}
			expect(firstError).toBeDefined();
			expect(existsSync(rulePath)).toBe(false);
			// Same frozen millisecond: the counter has moved on, so the second
			// write lands even though the first temp name is still blocked.
			const second = await tool.execute(
				"b",
				{ op: "upsert", scope: "global", id: "mono-rule", code: src2 },
				undefined,
				undefined,
				ctx,
			);
			expect(second.isError).toBeFalsy();
			expect(readFileSync(rulePath, "utf-8")).toBe(src2);
			for (const b of blocked) rmSync(b, { recursive: true, force: true });
			expect(readdirSync(enforcementsDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
		} finally {
			jest.useRealTimers();
		}
	});
});


describe("enforcements extension", () => {
	test("1. tool_call blocks bash/powershell/on_halt matching an active rule, ignores other tools/non-string, passes host", async () => {
		const pi = fakePi();
		writeGlobalRule("detail", detailRuleSource("detail"));
		enforcementsExtension(pi.api as never);
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };

		for (const toolName of ["bash", "powershell", "on_halt"] as const) {
			const input = { command: "run forbidden" };
			const res = await pi.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "t1", toolName, input },
				ctx,
			);
			expect(res?.block).toBe(true);
			expect(res?.reason).toContain(`tool=${toolName}`);
			expect(res?.reason).toContain("host=local");
			expect(res?.reason).toContain(`cwd=${projectDir}`);
			expect(res?.reason).toContain("isSubagent=false");
			expect(input.command).toBe("run forbidden");
		}

		expect(
			await pi.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "t2", toolName: "read", input: { path: "x" } },
				ctx,
			),
		).toBeUndefined();

		expect(
			await pi.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "t3", toolName: "bash", input: { command: 42 } },
				ctx,
			),
		).toBeUndefined();

		const withHost = await pi.fire(
			"tool_call",
			{ type: "tool_call", toolCallId: "t4", toolName: "bash", input: { command: "run forbidden", host: "dev" } },
			ctx,
		);
		expect(withHost?.block).toBe(true);
		expect(withHost?.reason).toContain("host=dev");
	});

	test("2. project trust-bypass trap: enforcements-only repo does not load rules and warns naming .pi/settings.json", async () => {
		const pi = fakePi();
		const projectOnly = path.join(root, "proj-only");
		writeProjectRule(projectOnly, "foo", blockingRuleSource("foo"));
		enforcementsExtension(pi.api as never);

		const notices: Array<{ msg: string; kind: string }> = [];
		const ctx = {
			cwd: projectOnly,
			isProjectTrusted: () => true,
			hasUI: true,
			ui: {
				notify: (msg: string, kind: string) => notices.push({ msg, kind }),
			},
		};

		await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const warning = notices.find((n) => n.kind === "warning");
		expect(warning).toBeDefined();
		expect(warning!.msg).toContain(".pi/settings.json");
		expect(warning!.msg).toContain("{}");
		expect(warning!.msg).toContain("--approve");
		expect(warning!.msg.toLowerCase()).toContain("trust");

		const res = await pi.fire(
			"tool_call",
			{ type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "forbidden" } },
			ctx,
		);
		expect(res).toBeUndefined();

		// Without UI the warning goes to console.error.
		const pi2 = fakePi();
		enforcementsExtension(pi2.api as never);
		const original = console.error;
		const errors: string[] = [];
		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		};
		try {
			await pi2.fire(
				"session_start",
				{ type: "session_start", reason: "new" },
				{ cwd: projectOnly, isProjectTrusted: () => true, hasUI: false },
			);
		} finally {
			console.error = original;
		}
		expect(errors.some((e) => e.includes(".pi/settings.json") && e.includes("--approve"))).toBe(true);
	});

	test("3. session_start resets TrustRequiringSnapshot so a mid-session settings.json cannot open the gate", async () => {
		const pi = fakePi();
		const projectOnly = path.join(root, "proj-freeze");
		writeProjectRule(projectOnly, "foo", blockingRuleSource("foo"));
		enforcementsExtension(pi.api as never);
		const ctx = {
			cwd: projectOnly,
			isProjectTrusted: () => true,
			hasUI: true,
			ui: { notify: () => {} },
		};
		const call = () =>
			pi.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "forbidden" } },
				ctx,
			);

		await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
		expect(await call()).toBeUndefined();

		// Mid-session trust-requiring resource appears; the frozen snapshot stays false.
		writeFileSync(path.join(projectOnly, ".pi", "settings.json"), "{}", "utf-8");
		expect(await call()).toBeUndefined();

		// Every session_start resets the snapshot; the next probe sees disk.
		await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
		const res = await call();
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain("foo");
	});

	test("4. broken rule in orchestrator fails closed naming id, path, error and enforcement / /enforcements", async () => {
		const pi = fakePi();
		const rulePath = writeGlobalRule("broken-rule", brokenRuleSource("broken-rule", "boom"));
		enforcementsExtension(pi.api as never);
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };

		const res = await pi.fire(
			"tool_call",
			{ type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "echo hi" } },
			ctx,
		);
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain("broken-rule");
		expect(res?.reason).toContain(rulePath);
		expect(res?.reason).toContain("boom");
		expect(res?.reason).toContain("enforcement");
		expect(res?.reason).toContain("/enforcements");
	});

	test("5. broken rule in subagent writes pause marker, reports once (deduped), returns pause guidance", async () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-a3f1";
		const runDir = path.join(root, "run5");
		mkdirSync(runDir, { recursive: true });
		process.env.PI_SUBAGENT_RUN_DIR = runDir;

		const pi = fakePi();
		const rulePath = writeGlobalRule("broken-sub", brokenRuleSource("broken-sub", "kaboom"));
		const reports: Array<{ message: string; opts: any }> = [];
		registerEnforcementReportHook((message, opts) => {
			reports.push({ message, opts });
			return true;
		});
		enforcementsExtension(pi.api as never);
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };
		const event = {
			type: "tool_call",
			toolCallId: "t",
			toolName: "bash",
			input: { command: "echo hi" },
		};

		const res = await pi.fire("tool_call", event, ctx);
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain("Do not retry");
		expect(res?.reason).toContain("end your turn");
		expect(res?.reason).toContain("broken-sub");

		const paused = readEnforcementPaused(runDir);
		expect(paused.paused).toHaveLength(1);
		expect(paused.paused[0].ruleId).toBe("broken-sub");
		expect(paused.paused[0].rulePath).toBe(canonicalRulePath(rulePath));
		expect(paused.paused[0].error).toContain("kaboom");
		expect(paused.paused[0].toolName).toBe("bash");

		expect(reports).toHaveLength(1);
		expect(reports[0].opts).toEqual({ directToRoot: true });
		expect(reports[0].message).toContain("sub-a3f1");
		expect(reports[0].message).toContain("broken-sub");
		expect(reports[0].message).toContain("kaboom");
		expect(reports[0].message).toContain("global");

		// Repeat call with the same failure: blocked again, no duplicate report.
		const res2 = await pi.fire("tool_call", event, ctx);
		expect(res2?.block).toBe(true);
		expect(reports).toHaveLength(1);
		expect(readEnforcementPaused(runDir).paused).toHaveLength(1);
	});

	test("6b. a subagent whose pause marker cannot be written still blocks with pause guidance and the error text", async () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-d5e6";
		// The run dir never exists: the marker write fails with ENOENT.
		const runDir = path.join(root, "missing-run-dir");
		process.env.PI_SUBAGENT_RUN_DIR = runDir;

		const pi = fakePi();
		writeGlobalRule("broken-mkdir", brokenRuleSource("broken-mkdir", "no dir here"));
		const reports: string[] = [];
		registerEnforcementReportHook((message) => {
			reports.push(message);
			return true;
		});
		enforcementsExtension(pi.api as never);
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };
		const event = { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "echo hi" } };

		const res = await pi.fire("tool_call", event, ctx);
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain("Do not retry");
		expect(res?.reason).toContain("broken-mkdir");
		expect(res?.reason).toMatch(/pause marker write/i);
		// The raw fs exception never leaks: the reason names it, it does not throw.
		// The raw fs exception never escapes as a throw; its message is the
		// useful error text the guidance carries.
		expect(res?.reason).toContain("ENOENT");
		// The report hook never ran: the marker write failed before it.
		expect(reports).toHaveLength(0);
	});

	test("6c. a throwing report hook does not escape: the marker stays recorded and the guidance names the failure", async () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-f7a8";
		const runDir = path.join(root, "run6c");
		mkdirSync(runDir, { recursive: true });
		process.env.PI_SUBAGENT_RUN_DIR = runDir;

		const pi = fakePi();
		writeGlobalRule("broken-report", brokenRuleSource("broken-report", "report boom"));
		registerEnforcementReportHook(() => {
			throw new Error("hook exploded");
		});
		enforcementsExtension(pi.api as never);
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };
		const event = { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "echo hi" } };

		const res = await pi.fire("tool_call", event, ctx);
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain("Do not retry");
		expect(res?.reason).toContain("broken-report");
		expect(res?.reason).toContain("hook exploded");
		// The marker was recorded before the report failed, and stays recorded.
		const paused = readEnforcementPaused(runDir);
		expect(paused.paused).toHaveLength(1);
		expect(paused.paused[0].ruleId).toBe("broken-report");
	});

	test("6. already-paused subagent stays blocked naming paused rules and records newly failing rules", async () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-b4c2";
		const runDir = path.join(root, "run6");
		mkdirSync(runDir, { recursive: true });
		process.env.PI_SUBAGENT_RUN_DIR = runDir;
		recordEnforcementPause(runDir, {
			ruleId: "paused-rule",
			scope: "global",
			rulePath: "/tmp/paused-rule.ts",
			error: "old error",
			toolName: "bash",
			pausedAt: 1,
		});

		const pi = fakePi();
		const reports: Array<{ message: string; opts?: unknown }> = [];
		registerEnforcementReportHook((message, opts) => {
			reports.push({ message, opts });
			return true;
		});
		enforcementsExtension(pi.api as never);
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };

		// No on-disk rules: evaluation allows, the existing marker still blocks.
		for (const toolName of ["bash", "powershell", "on_halt"] as const) {
			const res = await pi.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "t", toolName, input: { command: "echo hi" } },
				ctx,
			);
			expect(res?.block).toBe(true);
			expect(res?.reason).toContain("paused-rule");
			expect(res?.reason).toContain("Do not retry");
		}
		expect(reports).toHaveLength(0);

		// A newly failing rule is STILL evaluated, recorded, and reported.
		writeGlobalRule("new-broken", brokenRuleSource("new-broken", "fresh failure"));
		const res = await pi.fire(
			"tool_call",
			{ type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "echo hi" } },
			ctx,
		);
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain("new-broken");
		expect(res?.reason).toContain("paused-rule");

		const paused = readEnforcementPaused(runDir).paused;
		expect(paused.map((p) => p.ruleId).sort()).toEqual(["new-broken", "paused-rule"]);
		expect(reports).toHaveLength(1);
		expect(reports[0].message).toContain("new-broken");
		expect(reports[0].opts).toEqual({ directToRoot: true });
	});

	test("7. subagent registers neither enforcement tool nor /enforcements command", () => {
		process.env.PI_SUBAGENT_RUN_ID = "sub-c5d3";
		const sub = fakePi();
		enforcementsExtension(sub.api as never);
		expect(sub.tools.size).toBe(0);
		expect(sub.commands.size).toBe(0);
		expect(sub.handlers.has("tool_call")).toBe(true);
		expect(sub.handlers.has("session_start")).toBe(true);

		delete process.env.PI_SUBAGENT_RUN_ID;
		const orch = fakePi();
		enforcementsExtension(orch.api as never);
		expect(orch.tools.has("enforcement")).toBe(true);
		expect(orch.commands.has("enforcements")).toBe(true);
	});

	test("8. enforcement tool upsert validates before writing, writes atomically, syncs skill, invokes resume, warns on project/global collision", async () => {
		const pi = fakePi();
		enforcementsExtension(pi.api as never);
		const tool = pi.tools.get("enforcement")!;
		expect(tool).toBeDefined();

		const resumeRequests: EnforcementResumeRequest[] = [];
		const report: EnforcementResumeReport = {
			resumed: ["sub-a3f1"],
			stillPaused: [{ runId: "sub-b2b2", remaining: ["other"] }],
			failed: [{ runId: "sub-c3c3", error: "sendPrompt failed" }],
		};
		registerEnforcementResumeHook(async (req) => {
			resumeRequests.push(req);
			return report;
		});
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };

		// Invalid source is rejected WITHOUT touching disk.
		const bad = await tool.execute(
			"id1",
			{ op: "upsert", scope: "global", id: "bad-rule", code: `export const enforcement = { id: "bad-rule" };` },
			undefined,
			undefined,
			ctx,
		);
		expect(bad.isError).toBe(true);
		expect(existsSync(path.join(agentRoot, "enforcements", "bad-rule.ts"))).toBe(false);
		expect(resumeRequests).toHaveLength(0);

		// Valid source writes the file, syncs the generated skill, and triggers resume.
		const source = blockingRuleSource("good-rule");
		const ok = await tool.execute(
			"id2",
			{ op: "upsert", scope: "global", id: "good-rule", code: source },
			undefined,
			undefined,
			ctx,
		);
		expect(ok.isError).toBeFalsy();
		const rulePath = path.join(agentRoot, "enforcements", "good-rule.ts");
		expect(readFileSync(rulePath, "utf-8")).toBe(source);
		const skillPath = path.join(agentRoot, "enforcements", "generated-skills", "good-rule", "SKILL.md");
		expect(existsSync(skillPath)).toBe(true);
		expect(readFileSync(skillPath, "utf-8")).toContain("Rule good-rule");

		expect(resumeRequests).toHaveLength(1);
		expect(resumeRequests[0]).toEqual({
			ruleId: "good-rule",
			scope: "global",
			canonicalPath: canonicalRulePath(rulePath),
			action: "fixed",
		});
		const text = toolText(ok);
		expect(text).toContain("resumed");
		expect(text).toContain("sub-a3f1");
		expect(text).toContain("stillPaused");
		expect(text).toContain("failed");
		expect(ok.details.resume).toEqual(report);

		// Project scope refused while the trust gate is closed.
		const refused = await tool.execute(
			"id3",
			{ op: "upsert", scope: "project", id: "proj-rule", code: blockingRuleSource("proj-rule") },
			undefined,
			undefined,
			ctx,
		);
		expect(refused.isError).toBe(true);
		expect(toolText(refused)).toContain(".pi/settings.json");

		// Creating a project rule with the same id as an active global rule warns loudly.
		const trustedProject = makeTrustedProject("proj8");
		const coll = await tool.execute(
			"id4",
			{ op: "upsert", scope: "project", id: "good-rule", code: blockingRuleSource("good-rule") },
			undefined,
			undefined,
			{ cwd: trustedProject, isProjectTrusted: () => true },
		);
		expect(coll.isError).toBeFalsy();
		const collText = toolText(coll).toLowerCase();
		expect(collText).toContain("global");
		expect(collText).toContain("wins");
	});

	test("8b. upsert of a project rule shadowed by a same-id global rule leaves no active generated skill", async () => {
		const pi = fakePi();
		enforcementsExtension(pi.api as never);
		const tool = pi.tools.get("enforcement")!;
		// A global rule with the id, and a stale project generated skill for it.
		writeGlobalRule("shadowed-rule", blockingRuleSource("shadowed-rule"));
		const trustedProject = makeTrustedProject("proj8b");
		const projDir = path.join(trustedProject, ".pi", "agent", "enforcements");
		const staleSkill = path.join(projDir, "generated-skills", "shadowed-rule", "SKILL.md");
		mkdirSync(path.dirname(staleSkill), { recursive: true });
		writeFileSync(staleSkill, "stale", "utf-8");

		const res = await tool.execute(
			"id1",
			{ op: "upsert", scope: "project", id: "shadowed-rule", code: blockingRuleSource("shadowed-rule") },
			undefined,
			undefined,
			{ cwd: trustedProject, isProjectTrusted: () => true },
		);
		expect(res.isError).toBeFalsy();
		const text = toolText(res).toLowerCase();
		expect(text).toContain("global");
		expect(text).toContain("wins");
		// The project rule file is written, but no generated skill is left active:
		// the stale one is removed and none is synced.
		expect(existsSync(path.join(projDir, "shadowed-rule.ts"))).toBe(true);
		expect(existsSync(staleSkill)).toBe(false);
		expect(res.details.skillPath).toBeUndefined();
	});

	test("9. enforcement tool enable/disable/remove updates state/skills, resumes on disable/remove, refuses project toggle of global rule", async () => {
		const pi = fakePi();
		enforcementsExtension(pi.api as never);
		const tool = pi.tools.get("enforcement")!;

		const resumeRequests: EnforcementResumeRequest[] = [];
		const report: EnforcementResumeReport = { resumed: ["sub-d4d4"], stillPaused: [], failed: [] };
		registerEnforcementResumeHook(async (req) => {
			resumeRequests.push(req);
			return report;
		});
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };

		await tool.execute(
			"u",
			{ op: "upsert", scope: "global", id: "toggle-rule", code: blockingRuleSource("toggle-rule") },
			undefined,
			undefined,
			ctx,
		);
		resumeRequests.length = 0;

		const enforcementsDir = path.join(agentRoot, "enforcements");
		const rulePath = path.join(enforcementsDir, "toggle-rule.ts");
		const canonical = canonicalRulePath(rulePath);
		const skillPath = path.join(enforcementsDir, "generated-skills", "toggle-rule", "SKILL.md");
		expect(existsSync(skillPath)).toBe(true);

		const dis = await tool.execute(
			"d",
			{ op: "disable", scope: "global", id: "toggle-rule" },
			undefined,
			undefined,
			ctx,
		);
		expect(dis.isError).toBeFalsy();
		expect(readEnforcementState(enforcementsDir).disabled).toContain("toggle-rule");
		expect(existsSync(skillPath)).toBe(false);
		expect(dis.details.skillPath).toBeUndefined();
		expect(resumeRequests).toHaveLength(1);
		expect(resumeRequests[0]).toEqual({
			ruleId: "toggle-rule",
			scope: "global",
			canonicalPath: canonical,
			action: "disabled",
		});
		expect(dis.details.resume.resumed).toContain("sub-d4d4");

		const en = await tool.execute(
			"e",
			{ op: "enable", scope: "global", id: "toggle-rule" },
			undefined,
			undefined,
			ctx,
		);
		expect(en.isError).toBeFalsy();
		const state = readEnforcementState(enforcementsDir);
		expect(state.enabled).toContain("toggle-rule");
		expect(state.disabled).not.toContain("toggle-rule");
		expect(existsSync(skillPath)).toBe(true);
		expect(en.details.skillPath).toBe(skillPath);
		expect(resumeRequests).toHaveLength(1); // enable does not resume

		const rm = await tool.execute(
			"r",
			{ op: "remove", scope: "global", id: "toggle-rule" },
			undefined,
			undefined,
			ctx,
		);
		expect(rm.isError).toBeFalsy();
		expect(existsSync(rulePath)).toBe(false);
		expect(existsSync(skillPath)).toBe(false);
		const stateAfter = readEnforcementState(enforcementsDir);
		expect(stateAfter.enabled).not.toContain("toggle-rule");
		expect(stateAfter.disabled).not.toContain("toggle-rule");
		expect(resumeRequests).toHaveLength(2);
		expect(resumeRequests[1]).toEqual({
			ruleId: "toggle-rule",
			scope: "global",
			canonicalPath: canonical,
			action: "removed",
		});

		// Refuses disabling a global rule via scope "project" (shadowed project rule).
		writeGlobalRule("shared-rule", blockingRuleSource("shared-rule"));
		const trustedProject = makeTrustedProject("proj9");
		const projRulePath = writeProjectRule(trustedProject, "shared-rule", blockingRuleSource("shared-rule"));
		const pctx = { cwd: trustedProject, isProjectTrusted: () => true };
		const refused = await tool.execute(
			"p",
			{ op: "disable", scope: "project", id: "shared-rule" },
			undefined,
			undefined,
			pctx,
		);
		expect(refused.isError).toBe(true);
		expect(toolText(refused).toLowerCase()).toContain("shadow");
		expect(existsSync(projRulePath)).toBe(true);
		const projState = readEnforcementState(path.join(trustedProject, ".pi", "agent", "enforcements"));
		expect(projState.disabled).not.toContain("shared-rule");
		const globalState = readEnforcementState(enforcementsDir);
		expect(globalState.disabled).not.toContain("shared-rule");
	});

	test("9b. enable reports skillPath only when the generated skill exists", async () => {
		const pi = fakePi();
		enforcementsExtension(pi.api as never);
		const tool = pi.tools.get("enforcement")!;
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };
		const enforcementsDir = path.join(agentRoot, "enforcements");
		const skillPath = path.join(enforcementsDir, "generated-skills", "broken-toggle", "SKILL.md");

		// A broken rule on disk: enable succeeds but no skill is generated.
		writeGlobalRule("broken-toggle", "export const enforcement = {");
		const en = await tool.execute(
			"e",
			{ op: "enable", scope: "global", id: "broken-toggle" },
			undefined,
			undefined,
			ctx,
		);
		expect(en.isError).toBeFalsy();
		expect(en.details.skillPath).toBeUndefined();
		expect(existsSync(skillPath)).toBe(false);

		// Fix the rule and enable again: the skill exists and is reported.
		writeGlobalRule("broken-toggle", blockingRuleSource("broken-toggle"));
		const en2 = await tool.execute(
			"e2",
			{ op: "enable", scope: "global", id: "broken-toggle" },
			undefined,
			undefined,
			ctx,
		);
		expect(en2.isError).toBeFalsy();
		expect(en2.details.skillPath).toBe(skillPath);
		expect(existsSync(skillPath)).toBe(true);
	});


	test("10. enforcement tool test dry-runs command against active rules or a single id without mutating disk", async () => {
		const pi = fakePi();
		enforcementsExtension(pi.api as never);
		const tool = pi.tools.get("enforcement")!;
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };
		const enforcementsDir = path.join(agentRoot, "enforcements");

		writeGlobalRule("active-rule", blockingRuleSource("active-rule", { needle: "forbidden" }));
		writeGlobalRule(
			"disabled-rule",
			blockingRuleSource("disabled-rule", { needle: "forbidden", enabled: false }),
		);
		const before = readdirSync(enforcementsDir).sort();

		const blocked = await tool.execute(
			"t1",
			{ op: "test", command: "run forbidden", toolName: "bash" },
			undefined,
			undefined,
			ctx,
		);
		expect(blocked.isError).toBeFalsy();
		expect(blocked.details.verdict).toBe("block");
		const blockedText = toolText(blocked);
		expect(blockedText).toContain("active-rule");
		expect(blockedText).toContain("blocked by active-rule");
		expect(blockedText).not.toContain("blocked by disabled-rule");

		const allowed = await tool.execute(
			"t2",
			{ op: "test", command: "echo safe", toolName: "bash" },
			undefined,
			undefined,
			ctx,
		);
		expect(allowed.details.verdict).toBe("allow");

		// Single disabled rule is tested specifically.
		const single = await tool.execute(
			"t3",
			{ op: "test", id: "disabled-rule", command: "run forbidden", toolName: "bash" },
			undefined,
			undefined,
			ctx,
		);
		expect(single.isError).toBeFalsy();
		expect(single.details.verdict).toBe("block");
		expect(toolText(single)).toContain("disabled-rule");

		const missing = await tool.execute("t4", { op: "test" }, undefined, undefined, ctx);
		expect(missing.isError).toBe(true);

		expect(readdirSync(enforcementsDir).sort()).toEqual(before);
		expect(existsSync(path.join(enforcementsDir, "generated-skills"))).toBe(false);
	});

	test("11. /enforcements handles list, enable, disable, remove, and bad usage", async () => {
		const pi = fakePi();
		enforcementsExtension(pi.api as never);
		const cmd = pi.commands.get("enforcements")!;
		expect(cmd).toBeDefined();

		const notices: Array<{ msg: string; kind: string }> = [];
		const ctx = {
			cwd: projectDir,
			isProjectTrusted: () => false,
			hasUI: true,
			ui: {
				notify: (msg: string, kind: string) => notices.push({ msg, kind }),
			},
		};
		const enforcementsDir = path.join(agentRoot, "enforcements");
		const rulePath = writeGlobalRule("cmd-rule", blockingRuleSource("cmd-rule"));

		await cmd.handler("", ctx);
		expect(notices).toHaveLength(1);
		expect(notices[0].msg).toContain("cmd-rule");
		expect(notices[0].msg).toContain("global");
		expect(notices[0].msg).toContain("enabled");
		expect(notices[0].msg).toContain("Description for cmd-rule");
		expect(notices[0].msg).toContain("SKILL.md");

		notices.length = 0;
		await cmd.handler("list", ctx);
		expect(notices[0].msg).toContain("cmd-rule");

		notices.length = 0;
		await cmd.handler("disable cmd-rule global", ctx);
		expect(notices[0].kind).toBe("info");
		expect(readEnforcementState(enforcementsDir).disabled).toContain("cmd-rule");

		notices.length = 0;
		await cmd.handler("enable cmd-rule", ctx);
		const state = readEnforcementState(enforcementsDir);
		expect(state.enabled).toContain("cmd-rule");
		expect(state.disabled).not.toContain("cmd-rule");

		notices.length = 0;
		await cmd.handler("remove cmd-rule", ctx);
		expect(existsSync(rulePath)).toBe(false);

		notices.length = 0;
		await cmd.handler("bogus", ctx);
		expect(notices[0].kind).toBe("error");
		expect(notices[0].msg).toContain("/enforcements");
		expect(notices[0].msg).toContain("enable");

		notices.length = 0;
		await cmd.handler("enable", ctx);
		expect(notices[0].kind).toBe("error");
		expect(notices[0].msg).toContain("/enforcements");
	});
});
