/**
 * analytics — the read-only engine over pi's transcripts: parser, segmenters,
 * metrics, opportunities.
 *
 * Lives in `lib/` because its imports resolve to `node:*` only (house rule),
 * which is also what makes it testable without a session: `segmentTime` reads
 * run dirs through `subagent-herdr/rundir.ts` (node:fs/path plus the zero-import
 * `lib/run-identity.ts`) and the agent dir through `lib/layout.ts`
 * (node:os/path). `parseTranscript` is the single
 * reader of the session JSONL — the anti-goal "a second parser of the session
 * JSONL" forbids another — and everything downstream (segmenters, metrics,
 * report) consumes its `TranscriptEntry[]`.
 *
 * CONTRACT: the parser never throws on file contents. A malformed or
 * truncated line (a crash tail) and any entry type outside the union (e.g.
 * `thinking_level_change`, `context_edit`) are recorded as `{ kind: "unknown",
 * line }` and parsing continues — the raw line is kept so nothing is lost.
 * Only an unreadable file (ENOENT, EACCES) throws.
 *
 * NOTE: the plan enumerates `usage?{input, output, cacheRead, cost,
 * durationMs}`, but on-disk usage blocks never carry `durationMs` (0 of 8061
 * corpus entries do); the message-level `durationMs` is kept on the `message`
 * entry instead, as the union's own `durationMs?` field.
 *
 * NOTE: `usageOf` drops a usage block whose cost block is incomplete — 117
 * corpus messages carry one, and their cost and tokens are undercounted in the
 * metrics. The ruling: accept the undercount; the Usage type is not
 * restructured to make the cost block optional.
 *
 * NOTE: `segmentTasks` (below) reads three fields beyond the plan's union:
 * the `session` entry's `cwd` (the project id) and `id` (the session key,
 * scoped into `Task.id`), and a user message's text (the wake grammar). All
 * three are kept when present, as optional fields on their variants.
 *
 * NOTE: `segmentTime` (below) reads three fields beyond the plan's union: a
 * message's `toolCalls` (the toolCall refs — `{id, name}` — that link a
 * toolResult to the message that issued it) and a toolResult's `toolCallId`
 * and `runId` (its `details.task`: the child's run id, the `.exit` sidecar's
 * lookup key). All three are kept when present, as optional fields on their
 * variants.
 *
 * NOTE: every variant carries the record's tree link — `id` and `parentId` —
 * when the record has them, because a session file is a tree (design D9) and the
 * tree walk keys on both. `unknown` carries the link too when the line
 * parsed as JSON: an out-of-union type is still a node in the tree. Measured over
 * this agent dir's 83 sessions, 217 entries hang off a `thinking_level_change`
 * or `context_edit` parent, and dropping those ids cost the walk 57% of every
 * transcript (42.5% of entries recovered vs 99.6%).
 *
 * @module lib/analytics
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { readExitSidecarAt, runDir } from "../subagent-herdr/rundir.js";
import { agentDir } from "./layout.js";


// ---------------------------------------------------------------------------
// Failure engine: sanitize, classify
// ---------------------------------------------------------------------------

/** The raw error text is pre-sliced to this many chars before sanitizing, so a multi-megabyte tool output never reaches the redactors. */
export const ERROR_TEXT_PRE_SLICE_CHARS = 4096;

/** Sanitized error text is capped at this many chars, ending in `…`. */
export const ERROR_TEXT_MAX_CHARS = 240;

/** The global failure-example cap for `FailureMetrics.examples`. */
export const FAILURE_EXAMPLES_MAX = 50;

/** The per-tool example cap for `FailureMetrics.byTool` rows. */
export const FAILURE_EXAMPLES_PER_TOOL = 3;

/** Why a failure failed, in the fixed order `byCategory` objects are built. */
export type FailureCategory =
	| "aborted"
	| "timeout"
	| "permission"
	| "not_found"
	| "edit_mismatch"
	| "validation"
	| "network_api"
	| "command_exit"
	| "model_error"
	| "other";

/** The category order: `byCategory` objects list nonzero categories in this order. */
export const FAILURE_CATEGORY_ORDER: readonly FailureCategory[] = [
	"aborted",
	"timeout",
	"permission",
	"not_found",
	"edit_mismatch",
	"validation",
	"network_api",
	"command_exit",
	"model_error",
	"other",
];

/**
 * Cleans raw error text without the display cap: pre-slices it, strips ANSI
 * escapes, cuts at the first diff marker, redacts credentials, and collapses
 * whitespace. Never throws; empty input (or a non-string at runtime) yields
 * `undefined`. Classification runs on this uncapped text, before `capErrorText`.
 */
function cleanErrorText(raw: string): string | undefined {
	try {
		if (typeof raw !== "string") return undefined;
		let text = raw.slice(0, ERROR_TEXT_PRE_SLICE_CHARS);
		text = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g, "");
		const kept: string[] = [];
		let cutAtDiff = false;
		for (const line of text.split("\n")) {
			const diffIndex = line.indexOf("diff --git");
			if (diffIndex !== -1) {
				const prefix = line.slice(0, diffIndex).trimEnd();
				if (prefix !== "") kept.push(prefix);
				cutAtDiff = true;
				break;
			}
			const trimmed = line.trimStart();
			if (trimmed === "---" || trimmed.startsWith("--- ") || trimmed === "+++" || trimmed.startsWith("+++ ") || trimmed.startsWith("@@")) {
				cutAtDiff = true;
				break;
			}
			kept.push(line);
		}
		const before = kept.join("\n").trimEnd();
		text = cutAtDiff ? (before === "" ? "[diff omitted]" : `${before} [diff omitted]`) : before;
		text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]");
		text = text.replace(/(\bAuthorization\s*:\s*)[^\r\n]+/gi, "$1[redacted]");
		text = text.replace(/\b(Bearer|Basic)\s+\S+/g, "$1 [redacted]");
		text = text.replace(/\bsk-[A-Za-z0-9_-]+/g, "sk-[redacted]");
		text = text.replace(/github_pat_[A-Za-z0-9_-]+/g, "[redacted]");
		text = text.replace(/gh[pousr]_[A-Za-z0-9_]+/g, "[redacted]");
		text = text.replace(/xox[baprs]-[A-Za-z0-9-]+/g, "[redacted]");
		text = text.replace(/AKIA[0-9A-Z]{16}/g, "[redacted]");
		text = text.replace(/AIza[0-9A-Za-z_-]+/g, "[redacted]");
		text = text.replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]");
		text = text.replace(/(\b[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?key|secret[_-]?key|key|token|secret|password|passwd|auth|cookie|credential|credentials)[A-Za-z0-9_-]*\s*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]");
		text = text.replace(/(https?|ftp|wss?|ssh):\/\/[^\s/@]+@/gi, "$1://[redacted]@");
		text = text.replace(/\s+/g, " ").trim();
		if (text === "") return undefined;
		return text;
	} catch {
		return undefined;
	}
}

/** Caps cleaned error text at `ERROR_TEXT_MAX_CHARS`, ending in `…`. */
function capErrorText(clean: string): string {
	return clean.length > ERROR_TEXT_MAX_CHARS ? `${clean.slice(0, ERROR_TEXT_MAX_CHARS - 1)}…` : clean;
}

/**
 * Sanitizes raw error text for retention as a failure example: cleans it with
 * `cleanErrorText`, then applies the `capErrorText` display cap. Never throws;
 * empty input (or a non-string at runtime) yields `undefined`.
 */
export function sanitizeErrorText(raw: string): string | undefined {
	const clean = cleanErrorText(raw);
	return clean === undefined ? undefined : capErrorText(clean);
}

const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "shell", "sh", "exec", "run", "command", "terminal"]);

/**
 * Classifies a failure, in precedence order: aborted, timeout, permission,
 * not_found, edit_mismatch (edit tool only), validation, network_api,
 * command_exit (shell tool with exit-code text), model_error, other.
 */
export function classifyFailure(input: { toolName?: string; stopReason?: string; rawStopReason?: string; errorText?: string }): FailureCategory {
	const stop = `${input.stopReason ?? ""} ${input.rawStopReason ?? ""}`.toLowerCase();
	const text = (input.errorText ?? "").toLowerCase();
	const haystack = `${stop} ${text}`;
	const has = (...needles: string[]): boolean => needles.some((needle) => haystack.includes(needle));
	if (has("abort", "cancel")) return "aborted";
	if (has("timeout", "timed out", "deadline exceeded")) return "timeout";
	if (has("permission", "eacces", "eperm", "access denied", "not permitted", "forbidden", " 403", "(403)")) return "permission";
	if (has("not found", "enoent", "no such file", "no such", "does not exist", "doesn't exist") || /\b404\b/.test(text)) return "not_found";
	if (input.toolName === "edit" && has("mismatch", "stale", "anchor", "hash", "expected", "actual", "did not match", "does not match", "out of date")) return "edit_mismatch";
	if (has("validation", "invalid", "required", "missing", "schema", "malformed", "parse error", "unexpected", "bad request", "invalid argument")) return "validation";
	if (has("network", "econnrefused", "econnreset", "enotfound", "dns", "connection", "socket", "rate limit", "gateway", "upstream", "server error", "fetch failed", "http ") || /\b(?:429|500|502|503|504)\b/.test(text)) return "network_api";
	if (input.toolName !== undefined && SHELL_TOOLS.has(input.toolName) && /(?:command\s+exited|process\s+exited|exited\s+with|exit\s+code|exit\s*=\s*\d|exit\s+status|non-?zero)/.test(text)) return "command_exit";
	if (input.stopReason?.toLowerCase() === "error" || input.rawStopReason?.toLowerCase() === "error" || text.includes("model") || text.includes("provider error") || text.includes("context length")) return "model_error";
	return "other";
}
/** The cost block an assistant message records: kept only when every field here is present and of its declared type (see `costOf`). */
export interface UsageCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	totalFromProvider: boolean;
}

