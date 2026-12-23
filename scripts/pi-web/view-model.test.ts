/**
 * Tests for scripts/pi-web/web/assets/view-model.js — the F2 SPA's pure reducers.
 *
 * The plan's F2 verification lines that live in the view-model (no browser
 * The plan's F2 verification lines that live in the view-model (no browser
 * needed): the tree grouping (D3 — the server's `role`/`ownerPane` verdicts on
 * each row, never a client-side classifier), the bell count with children rolled
 * up (D1),
 * the busyInfo chip text (D7), the questionnaire modal's parse/validate/payload
 * (D6), the transcript's render decisions incl. the compaction boundary (D9),
 * and the SSE reducers. **D10's "matrix-driven UI" is verified here by driving
 * `controlViews` with the REAL `allowedControls` table** for all ten
 * (status × pending) cells: the view must mirror the server's verdicts, control
 * for control — the UI never re-derives legality.
 *
 * The `.js` is imported directly: bun resolves the extensionless TS-style
 * specifier to the ESM file, and the module is dependency-free by design.
 *
 * Run from the repo root: `bun test scripts/pi-web/view-model.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { allowedControls } from "./state.js";
import type { AgentStatus } from "./snapshot.js";
import { activeBranch, capTail, compactionBoundaryIndex } from "./branch.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";

import {
	activityShapeFromEvent,
	answerPayload,
	applyEvent,
	attentionList,
	badgeCount,
	boundaryFor,
	boundaryIndex,
	busyChip,
	controlViews,
	describeEntry,
	documentTitle,
	faviconDataUri,
	findPendingQuestionnaire,
	earlierStart,
	formatAgo,
	formatDuration,
	groupSessions,
	initialWindow,
	inlineTokens,
	isTableRule,
	orderTree,
	parseQuestions,
	parseSSE,
	parseSubagentsToggle,
	pairToolResults,
	paneLabel,
	refusalText,
	resolveTheme,
	safeUrl,
	shortCwd,
	serializeSubagentsToggle,
	splitDiffLines,
	splitFences,
	splitRow,
	SUBAGENTS_DEFAULT,
	SUBAGENTS_TOGGLE_KEY,
	THEME_DARK_IDS,
	THEME_IDS,
	THEME_KEY,
	themeMetaColor,
	toolCallPreview,
	transcriptAppend,
	validateAnswers,
	validateThemeId,
} from "./web/assets/view-model.js";

// ---------------------------------------------------------------------------
// Fixtures — shapes copied from the shipped payloads (daemon snapshot,
// questionnaire.ts's parseQuestions output, the transcript response)
// ---------------------------------------------------------------------------

const PARENT = {
	pane: "w1:p1",
	status: "idle",
	role: "parent", // C2: the server classifies; the SPA only reads the verdict
	label: "pi",
	name: "pi-a1b2",
	cwd: "C:\\Users\\diept\\.pi",
	sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\2026-12-17\\s1.jsonl",
	pending: false,
	busy: { busy: false, reason: "idle", queueDepth: 0 },
	controls: {},
};

const childPane = (pane: string, runId: string, overrides: Record<string, unknown> = {}) => ({
	pane,
	status: "working",
	role: "child",
	label: `worker-${runId}`,
	name: runId,
	cwd: "C:\\Users\\diept\\.pi",
	sessionPath: `C:\\Users\\diept\\.pi\\agent\\subagent-runs\\${runId}\\2026-12-17.jsonl`,
	ownerPane: "w1:p1", // the live parent the server attributes it to; orphans override
	pending: false,
	busy: { busy: false, reason: "idle", queueDepth: 0 },
	controls: {},
	...overrides,
});

const SHELL = {
	pane: "w9:p9",
	status: "idle",
	role: "none", // not a pi session: appears in no group
	label: "shell",
	name: "",
	cwd: "C:\\Users\\diept",
	sessionPath: "",
	pending: false,
	busy: { busy: false, reason: "idle", queueDepth: 0 },
	controls: {},
};

const QUESTIONS_ARGS = {
	questions: [
		{ label: "Direction", prompt: "Which way?", options: [{ label: "Push", description: "push now" }, { label: "Hold", value: "hold-val" }] },
		{ label: "Scope", allowOther: false, options: [{ label: "Touch-ups", value: "touch-ups" }, { label: "Rewrite", value: "rewrite" }] },
	],
};

// ---------------------------------------------------------------------------
// D3 — tree grouping (the server's `role`/`ownerPane` verdicts, assembled)

describe("groupSessions (D3)", () => {
	test("children nest under their ownerPane; role `none` appears in neither group", () => {
		const g = groupSessions([PARENT, childPane("w2:p3", "sub-b545"), SHELL]);
		expect(g.parents).toHaveLength(1);
		expect(g.parents[0]!.pane.pane).toBe("w1:p1");
		expect(g.parents[0]!.children.map((c) => c.pane)).toEqual(["w2:p3"]);
		expect(g.orphans).toEqual([]);
	});

	test("cwd never attributes: a child whose cwd matches a parent but carries no ownerPane is an orphan", () => {
		// The removed cwd fallback used to nest this child under w1:p1. The server
		// owns attribution now, so a matching cwd proves nothing.
		const { ownerPane: _dropped, ...orphan } = childPane("w2:p3", "sub-b545");
		expect(orphan.cwd).toBe(PARENT.cwd);
		const g = groupSessions([PARENT, orphan]);
		expect(g.parents[0]!.children).toHaveLength(0);
		expect(g.orphans.map((p) => p.pane)).toEqual(["w2:p3"]);
	});

	test("an ownerPane that names no live parent is an orphan — never top level", () => {
		const g = groupSessions([PARENT, childPane("w2:p3", "sub-b545", { ownerPane: "w1:p99" })]);
		expect(g.parents[0]!.children).toHaveLength(0);
		expect(g.orphans.map((p) => p.pane)).toEqual(["w2:p3"]);
	});

	test("a missing role is never promoted to parent: it nests under a live owner, else orphans", () => {
		const { role: _dropped, ...noRole } = childPane("w2:p3", "sub-b545");
		expect(groupSessions([PARENT, noRole]).parents[0]!.children.map((c) => c.pane)).toEqual(["w2:p3"]);
		const { ownerPane: _noOwner, ...unowned } = noRole;
		const g = groupSessions([PARENT, unowned]);
		expect(g.parents).toHaveLength(1); // still not a parent
		expect(g.orphans.map((p) => p.pane)).toEqual(["w2:p3"]);
	});

	test("an unknown role is treated like a child, not like a parent", () => {
		const g = groupSessions([PARENT, childPane("w2:p3", "sub-b545", { role: "wizard" })]);
		expect(g.parents).toHaveLength(1);
		expect(g.parents[0]!.children.map((c) => c.pane)).toEqual(["w2:p3"]);
		const { ownerPane: _noOwner, ...unowned } = childPane("w2:p3", "sub-b545", { role: "wizard" });
		expect(groupSessions([unowned]).orphans.map((p) => p.pane)).toEqual(["w2:p3"]);
	});
});

describe("orderTree (D3)", () => {
	test("attention first, then status rank, then name", () => {
		const g = groupSessions([
			{ ...PARENT, pane: "w1:pa", label: "a" },
			{ ...PARENT, pane: "w1:pb", label: "b", status: "working" },
			{ ...PARENT, pane: "w1:pc", label: "c", status: "blocked" },
			{ ...PARENT, pane: "w1:pd", label: "d", status: "idle", pending: true },
		]);
		const t = orderTree(g);
		expect(t.parents.map((n) => n.pane.label)).toEqual(["d", "b", "c", "a"]);
	});
});

// ---------------------------------------------------------------------------
// D1 — the bell: parents only, children roll up, title + favicon mirrors
// ---------------------------------------------------------------------------

describe("attention/badge (D1)", () => {
	test("a pending parent is a self entry", () => {
		const g = orderTree(groupSessions([{ ...PARENT, pending: true }]));
		const list = attentionList(g);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ via: "self", pane: { pane: "w1:p1" } });
	});

	test("pending children ROLL UP into one parent entry — no alert storm", () => {
		const g = orderTree(
			groupSessions([PARENT, childPane("w2:p3", "sub-b545", { pending: true }), childPane("w2:p4", "sub-9baf", { pending: true })]),
		);
		const list = attentionList(g);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ via: "child", pendingChildren: 2 });
		expect(badgeCount(g)).toBe(1); // ONE, not two
	});

	test("self-pending wins the entry and still reports the child roll-up", () => {
		const g = orderTree(groupSessions([{ ...PARENT, pending: true }, childPane("w2:p3", "sub-b545", { pending: true })]));
		const list = attentionList(g);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ via: "self", pendingChildren: 1 });
	});

	test("an orphan's pending is not a bell entry (the count is over parents)", () => {
		// No parent in the list: the child's ownerPane names nobody live, so it is
		// an orphan — and an orphan's pending never reaches the bell.
		const g = orderTree(groupSessions([childPane("w2:p3", "sub-b545", { pending: true })]));
		expect(g.orphans).toHaveLength(1);
		expect(attentionList(g)).toHaveLength(0);
		expect(badgeCount(g)).toBe(0);
	});

	test("document title mirrors the badge: (3) pi-web, plain pi-web at zero", () => {
		expect(documentTitle(3)).toBe("(3) pi-web");
		expect(documentTitle(0)).toBe("pi-web");
	});

	test("the favicon carries a count bubble only when the badge is non-zero", () => {
		const zero = faviconDataUri(0);
		const three = faviconDataUri(3);
		expect(zero.startsWith("data:image/svg+xml,")).toBe(true);
		expect(decodeURIComponent(zero)).not.toContain(">3<");
		expect(decodeURIComponent(three)).toContain(">3<");
		expect(decodeURIComponent(faviconDataUri(12))).toContain(">9+<");
	});
});

// ---------------------------------------------------------------------------
// D7 — busyInfo chip
// ---------------------------------------------------------------------------

describe("busyChip (D7)", () => {
	test("idle pane → no chip", () => {
		expect(busyChip(PARENT)).toBeNull();
	});

	test("terminal-activity reads 'in use at the terminal' — the human wins", () => {
		expect(busyChip(childPane("w2:p3", "sub-b545", { busy: { busy: true, reason: "terminal-activity", queueDepth: 0 } }))).toEqual({
			text: "in use at the terminal",
			kind: "terminal",
		});
	});

	test("a machine lease reports the queue depth", () => {
		expect(busyChip(childPane("w2:p3", "sub-b545", { busy: { busy: true, reason: "queue-inject", queueDepth: 3 } }))).toEqual({
			text: "pane busy — 3 queued",
			kind: "machine",
		});
		expect(busyChip(childPane("w2:p3", "sub-b545", { busy: { busy: true, reason: "queue-inject", queueDepth: 0 } }))).toEqual({
			text: "pane busy — inject in flight",
			kind: "machine",
		});
	});
});

// ---------------------------------------------------------------------------
// D10 — controlViews mirrors the REAL matrix for all ten (status × pending) cells
// ---------------------------------------------------------------------------

const STATUSES: AgentStatus[] = ["working", "idle", "blocked", "done", "unknown"];
const CONTROL_NAMES = ["prompt", "steer", "answer", "cancel", "abort", "model", "thinking", "start", "stop", "forceClose"] as const;

describe("controlViews (D10)", () => {
	for (const status of STATUSES) {
		for (const pending of [true, false]) {
			test(`${status} × pending=${pending}: the view mirrors allowedControls cell-for-cell`, () => {
				const matrix = allowedControls({ status, pending });
				const pane = { ...PARENT, status, pending, controls: matrix };
				const views = controlViews(pane);
				for (const name of CONTROL_NAMES) {
					const view = name === "prompt" ? views.composer : views[name as Exclude<(typeof CONTROL_NAMES)[number], "prompt">];
					expect([name, view.enabled]).toEqual([name, matrix[name].allowed]);
					// every refusal carries the server's reason, for the tooltip/409 surface
					if (!matrix[name].allowed) expect(typeof view.reason).toBe("string");
				}
				// D5: the confirm sheet is for `working` only (the matrix says so in its reason)
				expect(views.stop.needsConfirm).toBe(status === "working");
			});
		}
	}

	test("a pane with no matrix renders every control disabled, never enabled-by-absence", () => {
		const views = controlViews({ ...PARENT, controls: undefined });
		expect(views.composer.enabled).toBe(false);
		expect(views.stop.enabled).toBe(false);
		expect(views.stop.reason).toBe("not offered for this pane");
	});
});

describe("refusalText (409/422 surfaces)", () => {
	test("renders the server's reason verbatim", () => {
		expect(refusalText({ error: "control-not-allowed", control: "abort", reason: "the questionnaire owns the pane's input — answer it (Esc is ask-user's cancel)" })).toBe(
			"the questionnaire owns the pane's input — answer it (Esc is ask-user's cancel)",
		);
		expect(refusalText({ error: "invalid-shape", reason: "answers[] must be a non-empty array" })).toBe("answers[] must be a non-empty array");
	});

	test("falls back to the error code, then a generic line", () => {
		expect(refusalText({ error: "not-found" })).toBe("not-found");
		expect(refusalText(null)).toBe("the server refused the action");
	});
});

// ---------------------------------------------------------------------------
// SSE — frame parsing and the event reducers
// ---------------------------------------------------------------------------

describe("parseSSE", () => {
	test("parses id/event/data frames, keeps the incomplete tail", () => {
		const { frames, rest } = parseSSE(
			'id: 5\nevent: status\ndata: {"pane":"w1:p2","status":"working","label":"pi"}\n\nid: 6\nevent: herdr\ndata: {"event":"pane_exited","pane":"w1:p3"}\n\ndata: half-a-fr',
		);
		expect(frames).toEqual([
			{ id: "5", event: "status", data: '{"pane":"w1:p2","status":"working","label":"pi"}' },
			{ id: "6", event: "herdr", data: '{"event":"pane_exited","pane":"w1:p3"}' },
		]);
		expect(rest).toBe("data: half-a-fr");
	});

	test("skips comment heartbeats; joins multi-line data", () => {
		const { frames } = parseSSE(': heartbeat\n\ndata: line1\ndata: line2\n\n');
		expect(frames).toEqual([{ event: "message", data: "line1\nline2" }]);
	});
});

describe("applyEvent", () => {
	const emptyState = { panes: {}, selected: "w1:p1", dirtyPanes: [], lastEventId: undefined, connected: false };

	test("status: updates the pane, stamps activity on a change, marks it dirty", () => {
		const s1 = applyEvent(emptyState, { event: "status", data: '{"pane":"w1:p1","status":"working","label":"pi"}' });
		expect(s1.panes["w1:p1"].status).toBe("working");
		expect(Number.isFinite(s1.panes["w1:p1"].lastActivity)).toBe(true);
		expect(s1.dirtyPanes).toEqual(["w1:p1"]);
		// same status again: no new activity stamp, no re-dirty
		const s2 = applyEvent({ ...s1, dirtyPanes: [] }, { event: "status", data: '{"pane":"w1:p1","status":"working","label":"pi"}' });
		expect(s2.panes["w1:p1"].lastActivity).toBe(s1.panes["w1:p1"].lastActivity);
		expect(s2.dirtyPanes).toEqual([]);
	});

	test("herdr lifecycle events mark the pane dirty; routine pushes do not", () => {
		const s1 = applyEvent(emptyState, { event: "herdr", data: '{"event":"pane.agent_status_changed","pane":"w1:p1"}' });
		expect(s1.dirtyPanes).toEqual(["w1:p1"]);
		expect(s1.herdrEvent).toBe("pane.agent_status_changed");
		const s2 = applyEvent(emptyState, { event: "herdr", data: '{"event":"pane.output_chunked","pane":"w1:p1"}' });
		expect(s2.dirtyPanes).toEqual([]);
	});

	test("W7: an `append` frame marks the pane dirty so the open transcript refetches", () => {
		// The daemon's tailer reports growth; the client's job is to refetch, not to
		// render text it was never sent. One dirty entry per pane, deduplicated.
		const s1 = applyEvent(emptyState, { event: "append", data: '{"pane":"w1:p1","kind":"append"}' });
		expect(s1.dirtyPanes).toEqual(["w1:p1"]);
		const s2 = applyEvent(s1, { event: "append", data: '{"pane":"w1:p1","kind":"rewrite"}' });
		expect(s2.dirtyPanes).toEqual(["w1:p1"]); // already dirty: not twice
		// Metadata only — the frame carries no transcript text to leak.
		expect(JSON.stringify(s1)).not.toMatch(/secret|sk-/);
		// A malformed frame is noted, never thrown (the other arms' rule).
		expect(() => applyEvent(emptyState, { event: "append", data: "{not json" })).not.toThrow();
		expect(applyEvent(emptyState, { event: "append", data: "{}" }).dirtyPanes).toEqual([]);
	});
	test("frame ids are captured for Last-Event-ID replay", () => {
		const s1 = applyEvent(emptyState, { id: "41", event: "ready", data: '{"pid":123}' });
		expect(s1.lastEventId).toBe("41");
		expect(s1.connected).toBe(true);
	});

	test("a malformed payload is survived, not thrown", () => {
		const s1 = applyEvent(emptyState, { event: "status", data: "{not json" });
		expect(s1.panes).toEqual({});
	});

	test("is immutable: the input state is untouched", () => {
		applyEvent(emptyState, { event: "status", data: '{"pane":"w1:p1","status":"working","label":"pi"}' });
		expect(emptyState.panes).toEqual({});
		expect(emptyState.dirtyPanes).toEqual([]);
	});
});

describe("activityShapeFromEvent", () => {
	test("lifecycle pushes are shapes, routine pushes are null", () => {
		expect(activityShapeFromEvent("pane.agent_status_changed")).toBe("status");
		expect(activityShapeFromEvent("pane_exited")).toBe("exit");
		expect(activityShapeFromEvent("pane_closed")).toBe("exit");
		expect(activityShapeFromEvent("pane.output_chunked")).toBeNull();
		expect(activityShapeFromEvent("")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// D9 — transcript render decisions
// ---------------------------------------------------------------------------

describe("describeEntry (D9)", () => {
	test("compaction is the visible boundary", () => {
		const d = describeEntry({ kind: "compaction", ts: "t", summary: "…", tokensBefore: 42 });
		expect(d).toMatchObject({ kind: "boundary", collapsed: false });
	});

	test("user prose renders; assistant tool calls collapse by default", () => {
		expect(describeEntry({ kind: "message", role: "user", ts: "t", text: "do it" })).toMatchObject({ kind: "user", collapsed: false, text: "do it" });
		const a = describeEntry({ kind: "message", role: "assistant", ts: "t", model: "m", toolCalls: [{ id: "c1", name: "bash", arguments: {} }] });
		expect(a).toMatchObject({ kind: "assistant", collapsed: true });
	});

	test("thinking_level_change lands as a collapsed record with a sniffable label", () => {
		const d = describeEntry({ kind: "unknown", ts: "t", line: JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }) });
		expect(d).toMatchObject({ kind: "collapsed-record", collapsed: true, text: "thinking level change", detail: "thinking: high" });
	});

	test("an unparsable unknown line reports honestly, never throws", () => {
		const d = describeEntry({ kind: "unknown", ts: "t", line: "{broken" });
		expect(d.kind).toBe("collapsed-record");
		expect(d.detail).toContain("unparsable");
	});

	test("model_change shows provider/model", () => {
		expect(describeEntry({ kind: "model_change", ts: "t", provider: "qwen", modelId: "qwen4" })).toMatchObject({ kind: "model", collapsed: false, text: "qwen/qwen4" });
	});

	test("an assistant entry surfaces its prose and its thinking", () => {
		const d = describeEntry({ kind: "message", role: "assistant", ts: "t", text: "the answer", thinking: "let me think" });
		expect(d).toMatchObject({ kind: "assistant", text: "the answer", thinking: "let me think" });
	});

	test("an assistant entry with neither text nor thinking keeps the empty-text shape", () => {
		const d = describeEntry({ kind: "message", role: "assistant", ts: "t" });
		expect(d).toMatchObject({ kind: "assistant", collapsed: false, text: "" });
		expect(d.thinking).toBeUndefined();
	});

	test("a tool result surfaces its name, text, error flag, and diff", () => {
		const d = describeEntry({ kind: "tool_result", ts: "t", toolName: "edit", content: "edited 2 files", isError: true, diff: "--- a\n+++ b\n", contentTruncated: true });
		expect(d).toMatchObject({ kind: "tool-result", toolName: "edit", resultText: "edited 2 files", isError: true, diff: "--- a\n+++ b\n", contentTruncated: true });
	});

	test("a tool result with nothing to show defaults to empty text, no error, no diff", () => {
		const d = describeEntry({ kind: "tool_result", ts: "t" });
		expect(d.resultText).toBe("");
		expect(d.isError).toBeUndefined();
		expect(d.diff).toBeUndefined();
		expect(d.toolName).toBeUndefined();
	});
});

describe("boundaryIndex (D9)", () => {
	test("the LAST compaction marker; -1 when the branch has none", () => {
		expect(boundaryIndex([{ kind: "message" }, { kind: "compaction" }, { kind: "message" }, { kind: "compaction" }, { kind: "message" }])).toBe(3);
		expect(boundaryIndex([{ kind: "message" }])).toBe(-1);
		expect(boundaryIndex([])).toBe(-1);
	});
});

// ---------------------------------------------------------------------------
// D6 — questionnaire modal
// ---------------------------------------------------------------------------

describe("parseQuestions (D6)", () => {
	test("parses the shipped shape with its defaults", () => {
		const qs = parseQuestions(QUESTIONS_ARGS);
		expect(qs).toHaveLength(2);
		expect(qs[0]).toMatchObject({ id: "Q1", label: "Direction", prompt: "Which way?", allowOther: true });
		expect(qs[0]!.options[0]).toEqual({ label: "Push", description: "push now", value: "Push" });
		expect(qs[0]!.options[1]).toEqual({ label: "Hold", value: "hold-val" });
		expect(qs[1]!.allowOther).toBe(false);
	});

	test("an unusable shape yields null (pending stays true; nothing renderable)", () => {
		expect(parseQuestions({})).toBeNull();
		expect(parseQuestions({ questions: [] })).toBeNull();
		expect(parseQuestions({ questions: [{ label: "x" }] })).toBeNull(); // no options
		expect(parseQuestions({ questions: [{ options: [{}] }] })).toBeNull(); // option without a label
	});
});

describe("findPendingQuestionnaire (D6, JSONL-primary)", () => {
	test("a questionnaire toolCall with no matching tool_result is pending", () => {
		const entries = [
			{ kind: "message", role: "user", ts: "t1", text: "go" },
			{ kind: "message", role: "assistant", ts: "t2", toolCalls: [{ id: "call_1", name: "questionnaire", arguments: QUESTIONS_ARGS }] },
		];
		const pending = findPendingQuestionnaire(entries);
		expect(pending).not.toBeNull();
		expect(pending!.toolCallId).toBe("call_1");
		expect(pending!.questions).toHaveLength(2);
	});

	test("a matching tool_result closes it", () => {
		const entries = [
			{ kind: "message", role: "assistant", ts: "t2", toolCalls: [{ id: "call_1", name: "questionnaire", arguments: QUESTIONS_ARGS }] },
			{ kind: "tool_result", ts: "t3", toolCallId: "call_1", content: [{ type: "text", text: "ok" }], durationMs: 9 },
		];
		expect(findPendingQuestionnaire(entries)).toBeNull();
	});

	test("the NEWEST open call wins; a non-questionnaire call is ignored", () => {
		const entries = [
			{ kind: "message", role: "assistant", ts: "t1", toolCalls: [{ id: "c1", name: "bash", arguments: {} }] },
			{ kind: "message", role: "assistant", ts: "t2", toolCalls: [{ id: "c2", name: "questionnaire", arguments: { questions: [{ label: "old", options: [{ label: "a" }] }] } }] },
			{ kind: "tool_result", ts: "t3", toolCallId: "c2", durationMs: 1 },
			{ kind: "message", role: "assistant", ts: "t4", toolCalls: [{ id: "c3", name: "questionnaire", arguments: { questions: [{ label: "new", options: [{ label: "b" }] }] } }] },
		];
		const pending = findPendingQuestionnaire(entries);
		expect(pending!.toolCallId).toBe("c3");
	});

	test("unusable arguments: pending detection survives, questions are null", () => {
		const entries = [{ kind: "message", role: "assistant", ts: "t", toolCalls: [{ id: "c9", name: "questionnaire", arguments: {} }] }];
		expect(findPendingQuestionnaire(entries)).toEqual({ toolCallId: "c9", questions: null });
	});
});

describe("validateAnswers + answerPayload (D6)", () => {
	const qs = parseQuestions(QUESTIONS_ARGS)!;

	test("a complete selection set is submittable", () => {
		expect(validateAnswers(qs, [{ option: 0 }, { option: 1 }])).toBeNull();
	});

	test("allAnswered() gates Submit: a missing answer is named, not swallowed", () => {
		expect(validateAnswers(qs, [{ option: 0 }])).toContain("allAnswered()");
	});

	test("free text needs the question's Other row (allowOther:false has none)", () => {
		expect(validateAnswers(qs, [{ other: "typed" }, { option: 0 }])).toBeNull();
		expect(validateAnswers(qs, [{ option: 0 }, { other: "typed" }])).toContain("allowOther:false");
		expect(validateAnswers(qs, [{ other: "   " }, { option: 0 }])).toContain("empty");
	});

	test("an out-of-range option index is refused with the legal range", () => {
		expect(validateAnswers(qs, [{ option: 5 }, { option: 0 }])).toContain("outside 0…1");
	});

	test("the payload is the ordered [{option}|{other}] the keymap takes", () => {
		expect(answerPayload(qs, [{ option: 1 }, { other: "ship it" }])).toEqual([{ option: 1 }, { other: "ship it" }]);
	});
});

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------

describe("formatAgo / shortCwd / paneLabel", () => {
	const now = Date.parse("2026-12-17T12:00:00Z");
	test("human-relative ages", () => {
		expect(formatAgo(now - 5_000, now)).toBe("just now");
		expect(formatAgo(now - 45_000, now)).toBe("45s ago");
		expect(formatAgo(now - 5 * 60_000, now)).toBe("5m ago");
		expect(formatAgo(now - 3 * 3_600_000, now)).toBe("3h ago");
		expect(formatAgo(undefined, now)).toBe("");
	});

	test("cwd shows the last two segments", () => {
		expect(shortCwd("C:\\Users\\diept\\.pi")).toBe("diept/.pi");
		expect(shortCwd("")).toBe("");
	});

	test("pane label falls back name → pane id", () => {
		expect(paneLabel({ pane: "w1:p1", label: "pi", name: "pi-a1b2" })).toBe("pi");
		expect(paneLabel({ pane: "w1:p1", label: "", name: "pi-a1b2" })).toBe("pi-a1b2");
		expect(paneLabel({ pane: "w1:p1longname", label: "", name: "" })).toBe("w1:p1longnam");
	});
});

// ---------------------------------------------------------------------------
// D3 collapse default + persisted toggle
// ---------------------------------------------------------------------------

describe("subagents toggle (D3)", () => {
	test("collapsed by default; the persisted key is the documented one", () => {
		expect(SUBAGENTS_DEFAULT).toBe(false);
		expect(SUBAGENTS_TOGGLE_KEY).toBe("pi-web.show-subagents");
		expect(parseSubagentsToggle(null)).toBe(false);
		expect(parseSubagentsToggle(undefined)).toBe(false);
		expect(parseSubagentsToggle("0")).toBe(false);
		expect(parseSubagentsToggle("1")).toBe(true);
		expect(serializeSubagentsToggle(true)).toBe("1");
		expect(serializeSubagentsToggle(false)).toBe("0");
	});
});

// ---------------------------------------------------------------------------
// D9 — capped payload: boundary resolution + lazy earlier window
// ---------------------------------------------------------------------------

describe("boundaryFor (D9 capped payload)", () => {
	const branch = [
		{ kind: "message", role: "user", ts: "t1", text: "a" },
		{ kind: "compaction", ts: "t2", tokensBefore: 99 },
		{ kind: "message", role: "user", ts: "t3", text: "b" },
	];
	test("an in-range payload index that lands on the compaction entry is trusted", () => {
		expect(boundaryFor(branch, 1)).toEqual({ index: 1, beforeWindow: false });
	});
	test("a shifted (uncapped-branch) index falls back to scanning the served slice", () => {
		expect(boundaryFor(branch, 5)).toEqual({ index: 1, beforeWindow: false });
	});
	test("a compaction that fell off the capped head reports beforeWindow, not none", () => {
		const capped = [{ kind: "message", role: "user", ts: "t9", text: "tail" }];
		expect(boundaryFor(capped, 41)).toEqual({ index: -1, beforeWindow: true });
		expect(boundaryFor(capped, -1)).toEqual({ index: -1, beforeWindow: false });
	});
});

describe("lazy earlier window (D9)", () => {
	test("initial window is the tail; earlierStart walks back a chunk, clamped at 0", () => {
		expect(initialWindow(100, 40)).toEqual({ start: 60, total: 100 });
		expect(initialWindow(10, 40)).toEqual({ start: 0, total: 10 });
		expect(initialWindow(0, 40)).toEqual({ start: 0, total: 0 });
		expect(earlierStart(60, 40)).toBe(20);
		expect(earlierStart(20, 40)).toBe(0);
		expect(earlierStart(0, 40)).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// Theme helpers (Phase B) — the 13 palettes, resolved without a DOM
// ---------------------------------------------------------------------------

describe("theme ids and key", () => {
	test("THEME_IDS is the 13 themes.css palettes, in picker order", () => {
		expect(THEME_IDS).toEqual([
			"light", "dark", "mist", "rose", "pine", "sand", "slate",
			"dusk", "lilac", "ember", "contrast-light", "contrast-dark", "zenburn",
		]);
	});

	test("the persisted key is the documented one", () => {
		expect(THEME_KEY).toBe("pi-web.theme");
	});

	test("the dark subset drives the html.dark class and is a subset of THEME_IDS", () => {
		expect(THEME_DARK_IDS).toEqual(["dark", "pine", "slate", "dusk", "ember", "contrast-dark", "zenburn"]);
		for (const id of THEME_DARK_IDS) expect(THEME_IDS).toContain(id);
	});
});

describe("validateThemeId", () => {
	test("accepts exactly the 13 ids", () => {
		for (const id of THEME_IDS) expect(validateThemeId(id)).toBe(id);
	});

	test("rejects everything else — including injection-ish strings", () => {
		const bad = [
			"", "auto", "Auto", "DARK", " dark", "dark ", "light\n", "  ",
			";--bg:red", "}", "<script>alert(1)</script>", '" onload="x', "null", "undefined", "[]",
		];
		for (const value of bad) expect(validateThemeId(value)).toBeNull();
		expect(validateThemeId(null)).toBeNull();
		expect(validateThemeId(undefined)).toBeNull();
		expect(validateThemeId(42)).toBeNull();
		expect(validateThemeId({})).toBeNull();
		expect(validateThemeId(["dark"])).toBeNull();
	});
});

describe("resolveTheme", () => {
	test("auto follows the OS", () => {
		expect(resolveTheme("auto", true)).toBe("dark");
		expect(resolveTheme("auto", false)).toBe("light");
	});

	test("a valid id passes through under either OS preference", () => {
		for (const id of THEME_IDS) {
			expect(resolveTheme(id, true)).toBe(id);
			expect(resolveTheme(id, false)).toBe(id);
		}
	});

	test("an unknown preference falls back to the OS", () => {
		expect(resolveTheme("bogus", true)).toBe("dark");
		expect(resolveTheme("bogus", false)).toBe("light");
		expect(resolveTheme(null, true)).toBe("dark");
		expect(resolveTheme(undefined, false)).toBe("light");
	});
});

describe("themeMetaColor", () => {
	test("every theme has a hex — matching its --bg", () => {
		for (const id of THEME_IDS) expect(themeMetaColor(id)).toMatch(/^#[0-9a-f]{6}$/);
		expect(themeMetaColor("light")).toBe("#ffffff");
		expect(themeMetaColor("dark")).toBe("#1a1a1a");
		expect(themeMetaColor("contrast-dark")).toBe("#000000");
		expect(themeMetaColor("zenburn")).toBe("#3f3f3f");
	});

	test("an unknown theme gets the dark default, never a prototype's value", () => {
		expect(themeMetaColor("nonsense")).toBe("#1a1a1a");
		expect(themeMetaColor("constructor")).toBe("#1a1a1a");
		expect(themeMetaColor("__proto__")).toBe("#1a1a1a");
	});
});

describe("themes.css ↔ THEME_IDS (drift guard)", () => {
	const css = readFileSync(join(import.meta.dir, "web", "assets", "themes.css"), "utf8");

	test("every THEME_ID has a [data-theme] block in themes.css", () => {
		for (const id of THEME_IDS) expect(css).toContain(`[data-theme="${id}"]`);
	});

	test("themes.css defines at least 13 data-theme blocks", () => {
		expect((css.match(/\[data-theme="/g) ?? []).length).toBeGreaterThanOrEqual(13);
	});
});

// ---------------------------------------------------------------------------
// Phase C — markdown helpers, formatting, incremental rendering
// ---------------------------------------------------------------------------

describe("splitFences", () => {
	test("splits prose and fenced code in source order, keeping the info string as lang", () => {
		expect(splitFences("before\n```ts\nconst a = 1;\n```\nafter")).toEqual([
			{ kind: "prose", text: "before" },
			{ kind: "code", lang: "ts", text: "const a = 1;" },
			{ kind: "prose", text: "after" },
		]);
	});

	test("an unbalanced fence runs to EOF — a streaming half-block still renders", () => {
		expect(splitFences("a\n```py\nx\ny")).toEqual([
			{ kind: "prose", text: "a" },
			{ kind: "code", lang: "py", text: "x\ny" },
		]);
	});

	test("a fence of a different character does not close the block", () => {
		expect(splitFences("```\na\n~~~\nb\n```")).toEqual([{ kind: "code", lang: "", text: "a\n~~~\nb" }]);
	});

	test("tilde fences work like backtick ones", () => {
		expect(splitFences("~~~sh\necho hi\n~~~\ntail")).toEqual([
			{ kind: "code", lang: "sh", text: "echo hi" },
			{ kind: "prose", text: "tail" },
		]);
	});

	test("empty text yields no parts; a non-string never throws", () => {
		expect(splitFences("")).toEqual([]);
		expect(splitFences(undefined)).toEqual([]);
	});
});

describe("safeUrl", () => {
	test("accepts http, https, mailto — normalized through new URL", () => {
		expect(safeUrl("https://example.com/x")).toBe("https://example.com/x");
		expect(safeUrl("http://example.com")).toBe("http://example.com/");
		expect(safeUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
		expect(safeUrl("HTTPS://EXAMPLE.COM")).toBe("https://example.com/");
	});

	test("rejects script-bearing schemes", () => {
		for (const raw of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", "vbscript:msgbox", "file:///etc/passwd", "blob:https://x/y"]) {
			expect(safeUrl(raw)).toBeNull();
		}
	});

	test("rejects protocol-relative and relative targets", () => {
		expect(safeUrl("//cdn/x")).toBeNull();
		expect(safeUrl("/abs/path")).toBeNull();
		expect(safeUrl("rel/path")).toBeNull();
		expect(safeUrl("#anchor")).toBeNull();
		expect(safeUrl("")).toBeNull();
		expect(safeUrl("   ")).toBeNull();
	});

	test("scheme-obfuscated variants do not slip through", () => {
		expect(safeUrl("java\nscript:alert(1)")).toBeNull();
		expect(safeUrl("jav\tascript:alert(1)")).toBeNull();
	});

	test("non-strings are null", () => {
		expect(safeUrl(null)).toBeNull();
		expect(safeUrl(undefined)).toBeNull();
		expect(safeUrl(42)).toBeNull();
	});
});

describe("inlineTokens", () => {
	test("plain text is one text token; adjacent plain runs merge", () => {
		expect(inlineTokens("hello world")).toEqual([{ type: "text", text: "hello world" }]);
		expect(inlineTokens("2 * 3 = 6")).toEqual([{ type: "text", text: "2 * 3 = 6" }]);
		expect(inlineTokens("")).toEqual([]);
	});

	test("XSS: an html tag is inert text — one token, no element shape", () => {
		expect(inlineTokens("<img src=x onerror=alert(1)>")).toEqual([{ type: "text", text: "<img src=x onerror=alert(1)>" }]);
	});

	test("XSS: a javascript: link keeps its label and carries NO href", () => {
		const toks = inlineTokens("[x](javascript:alert(1))");
		expect(toks).toEqual([{ type: "link", text: "x" }]);
		expect("href" in toks[0]!).toBe(false);
	});

	test("XSS: data: and vbscript: targets are refused the same way", () => {
		expect(inlineTokens("[x](data:text/html,y)")).toEqual([{ type: "link", text: "x" }]);
		expect(inlineTokens("[x](vbscript:msgbox)")).toEqual([{ type: "link", text: "x" }]);
		expect(inlineTokens("[x](//cdn/x)")).toEqual([{ type: "link", text: "x" }]);
	});

	test("http/https/mailto links keep their href", () => {
		expect(inlineTokens("[docs](https://example.com/a?b=1)")).toEqual([{ type: "link", text: "docs", href: "https://example.com/a?b=1" }]);
		expect(inlineTokens("[mail](mailto:a@b.c)")).toEqual([{ type: "link", text: "mail", href: "mailto:a@b.c" }]);
		// a title after the URL is not part of it
		expect(inlineTokens('[t](https://ok "the title")')).toEqual([{ type: "link", text: "t", href: "https://ok/" }]);
	});

	test("images render as their label — never an img", () => {
		expect(inlineTokens("![alt text](https://x/y.png)")).toEqual([{ type: "link", text: "alt text", href: "https://x/y.png" }]);
		expect(inlineTokens("![](https://x/y.png)")).toEqual([{ type: "link", text: "https://x/y.png", href: "https://x/y.png" }]);
		expect(inlineTokens("![x](javascript:alert(1))")).toEqual([{ type: "link", text: "x" }]);
	});

	test("code spans win over emphasis inside them", () => {
		expect(inlineTokens("use `a **b** c` here")).toEqual([
			{ type: "text", text: "use " },
			{ type: "code", text: "a **b** c" },
			{ type: "text", text: " here" },
		]);
	});

	test("bold and em tokenize; intraword underscores stay text", () => {
		expect(inlineTokens("**bold** and *em* and _em2_")).toEqual([
			{ type: "bold", text: "bold" },
			{ type: "text", text: " and " },
			{ type: "em", text: "em" },
			{ type: "text", text: " and " },
			{ type: "em", text: "em2" },
		]);
		expect(inlineTokens("snake_case_word")).toEqual([{ type: "text", text: "snake_case_word" }]);
	});
});

describe("splitRow / isTableRule", () => {
	test("a pipe row splits into trimmed cells, outer pipes optional", () => {
		expect(splitRow("| a | b | c |")).toEqual(["a", "b", "c"]);
		expect(splitRow("a | b")).toEqual(["a", "b"]);
		expect(splitRow("| a |  | c |")).toEqual(["a", "", "c"]);
		expect(splitRow("no pipes")).toEqual(["no pipes"]);
		expect(splitRow("   ")).toEqual([""]);
	});

	test("delimiter rows are rules; content rows are not", () => {
		expect(isTableRule("| --- | --- |")).toBe(true);
		expect(isTableRule("|:--|--:|")).toBe(true);
		expect(isTableRule("|-|-|")).toBe(true);
		expect(isTableRule("|---")).toBe(true); // single-column rule
		expect(isTableRule("| a | b |")).toBe(false);
		expect(isTableRule("| --- | x |")).toBe(false);
		expect(isTableRule("")).toBe(false);
		expect(isTableRule("| |")).toBe(false);
	});
});

describe("formatDuration", () => {
	test("the documented forms", () => {
		expect(formatDuration(812)).toBe("812 ms");
		expect(formatDuration(4200)).toBe("4.2 s");
		expect(formatDuration(128_000)).toBe("2m 08s");
	});

	test("boundaries and shapes", () => {
		expect(formatDuration(0)).toBe("0 ms");
		expect(formatDuration(999)).toBe("999 ms");
		expect(formatDuration(1000)).toBe("1 s"); // a dead .0 second is dropped
		expect(formatDuration(59_949)).toBe("59.9 s");
		expect(formatDuration(59_950)).toBe("0m 59s"); // rolls into the minute form, not \"60 s\"
		expect(formatDuration(3_723_000)).toBe("1h 02m");
	});

	test("non-numbers and nonsense are empty, never NaN", () => {
		expect(formatDuration(undefined)).toBe("");
		expect(formatDuration(null)).toBe("");
		expect(formatDuration("4200")).toBe("");
		expect(formatDuration(NaN)).toBe("");
		expect(formatDuration(Infinity)).toBe("");
		expect(formatDuration(-5)).toBe("");
	});
});

describe("toolCallPreview", () => {
	test("bash previews its command", () => {
		expect(toolCallPreview("bash", { command: "ls -la" })).toBe("ls -la");
	});

	test("file tools preview the file: file → files[0].file → path", () => {
		expect(toolCallPreview("read", { file: "a.ts" })).toBe("a.ts");
		expect(toolCallPreview("write", { files: [{ file: "b.ts" }, { file: "c.ts" }] })).toBe("b.ts");
		expect(toolCallPreview("edit", { path: "d.ts" })).toBe("d.ts");
	});

	test("grep/find preview the pattern", () => {
		expect(toolCallPreview("grep", { pattern: "innerHTML" })).toBe("innerHTML");
		expect(toolCallPreview("find", { pattern: "*.ts" })).toBe("*.ts");
	});

	test("questionnaire previews the first question's label", () => {
		expect(toolCallPreview("questionnaire", { questions: [{ label: "Direction", options: [] }] })).toBe("Direction");
		expect(toolCallPreview("questionnaire", { questions: [] })).toBe("");
	});

	test("an unknown tool falls back to the first string-ish value", () => {
		expect(toolCallPreview("websearch", { query: "pi-web", limit: 5 })).toBe("pi-web");
		expect(toolCallPreview("mystery", { n: 7 })).toBe("7");
	});

	test("missing or empty args give an empty preview, never a throw", () => {
		expect(toolCallPreview("bash", undefined)).toBe("");
		expect(toolCallPreview("bash", {})).toBe("");
		expect(toolCallPreview("bash", { command: "   " })).toBe("");
		expect(toolCallPreview("bash", { command: "line1\nline2" })).toBe("line1 line2"); // flattened to one line
		const long = toolCallPreview("bash", { command: "x".repeat(200) });
		expect(long).toHaveLength(121); // 120 chars + the ellipsis
		expect(long.endsWith("…")).toBe(true);
	});
});

describe("transcriptAppend", () => {
	const e = (id: string) => ({ kind: "message", id, ts: `t-${id}` });

	test("a pure tail-extension appends from prev.length", () => {
		const prev = [e("a"), e("b")];
		const next = [e("a"), e("b"), e("c"), e("d")];
		expect(transcriptAppend(prev, next, 0)).toEqual({ mode: "append", from: 2 });
	});

	test("an unchanged payload is a zero-entry append — a no-op paint, not a rebuild", () => {
		const prev = [e("a"), e("b")];
		expect(transcriptAppend(prev, prev, 0)).toEqual({ mode: "append", from: 2 });
		expect(transcriptAppend(prev, [...prev], 0)).toEqual({ mode: "append", from: 2 });
	});

	test("a shorter payload (cap eviction or rewrite) rebuilds", () => {
		expect(transcriptAppend([e("a"), e("b")], [e("a")], 0)).toEqual({ mode: "rebuild" });
	});

	test("a changed prefix rebuilds — even when the tail matches", () => {
		// a compaction rewrite / head eviction shifts every id: index 0 differs
		expect(transcriptAppend([e("a"), e("b")], [e("z"), e("b"), e("c")], 0)).toEqual({ mode: "rebuild" });
	});

	test("a same-length rewrite rebuilds", () => {
		expect(transcriptAppend([e("a"), e("b")], [e("a"), e("z")], 0)).toEqual({ mode: "rebuild" });
	});

	test("entries without ids key on kind+ts", () => {
		const prev = [
			{ kind: "message", ts: "t1" },
			{ kind: "message", ts: "t2" },
		];
		const next = [...prev, { kind: "tool_result", ts: "t3" }];
		expect(transcriptAppend(prev, next, 0)).toEqual({ mode: "append", from: 2 });
		const rewritten = [{ kind: "message", ts: "tX" }, prev[1]];
		expect(transcriptAppend(prev, rewritten, 0)).toEqual({ mode: "rebuild" });
	});

	test("a non-array or a bogus window start rebuilds", () => {
		expect(transcriptAppend(null, [e("a")], 0)).toEqual({ mode: "rebuild" });
		expect(transcriptAppend([e("a")], undefined, 0)).toEqual({ mode: "rebuild" });
		expect(transcriptAppend([e("a")], [e("a")], -1)).toEqual({ mode: "rebuild" });
		expect(transcriptAppend([e("a")], [e("a")], 1.5)).toEqual({ mode: "rebuild" });
	});
});

// ---------------------------------------------------------------------------
// Phase D — tool cards: pairing results to calls, and diff-line parsing
// ---------------------------------------------------------------------------

describe("pairToolResults", () => {
	const assistant = (id: string, calls: { id: string; name: string }[]) => ({ kind: "message", role: "assistant", ts: `t-${id}`, toolCalls: calls });
	const result = (toolCallId: string | undefined, extra: Record<string, unknown> = {}) => ({ kind: "tool_result", ts: "t-result", toolCallId, ...extra });

	test("a call whose result never arrives is absent from the map", () => {
		const paired = pairToolResults([assistant("a", [{ id: "c1", name: "bash" }])]);
		expect(paired.size).toBe(0);
		expect(paired.has("c1")).toBe(false);
	});

	test("two calls pair independently with their own results", () => {
		const r1 = result("c1", { content: "one" });
		const r2 = result("c2", { content: "two", isError: true });
		const paired = pairToolResults([assistant("a", [{ id: "c1", name: "bash" }, { id: "c2", name: "read" }]), r1, r2]);
		expect(paired.get("c1")).toBe(r1);
		expect(paired.get("c2")).toBe(r2);
		expect(paired.size).toBe(2);
	});

	test("a result whose id matches no call is absent — the orphan signal", () => {
		const paired = pairToolResults([assistant("a", [{ id: "c1", name: "bash" }]), result("ghost")]);
		expect(paired.size).toBe(0);
		expect(paired.has("ghost")).toBe(false);
	});

	test("a result without a toolCallId is never keyed", () => {
		expect(pairToolResults([result(undefined, { content: "x" })]).size).toBe(0);
	});

	test("the first result wins on a duplicate id", () => {
		const first = result("c1", { content: "first" });
		const second = result("c1", { content: "second" });
		const paired = pairToolResults([assistant("a", [{ id: "c1", name: "bash" }]), first, second]);
		expect(paired.get("c1")).toBe(first);
		expect(paired.size).toBe(1);
	});

	test("non-array and empty input give an empty Map", () => {
		expect(pairToolResults(null).size).toBe(0);
		expect(pairToolResults(undefined).size).toBe(0);
		expect(pairToolResults([]).size).toBe(0);
	});
});

describe("splitDiffLines", () => {
	test("the empty string — and non-strings — are no lines", () => {
		expect(splitDiffLines("")).toEqual([]);
		expect(splitDiffLines(null)).toEqual([]);
		expect(splitDiffLines(undefined)).toEqual([]);
		expect(splitDiffLines(42)).toEqual([]);
	});

	test("unified-diff marks: hunk header, context, removed, added", () => {
		expect(splitDiffLines("@@ -1,3 +1,4 @@\n ctx\n-old\n+new")).toEqual([
			{ mark: "@@", text: "@@ -1,3 +1,4 @@" },
			{ mark: " ", text: " ctx" },
			{ mark: "-", text: "-old" },
			{ mark: "+", text: "+new" },
		]);
	});

	test("+++ / --- file headers are context, not added/removed", () => {
		const marks = splitDiffLines("--- a.ts\n+++ b.ts\n+x").map((l: { mark: string }) => l.mark);
		expect(marks).toEqual([" ", " ", "+"]);
	});

	test("CRLF splits, and a trailing newline is a terminator, not a line", () => {
		const texts = splitDiffLines("+a\r\n+b\r\n").map((l: { text: string }) => l.text);
		expect(texts).toEqual(["+a", "+b"]);
	});

	test("an interior blank context line survives", () => {
		expect(splitDiffLines("+a\n\n+b")).toEqual([
			{ mark: "+", text: "+a" },
			{ mark: " ", text: "" },
			{ mark: "+", text: "+b" },
		]);
	});
});

// ---------------------------------------------------------------------------
// Shared fixtures (fixtures/*.json) — the same checked-in JSON the server-side
// suites (questionnaire/keys/branch .test.ts) read; test-only, never fetched
// or built into the SPA.
// ---------------------------------------------------------------------------

const qFixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "questionnaire.json"), "utf8")) as {
	questionsArgs: { questions: unknown[] };
	pendingEntries: TranscriptEntry[];
	answeredEntries: TranscriptEntry[];
	answers: { option?: number; other?: string }[];
};
const kFixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "keys.json"), "utf8")) as {
	cases: { name: string; questions: unknown[]; answers: { option?: number; other?: string }[]; expectedKeys: string[] }[];
};
const bFixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "branch.json"), "utf8")) as {
	entries: TranscriptEntry[];
	leafId: string;
	expectedActiveIds: string[];
	expectedCompactionIndex: number;
	cap: number;
	expectedCappedIds: string[];
};

describe("shared fixtures: questionnaire agreement (SPA detection vs the fixture's own arguments)", () => {
	test("findPendingQuestionnaire and parseQuestions agree on toolCallId and questions", () => {
		const pending = findPendingQuestionnaire(qFixture.pendingEntries);
		expect(pending).not.toBeNull();
		const parsed = parseQuestions(qFixture.questionsArgs);
		expect(parsed).not.toBeNull();
		const call = qFixture.pendingEntries.flatMap((e) => (e.kind === "message" && e.toolCalls ? e.toolCalls : []))[0]!;
		expect(pending!.toolCallId).toBe(call.id);
		expect(pending!.questions).toEqual(parsed);
	});

	test("the matching tool_result closes it: the answered fixture branch is not pending", () => {
		expect(findPendingQuestionnaire(qFixture.answeredEntries)).toBeNull();
	});
});

describe("shared fixtures: keys.json through the SPA validators", () => {
	test("every case's answers validate, and answerPayload round-trips them", () => {
		for (const c of kFixture.cases) {
			const qs = parseQuestions({ questions: c.questions });
			expect(qs, c.name).not.toBeNull();
			expect(validateAnswers(qs!, c.answers), c.name).toBeNull();
			expect(answerPayload(qs!, c.answers), c.name).toEqual(c.answers);
		}
	});
});

describe("shared fixtures: branch.json through boundaryFor (uncapped index → capped payload)", () => {
	test("the uncapped compaction index translates onto the capped slice", () => {
		const branch = activeBranch(bFixture.entries, bFixture.leafId);
		expect(branch.map((e) => e.id)).toEqual(bFixture.expectedActiveIds);
		const capped = capTail(branch, bFixture.cap);
		expect(capped.map((e) => e.id)).toEqual(bFixture.expectedCappedIds);
		const uncappedIndex = compactionBoundaryIndex(branch);
		expect(uncappedIndex).toBe(bFixture.expectedCompactionIndex);
		// The daemon ships the uncapped index against the capped slice: boundaryFor
		// must translate it onto the compaction's position in the served window.
		const compInCapped = capped.findIndex((e) => e.kind === "compaction");
		expect(compInCapped).toBeGreaterThanOrEqual(0);
		expect(boundaryFor(capped, uncappedIndex)).toEqual({ index: compInCapped, beforeWindow: false });
		expect(boundaryIndex(capped)).toBe(compInCapped);
	});

	test("a cap that cuts the marker off reports beforeWindow, not none", () => {
		const branch = activeBranch(bFixture.entries, bFixture.leafId);
		const capped = capTail(branch, bFixture.expectedCompactionIndex - 1); // the compaction falls off the head
		expect(boundaryFor(capped, bFixture.expectedCompactionIndex)).toEqual({ index: -1, beforeWindow: true });
	});
});
