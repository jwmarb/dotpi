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
 * NOTE: `segmentTasks` (below) reads two fields beyond the plan's union:
 * the `session` entry's `cwd` (the project id) and a user message's text
 * (the wake grammar). Both are kept when present, as optional fields on
 * their variants.
 *
 * NOTE: `segmentTime` (below) reads three fields beyond the plan's union: a
 * message's `toolCalls` (the toolCall refs — `{id, name}` — that link a
 * toolResult to the message that issued it) and a toolResult's `toolCallId`
 * and `runId` (its `details.task`: the child's run id, the `.exit` sidecar's
 * lookup key). All three are kept when present, as optional fields on their
 * variants.
 *
 * @module lib/analytics
 */
import { readFileSync } from "node:fs";
import { readExitSidecarAt, runDir } from "../subagent-herdr/rundir.js";
import { agentDir } from "./layout.js";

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

/** A toolCall reference: the `{id, name}` pair that links a toolResult to the message that issued it. */
export interface ToolCallRef {
	id: string;
	name: string;
}

/** One parsed line of a session transcript. */
export type TranscriptEntry =
	| { kind: "session"; ts: string; cwd?: string }
	| { kind: "model_change"; ts: string; provider: string; modelId: string }
	| {
			kind: "message";
			ts: string;
			role: string;
			text?: string;
			provider?: string;
			model?: string;
			usage?: Usage;
			durationMs?: number;
			stopReason?: string;
			toolCalls?: readonly ToolCallRef[];
	  }
	| { kind: "tool_result"; ts: string; durationMs?: number; toolCallId?: string; runId?: string }
	| { kind: "compaction"; ts: string }
	| { kind: "custom"; ts: string; customType: string }
	| { kind: "unknown"; line: string };

/**
 * Parses a session transcript JSONL file into typed entries, one per line.
 *
 * @param path — the transcript file to read.
 * @throws when the file itself cannot be read; never on its contents.
 */
export function parseTranscript(path: string): TranscriptEntry[] {
	const entries: TranscriptEntry[] = [];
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
		entries.push(mapEntry(record, trimmed));
	}
	return entries;
}

/** Maps one parsed record to its union variant; anything unrecognised is unknown. */
function mapEntry(record: unknown, line: string): TranscriptEntry {
	if (typeof record !== "object" || record === null) return { kind: "unknown", line };
	const rec = record as Record<string, unknown>;
	const ts = str(rec["timestamp"]);
	if (ts === undefined) return { kind: "unknown", line };
	switch (rec["type"]) {
		case "session": {
			const cwd = str(rec["cwd"]);
			return { kind: "session", ts, ...(cwd !== undefined ? { cwd } : {}) };
		}
		case "model_change": {
			const provider = str(rec["provider"]);
			const modelId = str(rec["modelId"]);
			if (provider === undefined || modelId === undefined) return { kind: "unknown", line };
			return { kind: "model_change", ts, provider, modelId };
		}
		case "message":
			return mapMessage(rec, line, ts);
		case "compaction":
			return { kind: "compaction", ts };
		case "custom":
		case "custom_message": {
			const customType = str(rec["customType"]);
			if (customType === undefined) return { kind: "unknown", line };
			return { kind: "custom", ts, customType };
		}
		default:
			return { kind: "unknown", line };
	}
}