/** The usage block of an assistant message: only the fields the engine reads. */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cost: UsageCost;
}

/**
 * A toolCall reference: the `{id, name, arguments}` triple that links a toolResult
 * to the message that issued it.
 *
 * `arguments` is kept parsed but **opaque**: the parser knows no tool's parameter
 * schema, so a `questionnaire` call's `questions[]` stays reachable here without
 * the union encoding one tool's shape (design D6).
 */
export interface ToolCallRef {
	id: string;
	name: string;
	/** The call's arguments as parsed JSON, shape unvalidated. Absent when the block carries none. */
	arguments?: unknown;
}

/**
 * One parsed line of a session transcript.
 *
 * Every variant except `unknown` carries the record's `timestamp` as `ts`, and
 * every variant carries the tree link (`id`, `parentId`) when the record has one:
 * a session file is a tree, and the tree walk keys on both.
 */
export type TranscriptEntry =
	| { kind: "session"; ts: string; id?: string; parentId?: string; cwd?: string }
	| { kind: "model_change"; ts: string; id?: string; parentId?: string; provider: string; modelId: string }
	| {
			kind: "message";
			ts: string;
			id?: string;
			parentId?: string;
			role: string;
			text?: string;
			provider?: string;
			model?: string;
			usage?: Usage;
			durationMs?: number;
			stopReason?: string;
			rawStopReason?: string;
			errorMessage?: string;
			failureCategory?: FailureCategory;
			toolCalls?: readonly ToolCallRef[];
	  }
	| { kind: "tool_result"; ts: string; id?: string; parentId?: string; durationMs?: number; toolCallId?: string; toolName?: string; isError?: true; errorText?: string; failureCategory?: FailureCategory; runId?: string }
	| { kind: "compaction"; ts: string; id?: string; parentId?: string }
	| { kind: "custom"; ts: string; id?: string; parentId?: string; customType: string }
	| { kind: "unknown"; line: string; id?: string; parentId?: string };

/**
 * Parses a session transcript JSONL file into typed entries, one per line.
 *
 * @param path — the transcript file to read.
 * @throws when the file itself cannot be read; never on its contents.
 */
export function parseTranscript(path: string): TranscriptEntry[] {
	const entries: TranscriptEntry[] = [];
	const callNameById = new Map<string, string>();
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		let record: unknown;
		try {
			record = JSON.parse(trimmed);
		} catch {
			entries.push({ kind: "unknown", line: trimmed });
			continue;
		}
		entries.push(mapEntry(record, trimmed, callNameById));
	}
	return entries;
}

/** Maps one parsed record to its union variant; anything unrecognised is unknown. */
function mapEntry(record: unknown, line: string, callNameById: Map<string, string>): TranscriptEntry {
	if (typeof record !== "object" || record === null) return { kind: "unknown", line };
	const rec = record as Record<string, unknown>;
	const ts = str(rec["timestamp"]);
	const link = treeLinkOf(rec);
	if (ts === undefined) return { kind: "unknown", line, ...link };
	switch (rec["type"]) {
		case "session": {
			const cwd = str(rec["cwd"]);
			return { kind: "session", ts, ...link, ...(cwd !== undefined ? { cwd } : {}) };
		}
		case "model_change": {
			const provider = str(rec["provider"]);
			const modelId = str(rec["modelId"]);
			if (provider === undefined || modelId === undefined) return { kind: "unknown", line, ...link };
			return { kind: "model_change", ts, ...link, provider, modelId };
		}
		case "message":
			return mapMessage(rec, line, ts, link, callNameById);
		case "compaction":
			return { kind: "compaction", ts, ...link };
		case "custom":
		case "custom_message": {
			const customType = str(rec["customType"]);
			if (customType === undefined) return { kind: "unknown", line, ...link };
			return { kind: "custom", ts, ...link, customType };
		}
		default:
			return { kind: "unknown", line, ...link };
	}
}

/** An entry's position in the session tree: its own id and its parent's. */
type TreeLink = { id?: string; parentId?: string };

/**
 * The tree link a record carries: its own `id` and its `parentId`, each kept only
 * when it is a string. The root of a tree writes `parentId: null`, so a null stays
 * absent and reads as "no parent" to the walk.
 */
function treeLinkOf(rec: Record<string, unknown>): TreeLink {
	const id = str(rec["id"]);
	const parentId = str(rec["parentId"]);
	return { ...(id !== undefined ? { id } : {}), ...(parentId !== undefined ? { parentId } : {}) };
}

/**
 * Maps a `message` entry: `toolResult` becomes `tool_result`, the rest stay
 * `message`. `link` is the record's tree link, carried through from `mapEntry`.
 */
const isAssistantError = (entry: { stopReason?: string; rawStopReason?: string; errorMessage?: string }): boolean =>
	entry.stopReason?.toLowerCase() === "error" || entry.stopReason?.toLowerCase() === "aborted" || entry.rawStopReason?.toLowerCase() === "error" || entry.rawStopReason?.toLowerCase() === "aborted" || entry.errorMessage !== undefined;

function mapMessage(rec: Record<string, unknown>, line: string, ts: string, link: TreeLink, callNameById: Map<string, string>): TranscriptEntry {
	const raw = rec["message"];
	if (typeof raw !== "object" || raw === null) return { kind: "unknown", line, ...link };
	const message = raw as Record<string, unknown>;
	const role = str(message["role"]);
	if (role === undefined) return { kind: "unknown", line, ...link };
	const text = role === "user" || role === "assistant" ? textOf(message["content"]) : undefined;
	if (role === "toolResult") {
		const durationMs = num(message["durationMs"]);
		const toolCallId = str(message["toolCallId"]);
		const toolName = str(message["toolName"]);
		const runId = runIdOf(message["details"]);
		const isError = bool(message["isError"]) === true;
		const rawErrorText = textOf(message["content"]) ?? detailsError(message["details"]);
		const clean = isError && rawErrorText !== undefined ? cleanErrorText(rawErrorText) : undefined;
		const errorText = clean !== undefined ? capErrorText(clean) : undefined;
		const effectiveToolName = toolName ?? (toolCallId !== undefined ? callNameById.get(toolCallId) : undefined);
		const failureCategory = clean !== undefined ? classifyFailure({ toolName: effectiveToolName, errorText: clean }) : undefined;
		return {
			kind: "tool_result",
			ts,
			...link,
			...(durationMs !== undefined ? { durationMs } : {}),
			...(toolCallId !== undefined ? { toolCallId } : {}),
			...(toolName !== undefined ? { toolName } : {}),
			...(isError ? { isError: true as const } : {}),
			...(errorText !== undefined ? { errorText } : {}),
			...(failureCategory !== undefined ? { failureCategory } : {}),
			...(runId !== undefined ? { runId } : {}),
		};
	}
	const provider = str(message["provider"]);
	const model = str(message["model"]);
	const durationMs = num(message["durationMs"]);
	const stopReason = str(message["stopReason"]);
	const rawStopReason = role === "assistant" ? str(message["rawStopReason"]) : undefined;
	const rawErrorMessage = role === "assistant" ? str(message["errorMessage"]) ?? str(message["error"]) : undefined;
	const cleanErrorMessage = rawErrorMessage !== undefined ? cleanErrorText(rawErrorMessage) : undefined;
	const errorMessage = cleanErrorMessage !== undefined ? capErrorText(cleanErrorMessage) : undefined;
	const failureCategory = cleanErrorMessage !== undefined && isAssistantError({ stopReason, rawStopReason, errorMessage }) ? classifyFailure({ stopReason, rawStopReason, errorText: cleanErrorMessage }) : undefined;
	const usage = usageOf(message);
	const toolCalls = toolCallsOf(message["content"]);
	if (role === "assistant") {
		for (const call of toolCalls ?? []) callNameById.set(call.id, call.name);
	}
	return {
		kind: "message",
		ts,
		...link,
		role,
		...(text !== undefined ? { text } : {}),
		...(provider !== undefined ? { provider } : {}),
		...(model !== undefined ? { model } : {}),
		...(usage !== undefined ? { usage } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(stopReason !== undefined ? { stopReason } : {}),
		...(rawStopReason !== undefined ? { rawStopReason } : {}),
		...(errorMessage !== undefined ? { errorMessage } : {}),
		...(failureCategory !== undefined ? { failureCategory } : {}),
		...(toolCalls !== undefined ? { toolCalls } : {}),
	};
}

/** The cost block, kept only when every field the engine reads is present and of its declared type. */
function costOf(raw: unknown): UsageCost | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const cost = raw as Record<string, unknown>;
	const input = num(cost["input"]);
	const output = num(cost["output"]);
	const cacheRead = num(cost["cacheRead"]);
	const cacheWrite = num(cost["cacheWrite"]);
	const total = num(cost["total"]);
	const totalFromProvider = bool(cost["totalFromProvider"]);
	if (
		input === undefined ||
		output === undefined ||
		cacheRead === undefined ||
		cacheWrite === undefined ||
		total === undefined ||
		totalFromProvider === undefined
	) return undefined;
	return { input, output, cacheRead, cacheWrite, total, totalFromProvider };
}

