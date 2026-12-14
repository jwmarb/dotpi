/**
 * Tests for the transcript parser, the task segmenter, and the interval-union
 * time segmenter (lib/analytics.ts) — the analytics engine's single reader of
 * session JSONL, its task splitter, and its wall-time segmenter.
 *
 * Run from the repo root: `bun test agent/extensions/lib/analytics.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseTranscript, segmentTasks, segmentTime, type Task, WAKE_PREFIXES } from "./analytics.js";
import { exitPath, formatExitSidecar, runDir } from "../subagent-herdr/rundir.js";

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
		cwd: "/home/joseph/market",
	});
		expect(entries[1]).toEqual({
			kind: "model_change",
			ts: "2026-11-30T03:17:15.682Z",
			provider: "fallback",
			modelId: "auto",
		});
		expect(entries[2]).toEqual({
			kind: "message",
			ts: "2026-11-30T03:19:37.977Z",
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
			durationMs: 33,
			toolCallId: "call_67cd67bb2d9b4f4fb05906e1",
		});
		expect(entries[4]).toEqual({
			kind: "compaction",
			ts: "2026-12-11T15:37:58.230Z",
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
		role: "user",
		text: "hello",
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
			customType: "pi.virtual-model-state",
		});
		expect(entries[1]).toEqual({
			kind: "custom",
			ts: "2026-12-01T00:01:00.000Z",
			customType: "kanban-reminder",
		});
	});

	test("an out-of-union entry type is recorded as unknown with its raw line", () => {
		const line =
			'{"type":"thinking_level_change","id":"bbbc6727","parentId":"83071388","timestamp":"2026-11-30T03:17:15.682Z","thinkingLevel":"xhigh"}';
		const path = fixture("thinking-level", [line]);

		const entries = parseTranscript(path);

		expect(entries).toHaveLength(1);
		expect(entries[0]).toEqual({ kind: "unknown", line });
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
		for (const entry of entries) {
			// toStrictEqual: a `usage: undefined` key must not pass either.
			expect(entry).toStrictEqual({ kind: "message", ts, role: "assistant" });
		}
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
		expect(tasks[0]!.id).toBe("2026-12-01T00:00:01.000Z");
		expect(tasks[0]!.projectId).toBe("/home/joseph/market");
		expect(tasks[0]!.startTs).toBe(Date.parse("2026-12-01T00:00:01.000Z"));
		expect(tasks[0]!.endTs).toBe(Date.parse("2026-12-01T00:00:04.000Z"));
		expect(tasks[0]!.thinkTimeMs).toBe(Date.parse("2026-12-01T00:10:00.000Z") - Date.parse("2026-12-01T00:00:04.000Z"));
		expect(tasks[0]!.entries).toHaveLength(4);
		expect(tasks[0]!.entries[3]!.kind).toBe("custom");
		expect(tasks[1]!.id).toBe("2026-12-01T00:10:00.000Z");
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
		expect(tasks[0]!.entries[1]).toStrictEqual({ kind: "message", ts: "2026-12-01T00:00:02.000Z", role: "bashExecution" });
	});

	test("a transcript with no session header gets an empty projectId", () => {
		const path = fixture("no-session", [userMsg("2026-12-01T00:00:01.000Z", "do X")]);

		const tasks = segmentTasks(parseTranscript(path));

		expect(tasks).toHaveLength(1);
		expect(tasks[0]!.projectId).toBe("");
		expect(tasks[0]!.id).toBe("2026-12-01T00:00:01.000Z");
	});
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