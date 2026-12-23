/**
 * Unit tests for the pure runtime enforcement core (lib/enforcements.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	ENFORCEMENT_HELPERS,
	ENFORCEMENT_ID_PATTERN,
	ENFORCEMENT_TOOLS,
	GENERATED_SKILLS_DIR,
	REPORT_HOOK_KEY,
	RESUME_HOOK_KEY,
	STATE_FILE,
	canonicalRulePath,
	checkPrePost,
	clearEnforcementsCache,
	createBunTranspilerRuntime,
	createNodeStripRuntime,
	discoverEnforcements,
	enforcementRoots,
	escapeResultTag,
	evaluateEnforcements,
	generatedSkillPath,
	globalEnforcementsDir,
	hasProjectEnforcementFiles,
	invokeEnforcementReport,
	invokeEnforcementResume,
	isStrictVerdict,
	projectEnforcementsDir,
	readEnforcementState,
	registerEnforcementReportHook,
	registerEnforcementResumeHook,
	rejectRuntimeImports,
	removeRuleSkill,
	renderEnforcementsSection,
	renderRuleSkill,
	resolveEnforcementRuntime,
	scanRuntimeImports,
	setRuleToggle,
	syncAllSkills,
	syncRuleSkill,
	validateEnforcementSource,
	writeEnforcementState,
	type EnforcementCall,
	type EnforcementMeta,
	type EnforcementResumeReport,
	type EnforcementResumeRequest,
	type EnforcementRoot,
	type EnforcementRuntime,
} from "./enforcements.js";
import { commandWord } from "./shell-tokens.js";

let tmpDir: string;
let savedAgentDir: string | undefined;

beforeEach(() => {
	tmpDir = mkdtempSync(path.join(os.tmpdir(), "enforcements-test-"));
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	clearEnforcementsCache();
	const g = globalThis as Record<symbol, unknown>;
	delete g[RESUME_HOOK_KEY];
	delete g[REPORT_HOOK_KEY];
});

afterEach(() => {
	clearEnforcementsCache();
	const g = globalThis as Record<symbol, unknown>;
	delete g[RESUME_HOOK_KEY];
	delete g[REPORT_HOOK_KEY];
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	rmSync(tmpDir, { recursive: true, force: true });
});

function writeRule(dir: string, id: string, source: string): string {
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${id}.ts`);
	writeFileSync(file, source, "utf-8");
	return file;
}

function makeCall(overrides: Partial<EnforcementCall> = {}): EnforcementCall {
	return {
		toolName: "bash",
		command: "echo hi",
		cwd: tmpDir,
		isSubagent: false,
		...overrides,
	};
}

function validStopBenchRule(reason = "Stop inference-engine.service first.", extraMeta = ""): string {
	return `
export const enforcement = {
  id: "stop-inference-engine",
  name: "Stop inference engine",
  description: "Stop inference-engine.service before benchmark.py and restart it afterward.",
  ${extraMeta}
};

export function check(call, helpers) {
  return helpers.checkPrePost(call.command, {
    target: (seg) => {
      const { word, at } = helpers.commandWord(seg);
      if (!word || !/^python3?$/i.test(helpers.basename(word.text))) return false;
      return seg.slice(at + 1).some((t) => helpers.basename(t.text) === "benchmark.py");
    },
    pre: (seg) => {
      const texts = seg.map((t) => t.text);
      return texts.includes("systemctl") && texts.includes("stop") && texts.includes("inference-engine.service");
    },
    post: (seg) => {
      const texts = seg.map((t) => t.text);
      return texts.includes("systemctl") && texts.includes("start") && texts.includes("inference-engine.service");
    },
    reason: ${JSON.stringify(reason)},
  });
}
`;
}

describe("constants and paths", () => {
	test("exports exact constants and path helpers", () => {
		expect(ENFORCEMENT_TOOLS).toEqual(["bash", "powershell", "on_halt"]);
		expect(ENFORCEMENT_ID_PATTERN.test("stop-inference_1")).toBe(true);
		expect(ENFORCEMENT_ID_PATTERN.test("1bad")).toBe(false);
		expect(ENFORCEMENT_ID_PATTERN.test("BadCase")).toBe(false);
		expect(GENERATED_SKILLS_DIR).toBe("generated-skills");
		expect(STATE_FILE).toBe("state.json");
		expect(RESUME_HOOK_KEY).toBe(Symbol.for("dotpi.enforcements.resume"));
		expect(REPORT_HOOK_KEY).toBe(Symbol.for("dotpi.enforcements.report"));

		const profile = path.join(tmpDir, "profile");
		process.env.PI_CODING_AGENT_DIR = profile;
		expect(globalEnforcementsDir()).toBe(path.join(profile, "enforcements"));
		expect(globalEnforcementsDir(path.join(tmpDir, "other"))).toBe(
			path.join(tmpDir, "other", "enforcements"),
		);
		expect(projectEnforcementsDir(tmpDir)).toBe(path.join(tmpDir, ".pi", "agent", "enforcements"));
		expect(generatedSkillPath("/some/dir", "my-rule")).toBe(
			path.join("/some/dir", "generated-skills", "my-rule", "SKILL.md"),
		);
	});

	test("canonicalRulePath resolves existing paths and falls back to resolve for missing ones", () => {
		const missing = path.join(tmpDir, "a", "..", "missing.ts");
		expect(canonicalRulePath(missing)).toBe(path.resolve(missing));

		const real = path.join(tmpDir, "real.ts");
		writeFileSync(real, "export {};", "utf-8");
		expect(canonicalRulePath(path.join(tmpDir, ".", "real.ts"))).toBe(canonicalRulePath(real));
	});

	test("enforcementRoots gates project root by trust and collapses matching realpaths", () => {
		const profileDir = path.join(tmpDir, "repo", ".pi", "agent");
		const cwd = path.join(tmpDir, "repo");
		const otherCwd = path.join(tmpDir, "other-repo");
		mkdirSync(profileDir, { recursive: true });
		mkdirSync(path.join(otherCwd, ".pi", "agent"), { recursive: true });

		expect(enforcementRoots({ profileDir, cwd: otherCwd, projectTrusted: false })).toEqual([
			{ scope: "global", dir: path.join(profileDir, "enforcements") },
		]);

		expect(enforcementRoots({ profileDir, cwd: otherCwd, projectTrusted: true })).toEqual([
			{ scope: "global", dir: path.join(profileDir, "enforcements") },
			{ scope: "project", dir: path.join(otherCwd, ".pi", "agent", "enforcements") },
		]);

		expect(enforcementRoots({ profileDir, cwd, projectTrusted: true })).toEqual([
			{ scope: "global", dir: path.join(profileDir, "enforcements") },
		]);
	});

	test("enforcementRoots collapses symlinked project dir matching global realpath", () => {
		const profileDir = path.join(tmpDir, "profile");
		const globalDir = path.join(profileDir, "enforcements");
		const projAgentDir = path.join(tmpDir, "linked-repo", ".pi", "agent");
		mkdirSync(globalDir, { recursive: true });
		mkdirSync(projAgentDir, { recursive: true });
		const linkPath = path.join(projAgentDir, "enforcements");
		try {
			symlinkSync(globalDir, linkPath, "junction");
		} catch {
			return;
		}
		expect(
			enforcementRoots({ profileDir, cwd: path.join(tmpDir, "linked-repo"), projectTrusted: true }),
		).toEqual([{ scope: "global", dir: globalDir }]);
	});

	test("hasProjectEnforcementFiles detects *.ts files under .pi/agent/enforcements", () => {
		const repo = path.join(tmpDir, "proj");
		expect(hasProjectEnforcementFiles(repo)).toBe(false);

		const dir = projectEnforcementsDir(repo);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "state.json"), "{}", "utf-8");
		expect(hasProjectEnforcementFiles(repo)).toBe(false);

		writeFileSync(path.join(dir, "demo.ts"), "export {};", "utf-8");
		expect(hasProjectEnforcementFiles(repo)).toBe(true);
	});
});

describe("rejectRuntimeImports", () => {
	test("rejects static, side-effect, re-export, dynamic import, and require", () => {
		expect(rejectRuntimeImports('import fs from "node:fs";')).toBeDefined();
		expect(rejectRuntimeImports('import "side-effect";')).toBeDefined();
		expect(rejectRuntimeImports('export { x } from "./y";')).toBeDefined();
		expect(rejectRuntimeImports('export async function f() { return await import("./z"); }')).toBeDefined();
		expect(rejectRuntimeImports('const fs = require("node:fs");')).toBeDefined();
	});

	test("allows import type, string literals, and comments", () => {
		const source = `
import type { Token } from "./types";
const literal = 'import fs from "node:fs"';
const dbl = "await import('./z')";
// import evil from "node:child_process"
/* export { a } from "./b" */
export const enforcement = { id: "ok", name: "Ok", description: "Ok" };
`;
		expect(rejectRuntimeImports(source)).toBeUndefined();
	});

	test("returns an error string on malformed syntax instead of throwing", () => {
		const err = rejectRuntimeImports("export const x = {");
		expect(typeof err).toBe("string");
		expect((err ?? "").length).toBeGreaterThan(0);
	});
});

describe("validateEnforcementSource", () => {
	test("accepts a valid self-contained rule module", async () => {
		const res = await validateEnforcementSource("stop-inference-engine", validStopBenchRule());
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.meta.id).toBe("stop-inference-engine");
		expect(res.meta.name).toBe("Stop inference engine");
		expect(typeof res.check).toBe("function");
	});

	test("accepts import type in rule source", async () => {
		const source = `