/** The usage block, kept only when every field the engine reads is present. */
function usageOf(message: Record<string, unknown>): Usage | undefined {
	const raw = message["usage"];
	if (typeof raw !== "object" || raw === null) return undefined;
	const usage = raw as Record<string, unknown>;
	const input = num(usage["input"]);
	const output = num(usage["output"]);
	const cacheRead = num(usage["cacheRead"]);
	const cost = costOf(usage["cost"]);
	if (input === undefined || output === undefined || cacheRead === undefined || cost === undefined) return undefined;
	return { input, output, cacheRead, cost };
}

/** The text of a message's content: every `text` block, joined by
 * newlines. The wake grammar (`WAKE_PREFIXES`) reads it for user messages;
 * assistant messages keep it as `text` too. */
function textOf(raw: unknown): string | undefined {
	if (typeof raw === "string") return raw;
	if (!Array.isArray(raw)) return undefined;
	const texts: string[] = [];
	for (const block of raw) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as Record<string, unknown>;
		if (b["type"] === "text") {
			const text = str(b["text"]);
			if (text !== undefined) texts.push(text);
		}
	}
	return texts.length > 0 ? texts.join("\n") : undefined;
}


/** A message's toolCall refs: `{id, name, arguments}` per `toolCall` content block, kept when at least one exists. */
function toolCallsOf(content: unknown): ToolCallRef[] | undefined {
	if (!Array.isArray(content)) return undefined;
	const calls: ToolCallRef[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as Record<string, unknown>;
		if (b["type"] !== "toolCall") continue;
		const id = str(b["id"]);
		const name = str(b["name"]);
		if (id === undefined || name === undefined) continue;
		const args = b["arguments"];
		calls.push(args === undefined ? { id, name } : { id, name, arguments: args });
	}
	return calls.length > 0 ? calls : undefined;
}

/** A toolResult's run id: its `details.task`, kept when a string — the `.exit` sidecar's lookup key. */
function runIdOf(raw: unknown): string | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	return str((raw as Record<string, unknown>)["task"]);
}

/** A toolResult's error text from its `details`, when the content carried none: `details.error` (a string, or an Error-shaped block's `message`), then `details.message`/`details.text`. Never throws on malformed details. */
function detailsError(raw: unknown): string | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const details = raw as Record<string, unknown>;
	const error = details["error"];
	if (typeof error === "string") return error;
	if (typeof error === "object" && error !== null) {
		const message = str((error as Record<string, unknown>)["message"]);
		if (message !== undefined) return message;
	}
	return str(details["message"]) ?? str(details["text"]);
}


const str = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

const bool = (value: unknown): boolean | undefined =>
	typeof value === "boolean" ? value : undefined;

/**
 * The injected-message grammar: a user message whose text starts with one of
 * these is a wake — a subagent update, an `[on_halt]` completion, a ralph-loop
 * drive — not a genuine user request. Kanban nudges arrive as `custom`
 * entries (`customType` `kanban-reminder`) and are wakes by their kind.
 *
 * Encoded from the corpus (54 sessions, 650 user messages; first-line
 * counts): 340 `[subagent update`, 18 `[on_halt]`, 48 `ultrawork — MAXIMUM
 * INTENSITY MODE`, 50 kanban-reminder customs. `[RALPH LOOP` is the
 * non-ultrawork continuation form (`renderContinuation` in
 * `ralph-loop/lib.ts`); 0 first-line hits in the corpus, encoded anyway.
 * The ultrawork drive is matched by the directive's first line because the
 * `[RALPH LOOP n/cap]` marker sits mid-text inside it (`ULTRAWORK_DIRECTIVE`
 * in `ralph-loop/lib.ts` is prepended to the loop text).
 */
export const WAKE_PREFIXES: readonly string[] = ["[subagent update", "[on_halt]", "[RALPH LOOP", "ultrawork — MAXIMUM INTENSITY MODE"];


/** The `customType` of the kanban nudge: an injected wake, never a task start. */
const KANBAN_WAKE_TYPE = "kanban-reminder";

/**
 * One task: a genuine user request, merged with the wakes it causes (subagent
 * updates, `[on_halt]` completions, ralph-loop drives, kanban reminders) up to
 * the next genuine request or session end.
 */
export interface Task {
	/** The task's scoped key — the sidecar's row key: `${sessionId}/${startTs}`
	 * when the session header carries an id (unique across sessions), the first
	 * entry's ISO ts otherwise. Stable across runs while the transcript prefix
	 * is unchanged. */
	id: string;
	/** The session's `cwd`: the project directory. `""` when the transcript
	 * carries no session header with `cwd`. */
	projectId: string;
	/** The session header's id, when the transcript carries one; absent when it does not. */
	sessionId?: string;
	/** `Date.parse` of the task's first entry's ts; NaN if it is unparseable. */
	startTs: number;
	/** `Date.parse` of the task's last timestamped entry's ts — a crash-tail
	 * `unknown` has none, so the task ends at its last timestamped entry. */
	endTs: number;
	/** Milliseconds from this task's end to the next task's start; 0 for the
	 * last task (no next task). */
	thinkTimeMs: number;
	/** Every entry from the task's first entry to its last, inclusive — the
	 * wakes it causes included. Entries before the first genuine request (the
	 * session header) belong to no task. */
	entries: TranscriptEntry[];
}

/**
 * Splits a transcript into tasks: one per genuine user request, each merged
 * with the wakes it causes, up to the next genuine request or session end.
 * Zero genuine user messages → `[]`.
 */
export function segmentTasks(entries: readonly TranscriptEntry[]): Task[] {
	const tasks: Task[] = [];
	let current: TranscriptEntry[] = [];
	let projectId = "";
	let sessionId: string | undefined;
	let sessionSeen = false;
	for (const entry of entries) {
		if (entry.kind === "session" && !sessionSeen) {
			sessionSeen = true;
			projectId = entry.cwd ?? "";
			sessionId = entry.id;
		}
		if (entry.kind === "message" && entry.role === "user" && !isWake(entry)) {
			if (current.length > 0) tasks.push(makeTask(current, projectId, sessionId));
			current = [entry];
		} else if (current.length > 0) {
			current.push(entry);
		}
	}
	if (current.length > 0) tasks.push(makeTask(current, projectId, sessionId));
	for (let i = 0; i + 1 < tasks.length; i++) {
		const gap = tasks[i + 1]!.startTs - tasks[i]!.endTs;
		tasks[i]!.thinkTimeMs = Number.isFinite(gap) ? Math.max(0, gap) : 0;
	}
	return tasks;
}

/** True when the entry is an injected wake, not a genuine user request: a
 * user message whose text starts with one of `prefixes`, or a
 * kanban-reminder `custom` entry. {@link isWake} is this grammar against the
 * engine's own {@link WAKE_PREFIXES}; the fixture replay passes the
 * candidate's grammar through {@link isWakeWith} — one implementation,
 * prefixes AND kinds, never re-derived. */
export function isWakeWith(entry: TranscriptEntry, prefixes: readonly string[]): boolean {
	if (entry.kind === "custom") return entry.customType === KANBAN_WAKE_TYPE;
	if (entry.kind === "message" && entry.role === "user") {
		const text = entry.text ?? "";
		return prefixes.some((prefix) => text.startsWith(prefix));
	}
	return false;
}

/** The engine's wake grammar: {@link isWakeWith} against {@link WAKE_PREFIXES}. Exported because the metrics count a task's wake entries through it — the whole grammar, not the prefix array alone. */
export function isWake(entry: TranscriptEntry): boolean {
	return isWakeWith(entry, WAKE_PREFIXES);
}

/** The task for one slice of entries: the first entry is the request; the
 * task ends at its last timestamped entry (a crash-tail `unknown` has no ts). */
function makeTask(slice: TranscriptEntry[], projectId: string, sessionId: string | undefined): Task {
	const first = slice[0]!;
	const firstTs = first.kind === "unknown" ? "" : first.ts;
	return {
		id: sessionId !== undefined ? `${sessionId}/${Date.parse(firstTs)}` : firstTs,
		projectId,
		startTs: Date.parse(firstTs),
		endTs: Date.parse(lastTsOf(slice)),
		thinkTimeMs: 0,
		entries: slice,
		...(sessionId !== undefined ? { sessionId } : {}),
	};
}

