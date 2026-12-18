/**
 * Tests for the transcript parser, the task segmenter, the interval-union time
 * segmenter, the metrics/opportunities layer, and the sidecar read/write/diff
 * (lib/analytics.ts) — the analytics engine's single reader of session JSONL,
 * its task splitter, its wall-time segmenter, the per-task totals +
 * named-threshold findings that build on them, and the provenance store the
 * improvement loop diffs against — plus the `/analytics` command
 * (agent/extensions/analytics.ts): its summary builder, its registration, and the handler body's seams.
 *
 * Run from the repo root: `bun test agent/extensions/lib/analytics.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	COMPACTIONS_PER_TASK_MAX,
	computeMetrics,
	diffOpportunities,
	GAP_SHARE_MAX,
	isWake,
	opportunities,
	parseTranscript,
	PROJECT_COST_OUTLIER_MAX,
	readPriorSidecar,
	segmentTasks,
	segmentTime,
	STOP_REASON_ERROR_MAX,
	TOOL_SHARE_MAX,
	type Metrics,
	type Opportunity,
	type PriorReport,
	type SubagentRun,
	type Task,
	type TranscriptEntry,
	type Usage,
	WAKE_PREFIXES,
	writeSidecar,
} from "./analytics.js";
import analyticsExtension, { analyticsSummary, runAnalytics, type AnalyticsContext } from "../analytics.js";
import { FIXTURE_SPECS } from "./analytics-fixtures.js";
import { exitPath, formatExitSidecar, runDir } from "../subagent-herdr/rundir.js";
import { resetHostMemo, type DriverOptions, type DriverResult } from "../../../scripts/analytics-report.js";

/** Writes a synthetic transcript to a unique tmp path and returns it. */
const fixture = (name: string, lines: string[]): string => {
	const path = join(
		tmpdir(),
		`analytics-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
	);
	writeFileSync(path, lines.join("\n"));
	return path;
};

// ---------------------------------------------------------------------------
// parseTranscript
// ---------------------------------------------------------------------------

describe("parseTranscript", () => {
	test("maps one transcript of every entry type to its typed variant", () => {
		const path = fixture("types", [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "01a22a74",
				timestamp: "2026-11-30T03:17:15.010Z",
				cwd: "/home/joseph/market",
			}),
			JSON.stringify({
				type: "model_change",
				id: "83071388",
				parentId: null,
				timestamp: "2026-11-30T03:17:15.682Z",
				provider: "fallback",
				modelId: "auto",
			}),
			JSON.stringify({
				type: "message",
				id: "a49036b9",
				parentId: "8454f119",
				timestamp: "2026-11-30T03:19:37.977Z",
				message: {
					role: "assistant",
					content: [],
					provider: "litellm",
					model: "qwen/qwen3.8-flash-next",
					usage: {
						input: 18465,
						output: 653,
						cacheRead: 0,
						cacheWrite: 0,
						reasoning: 483,
						totalTokens: 19118,
						cost: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							total: 0,
							totalFromProvider: false,
						},
					},
					stopReason: "toolUse",
					durationMs: 27716,
				},
			}),
			JSON.stringify({
				type: "message",
				id: "fb117c86",
				parentId: "a49036b9",
				timestamp: "2026-11-30T03:19:38.015Z",
				message: {
					role: "toolResult",
					toolCallId: "call_67cd67bb2d9b4f4fb05906e1",
					toolName: "bash",
					content: [],
					durationMs: 33,
				},
			}),
			JSON.stringify({
				type: "compaction",
				id: "d2ce1559",
				parentId: "248fd40b",
				timestamp: "2026-12-11T15:37:58.230Z",
				summary: "[Session Goal]\n- ultrawork",
			}),
			// Crash tail: the file was cut mid-line.
			'{"type":"message","id":"trunc",',
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(6);
		expect(entries[0]).toEqual({
			kind: "session",
			ts: "2026-11-30T03:17:15.010Z",
			id: "01a22a74",
			cwd: "/home/joseph/market",
		});
		// The root of a tree writes `parentId: null`, which reads as no parent.
		expect(entries[1]).toEqual({
			kind: "model_change",
			ts: "2026-11-30T03:17:15.682Z",
			id: "83071388",
			provider: "fallback",
			modelId: "auto",
		});
		expect(entries[2]).toEqual({
			kind: "message",
			ts: "2026-11-30T03:19:37.977Z",
			id: "a49036b9",
			parentId: "8454f119",
			role: "assistant",
			provider: "litellm",
			model: "qwen/qwen3.8-flash-next",
			usage: {
				input: 18465,
				output: 653,
				cacheRead: 0,
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
					totalFromProvider: false,
				},
			},
			durationMs: 27716,
			stopReason: "toolUse",
		});
		expect(entries[3]).toEqual({
			kind: "tool_result",
			ts: "2026-11-30T03:19:38.015Z",
			id: "fb117c86",
			parentId: "a49036b9",
			durationMs: 33,
			toolCallId: "call_67cd67bb2d9b4f4fb05906e1",
			toolName: "bash",
		});
		expect(entries[4]).toEqual({
			kind: "compaction",
			ts: "2026-12-11T15:37:58.230Z",
			id: "d2ce1559",
			parentId: "248fd40b",
		});
		expect(entries[5]).toEqual({
			kind: "unknown",
			line: '{"type":"message","id":"trunc",',
		});
	});

	test("a user message carries its role and its text", () => {
		const path = fixture("user", [
			JSON.stringify({
				type: "message",
				id: "8454f119",
				parentId: "064cd705",
				timestamp: "2026-11-30T03:19:10.255Z",
				message: {
					role: "user",
					content: [{ type: "text", text: "hello" }],
				},
			}),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(1);
		expect(entries[0]).toEqual({
			kind: "message",
			ts: "2026-11-30T03:19:10.255Z",
			id: "8454f119",
			parentId: "064cd705",
			role: "user",
			text: "hello",
	});
	});

	test("an assistant block array carries its text AND its thinking", () => {
		const path = fixture("assistant-blocks", [
			JSON.stringify({
				type: "message",
				id: "a1",
				parentId: "s1",
				timestamp: "2026-12-01T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "let me think" },
						{ type: "text", text: "the answer" },
						{ type: "thinking", thinking: "and again" },
						{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
					],
				},
			}),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(1);
		// toStrictEqual: a `text: undefined` or `thinking: undefined` key must not pass.
		expect(entries[0]).toStrictEqual({
			kind: "message",
			ts: "2026-12-01T00:00:01.000Z",
			id: "a1",
			parentId: "s1",
			role: "assistant",
			text: "the answer",
			thinking: "let me think\n\nand again",
			toolCalls: [{ id: "c1", name: "bash", arguments: {} }],
		});
	});

	test("a toolResult carries its toolName, content, isError, and diff", () => {
		const path = fixture("tool-result", [
			JSON.stringify({
				type: "message",
				id: "t1",
				parentId: "s1",
				timestamp: "2026-12-01T00:00:01.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "edit",
					content: [{ type: "text", text: "edited 2 files" }],
					details: { task: "sub-ab12", diff: "--- a\n+++ b\n" },
					isError: true,
					durationMs: 42,
				},
			}),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(1);
		expect(entries[0]).toStrictEqual({
			kind: "tool_result",
			ts: "2026-12-01T00:00:01.000Z",
			id: "t1",
			parentId: "s1",
			durationMs: 42,
			toolCallId: "call_1",
			runId: "sub-ab12",
			toolName: "edit",
			content: "edited 2 files",
			isError: true,
			diff: "--- a\n+++ b\n",
		});
	});

	test("an over-cap tool result is cut to MAX_RESULT_TEXT and flagged contentTruncated", () => {
		const path = fixture("tool-result-cap", [
			JSON.stringify({
				type: "message",
				id: "t2",
				parentId: "s1",
				timestamp: "2026-12-01T00:00:01.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call_2",
					toolName: "read",
					content: [{ type: "text", text: "x".repeat(16_001) }],
				},
			}),
		]);

		const entries = parseTranscript(path);

		expect(entries[0]).toStrictEqual({
			kind: "tool_result",
			ts: "2026-12-01T00:00:01.000Z",
			id: "t2",
			parentId: "s1",
			toolCallId: "call_2",
			toolName: "read",
			content: "x".repeat(16_000),
			contentTruncated: true,
		});
	});

	test("a toolResult with empty content and no error flag carries none of the new keys", () => {
		const path = fixture("tool-result-empty", [
			JSON.stringify({
				type: "message",
				id: "t3",
				parentId: "s1",
				timestamp: "2026-12-01T00:00:01.000Z",
				message: { role: "toolResult", toolCallId: "call_3", content: [] },
			}),
		]);

		const entries = parseTranscript(path);

		// toStrictEqual: a `content: undefined` or `isError: undefined` key must not pass either.
		expect(entries[0]).toStrictEqual({
			kind: "tool_result",
			ts: "2026-12-01T00:00:01.000Z",
			id: "t3",
			parentId: "s1",
			toolCallId: "call_3",
		});
	});

	test("custom and custom_message entries become Custom with their customType", () => {
		const path = fixture("custom", [
			JSON.stringify({
				type: "custom",
				customType: "pi.virtual-model-state",
				data: {},
				id: "c1",
				parentId: "b1",
				timestamp: "2026-12-01T00:00:00.000Z",
			}),
			JSON.stringify({
				type: "custom_message",
				customType: "kanban-reminder",
				content: "reminder",
				display: true,
				id: "c2",
				parentId: "b1",
				timestamp: "2026-12-01T00:01:00.000Z",
			}),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(2);
		expect(entries[0]).toEqual({
			kind: "custom",
			ts: "2026-12-01T00:00:00.000Z",
			id: "c1",
			parentId: "b1",
			customType: "pi.virtual-model-state",
		});
		expect(entries[1]).toEqual({
			kind: "custom",
			ts: "2026-12-01T00:01:00.000Z",
			id: "c2",
			parentId: "b1",
			customType: "kanban-reminder",
		});
	});

	test("an out-of-union entry type is recorded as unknown with its raw line", () => {
		const line =
			'{"type":"thinking_level_change","id":"bbbc6727","parentId":"83071388","timestamp":"2026-11-30T03:17:15.682Z","thinkingLevel":"xhigh"}';
		const path = fixture("thinking-level", [line]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(1);
	// An out-of-union type is still a node in the tree, so the link rides along.
		expect(entries[0]).toEqual({ kind: "unknown", line, id: "bbbc6727", parentId: "83071388" });
	});

	test("a malformed line mid-file is recorded as unknown and parsing continues", () => {
		const path = fixture("malformed", [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "s1",
				timestamp: "2026-11-30T03:17:15.010Z",
				cwd: "/tmp",
			}),
			"not json at all",
			JSON.stringify({
				type: "compaction",
				id: "c1",
				parentId: "s1",
				timestamp: "2026-12-01T00:00:00.000Z",
				summary: "x",
			}),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(3);
		expect(entries[1]).toEqual({ kind: "unknown", line: "not json at all" });
		expect(entries[2]).toEqual({
			kind: "compaction",
			ts: "2026-12-01T00:00:00.000Z",
			id: "c1",
			parentId: "s1",
		});
	});

	test("blank lines are skipped, not recorded", () => {
		const path = fixture("blank", [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "s1",
				timestamp: "2026-11-30T03:17:15.010Z",
				cwd: "/tmp",
			}),
			"",
			"",
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(1);
		expect(entries[0]!.kind).toBe("session");
	});

	test("an empty file yields no entries", () => {
		const path = fixture("empty", [""]);

		expect(parseTranscript(path)).toEqual([]);
	});
	test("a usage block without every engine-read cost field is dropped, leaving no usage key", () => {
		const ts = "2026-11-30T03:19:37.977Z";
		const path = fixture("no-usage", [
			JSON.stringify({
				type: "message",
				id: "u1",
				parentId: "s1",
				timestamp: ts,
				message: { role: "assistant", content: [], usage: { input: 1, output: 2, cacheRead: 0 } },
			}),
			JSON.stringify({
				type: "message",
				id: "u2",
				parentId: "s1",
				timestamp: ts,
				message: { role: "assistant", content: [], usage: { input: 1, output: 2, cacheRead: 0, cost: "free" } },
			}),
			JSON.stringify({
				type: "message",
				id: "u3",
				parentId: "s1",
				timestamp: ts,
				message: {
					role: "assistant",
					content: [],
					usage: { input: 1, output: 2, cacheRead: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				},
			}),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(3);
		const ids = ["u1", "u2", "u3"];
		for (const [i, entry] of entries.entries()) {
			// toStrictEqual: a `usage: undefined` key must not pass either.
			expect(entry).toStrictEqual({ kind: "message", ts, id: ids[i], parentId: "s1", role: "assistant" });
		}
	});

});

// ---------------------------------------------------------------------------
// The tree link (design D9): every entry carries its id and its parent's, so a
// consumer can walk the active branch without a second reader of the format.
// ---------------------------------------------------------------------------

describe("parseTranscript tree link", () => {
	test("a parentId chain is readable entry by entry, root to leaf", () => {
		const path = fixture("chain", [
			JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-01T00:00:00.000Z", cwd: "/tmp" }),
			JSON.stringify({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-01T00:00:01.000Z", provider: "p", modelId: "auto" }),
			JSON.stringify({ type: "message", id: "a1", parentId: "m1", timestamp: "2026-12-01T00:00:02.000Z", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
			JSON.stringify({ type: "message", id: "a2", parentId: "a1", timestamp: "2026-12-01T00:00:03.000Z", message: { role: "assistant", content: [] } }),
			JSON.stringify({ type: "compaction", id: "c1", parentId: "a2", timestamp: "2026-12-01T00:00:04.000Z", summary: "x" }),
		]);

		const entries = parseTranscript(path);

		expect(entries.map((e) => e.id)).toEqual(["s1", "m1", "a1", "a2", "c1"]);
		// The root writes `parentId: null`: absent on the entry, so the walk stops there.
		expect(entries.map((e) => e.parentId)).toEqual([undefined, undefined, "m1", "a1", "a2"]);
		// Every link points at an entry present in the same array — the walk's invariant.
		const ids = new Set(entries.map((e) => e.id));
		for (const entry of entries) {
			if (entry.parentId !== undefined) expect(ids.has(entry.parentId)).toBe(true);
		}
	});

	test("an out-of-union type still carries its link, so a branch through it is walkable", () => {
		// Measured: 217 of this agent dir's 20832 entries hang off a
		// `thinking_level_change` or `context_edit` parent. Without their ids the
		// walk recovers 42.5% of entries instead of 99.6%.
		const path = fixture("link-through-unknown", [
			JSON.stringify({ type: "message", id: "m1", parentId: "root", timestamp: "2026-12-01T00:00:01.000Z", message: { role: "user", content: [] } }),
			'{"type":"thinking_level_change","id":"t1","parentId":"m1","timestamp":"2026-12-01T00:00:02.000Z","thinkingLevel":"xhigh"}',
			JSON.stringify({ type: "message", id: "m2", parentId: "t1", timestamp: "2026-12-01T00:00:03.000Z", message: { role: "assistant", content: [] } }),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(3);
		expect(entries[1]!.kind).toBe("unknown");
		// The middle slot is unknown but still a node: the walk passes through it.
		expect(entries[1]).toMatchObject({ id: "t1", parentId: "m1" });
		expect(entries[2]).toMatchObject({ id: "m2", parentId: "t1" });
	});

	test("a questionnaire toolCall keeps its name and its parsed arguments", () => {
		// D6 renders the modal from this structured arguments blob, never from a
		// terminal scrape — so `questions[]` has to survive the parser.
		const path = fixture("questionnaire", [
			JSON.stringify({
				type: "message",
				id: "q1",
				parentId: "s1",
				timestamp: "2026-12-01T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_q1",
							name: "questionnaire",
							arguments: { questions: [{ id: "deploy", label: "Deploy", options: [{ label: "yes" }, { label: "no" }], allowOther: true }] },
						},
					],
				},
			}),
		]);

		const entries = parseTranscript(path);
		const calls = entries[0]!.kind === "message" ? entries[0]!.toolCalls : undefined;

		expect(calls).toHaveLength(1);
		expect(calls![0]).toMatchObject({ id: "call_q1", name: "questionnaire" });
		// Opaque to the parser, reachable to the consumer: the questions are here.
		const args = calls![0]!.arguments as { questions: { id: string; options: { label: string }[] }[] };
		expect(args.questions[0]!.id).toBe("deploy");
		expect(args.questions[0]!.options.map((o) => o.label)).toEqual(["yes", "no"]);
	});

	test("a toolCall block with no arguments carries no arguments key", () => {
		const path = fixture("no-args", [
			JSON.stringify({ type: "message", id: "n1", parentId: "s1", timestamp: "2026-12-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash" }] } }),
		]);

		const entries = parseTranscript(path);
		const calls = entries[0]!.kind === "message" ? entries[0]!.toolCalls : undefined;

		expect(calls).toHaveLength(1);
		// toStrictEqual: an `arguments: undefined` key must not pass either.
		expect(calls![0]).toStrictEqual({ id: "c1", name: "bash" });
	});

	test("a truncated last line is unknown with its raw line, and parsing continues past it", () => {
		const path = fixture("crash-tail", [
			JSON.stringify({ type: "message", id: "ok1", parentId: "s1", timestamp: "2026-12-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
			'{"type":"message","id":"trunc","parentId":"ok1",',
			JSON.stringify({ type: "message", id: "after", parentId: "ok1", timestamp: "2026-12-01T00:00:02.000Z", message: { role: "assistant", content: [] } }),
		]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(3);
		expect(entries[1]).toEqual({ kind: "unknown", line: '{"type":"message","id":"trunc","parentId":"ok1",' });
		// No id on a line that never parsed: the walk sees a dead end, not a node.
		expect(entries[1]!.id).toBeUndefined();
		expect(entries[2]!.id).toBe("after");
	});
});

// ---------------------------------------------------------------------------
// segmentTasks
// ---------------------------------------------------------------------------

/** JSONL record builders for the segmenter fixtures — the shapes
 * `parseTranscript` accepts. */
const sessionRecord = (ts: string, cwd: string): string =>
	JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: ts, cwd });

const userMsg = (ts: string, text: string): string =>
	JSON.stringify({ type: "message", id: `u-${ts}`, parentId: "s1", timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } });

const assistantMsg = (ts: string): string =>
	JSON.stringify({ type: "message", id: `a-${ts}`, parentId: "s1", timestamp: ts, message: { role: "assistant", content: [] } });

const bashMsg = (ts: string): string =>
	JSON.stringify({ type: "message", id: `b-${ts}`, parentId: "s1", timestamp: ts, message: { role: "bashExecution", content: [] } });

const kanbanReminder = (ts: string): string =>
	JSON.stringify({ type: "custom_message", customType: "kanban-reminder", content: "Not done yet: 1 kanban card still needs you.", id: `k-${ts}`, parentId: "s1", timestamp: ts, display: true });

describe("segmentTasks", () => {
	test("WAKE_PREFIXES is the injected-message grammar", () => {
		expect(WAKE_PREFIXES).toEqual(["[subagent update", "[on_halt]", "[RALPH LOOP", "ultrawork — MAXIMUM INTENSITY MODE"]);
	});

	test("wakes merge into the open task; a genuine request mid-delegation starts a new one", () => {
		const path = fixture("segment", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			userMsg("2026-12-01T00:00:01.000Z", "do X"),
			assistantMsg("2026-12-01T00:00:02.000Z"),
			userMsg("2026-12-01T00:00:03.000Z", "[subagent update — delivered automatically, not typed by the user]"),
			kanbanReminder("2026-12-01T00:00:04.000Z"),
			userMsg("2026-12-01T00:10:00.000Z", "do Y"),
			assistantMsg("2026-12-01T00:10:01.000Z"),
			userMsg("2026-12-01T00:10:02.000Z", "[on_halt] watch halt-1 — success"),
		]);

		const tasks = segmentTasks(parseTranscript(path));

		expect(tasks).toHaveLength(2);
		expect(tasks[0]!.id).toBe(`s1/${Date.parse("2026-12-01T00:00:01.000Z")}`);
		expect(tasks[0]!.projectId).toBe("/home/joseph/market");
		expect(tasks[0]!.startTs).toBe(Date.parse("2026-12-01T00:00:01.000Z"));
		expect(tasks[0]!.endTs).toBe(Date.parse("2026-12-01T00:00:04.000Z"));
		expect(tasks[0]!.thinkTimeMs).toBe(Date.parse("2026-12-01T00:10:00.000Z") - Date.parse("2026-12-01T00:00:04.000Z"));
		expect(tasks[0]!.entries).toHaveLength(4);
		expect(tasks[0]!.entries[3]!.kind).toBe("custom");
		expect(tasks[1]!.id).toBe(`s1/${Date.parse("2026-12-01T00:10:00.000Z")}`);
		expect(tasks[1]!.startTs).toBe(Date.parse("2026-12-01T00:10:00.000Z"));
		expect(tasks[1]!.endTs).toBe(Date.parse("2026-12-01T00:10:02.000Z"));
		expect(tasks[1]!.thinkTimeMs).toBe(0);
		expect(tasks[1]!.entries).toHaveLength(3);
	});

	test("a session with only injected wakes yields no tasks", () => {
		const path = fixture("wakes-only", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			userMsg("2026-12-01T00:00:01.000Z", "[subagent update — delivered automatically, not typed by the user]"),
			userMsg("2026-12-01T00:00:02.000Z", "[on_halt] watch halt-1 — success"),
			userMsg("2026-12-01T00:00:03.000Z", "[RALPH LOOP 0/25] You are running in a completion loop."),
			kanbanReminder("2026-12-01T00:00:04.000Z"),
			userMsg("2026-12-01T00:00:05.000Z", "ultrawork — MAXIMUM INTENSITY MODE\n\n- Explore aggressively and in parallel; prefer several independent probes over one cautious step.\n\n[RALPH LOOP 0/25] You are running in a completion loop."),
		]);

		expect(segmentTasks(parseTranscript(path))).toEqual([]);
	});

	test("a session with no user messages yields no tasks", () => {
		const path = fixture("no-user", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			assistantMsg("2026-12-01T00:00:01.000Z"),
		]);

		expect(segmentTasks(parseTranscript(path))).toEqual([]);
	});

	test("a bashExecution message is a message, not a task boundary", () => {
		const path = fixture("bash", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			userMsg("2026-12-01T00:00:01.000Z", "do X"),
			bashMsg("2026-12-01T00:00:02.000Z"),
			userMsg("2026-12-01T00:00:03.000Z", "do Y"),
		]);

		const tasks = segmentTasks(parseTranscript(path));

		expect(tasks).toHaveLength(2);
		expect(tasks[0]!.entries).toHaveLength(2);
		expect(tasks[0]!.entries[1]).toStrictEqual({
			kind: "message",
			ts: "2026-12-01T00:00:02.000Z",
			id: `b-${"2026-12-01T00:00:02.000Z"}`,
			parentId: "s1",
			role: "bashExecution",
		});
	});

	test("a transcript with no session header gets an empty projectId", () => {
		const path = fixture("no-session", [userMsg("2026-12-01T00:00:01.000Z", "do X")]);

		const tasks = segmentTasks(parseTranscript(path));

		expect(tasks).toHaveLength(1);
		expect(tasks[0]!.projectId).toBe("");
		// No session header → no session id: the id falls back to the first entry's ts.
		expect(tasks[0]!.id).toBe("2026-12-01T00:00:01.000Z");
	});

	test("overlapping tasks clamp thinkTimeMs to zero, not negative", () => {
		const path = fixture("clamp-negative", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			userMsg(T(0), "do X"),
			assistantMsg(T(10)),
			userMsg(T(5), "do Y"),
		]);

		const tasks = segmentTasks(parseTranscript(path));

		expect(tasks).toHaveLength(2);
		// The hazard itself: the second task starts before the first ends.
		expect(tasks[1]!.startTs).toBeLessThan(tasks[0]!.endTs);
		expect(tasks[0]!.thinkTimeMs).toBe(0);
		expect(tasks[1]!.thinkTimeMs).toBe(0);
	});

	test("an unparseable ts clamps thinkTimeMs — no NaN in the aggregate", () => {
		const path = fixture("clamp-nan", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			userMsg("not-a-ts", "do X"),
			'{"type":"message","id":"trunc",',
			userMsg(T(2), "do Y"),
		]);

		const tasks = segmentTasks(parseTranscript(path));

		expect(tasks).toHaveLength(2);
		expect(Number.isNaN(tasks[0]!.startTs)).toBe(true);
		expect(tasks[0]!.thinkTimeMs).toBe(0);
		expect(tasks[1]!.thinkTimeMs).toBe(0);
	});

});

// ---------------------------------------------------------------------------
// The fixture specs pin the engine: segmentTasks must produce the counts the
// fixtures record — the replay == the engine.
// ---------------------------------------------------------------------------

describe("fixture specs pin the engine", () => {
	for (const { scope, spec, expected } of FIXTURE_SPECS) {
		test(`${scope}: segmentTasks produces ${expected} task(s)`, () => {
			expect(segmentTasks(spec).length).toBe(expected);
		});
	}
});


// ---------------------------------------------------------------------------
// segmentTime
// ---------------------------------------------------------------------------

/** The ISO ts `sec` seconds after the fixture epoch the segmentTime fixtures use. */
const T = (sec: number): string => new Date(Date.parse("2026-12-01T00:00:00.000Z") + sec * 1000).toISOString();

const assistantMsgDur = (ts: string, durationMs: number): string =>
	JSON.stringify({ type: "message", id: `a-${ts}`, parentId: "s1", timestamp: ts, message: { role: "assistant", content: [], durationMs } });

const subagentCallMsg = (ts: string, callId: string): string =>
	JSON.stringify({ type: "message", id: `s-${ts}`, parentId: "s1", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "subagent", arguments: {} }] } });

const toolResultMsg = (ts: string, extra: { toolCallId?: string; runId?: string; durationMs?: number }): string =>
	JSON.stringify({
		type: "message",
		id: `t-${ts}`,
		parentId: "s1",
		timestamp: ts,
		message: {
			role: "toolResult",
			content: [],
			toolCallId: extra.toolCallId,
			durationMs: extra.durationMs,
			...(extra.runId !== undefined ? { details: { ok: true, task: extra.runId } } : {}),
		},
	});

const compactionMsg = (ts: string): string =>
	JSON.stringify({ type: "compaction", id: `c-${ts}`, parentId: "s1", timestamp: ts, summary: "x" });

/** An agent dir holding one run dir for `runId`: the child's session file, and its `.exit` sidecar when `exitAt` is given. */
const agentDirFixture = (runId: string, exitAt: number | undefined): string => {
	const parent = join(tmpdir(), `analytics-runs-${runId}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const dir = runDir(parent, runId);
	mkdirSync(dir, { recursive: true });
	const sessionFile = join(dir, `2026-12-01T00-00-00-000Z_${runId}.jsonl`);
	writeFileSync(sessionFile, "");
	if (exitAt !== undefined) writeFileSync(exitPath(sessionFile), formatExitSidecar(exitAt));
	return parent;
};

/** The fixture's single task: `segmentTasks`'s first and only result. */
const firstTask = (path: string): Task => segmentTasks(parseTranscript(path))[0]!;

describe("segmentTime", () => {
	test("the union honours precedence: an overlap counts once, to the higher class", () => {
		const path = fixture("segment-time", [
			sessionRecord("2026-11-30T23:59:59.000Z", "/home/joseph/market"),
			userMsg(T(0), "do X"),
			subagentCallMsg(T(1), "c1"),
			toolResultMsg(T(2), { toolCallId: "c1", runId: "sub-ab12" }),
			assistantMsgDur(T(3), 2000),
			toolResultMsg(T(5), { toolCallId: "c2", durationMs: 1000 }),
			assistantMsgDur(T(12), 2000),
			toolResultMsg(T(15), { toolCallId: "c3", durationMs: 1000 }),
			compactionMsg(T(17)),
			assistantMsg(T(20)),
		]);
		const agentDir = agentDirFixture("sub-ab12", Date.parse(T(10)));

		const segments = segmentTime(firstTask(path), agentDir);

		// The subagent's [T(1), T(10)] wins the overlaps: the model's [T(1), T(3)]
		// and the tool's [T(4), T(5)] sit inside it and add nothing. What remains:
		// model [T(10), T(12)], tool [T(14), T(15)], compaction [T(15), T(17)] (the
		// delta from the T(15) entry), gap [T(0), T(1)] + [T(12), T(14)] +
		// [T(17), T(20)].
		expect(segments).toStrictEqual({ modelMs: 2000, toolMs: 1000, subagentMs: 9000, compactionMs: 2000, gapMs: 6000 });
		// The classes and the gap tile the task's 20 s wall time exactly.
		expect(segments.subagentMs + segments.modelMs + segments.toolMs + segments.compactionMs + segments.gapMs).toBe(20000);
	});

	test("a subagent run with no `.exit` sidecar caps at the task end", () => {
		const path = fixture("segment-time-no-sidecar", [
			sessionRecord("2026-11-30T23:59:59.000Z", "/home/joseph/market"),
			userMsg(T(0), "do X"),
			subagentCallMsg(T(1), "c1"),
			toolResultMsg(T(2), { toolCallId: "c1", runId: "sub-ff99" }),
			assistantMsg(T(20)),
		]);
		const agentDir = agentDirFixture("sub-ff99", undefined);

		const segments = segmentTime(firstTask(path), agentDir);
		expect(segments).toStrictEqual({ modelMs: 0, toolMs: 0, subagentMs: 19000, compactionMs: 0, gapMs: 1000 });
	});

	test("a child outliving the task counts up to the task end", () => {
		const path = fixture("segment-time-late", [
			sessionRecord("2026-11-30T23:59:59.000Z", "/home/joseph/market"),
			userMsg(T(0), "do X"),
			subagentCallMsg(T(1), "c1"),
			toolResultMsg(T(2), { toolCallId: "c1", runId: "sub-ff99" }),
			assistantMsg(T(20)),
		]);
		const agentDir = agentDirFixture("sub-ff99", Date.parse(T(30)));

		const segments = segmentTime(firstTask(path), agentDir);
		expect(segments).toStrictEqual({ modelMs: 0, toolMs: 0, subagentMs: 19000, compactionMs: 0, gapMs: 1000 });
	});
	test("the default agent dir honours the child's `.exit` sidecar", () => {
		const path = fixture("segment-time-default-agent-dir", [
			sessionRecord("2026-11-30T23:59:59.000Z", "/home/joseph/market"),
			userMsg(T(0), "do X"),
			subagentCallMsg(T(1), "c1"),
			toolResultMsg(T(2), { toolCallId: "c1", runId: "sub-ff99" }),
			assistantMsg(T(20)),
		]);
		const agentDir = agentDirFixture("sub-ff99", Date.parse(T(10)));
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = agentDir;
			const segments = segmentTime(firstTask(path));
			// The sidecar's T(10) is honoured, not the T(20) cap a missing sidecar
			// gives: [T(1), T(10)] counts whole and the rest is gap.
			expect(segments).toStrictEqual({ modelMs: 0, toolMs: 0, subagentMs: 9000, compactionMs: 0, gapMs: 11000 });
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	});

});

// ---------------------------------------------------------------------------
// isWake
// ---------------------------------------------------------------------------

describe("isWake", () => {
	test("the injected-message grammar: wakes by prefix AND by kind, not by prefix alone", () => {
		expect(isWake({ kind: "message", ts: "", role: "user", text: "[subagent update — delivered automatically, not typed by the user]" })).toBe(true);
		expect(isWake({ kind: "custom", ts: "", customType: "kanban-reminder" })).toBe(true);
		expect(isWake({ kind: "message", ts: "", role: "user", text: "do X" })).toBe(false);
		expect(isWake({ kind: "message", ts: "", role: "assistant" })).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// computeMetrics
// ---------------------------------------------------------------------------

/** An assistant message with a usage block and a generation window — the metrics' cost and model-attribution input. */
const asstUsageMsg = (ts: string, model: string, durationMs: number, usage: Usage): string =>
	JSON.stringify({ type: "message", id: `a-${ts}`, parentId: "s1", timestamp: ts, message: { role: "assistant", content: [], provider: "p1", model, usage, durationMs } });

/**
 * The metrics fixture: two tasks in one session (`s1`, `/home/joseph/market`);
 * the first delegates one child (`sub-aa11`, model `m2`, `.exit` at T(6)) and
 * swallows one kanban wake, the second answers directly on `m1`.
 */
const metricsFixture = (): { tasks: Task[]; runs: SubagentRun[]; entries: TranscriptEntry[]; agentDir: string } => {
	const entries = parseTranscript(fixture("metrics", [
		sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
		userMsg(T(1), "do X"),
		asstUsageMsg(T(2), "m1", 1000, { input: 100, output: 50, cacheRead: 0, cost: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, totalFromProvider: false } }),
		subagentCallMsg(T(3), "c1"),
		toolResultMsg(T(4), { toolCallId: "c1", runId: "sub-aa11", durationMs: 500 }),
		kanbanReminder(T(4.5)),
		asstUsageMsg(T(8), "m1", 500, { input: 10, output: 5, cacheRead: 0, cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.5, totalFromProvider: false } }),
		userMsg(T(12), "do Y"),
		asstUsageMsg(T(13), "m1", 1000, { input: 20, output: 10, cacheRead: 0, cost: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3, totalFromProvider: false } }),
	]));
	return {
		tasks: segmentTasks(entries),
		runs: [{ runId: "sub-aa11", model: "m2", cost: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, total: 6, totalFromProvider: false } }],
		entries,
		agentDir: agentDirFixture("sub-aa11", Date.parse(T(6))),
	};
};

/** The fixture's metrics: its tasks and runs through `computeMetrics`, with the agent dir and the full transcript. */
const metricsOf = (fx: ReturnType<typeof metricsFixture>): Metrics =>
	computeMetrics(fx.tasks, fx.runs, { agentDirPath: fx.agentDir, entries: fx.entries });

describe("computeMetrics", () => {
	test("rolls the child's time and cost into the parent and attributes the child's spans to the child's model", () => {
		const metrics = metricsOf(metricsFixture());

		expect(metrics.samples).toEqual({ tasks: 2, runs: 1 });
		expect(metrics.window).toEqual({ startTs: Date.parse(T(1)), endTs: Date.parse(T(13)) });

		const task0Id = `s1/${Date.parse(T(1))}`;
		const task1Id = `s1/${Date.parse(T(12))}`;
		expect(metrics.perTask[0]).toStrictEqual({
			taskId: task0Id,
			projectId: "/home/joseph/market",
			startTs: Date.parse(T(1)),
			endTs: Date.parse(T(8)),
			durationMs: 7000,
			thinkTimeMs: 4000,
			segments: { modelMs: 1500, toolMs: 0, subagentMs: 3000, compactionMs: 0, gapMs: 2500 },
			childRunIds: ["sub-aa11"],
			wakeEntries: 1,
			compactions: 0,
			cost: { input: 11, output: 5.5, cacheRead: 0, cacheWrite: 0, total: 16.5 },
			childCost: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, total: 6 },
		});
		const task1 = metrics.perTask[1]!;
		expect(task1.taskId).toBe(task1Id);
		expect(task1.cost).toEqual({ input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3 });
		expect(task1.childCost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
		expect(task1.segments).toEqual({ modelMs: 1000, toolMs: 0, subagentMs: 0, compactionMs: 0, gapMs: 0 });

		// The child's span belongs to the child's model (m2), the parent's to its
		// own (m1); the rows sort by attributed ms, descending.
		expect(metrics.modelRows).toStrictEqual([
			{ model: "m2", ms: 3000, cost: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, total: 6 }, taskIds: [task0Id] },
			{ model: "m1", ms: 2500, cost: { input: 13, output: 6.5, cacheRead: 0, cacheWrite: 0, total: 19.5 }, taskIds: [task0Id, task1Id] },
		]);
		expect(metrics.projectRows).toStrictEqual([
			{ projectId: "/home/joseph/market", tasks: 2, durationMs: 8000, cost: { input: 17, output: 8.5, cacheRead: 0, cacheWrite: 0, total: 25.5 } },
		]);
		expect(metrics.totals).toEqual({ input: 17, output: 8.5, cacheRead: 0, cacheWrite: 0, total: 25.5 });
		expect(metrics.cacheReadShare).toBe(0);

		// The session header is in no task: surfaced, not dropped.
		expect(metrics.residualEntries).toHaveLength(1);
		expect(metrics.residualEntries[0]!.kind).toBe("session");
	});

	test("modelHosts sets the row's host; a model the map does not name stays host-less", () => {
		const fx = metricsFixture();
		const metrics = computeMetrics(fx.tasks, fx.runs, {
			agentDirPath: fx.agentDir,
			entries: fx.entries,
			modelHosts: new Map([["m1", "hornet.lan"]]),
		});
		const rows = new Map(metrics.modelRows.map((row) => [row.model, row]));
		expect(rows.get("m1")!.host).toBe("hornet.lan");
		expect(rows.get("m2")!.host).toBeUndefined();
		// No map: no row carries a host — the suite's other tests pin the shape.
		const plain = computeMetrics(fx.tasks, fx.runs, { agentDirPath: fx.agentDir, entries: fx.entries });
		for (const row of plain.modelRows) expect(row.host).toBeUndefined();
	});

	test("no tasks: empty metrics, no NaN, no opportunities", () => {
		const metrics = computeMetrics([], []);
		expect(metrics).toStrictEqual({
			samples: { tasks: 0, runs: 0 },
			window: { startTs: 0, endTs: 0 },
			perTask: [],
			modelRows: [],
			projectRows: [],
			totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cacheReadShare: 0,
			residualEntries: [],
			stopReasons: { messages: 0, errorAborted: 0 },
		});
		expect(opportunities(metrics)).toEqual([]);
		// With the transcript given, every entry is residual when nothing is in a task.
		const fx = metricsFixture();
		expect(computeMetrics([], [], { entries: fx.entries }).residualEntries).toHaveLength(fx.entries.length);
	});
});

