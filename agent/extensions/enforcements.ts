/**
 * Runtime enforcement rules extension.
 *
 * Loaded in BOTH the orchestrator and every subagent. Registers:
 * - `session_start`: resets the trust-requiring snapshot on every reason, clears
 *   the rule module cache on `reload`, and warns the orchestrator when project
 *   rule files exist but the project trust gate is closed.
 * - `tool_call`: guards `bash`, `powershell`, and `on_halt` against every enabled
 *   rule loaded across the global root and (when trusted) the project root. In a
 *   subagent a broken rule is recorded in `<runDir>/enforcement-paused.json`,
 *   reported to the root orchestrator once, and keeps the child blocked until
 *   the orchestrator fixes/disables/removes the rule.
 * - Orchestrator-only `enforcement` tool and `/enforcements` command (registered
 *   only when `PI_SUBAGENT_RUN_ID` is unset): list, upsert, enable, disable,
 *   remove, and dry-run `test`.
 *
 * Never mutates `event.input` to rewrite commands: pi performs no re-validation
 * after mutation, so guards block with guidance instead.
 *
 * @module enforcements
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	defineTool,
	hasTrustRequiringProjectResources,
	isToolCallEventType,
	type ExtensionAPI,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { agentDir } from "./lib/layout.js";
import { TrustRequiringSnapshot } from "./lib/project-layer.js";
import { currentEnvHost } from "./lib/remote-env.js";
import {
	ENFORCEMENT_HELPERS,
	ENFORCEMENT_ID_PATTERN,
	canonicalRulePath,
	clearEnforcementsCache,
	discoverEnforcements,
	enforcementRoots,
	evaluateEnforcements,
	generatedSkillPath,
	globalEnforcementsDir,
	hasProjectEnforcementFiles,
	invokeEnforcementReport,
	invokeEnforcementResume,
	isStrictVerdict,
	projectEnforcementsDir,
	readEnforcementState,
	removeRuleSkill,
	setRuleToggle,
	syncAllSkills,
	syncRuleSkill,
	validateEnforcementSource,
	type DiscoveredEnforcement,
	type EnforcementCall,
	type EnforcementMeta,
	type EnforcementResumeReport,
	type EnforcementRoot,
	type EnforcementScope,
	type EnforcementToolName,
} from "./lib/enforcements.js";
import { readEnforcementPaused, recordEnforcementPause } from "./subagent-herdr/rundir.js";

// ---------------------------------------------------------------------------
// Constants and small utilities
// ---------------------------------------------------------------------------

const ENFORCEMENT_USAGE =
	"/enforcements [list | enable <id> [global|project] | disable <id> [global|project] | remove <id> [global|project]]";

/** Told to a subagent whenever a broken rule keeps it paused. */
const PAUSE_INSTRUCTION =
	"Do not retry or invoke more tools; write a brief status note explaining you are paused waiting for the orchestrator to fix the broken rule(s), then end your turn.";

type OpResult =
	| { ok: true; text: string; details: Record<string, unknown> }
	| { ok: false; text: string; details: Record<string, unknown> };

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
	isError?: boolean;
};