/** The ts of the last entry that carries one; `""` when none does. */
function lastTsOf(slice: TranscriptEntry[]): string {
	for (let i = slice.length - 1; i >= 0; i--) {
		const entry = slice[i]!;
		if (entry.kind !== "unknown") return entry.ts;
	}
	return "";
}

// ---------------------------------------------------------------------------
// segmentTime
// ---------------------------------------------------------------------------

/**
 * A task's wall time split into the classes it spends in, plus the wall time
 * the union does not cover: `gapMs`.
 */
export interface Segments {
	modelMs: number;
	toolMs: number;
	subagentMs: number;
	compactionMs: number;
	gapMs: number;
}

/**
 * The segment classes' precedence ranks: on overlap the lower rank wins. The
 * plan ranks subagent > model > tool; compaction is unranked there, so it takes
 * the last — a compaction is a model/API call, and its delta (the previous
 * entry's ts to the compaction entry's) sits between entries, so it overlaps
 * the others only when a child runs while the parent compacts.
 */
const RANK = { subagent: 0, model: 1, tool: 2, compaction: 3 } as const;

/** The rank space: one slot per class in {@link RANK}. */
const RANK_COUNT = Object.values(RANK).length;

/** One wall-clock span, `[start, end)`, tagged with the owning class's rank. */
interface Interval {
	start: number;
	end: number;
	rank: number;
}

/**
 * The task's wall time split into segments: every interval the entries carry
 * (each assistant message's and toolResult's `durationMs` span at its ts; each
 * `subagent` tool call to its child's `.exit` — capped at the task end when the
 * sidecar is missing or the child outlives the task; each compaction from the
 * previous timestamped entry's ts to its own), merged as a union with
 * {@link RANK} precedence on overlap. `gapMs` is the wall time the union does
 * not cover; the five values tile it exactly.
 *
 * @param task — the task whose entries are walked.
 * @param agentDirPath — the agent dir whose `subagent-runs/<runId>` holds the
 *   child's `.exit` sidecar (the one rule `rundir.ts` owns). Defaults to this
 *   process's own.
 */
export function segmentTime(task: Task, agentDirPath: string = agentDir()): Segments {
	const lo = task.startTs;
	const hi = task.endTs;
	const wallMs = Number.isFinite(lo) && Number.isFinite(hi) ? Math.max(0, hi - lo) : 0;
	const intervals: Interval[] = [];
	const push = (start: number, end: number, rank: number): void => {
		const clippedStart = Math.max(start, lo);
		const clippedEnd = Math.min(end, hi);
		if (clippedEnd > clippedStart) intervals.push({ start: clippedStart, end: clippedEnd, rank });
	};
	let lastTs: number | undefined;
	for (const entry of task.entries) {
		if (entry.kind === "unknown") continue;
		const ts = Date.parse(entry.ts);
		if (entry.kind === "message") {
			if (entry.role === "assistant" && typeof entry.durationMs === "number") {
				push(ts - entry.durationMs, ts, RANK.model);
			}
		} else if (entry.kind === "tool_result") {
			if (typeof entry.durationMs === "number") push(ts - entry.durationMs, ts, RANK.tool);
		} else if (entry.kind === "compaction") {
			if (lastTs !== undefined && ts > lastTs) push(lastTs, ts, RANK.compaction);
		}
		lastTs = ts;
	}
	for (const { start, end } of subagentSpansOf(task, agentDirPath)) push(start, end, RANK.subagent);
	const { byRank, total } = unionByRank(intervals);
	return {
		modelMs: byRank[RANK.model]!,
		toolMs: byRank[RANK.tool]!,
		subagentMs: byRank[RANK.subagent]!,
		compactionMs: byRank[RANK.compaction]!,
		gapMs: Math.max(0, wallMs - total),
	};
}

/** One subagent span: the child's run id and the wall span its call→`.exit` covers, unclipped and unranked. */
interface SubagentSpan {
	runId: string;
	start: number;
	end: number;
}

/**
 * The task's subagent spans, unclipped and in entry order: each `subagent`
 * tool call's message ts to its child's `.exit` (the task end when the
 * sidecar is missing or the child outlives the task). The one rule that
 * associates a call to its child — a toolResult's `runId` + `toolCallId`
 * against the message that issued it, exact, not order-based. {@link
 * segmentTime} clips and ranks them; `computeMetrics` gives them to the
 * child's model.
 */
function subagentSpansOf(task: Task, agentDirPath: string): SubagentSpan[] {
	const callTsOf = new Map<string, number>();
	const spans: SubagentSpan[] = [];
	for (const entry of task.entries) {
		if (entry.kind === "message") {
			if (entry.role === "assistant") {
				const ts = Date.parse(entry.ts);
				for (const call of entry.toolCalls ?? []) {
					if (call.name === "subagent") callTsOf.set(call.id, ts);
				}
			}
		} else if (entry.kind === "tool_result" && entry.runId !== undefined && entry.toolCallId !== undefined) {
			const start = callTsOf.get(entry.toolCallId);
			if (start !== undefined) spans.push({ runId: entry.runId, start, end: readExitSidecarAt(runDir(agentDirPath, entry.runId), entry.runId) ?? task.endTs });
		}
	}
	return spans;
}

/**
 * The union's length, split by rank: a sweep over the intervals' breakpoints,
 * each elementary slice credited to the lowest rank covering it — the
 * precedence rule as one pass.
 */
function unionByRank(intervals: readonly Interval[]): { byRank: number[]; total: number } {
	const points = new Set<number>();
	for (const { start, end } of intervals) {
		points.add(start);
		points.add(end);
	}
	const sorted = [...points].sort((a, b) => a - b);
	const byRank: number[] = new Array<number>(RANK_COUNT).fill(0);
	let total = 0;
	for (let i = 0; i + 1 < sorted.length; i++) {
		const lo = sorted[i]!;
		const hi = sorted[i + 1]!;
		let owner = -1;
		for (const { start, end, rank } of intervals) {
			if (start <= lo && hi <= end && (owner === -1 || rank < owner)) owner = rank;
		}
		if (owner === -1) continue;
		byRank[owner]! += hi - lo;
		total += hi - lo;
	}
	return { byRank, total };
}

// ---------------------------------------------------------------------------
// computeMetrics
// ---------------------------------------------------------------------------

/** One capped failure example: a tool or assistant failure, reduced to a sanitized excerpt. */
export interface FailureExample {
	sessionId: string;
	sessionKind: "root" | "subagent";
	agent: string;
	tool?: string;
	category: FailureCategory;
	ts: string;
	excerpt?: string;
}

/** One tool's failure counts within a session. */
export interface ToolFailureSummary {
	tool: string;
	calls: number;
	errors: number;
	byCategory: Partial<Record<FailureCategory, number>>;
}

/** One session's failure summary, as {@link summarizeEntriesFailures} produces it. */
export interface SessionFailureSummary {
	sessionId: string;
	sessionKind: "root" | "subagent";
	agent: string;
	projectId?: string;
	toolCalls: number;
	toolErrors: number;
	assistantErrors: number;
	byCategory: Partial<Record<FailureCategory, number>>;
	tools: ToolFailureSummary[];
	examples: FailureExample[];
}

/** One task's failure counts: its own root failures, its dispatched children's, and the combined categories. */
export interface TaskFailureMetrics {
	toolCalls: number;
	toolErrors: number;
	assistantErrors: number;
	childToolCalls: number;
	childToolErrors: number;
	childAssistantErrors: number;
	byCategory: Partial<Record<FailureCategory, number>>;
}

/** The failure totals: root and child calls/errors, root and child assistant errors. */
export interface FailureTotals {
	rootToolCalls: number;
	rootToolErrors: number;
	childToolCalls: number;
	childToolErrors: number;
	rootAssistantErrors: number;
	childAssistantErrors: number;
}

/** One tool's failure row across the whole sample. */
export interface ToolFailureRow {
	tool: string;
	calls: number;
	errors: number;
	errorRate: number;
	rootErrors: number;
	childErrors: number;
	byCategory: Partial<Record<FailureCategory, number>>;
	examples: FailureExample[];
}

/** One agent's failure row across the whole sample. */
export interface AgentFailureRow {
	agent: string;
	sessions: number;
	toolCalls: number;
	toolErrors: number;
	assistantErrors: number;
	byCategory: Partial<Record<FailureCategory, number>>;
}

/** One session's failure row (sessions with errors only), across the whole sample. */
export interface SessionFailureRow {
	sessionId: string;
	sessionKind: "root" | "subagent";
	agent: string;
	projectId?: string;
	toolCalls: number;
	toolErrors: number;
	assistantErrors: number;
	byCategory: Partial<Record<FailureCategory, number>>;
}

/** The sample's failure rollup: totals, per-tool/per-agent/per-session rows, and capped examples. */
export interface FailureMetrics {
	totals: FailureTotals;
	byCategory: Partial<Record<FailureCategory, number>>;
	byTool: ToolFailureRow[];
	byAgent: AgentFailureRow[];
	bySession: SessionFailureRow[];
	examples: FailureExample[];
}

/**
 * One delegated child run, as the metrics consume it: the identity, plus the
 * model and cost the driver derived from the child's own transcript (the same
 * parser reads it — one reader of the format). The driver projects a
 * `RunRecord` through this shape; the metrics never see the record itself.
 */