/** Maps a `message` entry: `toolResult` becomes `tool_result`, the rest stay `message`. */
function mapMessage(rec: Record<string, unknown>, line: string, ts: string): TranscriptEntry {
	const raw = rec["message"];
	if (typeof raw !== "object" || raw === null) return { kind: "unknown", line };
	const message = raw as Record<string, unknown>;
	const role = str(message["role"]);
	if (role === undefined) return { kind: "unknown", line };
	const text = role === "user" ? textOf(message["content"]) : undefined;
	if (role === "toolResult") {
		const durationMs = num(message["durationMs"]);
		const toolCallId = str(message["toolCallId"]);
		const runId = runIdOf(message["details"]);
		return {
			kind: "tool_result",
			ts,
			...(durationMs !== undefined ? { durationMs } : {}),
			...(toolCallId !== undefined ? { toolCallId } : {}),
			...(runId !== undefined ? { runId } : {}),
		};
	}
	const provider = str(message["provider"]);
	const model = str(message["model"]);
	const durationMs = num(message["durationMs"]);
	const stopReason = str(message["stopReason"]);
	const usage = usageOf(message);
	const toolCalls = toolCallsOf(message["content"]);
	return {
		kind: "message",
		ts,
		role,
		...(text !== undefined ? { text } : {}),
		...(provider !== undefined ? { provider } : {}),
		...(model !== undefined ? { model } : {}),
		...(usage !== undefined ? { usage } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(stopReason !== undefined ? { stopReason } : {}),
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

/** The text of a user message's content: every `text` block, joined by
 * newlines. The wake grammar (`WAKE_PREFIXES`) reads it; no other consumer
 * does (yet). */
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

/** A message's toolCall refs: `{id, name}` per `toolCall` content block, kept when at least one exists. */
function toolCallsOf(content: unknown): ToolCallRef[] | undefined {
	if (!Array.isArray(content)) return undefined;
	const calls: ToolCallRef[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as Record<string, unknown>;
		if (b["type"] !== "toolCall") continue;
		const id = str(b["id"]);
		const name = str(b["name"]);
		if (id !== undefined && name !== undefined) calls.push({ id, name });
	}
	return calls.length > 0 ? calls : undefined;
}

/** A toolResult's run id: its `details.task`, kept when a string — the `.exit` sidecar's lookup key. */
function runIdOf(raw: unknown): string | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	return str((raw as Record<string, unknown>)["task"]);
}

const str = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

const num = (value: unknown): number | undefined =>
	typeof value === "number" ? value : undefined;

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
	/** The ISO ts of the task's first entry — stable across runs while the
	 * transcript prefix is unchanged. */
	id: string;
	/** The session's `cwd`: the project directory. `""` when the transcript
	 * carries no session header with `cwd`. */
	projectId: string;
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
export function segmentTasks(entries: TranscriptEntry[]): Task[] {
	const tasks: Task[] = [];
	let current: TranscriptEntry[] = [];
	let projectId = "";
	let sessionSeen = false;
	for (const entry of entries) {
		if (entry.kind === "session" && !sessionSeen) {
			sessionSeen = true;
			projectId = entry.cwd ?? "";
		}
		if (entry.kind === "message" && entry.role === "user" && !isWake(entry)) {
			if (current.length > 0) tasks.push(makeTask(current, projectId));
			current = [entry];
		} else if (current.length > 0) {
			current.push(entry);
		}
	}
	if (current.length > 0) tasks.push(makeTask(current, projectId));
	for (let i = 0; i + 1 < tasks.length; i++) {
		tasks[i]!.thinkTimeMs = tasks[i + 1]!.startTs - tasks[i]!.endTs;
	}
	return tasks;
}

/** True when the entry is an injected wake, not a genuine user request: a
 * user message whose text starts with a `WAKE_PREFIXES` entry, or a
 * kanban-reminder `custom` entry. */
function isWake(entry: TranscriptEntry): boolean {
	if (entry.kind === "custom") return entry.customType === KANBAN_WAKE_TYPE;
	if (entry.kind === "message" && entry.role === "user") {
		const text = entry.text ?? "";
		return WAKE_PREFIXES.some((prefix) => text.startsWith(prefix));
	}
	return false;
}

/** The task for one slice of entries: the first entry is the request; the
 * task ends at its last timestamped entry (a crash-tail `unknown` has no ts). */
function makeTask(slice: TranscriptEntry[], projectId: string): Task {
	const first = slice[0]!;
	const firstTs = first.kind === "unknown" ? "" : first.ts;
	return {
		id: firstTs,
		projectId,
		startTs: Date.parse(firstTs),
		endTs: Date.parse(lastTsOf(slice)),
		thinkTimeMs: 0,
		entries: slice,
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
	const callTsOf = new Map<string, number>();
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
			for (const call of entry.toolCalls ?? []) {
				if (call.name === "subagent") callTsOf.set(call.id, ts);
			}
		} else if (entry.kind === "tool_result") {
			if (typeof entry.durationMs === "number") push(ts - entry.durationMs, ts, RANK.tool);
			if (entry.runId !== undefined && entry.toolCallId !== undefined) {
				const start = callTsOf.get(entry.toolCallId);
				if (start !== undefined) push(start, readExitSidecarAt(runDir(agentDirPath, entry.runId), entry.runId) ?? hi, RANK.subagent);
			}
		} else if (entry.kind === "compaction") {
			if (lastTs !== undefined && ts > lastTs) push(lastTs, ts, RANK.compaction);
		}
		lastTs = ts;
	}
	const { byRank, total } = unionByRank(intervals);
	return {
		modelMs: byRank[RANK.model]!,
		toolMs: byRank[RANK.tool]!,
		subagentMs: byRank[RANK.subagent]!,
		compactionMs: byRank[RANK.compaction]!,
		gapMs: Math.max(0, wallMs - total),
	};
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