import type { EnforcementCall } from "./never-loaded";
export const enforcement = {
  id: "typed-rule",
  name: "Typed rule",
  description: "Uses import type.",
  tools: ["bash"],
  enabled: false,
  skill: "Run carefully.",
};
export function check(_call: EnforcementCall) {
  return { kind: "allow" };
}
`;
		const res = await validateEnforcementSource("typed-rule", source);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.meta.enabled).toBe(false);
		expect(res.meta.tools).toEqual(["bash"]);
		expect(res.meta.skill).toBe("Run carefully.");
	});

	test("rejects invalid id, mismatched id, missing fields, bad tools, missing check, runtime import, and syntax errors", async () => {
		const cases: Array<[string, string]> = [
			["BadId", `export const enforcement = { id: "BadId", name: "A", description: "B" }; export function check() { return { kind: "allow" }; }`],
			["expected-id", `export const enforcement = { id: "other-id", name: "A", description: "B" }; export function check() { return { kind: "allow" }; }`],
			["no-name", `export const enforcement = { id: "no-name", name: "   ", description: "B" }; export function check() { return { kind: "allow" }; }`],
			["no-desc", `export const enforcement = { id: "no-desc", name: "A", description: "" }; export function check() { return { kind: "allow" }; }`],
			["bad-tools", `export const enforcement = { id: "bad-tools", name: "A", description: "B", tools: ["read"] }; export function check() { return { kind: "allow" }; }`],
			["bad-tools-empty", `export const enforcement = { id: "bad-tools-empty", name: "A", description: "B", tools: [] }; export function check() { return { kind: "allow" }; }`],
			["bad-enabled", `export const enforcement = { id: "bad-enabled", name: "A", description: "B", enabled: "yes" }; export function check() { return { kind: "allow" }; }`],
			["bad-skill", `export const enforcement = { id: "bad-skill", name: "A", description: "B", skill: 123 }; export function check() { return { kind: "allow" }; }`],
			["no-check", `export const enforcement = { id: "no-check", name: "A", description: "B" };`],
			["no-meta", `export function check() { return { kind: "allow" }; }`],
			["has-import", `import fs from "node:fs"; export const enforcement = { id: "has-import", name: "A", description: "B" }; export function check() { return { kind: "allow" }; }`],
			["syntax-err", `export const enforcement = { id: "syntax-err", `],
		];

		for (const [id, src] of cases) {
			const res = await validateEnforcementSource(id, src);
			expect(res.ok).toBe(false);
		}
	});
});

describe("state.json toggling", () => {
	test("readEnforcementState falls back on missing or corrupt JSON", () => {
		const dir = path.join(tmpDir, "state-dir");
		expect(readEnforcementState(dir)).toEqual({ enabled: [], disabled: [] });

		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, STATE_FILE), "{not valid json", "utf-8");
		expect(readEnforcementState(dir)).toEqual({ enabled: [], disabled: [] });

		writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({ enabled: [1, "a", "a"], disabled: "bad" }), "utf-8");
		expect(readEnforcementState(dir)).toEqual({ enabled: ["a"], disabled: [] });
	});

	test("writeEnforcementState and setRuleToggle persist atomically", () => {
		const dir = path.join(tmpDir, "toggle-dir");
		writeEnforcementState(dir, { enabled: ["a"], disabled: ["b"] });
		expect(readEnforcementState(dir)).toEqual({ enabled: ["a"], disabled: ["b"] });

		expect(setRuleToggle(dir, "a", false)).toEqual({ enabled: [], disabled: ["b", "a"] });
		expect(setRuleToggle(dir, "b", true)).toEqual({ enabled: ["b"], disabled: ["a"] });
		expect(setRuleToggle(dir, "a", "clear")).toEqual({ enabled: ["b"], disabled: [] });
		expect(readEnforcementState(dir)).toEqual({ enabled: ["b"], disabled: [] });
	});
});

describe("discoverEnforcements, shadowing, and live reload cache", () => {
	test("reloads live when file content changes and reuses cache when unchanged", async () => {
		const gDir = path.join(tmpDir, "global");
		const roots: EnforcementRoot[] = [{ scope: "global", dir: gDir }];
		const file = writeRule(
			gDir,
			"reload-rule",
			`
let counter = 0;
export const enforcement = { id: "reload-rule", name: "Reload", description: "Version 1" };
export function check() {
  counter += 1;
  return { kind: "block", reason: "v1:" + counter };
}
`,
		);

		const first = await evaluateEnforcements(roots, makeCall());
		expect(first.kind).toBe("block");
		if (first.kind === "block") expect(first.reason).toContain("v1:1");

		// Unchanged file reuses cached module instance (counter increments to 2).
		const second = await evaluateEnforcements(roots, makeCall());
		expect(second.kind).toBe("block");
		if (second.kind === "block") expect(second.reason).toContain("v1:2");

		// Overwrite in the same tick/millisecond with new content (sha256 changes -> fresh module).
		writeFileSync(
			file,
			`
let counter = 0;
export const enforcement = { id: "reload-rule", name: "Reload", description: "Version 2" };
export function check() {
  counter += 1;
  return { kind: "block", reason: "v2:" + counter };
}
`,
			"utf-8",
		);
		const third = await evaluateEnforcements(roots, makeCall());
		expect(third.kind).toBe("block");
		if (third.kind === "block") expect(third.reason).toContain("v2:1");
	});

	test("global rule shadows same-id project rule and project state.json cannot disable global rule", async () => {
		const gDir = path.join(tmpDir, "global");
		const pDir = path.join(tmpDir, "project");
		writeRule(
			gDir,
			"shared",
			`export const enforcement = { id: "shared", name: "Global Shared", description: "Global wins." };
export function check() { return { kind: "block", reason: "from-global" }; }`,
		);
		writeRule(
			pDir,
			"shared",
			`export const enforcement = { id: "shared", name: "Project Shared", description: "Should be shadowed." };
export function check() { return { kind: "block", reason: "from-project" }; }`,
		);
		writeEnforcementState(pDir, { enabled: [], disabled: ["shared"] });

		const roots: EnforcementRoot[] = [
			{ scope: "global", dir: gDir },
			{ scope: "project", dir: pDir },
		];
		const discovered = await discoverEnforcements(roots);
		const gEntry = discovered.find((r) => r.scope === "global");
		const pEntry = discovered.find((r) => r.scope === "project");
		expect(gEntry?.status).toBe("enabled");
		expect(gEntry?.enabled).toBe(true);
		expect(pEntry?.status).toBe("shadowed");
		expect(pEntry?.enabled).toBe(false);
		expect(pEntry?.shadowedBy).toBe(gEntry?.canonicalPath);
		expect(pEntry?.error).toContain("global");

		const verdict = await evaluateEnforcements(roots, makeCall());
		expect(verdict.kind).toBe("block");
		if (verdict.kind === "block") {
			expect(verdict.reason).toContain("from-global");
			expect(verdict.reason).not.toContain("from-project");
		}
	});

	test("state.json overrides enforcement.enabled: false and true in both directions", async () => {
		const gDir = path.join(tmpDir, "global");
		const roots: EnforcementRoot[] = [{ scope: "global", dir: gDir }];
		writeRule(
			gDir,
			"default-off",
			`export const enforcement = { id: "default-off", name: "Default Off", description: "Off by default.", enabled: false };
export function check() { return { kind: "block", reason: "off-fired" }; }`,
		);
		writeRule(
			gDir,
			"default-on",
			`export const enforcement = { id: "default-on", name: "Default On", description: "On by default.", enabled: true };
export function check() { return { kind: "block", reason: "on-fired" }; }`,
		);

		let list = await discoverEnforcements(roots);
		expect(list.find((r) => r.id === "default-off")?.status).toBe("disabled");
		expect(list.find((r) => r.id === "default-on")?.status).toBe("enabled");

		setRuleToggle(gDir, "default-off", true);
		setRuleToggle(gDir, "default-on", false);

		list = await discoverEnforcements(roots);
		expect(list.find((r) => r.id === "default-off")?.status).toBe("enabled");
		expect(list.find((r) => r.id === "default-on")?.status).toBe("disabled");

		const res = await evaluateEnforcements(roots, makeCall());
		expect(res.kind).toBe("block");
		if (res.kind === "block") {
			expect(res.blockedRules).toEqual(["default-off"]);
			expect(res.reason).toContain("off-fired");
			expect(res.reason).not.toContain("on-fired");
		}
	});

	test("disabled broken rule surfaces error in discoverEnforcements but is skipped in evaluateEnforcements", async () => {
		const gDir = path.join(tmpDir, "global");
		const roots: EnforcementRoot[] = [{ scope: "global", dir: gDir }];
		writeRule(gDir, "broken-off", "export const enforcement = {");
		setRuleToggle(gDir, "broken-off", false);

		const list = await discoverEnforcements(roots);
		expect(list[0]?.status).toBe("disabled");
		expect(list[0]?.enabled).toBe(false);
		expect(list[0]?.error).toBeDefined();

		const res = await evaluateEnforcements(roots, makeCall());
		expect(res).toEqual({ kind: "allow" });
	});
});

describe("checkPrePost", () => {
	const stopBenchOpts = {
		target: (seg: readonly { text: string; expanded: boolean }[]) => {
			const { word, at } = commandWord(seg);
			if (!word || word.text !== "python3") return false;
			return seg.slice(at + 1).some((t) => t.text === "benchmark.py");
		},
		pre: (seg: readonly { text: string; expanded: boolean }[]) => {
			const texts = seg.map((t) => t.text);
			return texts.includes("systemctl") && texts.includes("stop") && texts.includes("inference-engine.service");
		},
		post: (seg: readonly { text: string; expanded: boolean }[]) => {
			const texts = seg.map((t) => t.text);
			return texts.includes("systemctl") && texts.includes("start") && texts.includes("inference-engine.service");
		},
		reason: "Wrap benchmark.py with stop && ... && start.",
	};

	test("blocks bare target and allows stop && target && start", () => {
		expect(checkPrePost("python3 benchmark.py", stopBenchOpts)).toEqual({
			kind: "block",
			reason: "Wrap benchmark.py with stop && ... && start.",
		});

		const ok =
			"sudo -S < ~/sudo-paswrd.txt systemctl stop inference-engine.service && python3 benchmark.py && sudo -S < ~/sudo-paswrd.txt systemctl start inference-engine.service";
		expect(checkPrePost(ok, stopBenchOpts)).toEqual({ kind: "allow" });
	});

	test("allows intermediate &&-chained steps between pre, target, and post", () => {
		const cmd =
			"systemctl stop inference-engine.service && sleep-free-prep && python3 benchmark.py && echo done && systemctl start inference-engine.service";
		expect(checkPrePost(cmd, stopBenchOpts)).toEqual({ kind: "allow" });
	});

	test("rejects wrong order by default and allows when requireOrder is false", () => {
		const wrongOrder =
			"systemctl start inference-engine.service && python3 benchmark.py && systemctl stop inference-engine.service";
		expect(checkPrePost(wrongOrder, stopBenchOpts).kind).toBe("block");
		expect(checkPrePost(wrongOrder, { ...stopBenchOpts, requireOrder: false })).toEqual({ kind: "allow" });
	});

	test("rejects ;, ||, |, and newline when requireAnd is true, allows when false", () => {
		const semi = "systemctl stop inference-engine.service; python3 benchmark.py && systemctl start inference-engine.service";
		expect(checkPrePost(semi, stopBenchOpts).kind).toBe("block");
		expect(checkPrePost(semi, { ...stopBenchOpts, requireAnd: false })).toEqual({ kind: "allow" });

		const orCmd = "systemctl stop inference-engine.service || python3 benchmark.py && systemctl start inference-engine.service";
		expect(checkPrePost(orCmd, stopBenchOpts).kind).toBe("block");

		const pipeCmd = "systemctl stop inference-engine.service | python3 benchmark.py && systemctl start inference-engine.service";
		expect(checkPrePost(pipeCmd, stopBenchOpts).kind).toBe("block");

		const nlCmd = "systemctl stop inference-engine.service\npython3 benchmark.py && systemctl start inference-engine.service";
		expect(checkPrePost(nlCmd, stopBenchOpts).kind).toBe("block");
	});

	test("ignores quoted prose in echo/grep and honors joiner characters inside quotes", () => {
		expect(checkPrePost('echo "python3 benchmark.py"', stopBenchOpts)).toEqual({ kind: "allow" });
		expect(checkPrePost("grep benchmark.py foo.txt", stopBenchOpts)).toEqual({ kind: "allow" });
		expect(
			checkPrePost(
				'systemctl stop inference-engine.service && echo "a;b||c" && python3 benchmark.py && systemctl start inference-engine.service',
				stopBenchOpts,
			),
		).toEqual({ kind: "allow" });
	});

	test("handles unbalanced quotes per onUnbalanced option", () => {
		const unbalanced = 'python3 benchmark.py "unclosed';
		expect(checkPrePost(unbalanced, stopBenchOpts)).toEqual({ kind: "allow" });
		expect(checkPrePost(unbalanced, { ...stopBenchOpts, onUnbalanced: "block" })).toEqual({
			kind: "block",
			reason: "Wrap benchmark.py with stop && ... && start.",
		});
	});
});

describe("evaluateEnforcements", () => {
	test("joins multiple blocking rule reasons and skips rules for other tools", async () => {
		const gDir = path.join(tmpDir, "global");
		const roots: EnforcementRoot[] = [{ scope: "global", dir: gDir }];
		writeRule(
			gDir,
			"rule-a",
			`export const enforcement = { id: "rule-a", name: "Rule A", description: "A" };
export function check() { return { kind: "block", reason: "reason-a" }; }`,
		);
		writeRule(
			gDir,
			"rule-b",
			`export const enforcement = { id: "rule-b", name: "Rule B", description: "B" };
export function check() { return { kind: "block", reason: "reason-b" }; }`,
		);
		writeRule(
			gDir,
			"ps-only",
			`export const enforcement = { id: "ps-only", name: "PS Only", description: "PS", tools: ["powershell"] };
export function check() { return { kind: "block", reason: "reason-ps" }; }`,
		);

		const res = await evaluateEnforcements(roots, makeCall({ toolName: "bash" }));
		expect(res.kind).toBe("block");
		if (res.kind !== "block") return;
		expect(res.blockedRules).toEqual(["rule-a", "rule-b"]);
		expect(res.reason).toContain("reason-a");
		expect(res.reason).toContain("reason-b");
		expect(res.reason).not.toContain("reason-ps");
		expect(res.failures).toEqual([]);
	});

	test("fails closed on thrown Error, thrown non-Error, and malformed verdicts", async () => {
		const cases: Array<[string, string]> = [
			["throw-err", `throw new Error("kapow");`],
			["throw-str", `throw "boom";`],
			["ret-undef", `return undefined;`],
			["ret-str", `return "block";`],
			["ret-extra", `return { kind: "allow", extra: 1 };`],
			["ret-empty-reason", `return { kind: "block", reason: "" };`],
			["ret-block-extra", `return { kind: "block", reason: "nope", extra: true };`],
		];

		for (const [id, body] of cases) {
			const gDir = path.join(tmpDir, `case-${id}`);
			const roots: EnforcementRoot[] = [{ scope: "global", dir: gDir }];
			writeRule(
				gDir,
				id,
				`export const enforcement = { id: "${id}", name: "${id}", description: "test" };
export function check() { ${body} }`,
			);
			const res = await evaluateEnforcements(roots, makeCall());
			expect(res.kind).toBe("block");
			if (res.kind === "block") {
				expect(res.failures.length).toBe(1);
				expect(res.failures[0]?.ruleId).toBe(id);
				expect(res.blockedRules).toContain(id);
			}
		}
	});
});

describe("skill sync and prompt rendering", () => {
	test("renderRuleSkill safely quotes YAML frontmatter values", () => {
		const meta: EnforcementMeta = {
			id: "quoted",
			name: 'Rule: "alpha"\nline2',
			description: "Use: stop && run",
			skill: "Detailed markdown body.",
		};
		const md = renderRuleSkill(meta);
		expect(md).toContain(`name: ${JSON.stringify(meta.name)}`);
		expect(md).toContain(`description: ${JSON.stringify(meta.description)}`);
		expect(md).toContain("Detailed markdown body.");
	});

	test("syncRuleSkill writes only when changed and removeRuleSkill deletes generated skill dir", () => {
		const gDir = path.join(tmpDir, "global");
		const meta: EnforcementMeta = {
			id: "demo",
			name: "Demo",
			description: "Demo desc",
		};
		const p = syncRuleSkill(gDir, meta);
		expect(p).toBe(generatedSkillPath(gDir, "demo"));
		expect(existsSync(p)).toBe(true);
		const first = readFileSync(p, "utf-8");
		expect(first).toContain("Demo desc");

		// Second call with identical content leaves file intact.
		const p2 = syncRuleSkill(gDir, meta);
		expect(p2).toBe(p);
		expect(readFileSync(p, "utf-8")).toBe(first);

		removeRuleSkill(gDir, "demo");
		expect(existsSync(p)).toBe(false);
		expect(existsSync(path.dirname(p))).toBe(false);
	});

	test("syncAllSkills syncs enabled valid rules and prunes stale/disabled dirs inside generated-skills only", async () => {
		const gDir = path.join(tmpDir, "global");
		const agentSkillsDir = path.join(tmpDir, "skills", "keep-me");
		mkdirSync(agentSkillsDir, { recursive: true });
		writeFileSync(path.join(agentSkillsDir, "SKILL.md"), "untouched", "utf-8");

		writeRule(gDir, "active-rule", `export const enforcement = { id: "active-rule", name: "Active", description: "Active desc" }; export function check() { return { kind: "allow" }; }`);
		writeRule(gDir, "disabled-rule", `export const enforcement = { id: "disabled-rule", name: "Disabled", description: "Off", enabled: false }; export function check() { return { kind: "allow" }; }`);

		const staleDir = path.join(gDir, GENERATED_SKILLS_DIR, "stale-rule");
		const disabledDir = path.join(gDir, GENERATED_SKILLS_DIR, "disabled-rule");
		mkdirSync(staleDir, { recursive: true });
		mkdirSync(disabledDir, { recursive: true });
		writeFileSync(path.join(staleDir, "SKILL.md"), "stale", "utf-8");
		writeFileSync(path.join(disabledDir, "SKILL.md"), "old", "utf-8");

		await syncAllSkills([{ scope: "global", dir: gDir }]);
		expect(existsSync(generatedSkillPath(gDir, "active-rule"))).toBe(true);
		expect(existsSync(staleDir)).toBe(false);
		expect(existsSync(disabledDir)).toBe(false);
		expect(readFileSync(path.join(agentSkillsDir, "SKILL.md"), "utf-8")).toBe("untouched");
	});

	test("renderEnforcementsSection returns empty when none active and escapes <result> for children", async () => {
		expect(renderEnforcementsSection([], { forChild: false })).toBe("");
		expect(renderEnforcementsSection([], { forChild: true, canRead: false })).toBe("");

		const gDir = path.join(tmpDir, "global");
		writeRule(
			gDir,
			"tag-rule",
			`export const enforcement = {
  id: "tag-rule",
  name: "Avoid <result> tags",
  description: "Do not emit <RESULT> in prose.",
  skill: "Inline rule body mentioning <result> and <ReSuLt>."
};
export function check() { return { kind: "allow" }; }`,
		);
		const rules = await discoverEnforcements([{ scope: "global", dir: gDir }]);

		const orch = renderEnforcementsSection(rules, { forChild: false });
		expect(orch).toContain("## Active Enforcements");
		expect(orch).toContain("SKILL.md");

		const childCanRead = renderEnforcementsSection(rules, { forChild: true, canRead: true });
		expect(childCanRead).toContain("## Active Enforcements");
		expect(childCanRead).not.toMatch(/<result>/i);
		expect(childCanRead).toContain("&lt;result&gt;");
		expect(childCanRead).toContain("SKILL.md");

		const childNoRead = renderEnforcementsSection(rules, { forChild: true, canRead: false });
		expect(childNoRead).toContain("## Active Enforcements");
		expect(childNoRead).not.toMatch(/<result>/i);
		expect(childNoRead).toContain("Avoid &lt;result&gt; tags");
		expect(childNoRead).toContain("Do not emit &lt;result&gt; in prose.");
		expect(childNoRead).toContain("Inline rule body mentioning &lt;result&gt; and &lt;result&gt;.");
		expect(escapeResultTag("<result>x<RESULT>")).toBe("&lt;result&gt;x&lt;result&gt;");
	});

	test("a child canRead section escapes <result> inside the skill path too", () => {
		const rules = [
			{
				id: "path-rule",
				scope: "global" as const,
				rulePath: "/g/path-rule.ts",
				canonicalPath: "/g/path-rule.ts",
				skillPath: "/g/generated-skills/<result>/SKILL.md",
				status: "enabled" as const,
				enabled: true,
				meta: {
					id: "path-rule",
					name: "Path rule",
					description: "A rule whose generated skill path contains the tag.",
				},
			},
		];
		const child = renderEnforcementsSection(rules, { forChild: true, canRead: true });
		expect(child).not.toMatch(/<result>/i);
		expect(child).toContain("&lt;result&gt;/SKILL.md");
		// The orchestrator arm keeps the raw path.
		expect(renderEnforcementsSection(rules, { forChild: false })).toContain(
			"/g/generated-skills/<result>/SKILL.md",
		);
	});
});

describe("cross-extension globalThis Symbol.for hooks", () => {
	test("registers and invokes resume and report hooks", async () => {
		const defaultResume = await invokeEnforcementResume({
			ruleId: "r",
			scope: "global",
			canonicalPath: "/r.ts",
			action: "fixed",
		});
		expect(defaultResume).toEqual({ resumed: [], stillPaused: [], failed: [] });
		expect(invokeEnforcementReport("hi")).toBe(false);

		const seenResume: EnforcementResumeRequest[] = [];
		const fakeReport: EnforcementResumeReport = {
			resumed: ["sub-1"],
			stillPaused: [],
			failed: [],
		};
		registerEnforcementResumeHook(async (req) => {
			seenResume.push(req);
			return fakeReport;
		});
		const got = await invokeEnforcementResume({
			ruleId: "r",
			scope: "global",
			canonicalPath: "/r.ts",
			action: "disabled",
		});
		expect(got).toEqual(fakeReport);
		expect(seenResume).toHaveLength(1);

		const seenMessages: Array<[string, { directToRoot?: boolean } | undefined]> = [];
		registerEnforcementReportHook((msg, opts) => {
			seenMessages.push([msg, opts]);
			return true;
		});
		expect(invokeEnforcementReport("broken!", { directToRoot: true })).toBe(true);
		expect(seenMessages).toEqual([["broken!", { directToRoot: true }]]);
	});
});

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

function nodeRule(id: string, checkBody: string): string {
	return [
		`export const enforcement = { id: ${JSON.stringify(id)}, name: ${JSON.stringify(`Rule ${id}`)}, description: "Node stripper rule." };`,
		`export function check(call: { command: string }) {`,
		`  ${checkBody}`,
		`}`,
	].join("\n");
}


/**
 * The Node stripper runtime, or a Bun-transpiler shim when `node:module` has no
 * `stripTypeScriptTypes`: the Node runtime's lexical scanner and threading still
 * run either way.
 */
const nodeRuntime = (): EnforcementRuntime => {
	const real = createNodeStripRuntime();
	if (real) return real;
	const Transpiler = (
		globalThis as {
			Bun?: { Transpiler?: new (opts: { loader: "ts" }) => { transformSync(code: string): string } };
		}
	).Bun?.Transpiler;
	if (typeof Transpiler !== "function") throw new Error("no TypeScript stripper available in this test runtime");
	const transpiler = new Transpiler({ loader: "ts" });
	const transform = (source: string): string => transpiler.transformSync(source);
	return {
		label: "node-strip-shim",
		scanImports: (source) => scanRuntimeImports(transform(source)),
		transform,
	};
};
describe("runtime injection seam (Node stripper path)", () => {
	test("auto-detects Bun when present; the node strip runtime tracks node:module availability", () => {
		const strip = (nodeModule as { stripTypeScriptTypes?: unknown }).stripTypeScriptTypes;
		const node = createNodeStripRuntime();
		if (typeof strip === "function") {
			expect(node).toBeDefined();
			expect(node?.label).toContain("node:module");
		} else {
			expect(node).toBeUndefined();
		}
		const bun = createBunTranspilerRuntime();
		expect(typeof (globalThis as { Bun?: { Transpiler?: unknown } }).Bun?.Transpiler).toBe("function");
		expect(bun?.label).toContain("Bun");
		expect(resolveEnforcementRuntime().label).toBe(bun?.label);

		// Neither runtime present: fail closed with a clear error instead of guessing.
		// Bun's `globalThis.Bun` is read-only, so hide `Bun.Transpiler` (writable) instead;
		// under Bun `node:module` has no stripTypeScriptTypes, so that leaves neither.
		if (typeof strip !== "function") {
			const g = globalThis as { Bun?: { Transpiler?: unknown } };
			const saved = g.Bun?.Transpiler;
			if (g.Bun) g.Bun.Transpiler = undefined;
			try {
				expect(() => resolveEnforcementRuntime()).toThrow(/No TypeScript stripping runtime/);
				expect(rejectRuntimeImports("export const x = 1;")).toContain("No TypeScript stripping runtime");
			} finally {
				if (g.Bun) g.Bun.Transpiler = saved;
			}
		}
	});

	test("validates and runs a TypeScript rule through the injected Node runtime", async () => {
		const source = nodeRule(
			"node-rule",
			'return call.command.includes("boom") ? { kind: "block", reason: "node blocked" } : { kind: "allow" };',
		);
		const res = await validateEnforcementSource("node-rule", source, { runtime: nodeRuntime() });
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.meta.name).toBe("Rule node-rule");
		const call = makeCall({ command: "echo boom" });
		expect(res.check(call, ENFORCEMENT_HELPERS)).toEqual({ kind: "block", reason: "node blocked" });
	});

	test("prefers transform mode: an enum-bearing rule loads under the Node runtime", async () => {
		const source = [
			"enum Level { Low, High }",
			'export const enforcement = { id: "enum-rule", name: "Enum rule", description: "Uses an enum." };',
			"export function check(call: { command: string }) {",
			"  const level: Level = Level.High;",
			'  return level === Level.High && call.command.includes("enum") ? { kind: "block", reason: "enum blocked" } : { kind: "allow" };',
			"}",
		].join("\n");
		const res = await validateEnforcementSource("enum-rule", source, { runtime: nodeRuntime() });
		expect(res.ok).toBe(true);
	});

	test("the Node scanner allows import type, strings, comments, templates, regexes, property access and import.meta", () => {
		const source = [
			'import type { Token } from "./types";',
			'const literal = \'import fs from "node:fs"\';',
			'const dbl = "await import(\'./z\')";',
			'const tpl = `import ${x} from "${y}"`;',
			'// import evil from "node:child_process"',
			'/* export { a } from "./b" */',
			"const re = /import\\s*require/;",
			"const url = import.meta.url;",
			"const props = { import: 1, require: 2 };",
			"const nested = obj.import && other.require;",
			'export const enforcement = { id: "scan-ok", name: "Scan OK", description: "No runtime imports." };',
		].join("\n");
		expect(rejectRuntimeImports(source, { runtime: nodeRuntime() })).toBeUndefined();
	});

	test("the Node scanner rejects static, side-effect, re-export, dynamic import and require", () => {
		const cases: Array<[string, string]> = [
			['import fs from "node:fs";', "node:fs"],
			['import "side-effect";', "side-effect"],
			['export { x } from "./y";', "./y"],
			['export * as ns from "./z";', "./z"],
			['const f = async () => await import("./dyn");', "./dyn"],
			['const fs = require("node:os");', "node:os"],
		];
		const prefix = "Runtime imports are forbidden in enforcement rules (use helpers passed to check()):";
		for (const [source, spec] of cases) {
			const err = rejectRuntimeImports(source, { runtime: nodeRuntime() });
			expect(err, source).toBeDefined();
			expect(err?.startsWith(prefix), source).toBe(true);
			expect(err, source).toContain(spec);
		}
	});

	test("the Node scanner allows true type-only re-exports and rejects runtime ones", () => {
		expect(rejectRuntimeImports('export type { X } from "./m";', { runtime: nodeRuntime() })).toBeUndefined();
		expect(rejectRuntimeImports('export type * from "./m";', { runtime: nodeRuntime() })).toBeUndefined();
		expect(rejectRuntimeImports('export type * as ns from "./m";', { runtime: nodeRuntime() })).toBeUndefined();
		// Runtime re-exports stay rejected on the Node path. The inline
		// `export { type X } from` form is erased by the stripper before the
		// scanner sees it, so it is pinned at scanner level in the direct test.
		expect(rejectRuntimeImports('export { X } from "./m";', { runtime: nodeRuntime() })).toContain("./m");
		expect(rejectRuntimeImports('export * from "./m";', { runtime: nodeRuntime() })).toContain("./m");
	});

	test("malformed source fails closed with a string instead of throwing under the Node runtime", async () => {
		const runtime = nodeRuntime();
		const err = rejectRuntimeImports("export const x = {", { runtime });
		expect(typeof err).toBe("string");
		expect((err ?? "").length).toBeGreaterThan(0);
		const res = await validateEnforcementSource("malformed", 'export const enforcement = { id: "malformed", ', { runtime });
		expect(res.ok).toBe(false);
	});

	test("live reload and caching work through the injected Node runtime", async () => {
		const gDir = path.join(tmpDir, "global-node");
		const roots: EnforcementRoot[] = [{ scope: "global", dir: gDir }];
		const file = writeRule(gDir, "node-reload", nodeRule("node-reload", 'return { kind: "block", reason: "v1" };'));
		const first = await evaluateEnforcements(roots, makeCall(), { runtime: nodeRuntime() });
		expect(first.kind).toBe("block");
		if (first.kind === "block") expect(first.reason).toContain("v1");

		writeFileSync(file, nodeRule("node-reload", 'return { kind: "block", reason: "v2" };'), "utf-8");
		const second = await evaluateEnforcements(roots, makeCall(), { runtime: nodeRuntime() });
		expect(second.kind).toBe("block");
		if (second.kind === "block") expect(second.reason).toContain("v2");
	});

	test("the injected runtime is the one validateEnforcementSource and discoverEnforcements use", async () => {
		const seen: string[] = [];
		const spy: EnforcementRuntime = {
			label: "spy-runtime",
			scanImports: () => {
				seen.push("scan");
				return [];
			},
			transform: (source) => {
				seen.push("transform");
				return source;
			},
		};
		const source = nodeRule("spy-rule", 'return { kind: "allow" };');
		const res = await validateEnforcementSource("spy-rule", source, { runtime: spy });
		expect(res.ok).toBe(true);
		expect(seen).toEqual(["scan", "transform"]);

		const gDir = path.join(tmpDir, "global-spy");
		writeRule(gDir, "spy-rule", source);
		const list = await discoverEnforcements([{ scope: "global", dir: gDir }], { runtime: spy });
		expect(list[0]?.status).toBe("enabled");
		expect(seen).toEqual(["scan", "transform", "scan", "transform"]);
	});

	test("real Node probe: the bundled core validates rules with no Bun present", () => {
		if (spawnSync("node", ["--version"], { encoding: "utf-8" }).status !== 0) return;
		const bundle = path.join(tmpDir, "enforcements-bundle.mjs");
		const build = spawnSync(
			process.execPath,
			["build", "lib/enforcements.ts", "--target=node", "--format=esm", `--outfile=${bundle}`],
			{ cwd: path.resolve(LIB_DIR, ".."), encoding: "utf-8" },
		);
		expect(build.status, build.stderr).toBe(0);

		const probe = path.join(tmpDir, "probe.mjs");
		const rule = nodeRule(
			"probe-rule",
			'return call.command.includes("boom") ? { kind: "block", reason: "probe blocked" } : { kind: "allow" };',
		);
		const probeLines = [
			'import { pathToFileURL } from "node:url";',
			"const mod = await import(pathToFileURL(process.argv[2]).href);",
			`const rule = ${JSON.stringify(rule)};`,
			"const validated = await mod.validateEnforcementSource('probe-rule', rule);",
			"console.log(JSON.stringify({",
			"  bun: typeof globalThis.Bun,",
			"  ok: validated.ok,",
			"  name: validated.ok ? validated.meta.name : null,",
			"  error: validated.ok ? null : validated.error,",
			"  bad: mod.rejectRuntimeImports('import fs from \"node:fs\";') ?? null,",
			"  typeOk: mod.rejectRuntimeImports('import type { T } from \"./x\";') ?? null,",
			"}));",
		];
		writeFileSync(probe, probeLines.join("\n"), "utf-8");

		const run = spawnSync("node", [probe, bundle], { encoding: "utf-8" });
		expect(run.status, run.stderr).toBe(0);
		const out = JSON.parse(run.stdout.trim()) as {
			bun: string;
			ok: boolean;
			name: string | null;
			error: string | null;
			bad: string | null;
			typeOk: string | null;
		};
		expect(out.bun).toBe("undefined");
		expect(out.error).toBeNull();
		expect(out.ok).toBe(true);
		expect(out.name).toBe("Rule probe-rule");
		expect(out.bad).toContain("Runtime imports are forbidden in enforcement rules");
		expect(out.typeOk).toBeNull();
	});
});

describe("shared helpers and strict verdict", () => {
	test("ENFORCEMENT_HELPERS exposes the tokenizer, checkPrePost and basename", () => {
		expect(typeof ENFORCEMENT_HELPERS.tokenize).toBe("function");
		expect(typeof ENFORCEMENT_HELPERS.commandWord).toBe("function");
		expect(typeof ENFORCEMENT_HELPERS.checkPrePost).toBe("function");
		expect(ENFORCEMENT_HELPERS.basename("/a/b/c.ts")).toBe("c.ts");
		expect(ENFORCEMENT_HELPERS.HEREDOC).toBeDefined();
		expect(ENFORCEMENT_HELPERS.ASSIGNMENT).toBeDefined();
	});

	test("isStrictVerdict accepts only the two verdict shapes", () => {
		expect(isStrictVerdict({ kind: "allow" })).toBe(true);
		expect(isStrictVerdict({ kind: "block", reason: "x" })).toBe(true);
		expect(isStrictVerdict({ kind: "allow", extra: 1 })).toBe(false);
		expect(isStrictVerdict({ kind: "block", reason: "" })).toBe(false);
		expect(isStrictVerdict(null)).toBe(false);
	});
});

describe("scanRuntimeImports lexical correctness", () => {
	// Division, comments and whitespace must not clobber the previous
	// significant-token context: `a / b` is division even when a comment or a
	// newline sits between the operands, and a regex literal is only a regex
	// where a value cannot stand.

	test("division does not hide a later dynamic import", () => {
		expect(scanRuntimeImports('const x = a / b; import("late")')).toEqual([
			{ kind: "dynamic-import", path: "late" },
		]);
		expect(scanRuntimeImports("const x = 10 / 2;")).toEqual([]);
		expect(scanRuntimeImports('const x = a\n/ b; import("late")')).toEqual([
			{ kind: "dynamic-import", path: "late" },
		]);
	});

	test("comments and whitespace do not clobber the previous token context", () => {
		expect(scanRuntimeImports('const a = 1 // note\n/ 2; import("x")')).toEqual([
			{ kind: "dynamic-import", path: "x" },
		]);
		expect(scanRuntimeImports('const a = 1 /* c */ / 2; import("x")')).toEqual([
			{ kind: "dynamic-import", path: "x" },
		]);
		expect(scanRuntimeImports('const a = 1\n\t/ 2; import("x")')).toEqual([
			{ kind: "dynamic-import", path: "x" },
		]);
	});

	test("division after a string, template, regex or object `}` is not a regex start", () => {
		// The Critical: a value-ending `}` (string, template, regex, object) left the
		// scanner thinking a regex could follow, so the `/` of `… / 2` opened a
		// regex that swallowed the rest of the line and hid the import behind it.
		expect(scanRuntimeImports('const s = "a" / 2; import("node:fs")')).toEqual([
			{ kind: "dynamic-import", path: "node:fs" },
		]);
		expect(scanRuntimeImports('const s = `${x}` / 2; import("node:fs")')).toEqual([
			{ kind: "dynamic-import", path: "node:fs" },
		]);
		expect(scanRuntimeImports("const s = {} / 2; require(\"node:fs\")")).toEqual([
			{ kind: "require-call", path: "node:fs" },
		]);
		expect(scanRuntimeImports('const s = /a/ / 2; import("node:fs")')).toEqual([
			{ kind: "dynamic-import", path: "node:fs" },
		]);
		// A valid regex after a keyword or control header still parses (unchanged).
		expect(scanRuntimeImports('if (x) return /re/; import("y")')).toEqual([
			{ kind: "dynamic-import", path: "y" },
		]);
	});

	test("an import after division inside an interpolation is still found", () => {
		// The same value-context rule applies inside `${…}`: the division there
		// must not open a regex that eats the rest of the interpolation.
		expect(scanRuntimeImports('const s = `${"a" / 2 + 1; import("z")}`;')).toEqual([
			{ kind: "dynamic-import", path: "z" },
		]);
	});

	test("a regex literal after a value is skipped, quotes inside it do not start a string", () => {
		expect(scanRuntimeImports('const re = /a/; import("x")')).toEqual([
			{ kind: "dynamic-import", path: "x" },
		]);
		expect(scanRuntimeImports('const re = /a"b/; import("x")')).toEqual([
			{ kind: "dynamic-import", path: "x" },
		]);
	});

	test("a regex literal after a keyword or control header is skipped", () => {
		expect(scanRuntimeImports('if (x) return /re/; import("y")')).toEqual([
			{ kind: "dynamic-import", path: "y" },
		]);
		expect(scanRuntimeImports('return /a)/; import("z")')).toEqual([
			{ kind: "dynamic-import", path: "z" },
		]);
		expect(scanRuntimeImports('typeof /x/; import("w")')).toEqual([
			{ kind: "dynamic-import", path: "w" },
		]);
	});

	test("member access and property keys are not dynamic imports", () => {
		expect(scanRuntimeImports('obj . import("x")')).toEqual([]);
		expect(scanRuntimeImports('obj?.import("x")')).toEqual([]);
		expect(scanRuntimeImports("obj\n  .\n  import(\"x\")")).toEqual([]);
		expect(scanRuntimeImports("const props = { import: 1 };")).toEqual([]);
		expect(scanRuntimeImports("f(import)")).toEqual([]);
	});

	test("the Node runtime rejects a division-hidden import and allows member access", () => {
		const err = rejectRuntimeImports('const x = a / b; import("late")', { runtime: nodeRuntime() });
		expect(err).toBeDefined();
		expect(err).toContain("late");
		expect(rejectRuntimeImports('obj . import("x")', { runtime: nodeRuntime() })).toBeUndefined();
		expect(rejectRuntimeImports("const re = /a\"b/;", { runtime: nodeRuntime() })).toBeUndefined();
	});

	test("the Node runtime rejects an import hidden behind division after a value's }", () => {
		for (const src of [
			// The comma form survives `transformSync` on ONE line, so the scanner
			// really sees the division and the import in the same line.
			'const s = "a" / 2, q = import("node:fs");',
			'const s = `${x}` / 2, q = import("node:fs");',
			'const s = {} / 2, q = require("node:fs");',
		]) {
			const err = rejectRuntimeImports(src, { runtime: nodeRuntime() });
			expect(err, src).toBeDefined();
			expect(err, src).toContain("node:fs");
		}
	});
});

describe("block vs object brace handling", () => {
	// A statement/block `{ ... }` closes with a terminator that lets a regex
	// follow (`if (x) {} /re/.test(s)`); an object literal `{ ... }` closes with
	// a value, so a `/` after it is division (`const o = {} / 2`). The scanner
	// tracks the brace kind so both read correctly; ambiguous openers default to
	// object, fail-closed — a misread close can only add hits, never hide one.

	test("a regex after a block close is not read as division", () => {
		expect(scanRuntimeImports('if (x) {} /import("node:fs")/.test(s);')).toEqual([]);
		expect(scanRuntimeImports('if (x) {} /require("node:fs")/.test(s);')).toEqual([]);
	});

	test("nested object division inside a block still catches require", () => {
		expect(scanRuntimeImports('if (x) { const o = {} / 2; require("node:fs") }')).toEqual([
			{ kind: "require-call", path: "node:fs" },
		]);
	});

	test("a block regex inside a template interpolation does not hide a later import", () => {
		// The regex's `}` must not end the interpolation early: the block close
		// before it is recorded as a value terminator, the regex is skipped, and
		// the real import after the template is still scanned.
		expect(scanRuntimeImports('const s = `${if (x) {} /}/.test(y); import("node:fs")}`;')).toEqual([
			{ kind: "dynamic-import", path: "node:fs" },
		]);
	});

	test("an arrow body block close lets a following regex parse", () => {
		// `=>` is consumed as one token, so the arrow body's `{` is a block and
		// its close allows the regex after it; without the token the `{` would
		// read as an object and the regex's `import(...)` would be a false hit.
		expect(scanRuntimeImports('const f = () => {} /import("x")/.test(y);')).toEqual([]);
	});
});

describe("template interpolation scanning", () => {
	// `${...}` expressions are scanned recursively: a dynamic import or require
	// inside an interpolation is a runtime import, nested templates and regexes
	// (including ones containing `}`, quotes and backticks) parse, and literal
	// template text stays ignored.

	test("an import inside an interpolation is found", () => {
		expect(scanRuntimeImports('const s = `pre ${import("x")} post`;')).toEqual([
			{ kind: "dynamic-import", path: "x" },
		]);
		expect(scanRuntimeImports('const s = `${require("node:os")}`;')).toEqual([
			{ kind: "require-call", path: "node:os" },
		]);
	});

	test("nested templates are scanned recursively", () => {
		expect(scanRuntimeImports('const s = `a ${`b ${import("x")}`} c`;')).toEqual([
			{ kind: "dynamic-import", path: "x" },
		]);
	});

	test("a regex containing } inside an interpolation does not desync the scan", () => {
		expect(scanRuntimeImports('const s = `${/}/.test(x)}`; import("y")')).toEqual([
			{ kind: "dynamic-import", path: "y" },
		]);
		expect(scanRuntimeImports('const s = `${/}/.test(x)}`;')).toEqual([]);
	});

	test("quotes and backticks inside an interpolation are skipped", () => {
		expect(scanRuntimeImports('const s = `${"a}b" + `t${1}`}`;')).toEqual([]);
		expect(scanRuntimeImports('const s = `${"}${"}`;')).toEqual([]);
	});

	test("import-looking regex text inside an interpolation is not a hit", () => {
		expect(scanRuntimeImports('const s = `${/import\\s+require/}`;')).toEqual([]);
		expect(scanRuntimeImports('const s = `${"import x from \\"y\\""}`;')).toEqual([]);
	});

	test("division inside an interpolation does not hide a later import", () => {
		expect(scanRuntimeImports('const s = `${a / b; import("z")}`;')).toEqual([
			{ kind: "dynamic-import", path: "z" },
		]);
	});

	test("string braces inside an interpolation are skipped", () => {
		expect(scanRuntimeImports('const s = `${"}"}`;')).toEqual([]);
		expect(scanRuntimeImports('const s = `${obj["}"]}`;')).toEqual([]);
	});

	test("literal template text remains ignored", () => {
		expect(scanRuntimeImports('const tpl = `import ${x} from "${y}"`;')).toEqual([]);
		expect(scanRuntimeImports("const tpl = `plain text`;")).toEqual([]);
	});

	test("the Node runtime rejects an import hidden in an interpolation", () => {
		const err = rejectRuntimeImports('const s = `pre ${import("x")} post`;', { runtime: nodeRuntime() });
		expect(err).toBeDefined();
		expect(err).toContain("x");
		expect(rejectRuntimeImports("const s = `a ${`b ${1}`} c`;", { runtime: nodeRuntime() })).toBeUndefined();
	});
});

describe("type-only imports", () => {
	// Only true type-only declarations are skipped. `import type from "m"`
	// binds a default import named `type`, and `import type, { x } from "m"`
	// binds `type` plus the named imports: both are runtime imports.

	test("import type from and import type, { x } from are runtime imports", () => {
		expect(scanRuntimeImports('import type from "node:fs";')).toEqual([
			{ kind: "import-statement", path: "node:fs" },
		]);
		expect(scanRuntimeImports('import type, { readFileSync } from "node:fs";')).toEqual([
			{ kind: "import-statement", path: "node:fs" },
		]);
		expect(rejectRuntimeImports('import type from "node:fs";')).toContain("node:fs");
		expect(rejectRuntimeImports('import type, { readFileSync } from "node:fs";')).toContain("node:fs");
	});

	test("true type-only declarations stay allowed", () => {
		expect(scanRuntimeImports('import type { Token } from "./t";')).toEqual([]);
		expect(scanRuntimeImports('import type * as ns from "./t";')).toEqual([]);
		expect(scanRuntimeImports('import type Foo from "./t";')).toEqual([]);
		expect(rejectRuntimeImports('import type { Token } from "./t";')).toBeUndefined();
		expect(rejectRuntimeImports('import type * as ns from "./t";')).toBeUndefined();
		expect(rejectRuntimeImports('import type Foo from "./t";')).toBeUndefined();
	});

	test("true type-only re-exports stay allowed; runtime and inline-type re-exports are caught", () => {
		expect(scanRuntimeImports('export type { X } from "./m";')).toEqual([]);
		expect(scanRuntimeImports('export type * from "./m";')).toEqual([]);
		expect(scanRuntimeImports('export type * as ns from "./m";')).toEqual([]);
		expect(rejectRuntimeImports('export type { X } from "./m";')).toBeUndefined();
		expect(rejectRuntimeImports('export type * as ns from "./m";')).toBeUndefined();
		// Runtime re-exports and the inline-type form stay rejected.
		expect(scanRuntimeImports('export { X } from "./m";')).toEqual([
			{ kind: "import-statement", path: "./m" },
		]);
		expect(scanRuntimeImports('export * from "./m";')).toEqual([
			{ kind: "import-statement", path: "./m" },
		]);
		expect(scanRuntimeImports('export { type X } from "./m";')).toEqual([
			{ kind: "import-statement", path: "./m" },
		]);
		// The inline-type form is rejected at the scanner level; note the host
		// stripper erases it before a full validate ever sees it, so the hit above
		// is the pin (and the Node-path test pins the runtime forms).
		// A runtime import after a type-only re-export is still caught.
		expect(
			rejectRuntimeImports('export type { X } from "./m";\nimport y from "node:fs";'),
		).toContain("node:fs");
	});

	test("a runtime import after a type-only declaration is still caught", () => {
		expect(
			rejectRuntimeImports('import type { A } from "./t";\nimport b from "node:fs";'),
		).toContain("node:fs");
		expect(rejectRuntimeImports('import type { A } from "./t";\nconst x = import("y");')).toContain("y");
		expect(rejectRuntimeImports('import type Foo from "./t";\nrequire("node:os");')).toContain("node:os");
	});
});

describe("regex literals in the clause and paren scanners", () => {
	// findFromClause, findMatchingParen and skipTypeDeclaration skip regex
	// literals, so `export const re = /from "node:fs"/` is not a false re-export
	// and a regex `)` or brace does not desync the parse.

	test("export const re = /from \"node:fs\"/ is not a re-export", () => {
		expect(scanRuntimeImports('export const re = /from "node:fs"/;')).toEqual([]);
		expect(rejectRuntimeImports('export const re = /from "node:fs"/;')).toBeUndefined();
	});

	test("a regex ) inside a call argument does not close the call early", () => {
		expect(scanRuntimeImports('const x = import(/a)b/); import("y")')).toEqual([
			{ kind: "dynamic-import", path: "/a)b/" },
			{ kind: "dynamic-import", path: "y" },
		]);
	});

	test("a regex after a skipped type declaration parses and a later import is caught", () => {
		expect(scanRuntimeImports('import type { A } from "./t"; const re = /a;b/; import("y")')).toEqual([
			{ kind: "dynamic-import", path: "y" },
		]);
		expect(scanRuntimeImports('import type { A } from "./t"; const re = /x}/; import("y")')).toEqual([
			{ kind: "dynamic-import", path: "y" },
		]);
	});
});

describe("runtime resolution and Node strip memoization", () => {
	test("validateEnforcementSource resolves the stripping runtime once per call", async () => {
		const g = globalThis as { Bun?: { Transpiler?: unknown } };
		if (!g.Bun) return; // Bun is the host runtime here; the guard keeps the test honest.
		const saved = g.Bun.Transpiler;
		let instances = 0;
		let scans = 0;
		let transforms = 0;
		class CountingTranspiler {
			constructor(_opts: { loader: string }) {
				instances += 1;
			}
			scanImports(_code: string) {
				scans += 1;
				return [];
			}
			transformSync(code: string) {
				transforms += 1;
				return code;
			}
		}
		g.Bun.Transpiler = CountingTranspiler;
		try {
			const source = nodeRule("resolve-once", 'return { kind: "allow" };');
			const res = await validateEnforcementSource("resolve-once", source);
			expect(res.ok).toBe(true);
			expect(instances).toBe(1);
			expect(scans).toBe(1);
			expect(transforms).toBe(1);
		} finally {
			g.Bun.Transpiler = saved;
		}
	});

	test("the Node strip runtime memoizes stripped output per source and probes once", () => {
		const calls: string[] = [];
		const fakeStrip = (code: string): string => {
			calls.push(code);
			return code;
		};
		const runtime = createNodeStripRuntime(fakeStrip);
		expect(runtime).toBeDefined();
		const source = "const x = 1;";
		runtime?.scanImports(source);
		runtime?.transform(source);
		runtime?.transform(source);
		// One mode probe plus one strip of the source; later calls hit the memo.
		expect(calls).toEqual(["const probe: number = 1;", source]);
	});

	test("fail-closed when neither runtime exists and no strip is injected", () => {
		const g = globalThis as { Bun?: { Transpiler?: unknown } };
		const strip = (nodeModule as { stripTypeScriptTypes?: unknown }).stripTypeScriptTypes;
		if (typeof strip === "function" || !g.Bun) return; // Bun's node:module has no stripper; Node has one.
		const saved = g.Bun.Transpiler;
		g.Bun.Transpiler = undefined;
		try {
			expect(createNodeStripRuntime()).toBeUndefined();
			expect(() => resolveEnforcementRuntime()).toThrow(/No TypeScript stripping runtime/);
		} finally {
			g.Bun.Transpiler = saved;
		}
	});
});

describe("checkPrePost && line continuations", () => {
	const opts = {
		target: (seg: readonly { text: string; expanded: boolean }[]) => {
			const { word } = commandWord(seg);
			return word?.text === "python3";
		},
		pre: (seg: readonly { text: string; expanded: boolean }[]) => seg.some((t) => t.text === "stop"),
		post: (seg: readonly { text: string; expanded: boolean }[]) => seg.some((t) => t.text === "start"),
		reason: "Wrap with stop && ... && start.",
	};

	test("&& followed by a newline is a line continuation", () => {
		expect(checkPrePost("stop &&\npython3 &&\nstart", opts)).toEqual({ kind: "allow" });
	});

	test("&& followed by horizontal whitespace and a newline is a line continuation", () => {
		expect(checkPrePost("stop &&   \npython3 && start", opts)).toEqual({ kind: "allow" });
		expect(checkPrePost("stop &&\t\npython3 && start", opts)).toEqual({ kind: "allow" });
	});

	test("chained && continuations all hold", () => {
		expect(
			checkPrePost("stop &&\necho mid &&\npython3 &&\nsystemctl start x &&\nstart", opts),
		).toEqual({ kind: "allow" });
	});

	test("standalone newline, ;, ||, |, & and &&; are still rejected", () => {
		expect(checkPrePost("stop\npython3 && start", opts).kind).toBe("block");
		expect(checkPrePost("stop;\npython3 && start", opts).kind).toBe("block");
		expect(checkPrePost("stop ||\npython3 && start", opts).kind).toBe("block");
		expect(checkPrePost("stop |\npython3 && start", opts).kind).toBe("block");
		expect(checkPrePost("stop &\npython3 && start", opts).kind).toBe("block");
		expect(checkPrePost("stop &&; python3 && start", opts).kind).toBe("block");
	});

	test("requireAnd false still allows across the continuation", () => {
		expect(
			checkPrePost("stop &&   \npython3; start", { ...opts, requireAnd: false }),
		).toEqual({ kind: "allow" });
	});

	test("an apostrophe inside double quotes does not null the tokenization: the target after it is judged", () => {
		// `echo "it's" && python3` tokenizes to two segments; with the apostrophe
		// toggling single-quote mode inside the double quotes the quoting never
		// closed, `tokenize` returned null, and the bare target was silently allowed.
		expect(checkPrePost(`echo "it's" && python3`, opts).kind).toBe("block");
		expect(checkPrePost(`stop && echo "it's" && python3 && start`, opts)).toEqual({ kind: "allow" });
		// The raw splitter agrees: the `;` after the quoted prose still separates,
		// so requireAnd rejects the chain.
		expect(checkPrePost(`stop; echo "it's" && python3 && start`, opts).kind).toBe("block");
		// And the raw segment handed to the predicates keeps the quoted prose whole.
		const raws: string[] = [];
		checkPrePost(`echo "it's" && python3 && start`, {
			...opts,
			target: (seg, raw) => {
				raws.push(raw);
				return commandWord(seg).word?.text === "python3";
			},
		});
		expect(raws[0]).toBe(`echo "it's" `);
		expect(raws[1]?.trim()).toBe("python3");
	});
});