export interface SubagentRun {
	runId: string;
	/**
	 * The child's physical model — the key the model-attribution rows give its
	 * spans to, which the headline model-comparison chart compares against the
	 * parents' message models. The driver must derive it from the child's own
	 * transcript through {@link parseTranscript} (the child's assistant messages
	 * name their physical model), NOT from `RunRecord.model`: the record's
	 * `model` names the router the attempt ran on, not a physical model.
	 * Absent → the `unknown` row.
	 */
	model?: string;
	/** The child's cost totals, rolled into the parent task that dispatched it. */
	/** The child's cost totals, rolled into the parent task that dispatched it. */
	cost?: UsageCost;
	/** The agent (role) the child ran as, when the driver knows it. */
	agent?: string;
	/** The child's failure summary, derived from the child's own transcript by the driver. */
	failures?: SessionFailureSummary;
}

/** A cost block's numeric fields, summed: the rollup shape — `totalFromProvider` is a per-message flag, and a sum of flags is not a flag. */
export interface CostTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

/** One task's metrics: its wall-time segments, the children it dispatched, and the cost on both sides of the delegation. */
export interface TaskMetrics {
	taskId: string;
	projectId: string;
	startTs: number;
	endTs: number;
	/** `endTs − startTs`, clamped: 0 when either end is unparseable, never negative. */
	durationMs: number;
	thinkTimeMs: number;
	segments: Segments;
	/** The subagent run ids this task's entries dispatched, in entry order, deduped. */
	childRunIds: string[];
	/** The task's wake entries ({@link isWake}) — wake pressure: a task swallowed by injections. */
	wakeEntries: number;
	/** The task's compaction entries. */
	compactions: number;
	/** The task's own usage totals: its assistant messages' `usage` blocks, summed. */
	cost: CostTotals;
	/** The dispatched children's cost, rolled into the parent. */
	/** The dispatched children's cost, rolled into the parent. */
	childCost: CostTotals;
	failures: TaskFailureMetrics;
}

/** A model-comparison row: the wall ms attributed to a model and the cost it spent, in the tasks it answered in. */
export interface ModelRow {
	model: string;
	/** The serving host (`model_info.served_by`) when the caller's `modelHosts` names the model; `undefined` when the map does not name it, or is absent. */
	host?: string;
	/** The model's assistant-generation spans (its messages' `durationMs`) plus the child spans of runs it ran, each clipped to its task's window. An overlap between a parent and a child span double-counts within a row: the union's precedence is the task-segment view, not this one. */
	ms: number;
	cost: CostTotals;
	/** The tasks the model answered in (its messages, or a child it ran), in task order. */
	taskIds: string[];
}

/** A project's row: the tasks, time and cost its projects carry, children included. */
export interface ProjectRow {
	projectId: string;
	tasks: number;
	durationMs: number;
	cost: CostTotals;
}

/** The sample: per-task totals, the comparison rows, and the aggregates the opportunities read. */
export interface Metrics {
	samples: { tasks: number; runs: number };
	/** The sample's window: the earliest task start to the latest task end; `{0, 0}` with no tasks. Recorded for the sidecar's provenance — the opportunity ids no longer hash it: a rolling sample's endTs would rotate every id on every run. */
	window: { startTs: number; endTs: number };
	perTask: TaskMetrics[];
	modelRows: ModelRow[];
	projectRows: ProjectRow[];
	totals: CostTotals;
	/** `cacheRead / (cacheRead + input)` over the totals — the cache-hit signal; 0 with nothing to measure. */
	cacheReadShare: number;
	/** The transcript's entries in no task (the session header, wakes before the first request) — surfaced, not dropped, when the caller passes `entries`. */
	residualEntries: TranscriptEntry[];
	/** The reliability axis: the messages carrying a `stopReason`, and how many of those ended in `error`/`aborted` — the rate the `stop-reason-error-rate` rule reads. */
	/** The reliability axis: the messages carrying a `stopReason`, and how many of those ended in `error`/`aborted` — the rate the `stop-reason-error-rate` rule reads. */
	stopReasons: { messages: number; errorAborted: number };
	failures: FailureMetrics;
}

/** `computeMetrics`'s optional inputs. */
export interface MetricsOptions {
	/** The agent dir whose `subagent-runs/<runId>` hold the children's `.exit` sidecars — the same rule `segmentTime` follows. Defaults to this process's own. */
	agentDirPath?: string;
	/** The full parsed transcript, when the caller holds it: the entries in no task are surfaced as `residualEntries` instead of being dropped. */
	entries?: readonly TranscriptEntry[];
	/** The serving host per model (model id → the skill-written `model_info.served_by`): the comparison rows carry `host` for the models the map names. Absent → no row carries one. */
	modelHosts?: ReadonlyMap<string, string>;
}

/**
 * The per-task totals and the comparison rows: every task's wall-time segments
 * (through {@link segmentTime}), the children it dispatched (its entries'
 * `runId`s, matched into `runs`), the cost on both sides of each delegation
 * (the task's own usage blocks + the children's), the model-attribution rows,
 * the per-project rows, and the sample sizes. The residual entries (in no
 * task) are surfaced when `options.entries` is given, dropped otherwise — the
 * segmenter's output alone cannot see them.
 */

// ---------------------------------------------------------------------------
// Failure rollups
// ---------------------------------------------------------------------------

/** Category counts as a mutable map, re-emitted in {@link FAILURE_CATEGORY_ORDER} by {@link orderedByCategory}. */
type CategoryCounts = Map<FailureCategory, number>;

function bumpCounts(counts: CategoryCounts, category: FailureCategory, by = 1): void {
	counts.set(category, (counts.get(category) ?? 0) + by);
}

function mergeCountsInto(target: CategoryCounts, source: Partial<Record<FailureCategory, number>>): void {
	for (const [category, count] of Object.entries(source) as [FailureCategory, number][]) {
		if (count !== undefined && count > 0) bumpCounts(target, category, count);
	}
}

function countsOf(source: Partial<Record<FailureCategory, number>>): CategoryCounts {
	const counts: CategoryCounts = new Map();
	mergeCountsInto(counts, source);
	return counts;
}

/** The nonzero categories of `counts`, in the fixed {@link FAILURE_CATEGORY_ORDER}. */
function orderedByCategory(counts: CategoryCounts): Partial<Record<FailureCategory, number>> {
	const out: Partial<Record<FailureCategory, number>> = {};
	for (const category of FAILURE_CATEGORY_ORDER) {
		const count = counts.get(category);
		if (count !== undefined && count > 0) out[category] = count;
	}
	return out;
}
/**
 * Summarizes one session's entries as failures: tool calls by `tool_result`
 * (the tool name resolved from the entry, then the issuing assistant call by
 * id, then `"unknown"`), assistant errors from an `error`/`aborted`
 * stop/rawStop reason or an `errorMessage`. Examples carry only the
 * (already sanitized, re-sanitized here) excerpt, never raw text.
 */
export function summarizeEntriesFailures(
	entries: readonly TranscriptEntry[],
	meta: { sessionId: string; sessionKind: "root" | "subagent"; agent: string; projectId?: string },
): SessionFailureSummary {
	const callNameById = new Map<string, string>();
	const counts: CategoryCounts = new Map();
	const toolMap = new Map<string, { calls: number; errors: number; byCategory: CategoryCounts }>();
	let toolCalls = 0;
	let toolErrors = 0;
	let assistantErrors = 0;
	const examples: FailureExample[] = [];
	for (const entry of entries) {
		if (entry.kind === "message" && entry.role === "assistant") {
			for (const call of entry.toolCalls ?? []) callNameById.set(call.id, call.name);
			if (!isAssistantError(entry)) continue;
			assistantErrors++;
			const category = entry.failureCategory ?? classifyFailure({ stopReason: entry.stopReason, rawStopReason: entry.rawStopReason, errorText: entry.errorMessage });
			bumpCounts(counts, category);
			const excerpt = entry.errorMessage !== undefined ? sanitizeErrorText(entry.errorMessage) : undefined;
			examples.push({ sessionId: meta.sessionId, sessionKind: meta.sessionKind, agent: meta.agent, category, ts: entry.ts, ...(excerpt !== undefined ? { excerpt } : {}) });
		} else if (entry.kind === "tool_result") {
			toolCalls++;
			const tool = entry.toolName ?? (entry.toolCallId !== undefined ? callNameById.get(entry.toolCallId) : undefined) ?? "unknown";
			let row = toolMap.get(tool);
			if (row === undefined) {
				row = { calls: 0, errors: 0, byCategory: new Map() };
				toolMap.set(tool, row);
			}
			row.calls++;
			if (!entry.isError) continue;
			toolErrors++;
			row.errors++;
			const category = entry.failureCategory ?? classifyFailure({ toolName: tool, errorText: entry.errorText });
			bumpCounts(counts, category);
			bumpCounts(row.byCategory, category);
			const excerpt = entry.errorText !== undefined ? sanitizeErrorText(entry.errorText) : undefined;
			examples.push({ sessionId: meta.sessionId, sessionKind: meta.sessionKind, agent: meta.agent, tool, category, ts: entry.ts, ...(excerpt !== undefined ? { excerpt } : {}) });
		}
	}
	const tools: ToolFailureSummary[] = [...toolMap.entries()]
		.map(([tool, row]) => ({ tool, calls: row.calls, errors: row.errors, byCategory: orderedByCategory(row.byCategory) }))
		.sort((a, b) => b.errors - a.errors || b.calls - a.calls || a.tool.localeCompare(b.tool));
	return {
		sessionId: meta.sessionId,
		sessionKind: meta.sessionKind,
		agent: meta.agent,
		...(meta.projectId !== undefined ? { projectId: meta.projectId } : {}),
		toolCalls,
		toolErrors,
		assistantErrors,
		byCategory: orderedByCategory(counts),
		tools,
		examples,
	};
}