describe("opportunities", () => {
	test("fires the named-threshold rules with stable ids, stable across identical input", () => {
		const metrics = metricsOf(metricsFixture());
		const opps = opportunities(metrics);
		// The fixture fires three: the gap share (2500/8000 > GAP_SHARE_MAX), the
		// zero cache-read share (< CACHE_READ_MIN), and m2's task-time delta
		// (7 s against the sample's 4 s mean > MODEL_TIME_DELTA_MAX).
		expect(opps.map((o) => [o.rule, o.scope])).toEqual([
			["high-gap-share", "global"],
			["low-cache-read-share", "global"],
			["model-time-delta", "m2"],
		]);
		// The id is the sha1 of rule + scope: pinned by literal, and stable — a
		// fresh parse of the same fixture yields the same ids, and an advancing
		// rolling window does not rotate them.
		const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");
		expect(opps.map((o) => o.id)).toEqual([
			sha1("high-gap-share|global"),
			sha1("low-cache-read-share|global"),
			sha1("model-time-delta|m2"),
		]);
		expect(opps[0]).toStrictEqual({
			id: "9aeea8fc22c72e3aae3b4b06edca3ba6f2cc001a",
			rule: "high-gap-share",
			scope: "global",
			detail: "idle/waiting: 31% of the wall time is unattributed",
			value: 0.3125,
			threshold: GAP_SHARE_MAX,
		});
		const fx2 = metricsFixture();
		expect(opportunities(metricsOf(fx2)).map((o) => o.id)).toEqual(opps.map((o) => o.id));
		const shifted: Metrics = { ...metrics, window: { startTs: 0, endTs: metrics.window.endTs + 86_400_000 } };
		expect(opportunities(shifted).map((o) => o.id)).toEqual(opps.map((o) => o.id));
	});

	test("the compaction rule is a per-project rate: it fires, and it can turn off", () => {
		const mkMetrics = (taskCount: number, compactions: number): Metrics => {
			const lines = [sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market")];
			for (let i = 1; i <= taskCount; i++) lines.push(userMsg(T(i * 10), `do ${i}`));
			for (let i = 0; i < compactions; i++) lines.push(compactionMsg(T(10 + i)));
			return computeMetrics(segmentTasks(parseTranscript(fixture(`compaction-rate-${taskCount}-${compactions}`, lines))), []);
		};
		const fired = opportunities(mkMetrics(1, 1)).filter((o) => o.rule === "high-compaction-rate");
		expect(fired).toHaveLength(1);
		expect(fired[0]!.scope).toBe("/home/joseph/market");
		expect(fired[0]!.value).toBe(1);
		expect(fired[0]!.threshold).toBe(COMPACTIONS_PER_TASK_MAX);
		expect(opportunities(mkMetrics(10, 1)).some((o) => o.rule === "high-compaction-rate")).toBe(false);
	});
	test("high-tool-share fires when tools dominate the wall time", () => {
		const path = fixture("tool-share", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			userMsg(T(1), "do X"),
			assistantMsgDur(T(2), 500),
			toolResultMsg(T(8), { toolCallId: "c1", durationMs: 6000 }),
			assistantMsgDur(T(9), 100),
		]);
		const metrics = computeMetrics(segmentTasks(parseTranscript(path)), []);
		const fired = opportunities(metrics).filter((o) => o.rule === "high-tool-share");
		expect(fired).toHaveLength(1);
		expect(fired[0]!.scope).toBe("global");
		expect(fired[0]!.value).toBe(0.75);
		expect(fired[0]!.threshold).toBe(TOOL_SHARE_MAX);
	});

	test("the stopReason rate rule reads the reliability axis", () => {
		const stopMsg = (ts: string, stopReason: string): string =>
			JSON.stringify({ type: "message", id: `a-${ts}`, parentId: "s1", timestamp: ts, message: { role: "assistant", content: [], stopReason } });
		const path = fixture("stop-reason", [
			sessionRecord("2026-12-01T00:00:00.000Z", "/home/joseph/market"),
			userMsg(T(1), "do X"),
			stopMsg(T(2), "error"),
			stopMsg(T(3), "stop"),
			stopMsg(T(4), "aborted"),
		]);
		const metrics = computeMetrics(segmentTasks(parseTranscript(path)), []);
		expect(metrics.stopReasons).toEqual({ messages: 3, errorAborted: 2 });
		const fired = opportunities(metrics).filter((o) => o.rule === "stop-reason-error-rate");
		expect(fired).toHaveLength(1);
		expect(fired[0]!.scope).toBe("global");
		expect(fired[0]!.value).toBe(2 / 3);
		expect(fired[0]!.threshold).toBe(STOP_REASON_ERROR_MAX);
	});

	test("the per-project cost outlier rule fires on a dominant project", () => {
		const costMsg = (ts: string, total: number): string =>
			JSON.stringify({ type: "message", id: `a-${ts}`, parentId: "s1", timestamp: ts, message: { role: "assistant", content: [], provider: "p1", model: "m1", usage: { input: 1, output: 1, cacheRead: 0, cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, totalFromProvider: false } } } });
		const taskIn = (cwd: string, total: number): Task[] => {
			const entries = parseTranscript(fixture(`cost-${cwd.replaceAll("/", "-")}`, [
				sessionRecord("2026-12-01T00:00:00.000Z", cwd),
				userMsg(T(1), "do X"),
				costMsg(T(2), total),
			]));
			return segmentTasks(entries);
		};
		const metrics = computeMetrics([...taskIn("/proj-a", 10), ...taskIn("/proj-b", 1), ...taskIn("/proj-c", 1)], []);
		const fired = opportunities(metrics).filter((o) => o.rule === "project-cost-outlier");
		expect(fired.map((o) => o.scope)).toEqual(["/proj-a"]);
		expect(fired[0]!.value).toBe(2.5);
		expect(fired[0]!.threshold).toBe(PROJECT_COST_OUTLIER_MAX);
	});

});