interface EnforcementParams {
	op: string;
	scope?: "global" | "project";
	id?: string;
	code?: string;
	command?: string;
	toolName?: "bash" | "powershell" | "on_halt";
	host?: string;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function cwdOf(ctx: unknown): string {
	const cwd = (ctx as { cwd?: unknown } | undefined)?.cwd;
	return typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
}

function isProjectTrustedFor(ctx: unknown, snapshot: TrustRequiringSnapshot): boolean {
	const cwd = (ctx as { cwd?: unknown } | undefined)?.cwd;
	if (typeof cwd !== "string" || cwd.length === 0) return false;
	const fn = (ctx as { isProjectTrusted?: unknown } | undefined)?.isProjectTrusted;
	if (typeof fn !== "function") return false;
	let trusted = false;
	try {
		trusted = Boolean((fn as () => unknown).call(ctx));
	} catch {
		trusted = false;
	}
	return trusted && snapshot.get(cwd);
}

function buildRoots(cwd: string, projectTrusted: boolean): EnforcementRoot[] {
	return enforcementRoots({ profileDir: agentDir(), cwd, projectTrusted });
}

function dirForScope(scope: EnforcementScope, cwd: string): string {
	return scope === "project" ? projectEnforcementsDir(cwd) : globalEnforcementsDir(agentDir());
}

/** Monotonic temp-file counter: two writes in the same millisecond never share a temp name. */
let atomicTmpCounter = 0;

function writeAtomicFile(filePath: string, content: string): void {
	const dir = path.dirname(filePath);
	mkdirSync(dir, { recursive: true });
	atomicTmpCounter += 1;
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${atomicTmpCounter}.tmp`;
	try {
		writeFileSync(tmp, content, "utf-8");
		renameSync(tmp, filePath);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort cleanup; preserve the original failure.
		}
		throw err;
	}
}

function trustWarningText(cwd: string): string {
	return (
		`[enforcements] Project enforcement rules were found under ${projectEnforcementsDir(cwd)} ` +
		`but this project is not trusted, so project rules will NOT be loaded. ` +
		`To enable them, add a trust-requiring project resource such as .pi/settings.json ` +
		`(even {} is enough to trigger the trust prompt) and approve project trust, ` +
		`or launch pi with --approve.`
	);
}

function trustRefusal(action: string): string {
	return (
		`${action}: refusing to modify project enforcement rules because the project trust gate is closed. ` +
		`Project rules only load when the project is trusted AND carries a trust-requiring resource such as ` +
		`.pi/settings.json (even {}). Add .pi/settings.json (even {}) and approve project trust (or launch pi ` +
		`with --approve), or use scope "global".`
	);
}

function formatResumeReport(report: EnforcementResumeReport): string {
	const resumed = report.resumed.length > 0 ? report.resumed.join(", ") : "none";
	const stillPaused =
		report.stillPaused.length > 0
			? report.stillPaused.map((p) => `${p.runId} (remaining: ${p.remaining.join(", ")})`).join("; ")
			: "none";
	const failed =
		report.failed.length > 0 ? report.failed.map((f) => `${f.runId}: ${f.error}`).join("; ") : "none";
	return `resume report: resumed=[${resumed}], stillPaused=[${stillPaused}], failed=[${failed}]`;
}

function formatListText(rules: readonly DiscoveredEnforcement[], notes: readonly string[] = []): string {
	const lines: string[] = [];
	if (rules.length === 0) {
		lines.push("No enforcement rules found.");
	} else {
		lines.push(`Enforcement rules (${rules.length}):`);
		for (const rule of rules) {
			const description = rule.meta?.description ?? "(no metadata/description)";
			lines.push(`- ${rule.id} [${rule.scope}] ${rule.status} — ${description}`);
			lines.push(`  path: ${rule.rulePath}`);
			if (rule.error) lines.push(`  error: ${rule.error}`);
			if (rule.shadowedBy) lines.push(`  shadowedBy: ${rule.shadowedBy}`);
			if (rule.skillPath) lines.push(`  skill: ${rule.skillPath}`);
		}
	}
	for (const note of notes) lines.push(note);
	return lines.join("\n");
}


function isRuleEnabledInDir(dir: string, id: string, meta: EnforcementMeta): boolean {
	const state = readEnforcementState(dir);
	if (state.disabled.includes(id)) return false;
	if (state.enabled.includes(id)) return true;
	return meta.enabled ?? true;
}

function opResultToToolResult(result: OpResult): ToolResult {
	return {
		content: [{ type: "text", text: result.text }],
		details: result.details,
		...(result.ok ? {} : { isError: true }),
	};
}

function errorResult(text: string, details: Record<string, unknown> = {}): ToolResult {
	return { content: [{ type: "text", text }], details, isError: true };
}

// ---------------------------------------------------------------------------
// Shared op implementations (used by both the tool and the slash command)
// ---------------------------------------------------------------------------

async function applyUpsert(
	scope: EnforcementScope,
	cwd: string,
	id: string | undefined,
	code: string | undefined,
	projectTrusted: boolean,
): Promise<OpResult> {
	if (typeof id !== "string" || !ENFORCEMENT_ID_PATTERN.test(id)) {
		return {
			ok: false,
			text: `upsert: invalid or missing rule id (must match ${ENFORCEMENT_ID_PATTERN}).`,
			details: { op: "upsert", scope },
		};
	}
	if (typeof code !== "string" || code.trim().length === 0) {
		return {
			ok: false,
			text: "upsert: missing rule source (code is required).",
			details: { op: "upsert", scope, id },
		};
	}
	if (scope === "project" && !projectTrusted) {
		return { ok: false, text: trustRefusal("upsert"), details: { op: "upsert", scope, id } };
	}

	// Validate BEFORE touching disk: a rejected source leaves no file behind.
	const validated = await validateEnforcementSource(id, code);
	if (!validated.ok) {
		return {
			ok: false,
			text: `upsert: validation failed for "${id}": ${validated.error}`,
			details: { op: "upsert", scope, id, error: validated.error },
		};
	}

	const dir = dirForScope(scope, cwd);
	const rulePath = path.join(dir, `${id}.ts`);
	writeAtomicFile(rulePath, code);
	clearEnforcementsCache();
	const canonicalPath = canonicalRulePath(rulePath);

	const enabled = isRuleEnabledInDir(dir, id, validated.meta);
	// A project rule shadowed by a same-id global rule is never the active one:
	// no generated skill is synced for it, and a stale one left by an earlier
	// write is removed, so the skill directory never claims a rule the global
	// root already owns.
	const globalRulePath =
		scope === "project" ? path.join(globalEnforcementsDir(agentDir()), `${id}.ts`) : undefined;
	const shadowedByGlobal = globalRulePath !== undefined && existsSync(globalRulePath);
	let skillPath: string | undefined;
	if (enabled && !shadowedByGlobal) {
		skillPath = syncRuleSkill(dir, validated.meta);
	} else {
		removeRuleSkill(dir, id);
	}

	const warnings: string[] = [];
	if (shadowedByGlobal) {
		warnings.push(
			`WARNING: a global rule with id "${id}" exists at ${globalRulePath}; ` +
				`global wins on id collision, so this project rule is shadowed and ignored.`,
		);
	}

	const report = await invokeEnforcementResume({
		ruleId: id,
		scope,
		canonicalPath,
		action: "fixed",
	});

	const lines = [
		`upsert: wrote ${scope} enforcement rule "${id}" at ${rulePath}.`,
		enabled
			? `Skill synced: ${skillPath}`
			: "Rule is disabled by state.json / enforcement.enabled; no generated skill is active.",
		...warnings,
		formatResumeReport(report),
	];
	return {
		ok: true,
		text: lines.join("\n"),
		details: {
			op: "upsert",
			scope,
			id,
			rulePath,
			canonicalPath,
			enabled,
			...(skillPath !== undefined ? { skillPath } : {}),
			...(warnings.length > 0 ? { warnings } : {}),
			resume: report,
		},
	};
}

async function applyToggle(
	op: "enable" | "disable",
	scope: EnforcementScope,
	cwd: string,
	id: string | undefined,
	projectTrusted: boolean,
): Promise<OpResult> {
	if (typeof id !== "string" || id.length === 0) {
		return { ok: false, text: `${op}: rule id is required.`, details: { op, scope } };
	}
	if (!ENFORCEMENT_ID_PATTERN.test(id)) {
		return {
			ok: false,
			text: `${op}: invalid rule id "${id}" (must match ${ENFORCEMENT_ID_PATTERN}).`,
			details: { op, scope, id },
		};
	}
	if (scope === "project" && !projectTrusted) {
		return { ok: false, text: trustRefusal(op), details: { op, scope, id } };
	}

	const dir = dirForScope(scope, cwd);
	const rulePath = path.join(dir, `${id}.ts`);
	if (!existsSync(rulePath)) {
		return {
			ok: false,
			text: `${op}: ${scope} rule "${id}" not found at ${rulePath}.`,
			details: { op, scope, id, rulePath },
		};
	}
	const canonicalPath = canonicalRulePath(rulePath);

	if (scope === "project") {
		const globalRulePath = path.join(globalEnforcementsDir(agentDir()), `${id}.ts`);
		if (existsSync(globalRulePath)) {
			return {
				ok: false,
				text:
					`${op}: project rule "${id}" is shadowed by the global rule at ${globalRulePath}; ` +
					`a project toggle can never affect a global rule. Use scope "global" instead.`,
				details: { op, scope, id, rulePath, shadowedBy: globalRulePath },
			};
		}
	}

	setRuleToggle(dir, id, op === "enable");
	clearEnforcementsCache();
	const roots = buildRoots(cwd, projectTrusted);
	await syncAllSkills(roots);

	let report: EnforcementResumeReport | undefined;
	if (op === "disable") {
		report = await invokeEnforcementResume({
			ruleId: id,
			scope,
			canonicalPath,
			action: "disabled",
		});
	}

	const lines = [`${op}: ${op === "enable" ? "enabled" : "disabled"} ${scope} rule "${id}" (${rulePath}).`];
	// The generated skill exists only when the rule is enabled AND valid after
	// the sync above; a disable, or an enable of a broken rule, leaves no skill.
	const skillPath = generatedSkillPath(dir, id);
	if (report) lines.push(formatResumeReport(report));
	return {
		ok: true,
		text: lines.join("\n"),
		details: {
			op,
			scope,
			id,
			rulePath,
			canonicalPath,
			enabled: op === "enable",
			...(existsSync(skillPath) ? { skillPath } : {}),
			...(report ? { resume: report } : {}),
		},
	};
}

async function applyRemove(
	scope: EnforcementScope,
	cwd: string,
	id: string | undefined,
	projectTrusted: boolean,
): Promise<OpResult> {
	if (typeof id !== "string" || id.length === 0) {
		return { ok: false, text: "remove: rule id is required.", details: { op: "remove", scope } };
	}
	if (!ENFORCEMENT_ID_PATTERN.test(id)) {
		return {
			ok: false,
			text: `remove: invalid rule id "${id}" (must match ${ENFORCEMENT_ID_PATTERN}).`,
			details: { op: "remove", scope, id },
		};
	}
	if (scope === "project" && !projectTrusted) {
		return { ok: false, text: trustRefusal("remove"), details: { op: "remove", scope, id } };
	}

	const dir = dirForScope(scope, cwd);
	const rulePath = path.join(dir, `${id}.ts`);
	if (!existsSync(rulePath)) {
		return {
			ok: false,
			text: `remove: ${scope} rule "${id}" not found at ${rulePath}.`,
			details: { op: "remove", scope, id, rulePath },
		};
	}
	// Canonicalize BEFORE deleting so the resume hook matches the recorded path.
	const canonicalPath = canonicalRulePath(rulePath);
	unlinkSync(rulePath);
	removeRuleSkill(dir, id);
	setRuleToggle(dir, id, "clear");
	clearEnforcementsCache();

	const report = await invokeEnforcementResume({
		ruleId: id,
		scope,
		canonicalPath,
		action: "removed",
	});
	return {
		ok: true,
		text: `remove: removed ${scope} rule "${id}" (${rulePath}).\n${formatResumeReport(report)}`,
		details: { op: "remove", scope, id, rulePath, canonicalPath, resume: report },
	};
}

async function runList(
	cwd: string,
	projectTrusted: boolean,
): Promise<ToolResult> {
	const roots = buildRoots(cwd, projectTrusted);
	const rules = await discoverEnforcements(roots);
	const notes: string[] = [];
	if (!projectTrusted && hasProjectEnforcementFiles(cwd)) {
		notes.push(trustWarningText(cwd));
	}
	return {
		content: [{ type: "text", text: formatListText(rules, notes) }],
		details: { op: "list", rules, projectTrusted },
	};
}

function findRuleInRoots(
	roots: readonly EnforcementRoot[],
	id: string,
): { scope: EnforcementScope; dir: string; rulePath: string } | undefined {
	for (const root of roots) {
		const rulePath = path.join(root.dir, `${id}.ts`);
		if (existsSync(rulePath)) return { scope: root.scope, dir: root.dir, rulePath };
	}
	return undefined;
}

async function runTestOp(
	params: EnforcementParams,
	cwd: string,
	projectTrusted: boolean,
): Promise<ToolResult> {
	const command = params.command;
	if (typeof command !== "string" || command.length === 0) {
		return errorResult("test: command is required (non-empty string).", { op: "test" });
	}
	const toolName: EnforcementToolName = params.toolName ?? "bash";
	const host = typeof params.host === "string" ? params.host : currentEnvHost();
	const runId = process.env.PI_SUBAGENT_RUN_ID;
	const call: EnforcementCall = {
		toolName,
		command,
		cwd,
		host,
		isSubagent: Boolean(runId),
		...(runId ? { runId } : {}),
		...(process.env.PI_SUBAGENT_AGENT ? { agent: process.env.PI_SUBAGENT_AGENT } : {}),
	};
	const roots = buildRoots(cwd, projectTrusted);
	const id = params.id;

	if (typeof id === "string" && id.length > 0) {
		if (!ENFORCEMENT_ID_PATTERN.test(id)) {
			return errorResult(`test: invalid rule id "${id}" (must match ${ENFORCEMENT_ID_PATTERN}).`, {
				op: "test",
				id,
			});
		}
		const found = findRuleInRoots(roots, id);
		if (!found) {
			return errorResult(`test: rule "${id}" not found in active enforcement roots.`, {
				op: "test",
				id,
			});
		}
		let source: string;
		try {
			source = readFileSync(found.rulePath, "utf-8");
		} catch (err) {
			return errorResult(`test: failed to read ${found.rulePath}: ${errorMessage(err)}`, {
				op: "test",
				id,
				rulePath: found.rulePath,
			});
		}
		const validated = await validateEnforcementSource(id, source);
		if (!validated.ok) {
			return {
				content: [
					{ type: "text", text: `test: rule "${id}" is BROKEN (${found.rulePath}): ${validated.error}` },
				],
				details: {
					op: "test",
					id,
					scope: found.scope,
					rulePath: found.rulePath,
					verdict: "broken",
					error: validated.error,
				},
			};
		}
		if (validated.meta.tools && !validated.meta.tools.includes(toolName)) {
			return {
				content: [
					{
						type: "text",
						text: `test: rule "${id}" does not apply to tool "${toolName}" (tools: ${validated.meta.tools.join(
							", ",
						)}); verdict: allow (skipped).`,
					},
				],
				details: {
					op: "test",
					id,
					scope: found.scope,
					rulePath: found.rulePath,
					verdict: "allow",
					skipped: true,
				},
			};
		}
		let verdict: unknown;
		try {
			verdict = validated.check(call, ENFORCEMENT_HELPERS);
		} catch (err) {
			const error = `Rule threw during check(): ${errorMessage(err)}`;
			return {
				content: [{ type: "text", text: `test: rule "${id}" BROKEN — ${error}` }],
				details: {
					op: "test",
					id,
					scope: found.scope,
					rulePath: found.rulePath,
					verdict: "broken",
					error,
				},
			};
		}
		if (!isStrictVerdict(verdict)) {
			const error = `Rule returned malformed verdict: ${String(verdict)}`;
			return {
				content: [{ type: "text", text: `test: rule "${id}" BROKEN — ${error}` }],
				details: {
					op: "test",
					id,
					scope: found.scope,
					rulePath: found.rulePath,
					verdict: "broken",
					error,
				},
			};
		}
		if (verdict.kind === "block") {
			return {
				content: [
					{
						type: "text",
						text: `test: BLOCK by "${id}" (${found.scope}) at ${found.rulePath} — ${verdict.reason}`,
					},
				],
				details: {
					op: "test",
					id,
					scope: found.scope,
					rulePath: found.rulePath,
					verdict: "block",
					reason: verdict.reason,
				},
			};
		}
		return {
			content: [{ type: "text", text: `test: ALLOW — rule "${id}" (${found.scope}) allows this call.` }],
			details: { op: "test", id, scope: found.scope, rulePath: found.rulePath, verdict: "allow" },
		};
	}

	// No id: evaluate every active (enabled) rule across active roots.
	const result = await evaluateEnforcements(roots, call);
	if (result.kind === "allow") {
		return {
			content: [{ type: "text", text: "test: ALLOW — no active enforcement rule blocks this call." }],
			details: { op: "test", verdict: "allow", blockedRules: [], failures: [] },
		};
	}
	return {
		content: [{ type: "text", text: `test: BLOCK — ${result.reason}` }],
		details: {
			op: "test",
			verdict: "block",
			reason: result.reason,
			blockedRules: result.blockedRules,
			failures: result.failures,
		},
	};
}

async function runEnforcementOp(
	params: EnforcementParams,
	ctx: unknown,
	snapshot: TrustRequiringSnapshot,
): Promise<ToolResult> {
	const cwd = cwdOf(ctx);
	const projectTrusted = isProjectTrustedFor(ctx, snapshot);
	const scope: EnforcementScope = params.scope === "project" ? "project" : "global";

	switch (params.op) {
		case "list":
			return await runList(cwd, projectTrusted);
		case "upsert":
			return opResultToToolResult(
				await applyUpsert(scope, cwd, params.id, params.code, projectTrusted),
			);
		case "enable":
		case "disable":
			return opResultToToolResult(
				await applyToggle(params.op, scope, cwd, params.id, projectTrusted),
			);
		case "remove":
			return opResultToToolResult(await applyRemove(scope, cwd, params.id, projectTrusted));
		case "test":
			return await runTestOp(params, cwd, projectTrusted);
		default:
			return errorResult(
				`enforcement: unknown op "${String((params as { op?: unknown }).op)}". ` +
					`Valid ops: list, upsert, enable, disable, remove, test.`,
				{ op: params.op },
			);
	}
}

// ---------------------------------------------------------------------------
// /enforcements command
// ---------------------------------------------------------------------------

async function runEnforcementsCommand(
	args: string,
	ctx: unknown,
	snapshot: TrustRequiringSnapshot,
): Promise<void> {
	const notify = (message: string, kind: "info" | "warning" | "error" = "info"): void => {
		const ui = (ctx as { ui?: { notify?: (msg: string, kind?: string) => void } } | undefined)?.ui;
		if (ui && typeof ui.notify === "function") ui.notify(message, kind);
		else console.error(message);
	};

	const cwd = cwdOf(ctx);
	const projectTrusted = isProjectTrustedFor(ctx, snapshot);
	const raw = typeof args === "string" ? args : "";
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const cmd = tokens[0] ?? "list";

	if (cmd === "list") {
		const roots = buildRoots(cwd, projectTrusted);
		const rules = await discoverEnforcements(roots);
		const notes: string[] = [];
		if (!projectTrusted && hasProjectEnforcementFiles(cwd)) notes.push(trustWarningText(cwd));
		notify(formatListText(rules, notes), "info");
		return;
	}

	if (cmd === "enable" || cmd === "disable" || cmd === "remove") {
		const id = tokens[1];
		const scopeToken = tokens[2];
		if (!id || tokens.length > 3) {
			notify(`usage: ${ENFORCEMENT_USAGE}`, "error");
			return;
		}
		let scope: EnforcementScope = "global";
		if (scopeToken !== undefined) {
			if (scopeToken !== "global" && scopeToken !== "project") {
				notify(`usage: ${ENFORCEMENT_USAGE}`, "error");
				return;
			}
			scope = scopeToken;
		}
		const result =
			cmd === "remove"
				? await applyRemove(scope, cwd, id, projectTrusted)
				: await applyToggle(cmd, scope, cwd, id, projectTrusted);
		notify(result.text, result.ok ? "info" : "error");
		return;
	}

	notify(`enforcements: unknown subcommand "${cmd}". usage: ${ENFORCEMENT_USAGE}`, "error");
}

// ---------------------------------------------------------------------------
// session_start and tool_call
// ---------------------------------------------------------------------------

async function runSessionStart(
	event: { reason?: string } | undefined,
	ctx: unknown,
	snapshot: TrustRequiringSnapshot,
): Promise<void> {
	// pi re-decides trust on every session_start: forget the frozen probe.
	snapshot.reset();
	const reason = event?.reason;
	if (reason === "reload") clearEnforcementsCache();
	if (process.env.PI_SUBAGENT_RUN_ID) return;
	if (reason !== "startup" && reason !== "new") return;

	const cwd = cwdOf(ctx);
	if (!hasProjectEnforcementFiles(cwd)) return;
	if (isProjectTrustedFor(ctx, snapshot)) return;

	const message = trustWarningText(cwd);
	const asCtx = ctx as { hasUI?: unknown; ui?: { notify?: (msg: string, kind?: string) => void } } | undefined;
	if (asCtx?.hasUI && asCtx.ui && typeof asCtx.ui.notify === "function") {
		asCtx.ui.notify(message, "warning");
	} else {
		console.error(message);
	}
}

function formatBrokenRuleReport(
	runId: string,
	entry: { ruleId: string; scope: string; rulePath: string; error: string; toolName: string },
): string {
	return (
		`[enforcements] Broken enforcement rule "${entry.ruleId}" (${entry.scope}) at ${entry.rulePath}: ` +
		`${entry.error}. Subagent run ${runId} is paused on tool "${entry.toolName}". ` +
		`Fix it with the \`enforcement\` tool (op: "upsert"), or disable/remove it via \`enforcement\` or ` +
		`\`/enforcements\`; paused children resume automatically once fixed.`
	);
}