/** The root session summaries: `options.entries` grouped by session header id (fallback ts, else `"unknown"`), or task entries grouped by `task.sessionId ?? "unknown"`. */
function rootFailureSummaries(tasks: readonly Task[], entries: readonly TranscriptEntry[] | undefined): SessionFailureSummary[] {
	interface Group {
		sessionId: string;
		projectId?: string;
		entries: TranscriptEntry[];
	}
	if (entries !== undefined) {
		const groups = new Map<string, Group>();
		let currentId = "unknown";
		let currentProjectId: string | undefined;
		for (const entry of entries) {
			if (entry.kind === "session") {
				currentId = entry.id ?? entry.ts;
				currentProjectId = entry.cwd;
			}
			let group = groups.get(currentId);
			if (group === undefined) {
				group = { sessionId: currentId, ...(currentProjectId !== undefined ? { projectId: currentProjectId } : {}), entries: [] };
				groups.set(currentId, group);
			}
			group.entries.push(entry);
		}
		return [...groups.values()].map((group) => summarizeEntriesFailures(group.entries, { sessionId: group.sessionId, sessionKind: "root", agent: "orchestrator", ...(group.projectId !== undefined ? { projectId: group.projectId } : {}) }));
	}
	const groups = new Map<string, Group>();
	for (const task of tasks) {
		const sessionId = task.sessionId ?? "unknown";
		let group = groups.get(sessionId);
		if (group === undefined) {
			group = { sessionId, ...(task.projectId !== "" ? { projectId: task.projectId } : {}), entries: [] };
			groups.set(sessionId, group);
		}
		if (group.projectId === undefined && task.projectId !== "") group.projectId = task.projectId;
		group.entries.push(...task.entries);
	}
	return [...groups.values()].map((group) => summarizeEntriesFailures(group.entries, { sessionId: group.sessionId, sessionKind: "root", agent: "orchestrator", ...(group.projectId !== undefined ? { projectId: group.projectId } : {}) }));
}

/** The child failure summaries: each run in `runBy` once, runs without `failures` skipped. */
function childFailureSummaries(runBy: Map<string, SubagentRun>): SessionFailureSummary[] {
	const out: SessionFailureSummary[] = [];
	for (const run of [...runBy.values()]) if (run.failures !== undefined) out.push(run.failures);
	return out;
}

/** Merges root and child session summaries into the sample's {@link FailureMetrics}. */
function failureMetricsOf(rootSummaries: readonly SessionFailureSummary[], childSummaries: readonly SessionFailureSummary[]): FailureMetrics {
	const sum = (summaries: readonly SessionFailureSummary[], pick: (summary: SessionFailureSummary) => number): number => summaries.reduce((acc, summary) => acc + pick(summary), 0);
	const totals: FailureTotals = {
		rootToolCalls: sum(rootSummaries, (s) => s.toolCalls),
		rootToolErrors: sum(rootSummaries, (s) => s.toolErrors),
		childToolCalls: sum(childSummaries, (s) => s.toolCalls),
		childToolErrors: sum(childSummaries, (s) => s.toolErrors),
		rootAssistantErrors: sum(rootSummaries, (s) => s.assistantErrors),
		childAssistantErrors: sum(childSummaries, (s) => s.assistantErrors),
	};
	const allByCategory: CategoryCounts = new Map();
	for (const summary of [...rootSummaries, ...childSummaries]) mergeCountsInto(allByCategory, summary.byCategory);
	interface ToolAcc {
		tool: string;
		calls: number;
		errors: number;
		rootErrors: number;
		childErrors: number;
		byCategory: CategoryCounts;
		examples: FailureExample[];
	}
	const toolMap = new Map<string, ToolAcc>();
	const toolAcc = (tool: string): ToolAcc => {
		let acc = toolMap.get(tool);
		if (acc === undefined) {
			acc = { tool, calls: 0, errors: 0, rootErrors: 0, childErrors: 0, byCategory: new Map(), examples: [] };
			toolMap.set(tool, acc);
		}
		return acc;
	};
	const addSummary = (summary: SessionFailureSummary, isRoot: boolean): void => {
		for (const row of summary.tools) {
			const acc = toolAcc(row.tool);
			acc.calls += row.calls;
			acc.errors += row.errors;
			if (isRoot) acc.rootErrors += row.errors;
			else acc.childErrors += row.errors;
			mergeCountsInto(acc.byCategory, row.byCategory);
		}
		for (const example of summary.examples) if (example.tool !== undefined) toolAcc(example.tool).examples.push(example);
	};
	for (const summary of rootSummaries) addSummary(summary, true);
	for (const summary of childSummaries) addSummary(summary, false);
	const byTool: ToolFailureRow[] = [...toolMap.values()]
		.map((acc) => ({ tool: acc.tool, calls: acc.calls, errors: acc.errors, errorRate: acc.calls > 0 ? acc.errors / acc.calls : 0, rootErrors: acc.rootErrors, childErrors: acc.childErrors, byCategory: orderedByCategory(acc.byCategory), examples: acc.examples.slice(0, FAILURE_EXAMPLES_PER_TOOL) }))
		.sort((a, b) => b.errors - a.errors || b.calls - a.calls || a.tool.localeCompare(b.tool));
	const agentMap = new Map<string, { sessions: number; toolCalls: number; toolErrors: number; assistantErrors: number; byCategory: CategoryCounts }>();
	for (const summary of [...rootSummaries, ...childSummaries]) {
		let row = agentMap.get(summary.agent);
		if (row === undefined) {
			row = { sessions: 0, toolCalls: 0, toolErrors: 0, assistantErrors: 0, byCategory: new Map() };
			agentMap.set(summary.agent, row);
		}
		row.sessions++;
		row.toolCalls += summary.toolCalls;
		row.toolErrors += summary.toolErrors;
		row.assistantErrors += summary.assistantErrors;
		mergeCountsInto(row.byCategory, summary.byCategory);
	}
	const byAgent: AgentFailureRow[] = [...agentMap.entries()]
		.map(([agent, row]) => ({ agent, sessions: row.sessions, toolCalls: row.toolCalls, toolErrors: row.toolErrors, assistantErrors: row.assistantErrors, byCategory: orderedByCategory(row.byCategory) }))
		.sort((a, b) => b.toolErrors + b.assistantErrors - (a.toolErrors + a.assistantErrors) || b.toolErrors - a.toolErrors || a.agent.localeCompare(b.agent));
	const bySession: SessionFailureRow[] = [...rootSummaries, ...childSummaries]
		.filter((summary) => summary.toolErrors + summary.assistantErrors > 0)
		.map((summary) => ({ sessionId: summary.sessionId, sessionKind: summary.sessionKind, agent: summary.agent, ...(summary.projectId !== undefined ? { projectId: summary.projectId } : {}), toolCalls: summary.toolCalls, toolErrors: summary.toolErrors, assistantErrors: summary.assistantErrors, byCategory: orderedByCategory(countsOf(summary.byCategory)) }));
	const indexed = [...rootSummaries, ...childSummaries].flatMap((summary) => summary.examples).map((example, index) => ({ example, index, ts: Date.parse(example.ts) }));
	const examples = indexed
		.sort((a, b) => (Number.isFinite(a.ts) && Number.isFinite(b.ts) ? a.ts - b.ts || a.index - b.index : Number.isFinite(a.ts) ? -1 : Number.isFinite(b.ts) ? 1 : a.index - b.index))
		.slice(0, FAILURE_EXAMPLES_MAX)
		.map((entry) => entry.example);
	return { totals, byCategory: orderedByCategory(allByCategory), byTool, byAgent, bySession, examples };
}
export function computeMetrics(tasks: Task[], runs: SubagentRun[], options: MetricsOptions = {}): Metrics {
	const agentDirPath = options.agentDirPath ?? agentDir();
	const runBy = new Map<string, SubagentRun>();
	for (const run of runs) runBy.set(run.runId, run);

	const perTask: TaskMetrics[] = tasks.map((task) => taskMetricsOf(task, runBy, agentDirPath));

	// Model attribution: a parent's span to its message's model (provider as the
	// fallback key), a child's span to the run's model — the child's segments
	// belong to the child's model, not the parent's.
	const models = new Map<string, { ms: number; cost: CostTotals; taskIds: string[] }>();
	const rowOf = (model: string, taskId: string): { ms: number; cost: CostTotals; taskIds: string[] } => {
		let row = models.get(model);
		if (row === undefined) {
			row = { ms: 0, cost: emptyCost(), taskIds: [] };
			models.set(model, row);
		}
		if (!row.taskIds.includes(taskId)) row.taskIds.push(taskId);
		return row;
	};
	for (const task of tasks) {
		for (const entry of task.entries) {
			if (entry.kind !== "message" || entry.role !== "assistant") continue;
			const model = entry.model ?? entry.provider;
			if (model !== undefined) {
				const row = rowOf(model, task.id);
				if (typeof entry.durationMs === "number") row.ms += entry.durationMs;
				if (entry.usage !== undefined) row.cost = addCost(row.cost, costTotalsOf(entry.usage.cost));
			}
		}
		const lo = task.startTs;
		const hi = task.endTs;
		for (const { runId, start, end } of subagentSpansOf(task, agentDirPath)) {
			const run = runBy.get(runId);
			const row = rowOf(run?.model ?? "unknown", task.id);
			const clippedStart = Math.max(start, lo);
			const clippedEnd = Math.min(end, hi);
			if (clippedEnd > clippedStart) row.ms += clippedEnd - clippedStart;
			if (run?.cost !== undefined) row.cost = addCost(row.cost, costTotalsOf(run.cost));
		}
	}
	const modelRows: ModelRow[] = [...models.entries()]
		.map(([model, row]) => {
			const host = options.modelHosts?.get(model);
			return { model, ...(host !== undefined ? { host } : {}), ...row };
		})
		.sort((a, b) => b.ms - a.ms || a.model.localeCompare(b.model));

	const projects = new Map<string, ProjectRow>();
	for (const tm of perTask) {
		let row = projects.get(tm.projectId);
		if (row === undefined) {
			row = { projectId: tm.projectId, tasks: 0, durationMs: 0, cost: emptyCost() };
			projects.set(tm.projectId, row);
		}
		row.tasks++;
		row.durationMs += tm.durationMs;
		row.cost = addCost(addCost(row.cost, tm.cost), tm.childCost);
	}
	const projectRows: ProjectRow[] = [...projects.values()].sort(
		(a, b) => b.cost.total - a.cost.total || a.projectId.localeCompare(b.projectId),
	);

	let totals = emptyCost();
	for (const tm of perTask) totals = addCost(addCost(totals, tm.cost), tm.childCost);

	const window = { startTs: 0, endTs: 0 };
	const starts = tasks.map((task) => task.startTs).filter(Number.isFinite);
	const ends = tasks.map((task) => task.endTs).filter(Number.isFinite);
	if (starts.length > 0 && ends.length > 0) {
		window.startTs = Math.min(...starts);
		window.endTs = Math.max(...ends);
	}

	// The reliability axis: the messages carrying a stopReason, and how many
	// of those ended in error/aborted (the spec's error/aborted stopReason rate).
	let stopMessages = 0;
	let stopErrorAborted = 0;
	for (const task of tasks) {
		for (const entry of task.entries) {
			if (entry.kind !== "message" || entry.stopReason === undefined) continue;
			stopMessages++;
			if (entry.stopReason === "error" || entry.stopReason === "aborted") stopErrorAborted++;
		}
	}

	const inTask = new Set<TranscriptEntry>();
	for (const task of tasks) {
		for (const entry of task.entries) inTask.add(entry);
	}

	return {
		samples: { tasks: tasks.length, runs: runs.length },
		window,
		perTask,
		modelRows,
		projectRows,
		totals,
		cacheReadShare: totals.cacheRead + totals.input > 0 ? totals.cacheRead / (totals.cacheRead + totals.input) : 0,
		residualEntries: options.entries !== undefined ? options.entries.filter((entry) => !inTask.has(entry)) : [],
		stopReasons: { messages: stopMessages, errorAborted: stopErrorAborted },
		failures: failureMetricsOf(rootFailureSummaries(tasks, options.entries), childFailureSummaries(runBy)),
	};
}