// ---------------------------------------------------------------------------
// sidecar read/write/diff
// ---------------------------------------------------------------------------

/** A unique tmp path for a sidecar file. */
const sidecarPath = (name: string): string =>
	join(tmpdir(), `analytics-sidecar-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);

describe("sidecar", () => {
	test("a missing sidecar reads as null, and the first run's diff is all-fresh", () => {
		const missing = sidecarPath("missing");
		expect(readPriorSidecar(missing)).toBeNull();
		const opps = opportunities(metricsOf(metricsFixture()));
		expect(diffOpportunities(readPriorSidecar(missing), opps)).toEqual({ open: [], closed: [], fresh: opps });
	});

	test("writeSidecar → readPriorSidecar round-trips; re-diffing the same run is all-open", () => {
		const path = sidecarPath("round-trip");
		const metrics = metricsOf(metricsFixture());
		const opps = opportunities(metrics);
		writeSidecar(path, metrics, opps);
		const prior = readPriorSidecar(path);
		expect(prior).not.toBeNull();
		expect(prior!.window).toEqual(metrics.window);
		expect(prior!.tasks).toEqual(metrics.perTask);
		expect(prior!.opportunities).toEqual(opps);
		expect(diffOpportunities(prior, opps)).toEqual({ open: opps, closed: [], fresh: [] });
	});

	test("the diff keys on the stable id: a vanished id closes, a new id is fresh, open carries the current row", () => {
		const mkOpp = (id: string, rule: string, scope: string, value: number): Opportunity => ({
			id,
			rule,
			scope,
			detail: `${rule} on ${scope}`,
			value,
			threshold: 0.2,
		});
		const prior: PriorReport = {
			window: { startTs: 0, endTs: 0 },
			tasks: [],
			opportunities: [mkOpp("a", "high-gap-share", "global", 0.3), mkOpp("b", "high-tool-share", "global", 0.5)],
		};
		const current = [mkOpp("a", "high-gap-share", "global", 0.4), mkOpp("c", "low-cache-read-share", "global", 0.01)];
		const diff = diffOpportunities(prior, current);
		expect(diff.open.map((o) => o.id)).toEqual(["a"]);
		expect(diff.open[0]!.value).toBe(0.4);
		expect(diff.closed.map((o) => o.id)).toEqual(["b"]);
		expect(diff.closed[0]!.value).toBe(0.5);
		expect(diff.fresh.map((o) => o.id)).toEqual(["c"]);
	});

	test("a corrupt sidecar proves nothing: null, and the diff falls to all-fresh", () => {
		const path = sidecarPath("corrupt");
		writeFileSync(path, "{not json");
		expect(readPriorSidecar(path)).toBeNull();
		const opps = opportunities(metricsOf(metricsFixture()));
		expect(diffOpportunities(readPriorSidecar(path), opps).fresh).toEqual(opps);
	});

	test("a malformed opportunity row is dropped; its siblings survive", () => {
		const path = sidecarPath("partial");
		writeFileSync(path, JSON.stringify({ window: { startTs: 1, endTs: 2 }, tasks: [], opportunities: [{ id: "a", rule: "high-gap-share", scope: "global", detail: "d", value: 0.3, threshold: 0.25 }, { id: "b", rule: "high-tool-share" }] }));
		const prior = readPriorSidecar(path);
		expect(prior?.opportunities.map((o) => o.id)).toEqual(["a"]);
	});
});

// ---------------------------------------------------------------------------
// /analytics command (agent/extensions/analytics.ts)
// ---------------------------------------------------------------------------

describe("/analytics", () => {
	type Command = { description?: string; handler: (args: string, ctx: never) => Promise<void> };

	/** The fake pi `sessions.test.ts` uses: `registerCommand` captures, and the registration is the whole contract the child-bail test reads. */
	const register = (): Map<string, Command> => {
		const commands = new Map<string, Command>();
		analyticsExtension({ registerCommand: (name: string, def: Command) => void commands.set(name, def) } as never);
		return commands;
	};

	/** The fake run's metrics: a sample with no tasks — `opportunities` fires nothing on it. */
	const fakeSummaryMetrics: Metrics = {
		samples: { tasks: 0, runs: 0 },
		window: { startTs: 0, endTs: 0 },
		perTask: [],
		modelRows: [],
		projectRows: [],
		totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cacheReadShare: 0,
		residualEntries: [],
	stopReasons: { messages: 0, errorAborted: 0 },
	};

	/** The handler body's seams: the captured notifies and driver options, the fake ctx, and the fake run — the driver, not the corpus, is what the test reads. */
	const handlerHarness = (): { notifies: Array<[string, string]>; runOptions: DriverOptions[]; ctx: AnalyticsContext; run: (options: DriverOptions) => DriverResult; restoreFetch: () => void } => {
		const notifies: Array<[string, string]> = [];
		const runOptions: DriverOptions[] = [];
		const run = (options: DriverOptions): DriverResult => {
			runOptions.push(options);
			options.log?.("note: from the driver");
			return { reportPath: "/tmp/analytics/report.html", sidecarPath: "/tmp/analytics/analytics.json", metrics: fakeSummaryMetrics, diff: { open: [], closed: [], fresh: [] } };
		};
		const ctx: AnalyticsContext = { ui: { notify: (message, type) => void notifies.push([message, type ?? "info"]) }, sessionManager: { getSessionFile: () => undefined } };
		// The handler fetches the host map through the proxy; the stub keeps the
		// suite off the real network — no 3 s bound, no pending socket, no
		// LITELLM_BASE_URL. Each test restores via restoreFetch.
		const savedFetch = globalThis.fetch;
		globalThis.fetch = async (): Promise<Response> => ({ ok: true, json: async () => ({ data: [] }) }) as Response;
		return { notifies, runOptions, ctx, run, restoreFetch: () => { globalThis.fetch = savedFetch; } };
	};

	test("the summary contains the top segment and the opportunity count", () => {
		const metrics = metricsOf(metricsFixture());
		const opps = opportunities(metrics);
		const summary = analyticsSummary(metrics, { open: opps, closed: [], fresh: [] }, "/tmp/analytics/report.html", true);
		// The fixture's top segment: the child's 3 s subagent span beats the
		// parent's 2.5 s model time; the fixture fires three opportunities.
		expect(summary).toContain("subagent");
		expect(summary).toContain("Opportunities (3: 3 open, 0 closed, 0 fresh)");
		expect(summary).toContain("/tmp/analytics/report.html");
	});

	test("the summary's opportunities section shows open/closed/fresh from the sidecar diff", () => {
		const metrics = metricsOf(metricsFixture());
		const open = { id: "o1", rule: "gap-share", scope: "global", detail: "open detail", value: 0.4, threshold: 0.25 };
		const closed = { id: "o2", rule: "tool-share", scope: "global", detail: "closed detail", value: 0.5, threshold: 0.4 };
		const fresh = { id: "o3", rule: "cache-read", scope: "global", detail: "fresh detail", value: 0.01, threshold: 0.05 };
		const summary = analyticsSummary(metrics, { open: [open], closed: [closed], fresh: [fresh] }, "/tmp/analytics/report.html", true);
		expect(summary).toContain("Opportunities (3: 1 open, 1 closed, 1 fresh)");
		expect(summary).toContain("open detail");
		expect(summary).toContain("fresh detail");
		// The closed row is gone — the summary lists the live ones only.
		expect(summary).not.toContain("closed detail");
		const quiet = analyticsSummary(metrics, { open: [], closed: [closed], fresh: [] }, "/tmp/analytics/report.html", true);
		expect(quiet).toContain("Opportunities (1: 0 open, 1 closed, 0 fresh)");
		expect(quiet).toContain("1 closed since the prior run");
	});

	test("a child context (PI_SUBAGENT_RUN_ID) registers nothing", () => {
		const saved = process.env.PI_SUBAGENT_RUN_ID;
		process.env.PI_SUBAGENT_RUN_ID = "sub-test";
		let commands: Map<string, Command>;
		try {
			commands = register();
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = saved;
		}
		expect(commands.size).toBe(0);
	});

	test("the parent registers /analytics", () => {
		const saved = process.env.PI_SUBAGENT_RUN_ID;
		delete process.env.PI_SUBAGENT_RUN_ID;
		let commands: Map<string, Command>;
		try {
			commands = register();
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = saved;
		}
		expect(commands.has("analytics")).toBe(true);
	});

	test("an unknown argument notifies the usage warning and never runs the driver", async () => {
		const h = handlerHarness();
		try {
			await runAnalytics("--bogus", h.ctx, h.run);
			expect(h.notifies).toEqual([["usage: /analytics [--report]", "warning"]]);
			expect(h.runOptions).toHaveLength(0);
		} finally {
			h.restoreFetch();
		}
	});

	test("a plain run notifies the driver's notes before the summary, and asks for no artifacts", async () => {
		const h = handlerHarness();
		try {
			await runAnalytics("", h.ctx, h.run);
			expect(h.runOptions).toHaveLength(1);
			expect(h.runOptions[0]!.writeArtifacts).toBe(false);
			expect(h.notifies).toHaveLength(1);
			const [message, type] = h.notifies[0]!;
			expect(type).toBe("info");
			const noteIdx = message.indexOf("note: from the driver");
			expect(noteIdx).toBeGreaterThanOrEqual(0);
			expect(message.indexOf("Analytics —")).toBeGreaterThan(noteIdx);
			expect(message).toContain("Report (run /analytics --report to write): /tmp/analytics/report.html");
			expect(message).toContain("Opportunities (0: 0 open, 0 closed, 0 fresh)");
		} finally {
			h.restoreFetch();
		}
	});

	test("--report runs the driver with the artifacts on", async () => {
		const h = handlerHarness();
		try {
			await runAnalytics("--report", h.ctx, h.run);
			expect(h.runOptions).toHaveLength(1);
			expect(h.runOptions[0]!.writeArtifacts).toBe(true);
		} finally {
			h.restoreFetch();
		}
	});
	test("the handler fetches the host map and passes it through the driver's options", async () => {
		const h = handlerHarness();
		// The memo (the driver's) may hold an earlier test's result — clear it so
		// this stub's fetch runs.
		resetHostMemo();
		/** The two proxy responses for the stubbed fetch: m/1 carries a serving host, m/2 does not. */
		const proxyBody = (url: string): unknown =>
			url.includes("/model_group/info")
				? { data: [{ model_group: "m/1", mode: "chat" }, { model_group: "m/2", mode: "chat" }] }
				: { data: [{ model_name: "m/1", litellm_params: {}, model_info: { served_by: "litellm.lan" } }, { model_name: "m/2", litellm_params: {}, model_info: {} }] };
		const saved = globalThis.fetch;
		globalThis.fetch = async (input: string | URL | Request): Promise<Response> =>
			({ ok: true, json: async () => proxyBody(String(input)) }) as Response;
		try {
			await runAnalytics("--report", h.ctx, h.run);
			expect(h.runOptions).toHaveLength(1);
			expect(h.runOptions[0]!.modelHosts).toBeInstanceOf(Map);
			expect([...h.runOptions[0]!.modelHosts!.entries()]).toStrictEqual([["m/1", "litellm.lan"]]);
		} finally {
			globalThis.fetch = saved;
			h.restoreFetch();
			resetHostMemo();
		}
	});
});