async function runToolCall(
	event: ToolCallEvent,
	ctx: unknown,
	snapshot: TrustRequiringSnapshot,
): Promise<{ block: true; reason: string } | undefined> {
	const toolName: EnforcementToolName | undefined = isToolCallEventType("bash", event)
		? "bash"
		: isToolCallEventType("powershell", event)
			? "powershell"
			: event?.toolName === "on_halt"
				? "on_halt"
				: undefined;
	if (!toolName) return undefined;

	const input = (event as { input?: { command?: unknown; host?: unknown } }).input;
	const command = input?.command;
	if (typeof command !== "string") return undefined;

	const cwd = cwdOf(ctx);
	const projectTrusted = isProjectTrustedFor(ctx, snapshot);
	const roots = buildRoots(cwd, projectTrusted);
	const host = typeof input?.host === "string" ? input.host : currentEnvHost();
	const runId = process.env.PI_SUBAGENT_RUN_ID;
	const runDir = process.env.PI_SUBAGENT_RUN_DIR;
	const call: EnforcementCall = {
		toolName,
		command,
		cwd,
		host,
		isSubagent: Boolean(runId),
		...(runId ? { runId } : {}),
		...(process.env.PI_SUBAGENT_AGENT ? { agent: process.env.PI_SUBAGENT_AGENT } : {}),
	};

	const pausable = Boolean(runId) && typeof runDir === "string" && runDir.length > 0;
	const pausedBefore = pausable ? readEnforcementPaused(runDir as string).paused : [];

	const result = await evaluateEnforcements(roots, call);

	if (pausable) {
		const dir = runDir as string;
		let pausedNow = pausedBefore;
		// Failures of the pause machinery itself (marker write, report hook) are
		// collected here: the call still blocks with pause guidance, and the
		// guidance names what failed instead of a raw exception escaping.
		const pauseIssues: string[] = [];

		if (result.kind === "block" && result.failures.length > 0) {
			for (const failure of result.failures) {
				const entry = {
					ruleId: failure.ruleId,
					scope: failure.scope,
					rulePath: failure.canonicalPath,
					error: failure.error,
					toolName,
					pausedAt: Date.now(),
				};
			let recorded: ReturnType<typeof recordEnforcementPause> | undefined;
			try {
				recorded = recordEnforcementPause(dir, entry);
				pausedNow = recorded.state.paused;
			} catch (err) {
				// The marker could not be written (a missing run dir, a full
				// disk): the call still blocks with pause guidance, and the
				// failure is named in it instead of escaping as a throw.
				pauseIssues.push(`pause marker write for "${entry.ruleId}" failed: ${errorMessage(err)}`);
			}
			if (recorded?.added) {
				const report = formatBrokenRuleReport(runId as string, entry);
				try {
					invokeEnforcementReport(report, { directToRoot: true });
				} catch (err) {
					// The report hook threw: the marker is still recorded, the
					// failure is named in the guidance, and the root notification
					// falls back to stderr so it is not lost silently.
					pauseIssues.push(`report to the root for "${entry.ruleId}" failed: ${errorMessage(err)}`);
					try {
						console.error(report);
					} catch {
						// Best-effort: nothing left to try.
					}
				}
			}
			}
		}

		if (pauseIssues.length > 0) {
			const parts: string[] = [PAUSE_INSTRUCTION];
			parts.push("Enforcement pause handling failed: " + pauseIssues.join("; "));
			if (pausedNow.length > 0) {
				parts.push(
					"Paused rule(s): " +
						pausedNow
							.map((p) => `${p.ruleId} (${p.scope}) at ${p.rulePath}: ${p.error}`)
							.join("; "),
				);
			}
			if (result.kind === "block") parts.push(result.reason);
			return { block: true, reason: parts.join("\n\n") };
		}

		if (pausedNow.length === 0) {
			if (result.kind === "block") return { block: true, reason: result.reason };
			return undefined;
		}

		const parts: string[] = [PAUSE_INSTRUCTION];
		parts.push(
			"Paused rule(s): " +
				pausedNow
					.map((p) => `${p.ruleId} (${p.scope}) at ${p.rulePath}: ${p.error}`)
					.join("; "),
		);
		if (result.kind === "block") parts.push(result.reason);
		return { block: true, reason: parts.join("\n\n") };
	}

	// Orchestrator (or a subagent launched without a run dir).
	if (result.kind === "allow") return undefined;
	if (result.failures.length > 0) {
		const guidance =
			`Broken enforcement rule(s) must be fixed, disabled, or removed by the orchestrator: ` +
			`use the \`enforcement\` tool (op: "upsert" to fix, "disable" / "remove" with scope) or ` +
			`\`/enforcements disable <id> [global|project]\` / \`/enforcements remove <id> [global|project]\`.`;
		return { block: true, reason: `${result.reason}\n\n${guidance}` };
	}
	return { block: true, reason: result.reason };
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

const EnforcementParamsSchema = Type.Object({
	op: Type.Union([
		Type.Literal("list"),
		Type.Literal("upsert"),
		Type.Literal("enable"),
		Type.Literal("disable"),
		Type.Literal("remove"),
		Type.Literal("test"),
	]),
	scope: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("project")])),
	id: Type.Optional(Type.String()),
	code: Type.Optional(Type.String()),
	command: Type.Optional(Type.String()),
	toolName: Type.Optional(
		Type.Union([Type.Literal("bash"), Type.Literal("powershell"), Type.Literal("on_halt")]),
	),
	host: Type.Optional(Type.String()),
});