/** One task's metrics row: the segments, the children it dispatched, the wake/compaction counts, the cost on both sides. */
function taskMetricsOf(task: Task, runBy: Map<string, SubagentRun>, agentDirPath: string): TaskMetrics {
	const childRunIds: string[] = [];
	const seen = new Set<string>();
	let wakeEntries = 0;
	let compactions = 0;
	let cost = emptyCost();
	for (const entry of task.entries) {
		if (isWake(entry)) wakeEntries++;
		if (entry.kind === "tool_result" && entry.runId !== undefined && !seen.has(entry.runId)) {
			seen.add(entry.runId);
			childRunIds.push(entry.runId);
		}
		if (entry.kind === "compaction") compactions++;
		if (entry.kind === "message" && entry.role === "assistant" && entry.usage !== undefined) cost = addCost(cost, costTotalsOf(entry.usage.cost));
	}
	const childCost = childRunIds.reduce((acc, id) => {
		const run = runBy.get(id);
		return run?.cost !== undefined ? addCost(acc, costTotalsOf(run.cost)) : acc;
	}, emptyCost());
	const rootSummary = summarizeEntriesFailures(task.entries, { sessionId: task.sessionId ?? "unknown", sessionKind: "root", agent: "orchestrator", ...(task.projectId !== "" ? { projectId: task.projectId } : {}) });
	const failuresByCategory = countsOf(rootSummary.byCategory);
	let childToolCalls = 0;
	let childToolErrors = 0;
	let childAssistantErrors = 0;
	for (const id of childRunIds) {
		const childFailures = runBy.get(id)?.failures;
		if (childFailures === undefined) continue;
		childToolCalls += childFailures.toolCalls;
		childToolErrors += childFailures.toolErrors;
		childAssistantErrors += childFailures.assistantErrors;
		mergeCountsInto(failuresByCategory, childFailures.byCategory);
	}
	const duration = task.endTs - task.startTs;
	return {
		taskId: task.id,
		projectId: task.projectId,
		startTs: task.startTs,
		endTs: task.endTs,
		durationMs: Number.isFinite(duration) ? Math.max(0, duration) : 0,
		thinkTimeMs: task.thinkTimeMs,
		segments: segmentTime(task, agentDirPath),
		childRunIds,
		wakeEntries,
		compactions,
		cost,
		childCost,
		failures: { toolCalls: rootSummary.toolCalls, toolErrors: rootSummary.toolErrors, assistantErrors: rootSummary.assistantErrors, childToolCalls, childToolErrors, childAssistantErrors, byCategory: orderedByCategory(failuresByCategory) },
	};
}

const emptyCost = (): CostTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

/** A cost block minus its flag: the rollup shape. */
const costTotalsOf = (cost: UsageCost): CostTotals => ({
	input: cost.input,
	output: cost.output,
	cacheRead: cost.cacheRead,
	cacheWrite: cost.cacheWrite,
	total: cost.total,
});

const addCost = (a: CostTotals, b: CostTotals): CostTotals => ({
	input: a.input + b.input,
	output: a.output + b.output,
	cacheRead: a.cacheRead + b.cacheRead,
	cacheWrite: a.cacheWrite + b.cacheWrite,
	total: a.total + b.total,
});

// ---------------------------------------------------------------------------
// opportunities
// ---------------------------------------------------------------------------

/** The rules' edges, named and in the open: change one, and the sidecar's diff and the gate see it. */
export const GAP_SHARE_MAX = 0.25;
export const TOOL_SHARE_MAX = 0.4;
export const CACHE_READ_MIN = 0.05;
export const COMPACTIONS_PER_TASK_MAX = 0.2;
export const MODEL_TIME_DELTA_MAX = 0.25;
export const STOP_REASON_ERROR_MAX = 0.05;
export const PROJECT_COST_OUTLIER_MAX = 2;

/**
 * One finding: a rule that fired, on what scope, with the measured value
 * against the threshold. The id is the sha1 of `rule|scope` — stable across
 * runs while the rule and its scope are unchanged, which is what the sidecar's
 * diff keys on; the sample window rides on the row as sidecar data, so an id
 * does not rotate with a rolling sample's advancing endTs.
 */
export interface Opportunity {
	id: string;
	rule: string;
	/** What the finding is about: `"global"`, a model id, or a project id. */
	scope: string;
	detail: string;
	value: number;
	threshold: number;
}

/**
/**
 * The named-threshold rules over the metrics: high gap share (idle/waiting),
 * high tool share (tool latency or retries), the error/aborted stopReason
 * rate (the reliability axis), low cache-read share (prompt-cache config),
 * per-project cost outliers, per-project compaction rate (context pressure),
 * and per-model task-time deltas (model choice). A rule fires on the sample,
 * not on a trend: the two-runs-before-deltas-mean-anything caveat is the
 * report's, not the rule's.
 */
