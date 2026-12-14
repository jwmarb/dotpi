/**
 * analytics — the read-only engine over pi's transcripts: parser, segmenters,
 * metrics, opportunities.
 *
 * Lives in `lib/` because it imports only `node:*` (house rule), which is also
 * what makes it testable without a session. `parseTranscript` is the single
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
 * @module lib/analytics
 */
import { readFileSync } from "node:fs";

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

/** One parsed line of a session transcript. */
export type TranscriptEntry =
	| { kind: "session"; ts: string }
	| { kind: "model_change"; ts: string; provider: string; modelId: string }
	| {
			kind: "message";
			ts: string;
			role: string;
			provider?: string;
			model?: string;
			usage?: Usage;
			durationMs?: number;
			stopReason?: string;
	  }
	| { kind: "tool_result"; ts: string; durationMs?: number }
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
		case "session":
			return { kind: "session", ts };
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
	if (role === "toolResult") {
		const durationMs = num(message["durationMs"]);
		return {
			kind: "tool_result",
			ts,
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}
	const provider = str(message["provider"]);
	const model = str(message["model"]);
	const durationMs = num(message["durationMs"]);
	const stopReason = str(message["stopReason"]);
	const usage = usageOf(message);
	return {
		kind: "message",
		ts,
		role,
		...(provider !== undefined ? { provider } : {}),
		...(model !== undefined ? { model } : {}),
		...(usage !== undefined ? { usage } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(stopReason !== undefined ? { stopReason } : {}),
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
const str = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

const num = (value: unknown): number | undefined =>
	typeof value === "number" ? value : undefined;

const bool = (value: unknown): boolean | undefined =>
	typeof value === "boolean" ? value : undefined;