export default function (pi: ExtensionAPI): void {
	const trustSnapshot = new TrustRequiringSnapshot(hasTrustRequiringProjectResources);

	pi.on("session_start", async (event, ctx) => {
		await runSessionStart(event, ctx, trustSnapshot);
	});

	pi.on("tool_call", async (event, ctx) => {
		return await runToolCall(event, ctx, trustSnapshot);
	});

	if (!process.env.PI_SUBAGENT_RUN_ID) {
		pi.registerTool(
			defineTool({
				name: "enforcement",
				label: "Enforcement",
				description:
					"Manage runtime-executed TypeScript enforcement rules that block offending bash/powershell/on_halt " +
					"calls before execution. Ops: list (show global + trusted project rules), upsert (validate and write " +
					"a rule source), enable/disable (toggle state.json), remove (delete rule + skill), test (dry-run a " +
					"command against active rules or one rule id without writing or running anything).",
				promptSnippet:
					"Manage runtime enforcement rules (list/upsert/enable/disable/remove/test) that block shell commands before execution",
				promptGuidelines: [
					"Use `enforcement` op 'list' to see global and trusted project rules, their status, errors, and generated skills.",
					"Fix a broken rule with `enforcement` op 'upsert' (rule id + full TypeScript source); disable or remove it with op 'disable' / 'remove'. Project-scoped changes require project trust.",
					"Use `enforcement` op 'test' with a command to dry-run it against active rules before changing anything.",
				],
				parameters: EnforcementParamsSchema,
				async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
					return await runEnforcementOp(params as EnforcementParams, ctx, trustSnapshot);
				},
			}),
		);

		pi.registerCommand("enforcements", {
			description:
				"List or toggle runtime enforcement rules: /enforcements [list | enable|disable|remove <id> [global|project]]",
			handler: async (args, ctx) => {
				await runEnforcementsCommand(args, ctx, trustSnapshot);
			},
		});
	}
}