export function opportunities(metrics: Metrics): Opportunity[] {
	const out: Opportunity[] = [];
	const push = (rule: string, scope: string, detail: string, value: number, threshold: number): void => {
		out.push({ id: createHash("sha1").update(`${rule}|${scope}`).digest("hex"), rule, scope, detail, value, threshold });
	};
	const sum = (pick: (tm: TaskMetrics) => number): number => metrics.perTask.reduce((acc, tm) => acc + pick(tm), 0);
	const wall = sum((tm) => tm.segments.modelMs + tm.segments.toolMs + tm.segments.subagentMs + tm.segments.compactionMs + tm.segments.gapMs);
	if (wall > 0) {
		const gap = sum((tm) => tm.segments.gapMs);
		if (gap / wall > GAP_SHARE_MAX) push("high-gap-share", "global", `idle/waiting: ${(100 * gap / wall).toFixed(0)}% of the wall time is unattributed`, gap / wall, GAP_SHARE_MAX);
		const tool = sum((tm) => tm.segments.toolMs);
		if (tool / wall > TOOL_SHARE_MAX) push("high-tool-share", "global", `tool latency or retries: ${(100 * tool / wall).toFixed(0)}% of the wall time is tools`, tool / wall, TOOL_SHARE_MAX);
	}
	if (metrics.totals.input + metrics.totals.cacheRead > 0 && metrics.cacheReadShare < CACHE_READ_MIN) {
		push("low-cache-read-share", "global", `prompt-cache config: ${(100 * metrics.cacheReadShare).toFixed(0)}% of the input tokens are cache reads`, metrics.cacheReadShare, CACHE_READ_MIN);
	}
	// The reliability axis: the error/aborted stopReason rate over the messages
	// that carry one.
	if (metrics.stopReasons.messages > 0) {
		const rate = metrics.stopReasons.errorAborted / metrics.stopReasons.messages;
		if (rate > STOP_REASON_ERROR_MAX) {
			push("stop-reason-error-rate", "global", `reliability: ${(100 * rate).toFixed(1)}% of the ${metrics.stopReasons.messages} messages carrying a stopReason ended in error/aborted`, rate, STOP_REASON_ERROR_MAX);
		}
	}
	// Per-project cost outliers: a project's cost against the sample's mean
	// project cost — a single-project sample never fires (its ratio is 1).
	const projectCosts = metrics.projectRows.map((row) => row.cost.total);
	const meanProjectCost = projectCosts.length > 0 ? projectCosts.reduce((a, b) => a + b, 0) / projectCosts.length : 0;
	if (meanProjectCost > 0) {
		for (const row of metrics.projectRows) {
			const ratio = row.cost.total / meanProjectCost;
			if (ratio > PROJECT_COST_OUTLIER_MAX) {
				push("project-cost-outlier", row.projectId, `${row.projectId}: $${row.cost.total.toFixed(2)} against the sample's $${meanProjectCost.toFixed(2)} mean project cost`, ratio, PROJECT_COST_OUTLIER_MAX);
			}
		}
	}

	// Per-project rate: an absolute count over a rolling sample can only ever
	// grow, so the rule reads compactions per task within each project — it can
	// turn off.
	const byProject = new Map<string, { tasks: number; compactions: number }>();
	for (const tm of metrics.perTask) {
		const row = byProject.get(tm.projectId) ?? { tasks: 0, compactions: 0 };
		row.tasks++;
		row.compactions += tm.compactions;
		byProject.set(tm.projectId, row);
	}
	for (const [projectId, row] of [...byProject].sort((a, b) => b[1].compactions / b[1].tasks - a[1].compactions / a[1].tasks || a[0].localeCompare(b[0]))) {
		const rate = row.compactions / row.tasks;
		if (rate > COMPACTIONS_PER_TASK_MAX) push("high-compaction-rate", projectId, `${projectId}: ${rate.toFixed(2)} compactions per task (${row.compactions} compactions over ${row.tasks} tasks)`, rate, COMPACTIONS_PER_TASK_MAX);
	}
	const durations = metrics.perTask.map((tm) => tm.durationMs);
	const overall = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
	if (overall > 0) {
		for (const row of metrics.modelRows) {
			const its = metrics.perTask.filter((tm) => row.taskIds.includes(tm.taskId));
			if (its.length === 0) continue;
			const mean = its.reduce((acc, tm) => acc + tm.durationMs, 0) / its.length;
			const delta = Math.abs(mean - overall) / overall;
			if (delta > MODEL_TIME_DELTA_MAX) push("model-time-delta", row.model, `${row.model}: mean task time ${(mean / 1000).toFixed(1)} s vs the sample's ${(overall / 1000).toFixed(1)} s`, delta, MODEL_TIME_DELTA_MAX);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// sidecar: read / write / diff
// ---------------------------------------------------------------------------

/**
 * A prior run's sidecar — the provenance store and the diff's input: the
 * sample window it measured, its per-task rows, and its opportunities. The
 * diff keys on opportunity ids (the sha1 of rule|scope, window-free); the
 * window rides on the row as data, never as a key.
 */
export interface PriorReport {
	/** The prior run's sample window: provenance only — the diff does not key on it. */
	window: { startTs: number; endTs: number };
	/** The prior run's per-task rows: the sidecar's provenance table. Nothing in the diff reads them. */
	tasks: TaskMetrics[];
	/** The prior run's opportunities, keyed by their stable ids. */
	opportunities: Opportunity[];
}

/**
 * Two runs' opportunities, keyed by stable id: `open` fired in both (the
 * current row — its measurement is the live one), `closed` fired in the prior
 * run and is gone (the prior row — there is no newer one), `fresh` is new.
 */
export interface OpportunityDiff {
	open: Opportunity[];
	closed: Opportunity[];
	fresh: Opportunity[];
}

/**
 * Reads the prior sidecar, or `null` when there is none to read: a missing
 * file, an unreadable one, an unparseable one all prove nothing — the same
 * rule {@link readExitSidecarAt} applies to the `.exit` sidecar. The envelope
 * and every opportunity row are validated field by field (the {@link costOf}
 * pattern); a malformed opportunity row is dropped, its siblings survive. The
 * `tasks` rows are provenance nothing reads field-by-field: they pass through
 * as a cast, the `asRunRecord` rule.
 *
 * @param path — the sidecar file the previous run wrote ({@link writeSidecar}).
 */
export function readPriorSidecar(path: string): PriorReport | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
	return parsePriorReport(parsed);
}

/** Validates the parsed sidecar: the envelope's shape, then every opportunity row's fields. */
function parsePriorReport(raw: unknown): PriorReport | null {
	if (typeof raw !== "object" || raw === null) return null;
	const rec = raw as Record<string, unknown>;
	const window = rec["window"];
	if (typeof window !== "object" || window === null) return null;
	const w = window as Record<string, unknown>;
	const startTs = num(w["startTs"]);
	const endTs = num(w["endTs"]);
	const rows = rec["tasks"];
	const opps = rec["opportunities"];
	if (startTs === undefined || endTs === undefined || !Array.isArray(rows) || !Array.isArray(opps)) return null;
	return {
		window: { startTs, endTs },
		tasks: rows as TaskMetrics[],
		opportunities: opps.flatMap((row) => {
			const opp = parseOpportunity(row);
			return opp === undefined ? [] : [opp];
		}),
	};
}

/** One opportunity row, kept only when every field the diff and the report read is present and of its declared type. */
function parseOpportunity(raw: unknown): Opportunity | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const rec = raw as Record<string, unknown>;
	const id = str(rec["id"]);
	const rule = str(rec["rule"]);
	const scope = str(rec["scope"]);
	const detail = str(rec["detail"]);
	const value = num(rec["value"]);
	const threshold = num(rec["threshold"]);
	if (id === undefined || rule === undefined || scope === undefined || detail === undefined || value === undefined || threshold === undefined) return undefined;
	return { id, rule, scope, detail, value, threshold };
}

/**
 * Writes the sidecar: the window, the per-task rows, the opportunities. The
 * next run reads it back ({@link readPriorSidecar}) and diffs its
 * opportunities against its own ({@link diffOpportunities}); the ids the diff
 * keys on hash rule|scope only, so the window rides on the row as data and an
 * advancing rolling sample does not rotate it.
 *
 * @param path — where to write; the driver's `<out>/analytics.json`.
 * @param metrics — the run's metrics: its window and per-task rows.
 * @param opportunities — the run's findings, keyed by their stable ids.
 */
export function writeSidecar(path: string, metrics: Metrics, opportunities: Opportunity[]): void {
	writeFileSync(path, JSON.stringify({ window: metrics.window, tasks: metrics.perTask, opportunities }));
}

/**
 * Diffs a prior run's opportunities against the current run's, keyed by
 * stable id: present in both → `open`, carrying the CURRENT row (its
 * measurement is the live one); prior-only → `closed`, carrying the prior row
 * (there is no newer one); current-only → `fresh`. A `null` prior — no
 * sidecar yet, the first run — makes every current opportunity `fresh`: the
 * review focus's no-crash case. Each list keeps its source list's order.
 *
 * @param prior — the previous run's sidecar, or `null` when there is none.
 * @param current — this run's opportunities.
 */
export function diffOpportunities(prior: PriorReport | null, current: readonly Opportunity[]): OpportunityDiff {
	const priorIds = new Set((prior?.opportunities ?? []).map((o) => o.id));
	const currentIds = new Set(current.map((o) => o.id));
	return {
		open: current.filter((o) => priorIds.has(o.id)),
		closed: (prior?.opportunities ?? []).filter((o) => !currentIds.has(o.id)),
		fresh: current.filter((o) => !priorIds.has(o.id)),
	};
}