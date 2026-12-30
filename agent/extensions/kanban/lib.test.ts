import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	HOSTS_SHOWN,
	type HostInfo,
	type Style,
	actionableCards,
	applyOp,
	buildProjection,
	cleanText,
	compactLines,
	decideSplit,
	describeOp,
	effectiveCwd,
	emptyState,
	findOnPath,
	paneCommand,
	formatCardList,
	KANBAN_COLUMNS,
	KanbanError,
	linkedRunIds,
	MAX_CARDS,
	MAX_TERMINAL_DIM,
	NUDGE_MOVE_TARGETS,
	nudgeFor,
	opFromParams,
	parseBoardArgs,
	parseColumn,
	parseCommand,
	parseProjection,
	parseSnapshot,
	PLAIN_STYLE,
	prepareToolArgs,
	reconstructFromEntries,
	renderBody,
	renderFrame,
	SETTLE_DISPOSITION,
	SETTLE_EXEMPT_COLUMNS,
	SETTLE_GUIDELINE,
	settleSignature,
	shellJoin,
	shellQuote,
	staleRuntimeOwner,
	STATE_ENTRY_TYPE,
	stateDigest,
	summarize,
	TOOL_NAME,
	type KanbanCommand,
	type KanbanOp,
	type KanbanState,
	type RunInfos,
	type SessionEntryLike,
	unwrapFreeText,
	unwrapQuotes,
} from "./lib.js";
import type { RemoteConfig } from "../lib/remote-config.js";
import type { TunnelStateName } from "../lib/tunnel-states.js";
import { EVIDENCE_TAIL_BYTES } from "../subagent-herdr/rundir.js";
import { eofBoundary, memoDecision, readLadder, readRunInfo, readRunInfos, REGION_CHUNK_BYTES, scanRegion } from "./runs.js";

const run = (...ops: KanbanOp[]): KanbanState => ops.reduce(applyOp, emptyState());

const board = (): KanbanState =>
	run(
		{ op: "add", titles: ["parse the header", "write the test", "wire the pane"] },
		{ op: "move", id: "k1", column: "in_progress" },
	);

const card = (s: KanbanState, id: string) => s.cards.find((c) => c.id === id)!;

const toolEntry = (state: unknown, extra: Record<string, unknown> = {}): SessionEntryLike => ({
	type: "message",
	message: { role: "toolResult", toolName: TOOL_NAME, details: { state }, ...extra },
});
const customEntry = (state: unknown): SessionEntryLike => ({ type: "custom", customType: STATE_ENTRY_TYPE, data: { state } });

describe("applyOp: add", () => {
	test("mints sequential ids into backlog and bumps revision once", () => {
		const s = run({ op: "add", titles: ["a", "b"] });
		expect(s.cards.map((c) => [c.id, c.column])).toEqual([
			["k1", "backlog"],
			["k2", "backlog"],
		]);
		expect(s.nextId).toBe(3);
		expect(s.revision).toBe(1);
	});

	test("ids are never reused after a drop", () => {
		const s = run({ op: "add", titles: ["a", "b"] }, { op: "drop", id: "k2" }, { op: "add", titles: ["c"] });
		expect(s.cards.map((c) => c.id)).toEqual(["k1", "k3"]);
	});

	test("accepts a starting column but refuses blocked (it needs a note)", () => {
		expect(run({ op: "add", titles: ["a"], column: "in_progress" }).cards[0]!.column).toBe("in_progress");
		expect(() => run({ op: "add", titles: ["a"], column: "blocked" })).toThrow(KanbanError);
	});

	test("trims, drops empty titles, refuses an all-empty add", () => {
		expect(run({ op: "add", titles: ["  a  ", "", "  "] }).cards.map((c) => c.title)).toEqual(["a"]);
		expect(() => run({ op: "add", titles: ["", " "] })).toThrow(KanbanError);
	});

	test("strips control bytes so a title cannot inject terminal escapes", () => {
		const s = run({ op: "add", titles: ["evil\x1b[2J\x1b]8;;x\x07 title\nline"] });
		expect(s.cards[0]!.title).not.toContain("\x1b");
		expect(s.cards[0]!.title).not.toContain("\n");
	});

	test("refuses past the card cap", () => {
		let s = emptyState();
		for (let i = 0; i < MAX_CARDS / 20; i++) s = applyOp(s, { op: "add", titles: Array.from({ length: 20 }, (_, j) => `t${i}-${j}`) });
		expect(s.cards.length).toBe(MAX_CARDS);
		expect(() => applyOp(s, { op: "add", titles: ["one more"] })).toThrow(/clear_done/);
		expect(s.cards.length).toBe(MAX_CARDS);
	});

	test("a snapshot past the card cap is not a valid board", () => {
		let s = emptyState();
		for (let i = 0; i < MAX_CARDS / 20; i++) s = applyOp(s, { op: "add", titles: Array.from({ length: 20 }, (_, j) => `t${i}-${j}`) });
		expect(parseSnapshot(s)).toBeDefined();
		const over = { ...s, cards: [...s.cards, { ...s.cards[0]!, id: `k${s.nextId}` }], nextId: s.nextId + 1 };
		expect(parseSnapshot(over)).toBeUndefined();
	});
});

describe("applyOp: move and note", () => {
	test("several cards may be in progress at once (no WIP limit)", () => {
		const s = run(
			{ op: "add", titles: ["a", "b", "c"] },
			{ op: "move", id: "k1", column: "in_progress" },
			{ op: "move", id: "k2", column: "in_progress" },
		);
		expect(s.cards.filter((c) => c.column === "in_progress").length).toBe(2);
	});

	test("blocked needs a note; leaving blocked drops the stale blocker note", () => {
		const s = board();
		expect(() => applyOp(s, { op: "move", id: "k2", column: "blocked" })).toThrow(/note/);
		const blocked = applyOp(s, { op: "move", id: "k2", column: "blocked", note: "waits on API key" });
		expect(blocked.cards.find((c) => c.id === "k2")!.note).toBe("waits on API key");
		const resumed = applyOp(blocked, { op: "move", id: "k2", column: "in_progress" });
		expect(resumed.cards.find((c) => c.id === "k2")!.note).toBeUndefined();
	});

	test("a move to the same column is refused unless it carries a note", () => {
		const s = board();
		expect(() => applyOp(s, { op: "move", id: "k1", column: "in_progress" })).toThrow(/already/);
		expect(applyOp(s, { op: "move", id: "k1", column: "in_progress", note: "half done" }).cards.find((c) => c.id === "k1")!.note).toBe(
			"half done",
		);
	});

	test("a blank note on move keeps the existing note instead of erasing it", () => {
		const noted = applyOp(board(), { op: "note", id: "k1", note: "evidence: 12 tests pass" });
		const moved = applyOp(noted, { op: "move", id: "k1", column: "review", note: "  " });
		expect(card(moved, "k1").note).toBe("evidence: 12 tests pass");
		expect(() => applyOp(noted, { op: "move", id: "k1", column: "in_progress", note: "" })).toThrow(/already/);
		expect(() => applyOp(board(), { op: "move", id: "k2", column: "blocked", note: " \u001b " })).toThrow(/note/);
	});

	test("a moved card goes to the end of the array (arrival order in its column)", () => {
		const s = applyOp(board(), { op: "move", id: "k2", column: "done", note: "tests pass" });
		expect(s.cards.map((c) => c.id)).toEqual(["k3", "k1", "k2"]);
	});

	test("note sets and clears; a blocked card keeps its note", () => {
		const s = applyOp(board(), { op: "note", id: "k1", note: "found the bug" });
		expect(card(s, "k1").note).toBe("found the bug");
		expect(card(applyOp(s, { op: "note", id: "k1", note: "" }), "k1").note).toBeUndefined();
		const blocked = applyOp(s, { op: "move", id: "k2", column: "blocked", note: "x" });
		expect(() => applyOp(blocked, { op: "note", id: "k2", note: " " })).toThrow(KanbanError);
	});

	test("unknown ids and columns are refused with the known ids named", () => {
		expect(() => applyOp(board(), { op: "move", id: "k9", column: "done" })).toThrow(/Existing ids: k2, k3, k1/);
		expect(() => applyOp(board(), { op: "move", id: "k1", column: "nope" as never })).toThrow(/Columns/);
	});
});

describe("applyOp: link, drop, clear_done, immutability", () => {
	test("links validated, deduplicated run ids; unlink removes them", () => {
		const s = applyOp(board(), { op: "link", id: "k1", runId: "sub-a3f1" });
		expect(card(s, "k1").runIds).toEqual(["sub-a3f1"]);
		expect(() => applyOp(s, { op: "link", id: "k1", runId: "sub-a3f1" })).toThrow(/already/);
		expect(() => applyOp(s, { op: "link", id: "k1", runId: "../../etc" })).toThrow(/run id/);
		expect(card(applyOp(s, { op: "unlink", id: "k1", runId: "sub-a3f1" }), "k1").runIds).toBeUndefined();
		expect(() => applyOp(s, { op: "unlink", id: "k1", runId: "sub-0000" })).toThrow(/not linked/);
	});

	test("clear_done removes done cards and refuses when there are none", () => {
		const s = applyOp(board(), { op: "move", id: "k2", column: "done" });
		expect(applyOp(s, { op: "clear_done" }).cards.map((c) => c.id).sort()).toEqual(["k1", "k3"]);
		expect(() => applyOp(board(), { op: "clear_done" })).toThrow(KanbanError);
	});

	test("never mutates the input snapshot", () => {
		const s = board();
		const frozen = JSON.stringify(s);
		applyOp(s, { op: "link", id: "k1", runId: "sub-a3f1" });
		applyOp(s, { op: "move", id: "k2", column: "done" });
		applyOp(s, { op: "drop", id: "k3" });
		expect(JSON.stringify(s)).toBe(frozen);
	});

	test("a refused op leaves revision and cards untouched", () => {
		const s = board();
		expect(() => applyOp(s, { op: "drop", id: "k42" })).toThrow();
		expect(stateDigest(s)).toBe(stateDigest(board()));
	});
});

describe("parseSnapshot", () => {
	test("round-trips a real state and returns a defensive copy", () => {
		const s = applyOp(board(), { op: "link", id: "k1", runId: "sub-a3f1" });
		const parsed = parseSnapshot(JSON.parse(JSON.stringify(s)))!;
		expect(stateDigest(parsed)).toBe(stateDigest(s));
		card(parsed, "k1").title = "changed";
		expect(card(s, "k1").title).toBe("parse the header");
	});

	test.each([
		["wrong schema", { ...board(), schemaVersion: 2 }],
		["non-array cards", { ...board(), cards: {} }],
		["id at or above nextId", { ...board(), nextId: 2 }],
		["duplicate id", { ...board(), cards: [board().cards[0], board().cards[0]] }],
		["unknown column", { ...board(), cards: [{ id: "k1", title: "x", column: "doing" }] }],
		["bad run id", { ...board(), cards: [{ id: "k1", title: "x", column: "backlog", runIds: ["../x"] }] }],
		["negative revision", { ...board(), revision: -1 }],
		["null", null],
	])("rejects %s", (_name, value) => {
		expect(parseSnapshot(value)).toBeUndefined();
	});
});

describe("reconstructFromEntries (branch replay)", () => {
	const s1 = run({ op: "add", titles: ["a"] });
	const s2 = applyOp(s1, { op: "move", id: "k1", column: "in_progress" });
	const s3 = applyOp(s2, { op: "move", id: "k1", column: "done" });

	test("empty branch is an empty board", () => {
		expect(reconstructFromEntries([])).toEqual(emptyState());
	});

	test("latest snapshot wins across tool results and custom entries", () => {
		expect(stateDigest(reconstructFromEntries([toolEntry(s1), customEntry(s2)]))).toBe(stateDigest(s2));
		expect(stateDigest(reconstructFromEntries([customEntry(s1), toolEntry(s2), customEntry(s3)]))).toBe(stateDigest(s3));
	});

	test("rewind/fork: a branch cut before a snapshot does not see it", () => {
		const full = [toolEntry(s1), { type: "message", message: { role: "user" } }, toolEntry(s2), customEntry(s3)];
		expect(stateDigest(reconstructFromEntries(full.slice(0, 2)))).toBe(stateDigest(s1)); // before the tool result
		expect(stateDigest(reconstructFromEntries(full.slice(0, 3)))).toBe(stateDigest(s2)); // before the custom entry
	});

	test("ignores errored results, other tools, other custom types and malformed snapshots", () => {
		const entries: SessionEntryLike[] = [
			toolEntry(s2),
			toolEntry(s3, { isError: true }),
			{ type: "message", message: { role: "toolResult", toolName: "todo", details: { state: s3 } } },
			{ type: "custom", customType: "other", data: { state: s3 } },
			customEntry({ ...s3, schemaVersion: 99 }),
		];
		expect(stateDigest(reconstructFromEntries(entries))).toBe(stateDigest(s2));
	});

	test("equal revisions with different content are told apart by the digest", () => {
		const a = run({ op: "add", titles: ["a"] });
		const b = run({ op: "add", titles: ["b"] });
		expect(a.revision).toBe(b.revision);
		expect(stateDigest(a)).not.toBe(stateDigest(b));
	});
});

describe("projection", () => {
	test("build → JSON → parse round-trips", () => {
		const p = buildProjection({ seq: 4, ownerPid: 123, sessionId: "abc", leafId: null, state: board(), generatedAt: "t" });
		expect(parseProjection(JSON.parse(JSON.stringify(p)))).toEqual(p);
	});

	test("rejects a malformed state or missing identity", () => {
		const p = buildProjection({ seq: 1, ownerPid: 1, sessionId: "s", leafId: "l", state: board() });
		expect(parseProjection({ ...p, state: { cards: [] } })).toBeUndefined();
		expect(parseProjection({ ...p, sessionId: 3 })).toBeUndefined();
		expect(parseProjection({ ...p, seq: 1.5 })).toBeUndefined();
	});
});

	test("cwd round-trips through JSON", () => {
		const p = buildProjection({ seq: 1, ownerPid: 1, sessionId: "s", leafId: null, state: board(), cwd: "/srv/dev" });
		expect(p.cwd).toBe("/srv/dev");
		expect(parseProjection(JSON.parse(JSON.stringify(p)))).toEqual(p);
	});

	test("no cwd: the projection carries no cwd key at all", () => {
		const p = buildProjection({ seq: 1, ownerPid: 1, sessionId: "s", leafId: null, state: board() });
		expect("cwd" in p).toBe(false);
		expect(parseProjection(JSON.parse(JSON.stringify(p)))).toEqual(p);
	});

	test("a cwd that is not a string rejects the projection", () => {
		const p = buildProjection({ seq: 1, ownerPid: 1, sessionId: "s", leafId: null, state: board(), cwd: "/srv/dev" });
		expect(parseProjection({ ...p, cwd: 7 })).toBeUndefined();
	});


const REMOTE_CFG: RemoteConfig = {
	default: "dev",
	hosts: { dev: { name: "dev", target: "user@dev" } },
	seedCwds: { dev: "/srv/dev" },
	localCwd: "/home/joe/pi",
	agentDir: "/home/joe/.pi/agent",
	projectPiDir: "/home/joe/pi/.pi",
};

describe("the effective cwd", () => {
	test("a remote session's cwd is its ENVIRONMENT host's seed cwd, not the local cwd", () => {
		expect(effectiveCwd(REMOTE_CFG, "/home/joe/pi", [], "dev")).toBe("/srv/dev");
	});

	test("no remote configuration: the local cwd", () => {
		expect(effectiveCwd(undefined, process.cwd(), [], undefined)).toBe(process.cwd());
	});

	test("a list-shaped config's board cwd is the merged default row's, not the local cwd (W6)", () => {
		// The list shape populates no seedCwds (the array branch returns {}): reading
		// the seed alone showed a remote session's row as the LOCAL cwd — the very
		// thing effectiveCwd exists to prevent. The merged row (the live mirror) is
		// the answer; the seed is only the legacy map's fallback.
		const listCfg: RemoteConfig = {
			default: "dev",
			hosts: { dev: { name: "dev", target: "user@dev" } },
			seedCwds: {},
			localCwd: "/home/joe/pi",
			agentDir: "/home/joe/.pi/agent",
			projectPiDir: "/home/joe/pi/.pi",
		};
		const rows: HostInfo[] = [{ name: "dev", remote: "user@dev", cwd: "/srv/live", state: "ready", liveSessions: 1 }];
		expect(effectiveCwd(listCfg, "/home/joe/pi", rows, "dev")).toBe("/srv/live");
		// No row yet (no live session published): the local cwd — never fabricated.
		expect(effectiveCwd(listCfg, "/home/joe/pi", [], "dev")).toBe("/home/joe/pi");
	});
	test("a LOCAL environment shows the local cwd even with a config (the bug the axis makes visible)", () => {
		// Before the environment axis, effectiveCwd showed the DEFAULT host's cwd
		// for every configured session — including one working locally. The required
		// envHost is the fix: undefined ⇒ localCwd, whatever the config says.
		expect(effectiveCwd(REMOTE_CFG, "/home/joe/pi", [], undefined)).toBe("/home/joe/pi");
	});

	test("the ENVIRONMENT's host's row answers — not the primary's", () => {
		const rows: HostInfo[] = [
			{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1 },
			{ name: "ops", remote: "user@ops", cwd: "/srv/ops", state: "ready", liveSessions: 1 },
		];
		expect(effectiveCwd(REMOTE_CFG, "/home/joe/pi", rows, "ops")).toBe("/srv/ops");
		// An environment name with no row and no seed: the local cwd, never fabricated.
		expect(effectiveCwd(REMOTE_CFG, "/home/joe/pi", rows, "ghost")).toBe("/home/joe/pi");
	});


});
describe("hosts in the projection", () => {
	test("hosts round-trip through JSON", () => {
		const hosts: HostInfo[] = [
			{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", version: "0.2.0", liveSessions: 1 },
			{ name: "prod", remote: "user@prod", cwd: "/srv/prod", state: "down", detail: "connection refused", liveSessions: 2 },
		];
		const p = buildProjection({ seq: 1, ownerPid: 1, sessionId: "s", leafId: null, state: board(), hosts });
		expect(p.hosts).toEqual(hosts);
		expect(parseProjection(JSON.parse(JSON.stringify(p)))).toEqual(p);
	});

	test("the (here) mark round-trips through JSON; a non-boolean drops the row", () => {
		const hosts: HostInfo[] = [{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1, here: true }];
		const p = buildProjection({ seq: 1, ownerPid: 1, sessionId: "s", leafId: null, state: board(), hosts });
		expect(p.hosts).toEqual(hosts);
		expect(parseProjection(JSON.parse(JSON.stringify(p)))).toEqual(p);
		// The validation: `here` present and not a boolean drops the row.
		const bad = buildProjection({
			seq: 1,
			ownerPid: 1,
			sessionId: "s",
			leafId: null,
			state: board(),
			hosts: [
				{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1, here: true },
				{ name: "bad", remote: "user@bad", cwd: "/srv/bad", state: "ready", liveSessions: 1, here: "yes" } as unknown as HostInfo,
			],
		});
		const parsed = parseProjection(JSON.parse(JSON.stringify(bad)))?.hosts;
		expect(parsed).toEqual(hosts);
	});

	test("a malformed host row is dropped and the rest kept", () => {
		const p = buildProjection({
			seq: 1,
			ownerPid: 1,
			sessionId: "s",
			leafId: null,
			state: board(),
			hosts: [
				{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1 },
				// No remote: the row is not a row (cwd is optional — a display mirror).
				{ name: "half", state: "ready", liveSessions: 1 } as unknown as HostInfo,
				// A state the grammar does not know.
				{ name: "ghost", remote: "user@ghost", cwd: "/srv/ghost", state: "exploded" as unknown as TunnelStateName, liveSessions: 1 },
			],
		});
		const parsed = parseProjection(JSON.parse(JSON.stringify(p)))?.hosts;
		expect(parsed).toEqual([{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1 }]);
	});

	test("a liveSessions that is not an integer drops the row; an absent one defaults to 1", () => {
		const p = buildProjection({
			seq: 1,
			ownerPid: 1,
			sessionId: "s",
			leafId: null,
			state: board(),
			hosts: [
				{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1 },
				{ name: "counted", remote: "user@c", cwd: "/srv/c", state: "ready", liveSessions: 1.5 },
				{ name: "uncounted", remote: "user@u", cwd: "/srv/u", state: "ready" } as unknown as HostInfo,
			],
		});
		const raw = JSON.parse(JSON.stringify(p)) as { hosts?: Record<string, unknown>[] };
		// The non-integer count drops its own row; the absent one survives with the default.
		expect(parseProjection(raw)?.hosts).toEqual([
			{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1 },
			{ name: "uncounted", remote: "user@u", cwd: "/srv/u", state: "ready", liveSessions: 1 },
		]);
	expect(parseProjection({ ...raw, hosts: [{ name: "x", remote: "user@x", cwd: "/srv/x", state: "ready" }] })?.hosts).toEqual([
			{ name: "x", remote: "user@x", cwd: "/srv/x", state: "ready", liveSessions: 1 },
		]);
	});

	test("no hosts: the projection carries no hosts key at all", () => {
		const p = buildProjection({ seq: 1, ownerPid: 1, sessionId: "s", leafId: null, state: board() });
		expect("hosts" in p).toBe(false);
		expect(parseProjection(JSON.parse(JSON.stringify(p)))).toEqual(p);
	});
});

/** A Style that marks its tone, so a colour assertion is a string assertion. */
const MARKED: Style = {
	fg: (tone, text) => `[${tone}]${text}[/]`,
	bold: (text) => `**${text}**`,
};

const TWO_HOSTS: HostInfo[] = [
	{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", version: "0.2.0", liveSessions: 1 },
	{ name: "prod", remote: "user@prod", cwd: "/srv/prod", state: "down", detail: "connection refused", liveSessions: 2 },
];

describe("hosts render", () => {
	test("the Hosts section is drawn above Changed Files, toned by state", () => {
		const f = renderFrame(
			{
				state: board(),
				runs: {},
				width: 80,
				height: 24,
				scroll: 0,
				hosts: TWO_HOSTS,
				changedFiles: [{ path: "a.ts", status: "modified", added: 1, removed: 0, binary: false }],
			},
			MARKED,
		);
		const text = f.lines.join("\n");
		const hostsAt = text.indexOf("[heading]Hosts[/]");
		expect(hostsAt).toBeGreaterThan(-1);
		expect(text.indexOf("Changed Files")).toBeGreaterThan(hostsAt);
		expect(text).toContain("**[heading]Hosts[/]**[dim] (2)[/]");
		expect(text).toContain("dev  [success]ready[/] 0.2.0");
		// `liveSessions` is rendered (×N over one): a count nothing draws is a claim
		// nothing reads, so the pin is the drawing.
		expect(text).toContain("prod  [error]down[/] ×2: connection refused");
	});

	test("no Hosts section without hosts — undefined and [] alike", () => {
		const frame = (hosts: HostInfo[] | undefined): string =>
			renderFrame({ state: board(), runs: {}, width: 80, height: 24, scroll: 0, ...(hosts ? { hosts } : {}) }, MARKED).lines.join("\n");
		expect(frame(undefined)).not.toContain("Hosts");
		expect(frame([])).not.toContain("Hosts");
	});

	test("the (here) mark rides the current environment's row (decision 3)", () => {
		const hosts: HostInfo[] = [
			{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1, here: true },
			{ name: "prod", remote: "user@prod", cwd: "/srv/prod", state: "ready", liveSessions: 1 },
		];
		const text = renderFrame({ state: board(), runs: {}, width: 80, height: 24, scroll: 0, hosts }, PLAIN_STYLE).lines.join("\n");
		expect(text).toContain("dev  ready (here)");
		expect(text).not.toContain("prod  ready (here)");
	});

	test("no line exceeds the width, however long the detail", () => {
		const f = renderFrame(
			{
				state: board(),
				runs: {},
				width: 20,
				height: 20,
				scroll: 0,
				hosts: [{ name: "a-very-long-host-name", remote: "user@h", cwd: "/srv/h", state: "down", detail: "x".repeat(200), liveSessions: 1 }],
			},
			PLAIN_STYLE,
		);
		for (const line of f.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
		expect(f.lines.join("\n")).toContain("Hosts (1)");
	});

	test("control characters in a name or a detail cannot inject escapes", () => {
		const f = renderFrame(
			{
				state: board(),
				runs: {},
				width: 80,
				height: 24,
				scroll: 0,
				hosts: [{ name: "dev\u001b[31m", remote: "user@dev", cwd: "/srv/dev", state: "down", detail: "a\trefused\u001b]0;x\u0007", liveSessions: 1 }],
			},
			PLAIN_STYLE,
		);
		const text = f.lines.join("\n");
		expect(text).not.toContain("\u001b");
		expect(text).toContain("dev [31m  down: a refused ]0;x");
	});

	test("a wire-supplied version is cleaned, and more than one live session renders ×N", () => {
		const f = renderFrame(
			{
				state: board(),
				runs: {},
				width: 80,
				height: 24,
				scroll: 0,
				hosts: [
					{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", version: "9.9\u0007", liveSessions: 1 },
					{ name: "prod", remote: "user@prod", cwd: "/srv/prod", state: "down", detail: "refused", liveSessions: 3 },
				],
			},
			MARKED,
		);
		const text = f.lines.join("\n");
		expect(text).not.toContain("\u001b");
		expect(text).toContain("dev  [success]ready[/] 9.9");
		expect(text).toContain("prod  [error]down[/] ×3");
	});

	test(`more than ${HOSTS_SHOWN} hosts collapse into a "+k more" line`, () => {
		const hosts: HostInfo[] = Array.from({ length: HOSTS_SHOWN + 3 }, (_unused, i) => ({
			name: `h${i}`,
			remote: `user@h${i}`,
			cwd: `/srv/h${i}`,
			state: "ready" as const,
			liveSessions: 1,
		}));
		const text = renderFrame({ state: board(), runs: {}, width: 80, height: 40, scroll: 0, hosts }, PLAIN_STYLE).lines.join("\n");
		expect(text).toContain("Hosts (9)");
		expect(text).toContain("+3 more");
		expect(text.match(/h\d  ready/g)).toHaveLength(HOSTS_SHOWN);
	});

	test("compactLines summarises the hosts after its title", () => {
		const lines = compactLines(board(), {}, 80, MARKED, 8, TWO_HOSTS);
		expect(lines[0]).toContain("Kanban");
		expect(lines[1]).toContain("hosts: dev ready 0.2.0 · prod down ×2");
		expect(compactLines(board(), {}, 80, MARKED, 8)).not.toContain("hosts:");
	});

	test("the compact host summary leaves the (here) mark out", () => {
		const hosts: HostInfo[] = [{ name: "dev", remote: "user@dev", cwd: "/srv/dev", state: "ready", liveSessions: 1, here: true }];
		const text = compactLines(board(), {}, 80, PLAIN_STYLE, 8, hosts).join("\n");
		expect(text).toContain("hosts: dev ready");
		expect(text).not.toContain("(here)");
	});
});

describe("settle guard", () => {
	const delegated = (): KanbanState =>
		run(
			{ op: "add", titles: ["implement", "write docs", "verify"] },
			{ op: "move", id: "k1", column: "in_progress" },
			{ op: "link", id: "k1", runId: "sub-0001" },
		);
	const running: RunInfos = { "sub-0001": { status: "running", agent: "worker" } };
	const finished: RunInfos = { "sub-0001": { status: "done", agent: "worker" } };

	test("a card waiting on a running run is exempt, and so is the backlog queued behind it", () => {
		expect(actionableCards(delegated(), running)).toEqual([]);
		expect(nudgeFor(delegated(), running)).toBeUndefined();
	});

	test("once the run finishes, the card and the backlog need attention", () => {
		expect(actionableCards(delegated(), finished).map((c) => c.id).sort()).toEqual(["k1", "k2", "k3"]);
	});

	test("an in-progress card with no running run is never exempt", () => {
		const s = applyOp(delegated(), { op: "move", id: "k2", column: "in_progress" });
		expect(actionableCards(s, running).map((c) => c.id)).toEqual(["k2"]);
	});

	test("missing/unknown status does not exempt", () => {
		expect(actionableCards(delegated(), {}).map((c) => c.id)).toContain("k1");
	});

	test("blocked and done are accounted for", () => {
		const s = run(
			{ op: "add", titles: ["a", "b"] },
			{ op: "move", id: "k1", column: "blocked", note: "user decision" },
			{ op: "move", id: "k2", column: "done" },
		);
		expect(nudgeFor(s, {})).toBeUndefined();
	});

	test("review is accounted for only while something else is waiting", () => {
		// `dynamic-prompt.ts`'s `## Kanban Board` lists the accounted dispositions and omits
		// `review` on purpose, and agent/extensions/kanban/AGENTS.md requires that list to stay a subset of
		// `actionableCards`' exemptions. This is the source of that claim: a `review` card is
		// counted while nothing is waiting, so moving a card to `review` does not settle the
		// turn — it is the one disposition `nudgeFor`'s own text offers that this guard does
		// not exempt, which is why the prompt must not list it.
		const toReview = run(
			{ op: "add", titles: ["a"] },
			{ op: "move", id: "k1", column: "review" },
		);
		expect(actionableCards(toReview, {}).map((c) => c.id)).toEqual(["k1"]);
		expect(nudgeFor(toReview, {})).toBeDefined();
		// With a sibling waiting on a running run it is exempt — the only condition under
		// which `review` settles a turn.
		const waiting = run(
			{ op: "add", titles: ["a", "b"] },
			{ op: "move", id: "k1", column: "review" },
			{ op: "move", id: "k2", column: "in_progress" },
			{ op: "link", id: "k2", runId: "sub-0001" },
		);
		expect(actionableCards(waiting, running)).toEqual([]);
	});

	test("the signature re-arms when a linked run changes status", () => {
		expect(settleSignature(delegated(), running)).not.toBe(settleSignature(delegated(), finished));
		expect(nudgeFor(delegated(), finished)!.signature).toBe(settleSignature(delegated(), finished));
	});

	test("the nudge names cards, flags finished runs and forbids gaming", () => {
		const text = nudgeFor(delegated(), finished)!.text;
		expect(text).toContain("k1");
		expect(text).toContain("collect their results");
		expect(text).toContain("Never move a card just to clear this message");
		// The offered dispositions must match `actionableCards`: a column the guard
		// counts while nothing is waiting may not be offered flat — that wording
		// told the model to perform the shuffle this same sentence forbids.
		for (const col of NUDGE_MOVE_TARGETS) {
			if (SETTLE_DISPOSITION[col] === "owes-unless-board-waiting") {
				expect(text).toContain(`to ${col} only while another card is waiting`);
				expect(text).toContain(`a ${col} card is counted otherwise`);
			} else {
				expect(SETTLE_DISPOSITION[col]).toBe("exempt");
				expect(text).toContain(`to ${col}`);
				expect(text).not.toContain(`to ${col} only while`);
			}
		}
	});

	test("the settle guideline names exactly the exempt columns", () => {
		const named = KANBAN_COLUMNS.filter((c) => SETTLE_GUIDELINE.includes(c));
		expect([...named].sort()).toEqual([...SETTLE_EXEMPT_COLUMNS].sort());
	});

	test("actionableCards over column × own run status × another card waiting", () => {
		// The expectation is a hand-written predicate, NOT the table: it is the
		// behaviour the table must reproduce, so a table edit that changes it fails here.
		const ownStatuses = ["none", "running", "done", "failed", "cancelled", "unknown"] as const;
		const others = ["none", "in_progress-running", "done-running"] as const;
		for (const col of KANBAN_COLUMNS) {
			for (const own of ownStatuses) {
				for (const other of others) {
					const ops: KanbanOp[] = [{ op: "add", titles: other === "none" ? ["a"] : ["a", "b"] }];
					if (col !== "backlog") ops.push({ op: "move", id: "k1", column: col, ...(col === "blocked" ? { note: "waits" } : {}) });
					const runs: Record<string, RunInfos[string]> = {};
					if (own !== "none") {
						ops.push({ op: "link", id: "k1", runId: "sub-0001" });
						if (own !== "unknown") runs["sub-0001"] = { status: own };
					}
					if (other !== "none") {
						ops.push({ op: "move", id: "k2", column: other === "done-running" ? "done" : "in_progress" });
						ops.push({ op: "link", id: "k2", runId: "sub-0002" });
						runs["sub-0002"] = { status: "running" };
					}
					const otherWaitingNotDone = other === "in_progress-running";
					const expected =
						col === "done" || col === "blocked"
							? false
							: own === "running"
								? false
								: col === "in_progress"
									? true
									: !otherWaitingNotDone;
					const got = actionableCards(run(...ops), runs).some((c) => c.id === "k1");
					expect({ col, own, other, actionable: got }).toEqual({ col, own, other, actionable: expected });
				}
			}
		}
	});

	test("linkedRunIds skips done cards", () => {
		const s = applyOp(delegated(), { op: "move", id: "k1", column: "done" });
		expect(linkedRunIds(s)).toEqual([]);
		expect(linkedRunIds(delegated())).toEqual(["sub-0001"]);
	});
});

describe("text", () => {
	test("summarize is terse and empty-safe", () => {
		expect(summarize(emptyState())).toBe("Board is empty.");
		expect(summarize(board())).toBe("0/3 done · 1 in progress · 2 backlog");
	});

	test("describeOp names the new ids an add minted", () => {
		const before = board();
		const op: KanbanOp = { op: "add", titles: ["x", "y"] };
		expect(describeOp(before, applyOp(before, op), op)).toBe('Added k4 "x", k5 "y" to backlog.');
	});

	test("formatCardList groups by column with run statuses", () => {
		const s = applyOp(board(), { op: "link", id: "k1", runId: "sub-a3f1" });
		const text = formatCardList(s, { "sub-a3f1": { status: "running" } });
		expect(text).toContain("In progress (1)");
		expect(text).toContain("[sub-a3f1 running]");
	});
});

describe("layout", () => {
	const wide = "漢字のタイトル 🚀 emoji and a very long title that will need wrapping across lines";
	const busy = (): KanbanState =>
		run(
			{ op: "add", titles: [wide, "short", "another"] },
			{ op: "move", id: "k1", column: "in_progress", note: "a note that is quite long as well, long enough to wrap" },
			{ op: "link", id: "k1", runId: "sub-a3f1" },
			{ op: "move", id: "k2", column: "blocked", note: "waits" },
		);
	const runs: RunInfos = { "sub-a3f1": { status: "running", agent: "worker" } };

	test.each([1, 4, 12, 20, 36, 60, 80, 120, 140, 200])("every body line fits width %i", (width) => {
		for (const line of renderBody(busy(), runs, width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	});

	test.each([
		[40, 10],
		[75, 69],
		[140, 20],
		[30, 3],
		[10, 1],
	])("frame %ix%i fits exactly", (width, height) => {
		const f = renderFrame({ state: busy(), runs, width, height, scroll: 0 });
		expect(f.lines.length).toBeLessThanOrEqual(height);
		for (const line of f.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	});

	test("narrow panes stack, wide panes go side by side", () => {
		const narrow = renderBody(busy(), runs, 70).join("\n");
		expect(narrow).toContain("IN PROGRESS 1");
		expect(narrow).not.toContain("│");
		const wideBody = renderBody(busy(), runs, 140).join("\n");
		expect(wideBody).toContain("│");
		expect(wideBody).toContain("BACKLOG");
	});

	test("scroll is clamped and reported", () => {
		let s = emptyState();
		s = applyOp(s, { op: "add", titles: Array.from({ length: 20 }, (_, i) => `card ${i}`) });
		const f = renderFrame({ state: s, runs: {}, width: 40, height: 10, scroll: 999 });
		expect(f.scroll).toBe(f.maxScroll);
		expect(f.maxScroll).toBeGreaterThan(0);
		expect(f.lines.at(-1)).toContain("q close");
	});

	test("the frame reports its page size: the body rows, which shrink by one under a banner", () => {
		let s = emptyState();
		s = applyOp(s, { op: "add", titles: Array.from({ length: 20 }, (_, i) => `card ${i}`) });
		const plain = renderFrame({ state: s, runs: {}, width: 40, height: 12, scroll: 0 });
		const banner = renderFrame({ state: s, runs: {}, width: 40, height: 12, scroll: 0, banner: "stale" });
		expect(plain.room).toBe(12 - 2 - 1);
		expect(banner.room).toBe(plain.room - 1);
		expect(plain.lines.length).toBe(12);
	});

	test("a non-finite scroll falls back to the top instead of blanking the body", () => {
		const f = renderFrame({ state: board(), runs: {}, width: 40, height: 20, scroll: Number.NaN });
		expect(f.scroll).toBe(0);
		expect(f.lines.join("\n")).toContain("k1");
	});

	test("foreign text in the header and run badges cannot inject escapes", () => {
		const evil = "nm\u001b]0;HIJACKED\u0007\u001b[2J";
		const s = applyOp(board(), { op: "link", id: "k1", runId: "sub-a3f1" });
		const f = renderFrame({ state: s, runs: { "sub-a3f1": { status: "running", agent: evil } }, width: 80, height: 30, scroll: 0, label: evil });
		const out = f.lines.join("\n");
		expect(out).not.toContain("\u001b");
		expect(out).not.toContain("\u0007");
		expect(out).toContain("HIJACKED"); // degraded to harmless visible text
	});

	test("the header carries the cwd after the session label, remote or local", () => {
		// Wide: MARKED's `[dim]` tags are literal characters the width check counts.
		const remote = renderFrame({ state: board(), runs: {}, width: 200, height: 24, scroll: 0, label: "my session", cwd: "/srv/dev" }, MARKED).lines[0]!;
		expect(remote).toContain("[dim] · my session[/][dim] · cwd: /srv/dev[/]");
		// A local session shows the local cwd in the same slot: `process.cwd()` when
		// no remote configuration exists.
		const local = renderFrame({ state: board(), runs: {}, width: 200, height: 24, scroll: 0, cwd: process.cwd() }, PLAIN_STYLE).lines[0]!;
		expect(local).toContain(`· cwd: ${process.cwd()}`);
		const none = renderFrame({ state: board(), runs: {}, width: 80, height: 24, scroll: 0, label: "my session" }, PLAIN_STYLE).lines[0]!;
		expect(none).not.toContain("cwd");
	});

	test("a long or escape-bearing cwd stays one bounded line", () => {
		const f = renderFrame({ state: emptyState(), runs: {}, width: 60, height: 24, scroll: 0, cwd: `/srv/${"x".repeat(200)}` }, PLAIN_STYLE);
		for (const line of f.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		expect(f.lines[0]).toContain("cwd:");
		const dirty = renderFrame({ state: board(), runs: {}, width: 80, height: 24, scroll: 0, cwd: "/srv/de\u001b[31m v\t2" }, PLAIN_STYLE).lines[0]!;
		expect(dirty).not.toContain("\u001b");
		expect(dirty).toContain("· cwd: /srv/de [31m v 2");
	});

	test("waiting and banner states render", () => {
		expect(renderFrame({ state: undefined, runs: {}, width: 40, height: 5, scroll: 0 }).lines.join("\n")).toContain("Waiting for pi");
		expect(renderFrame({ state: board(), runs: {}, width: 40, height: 6, scroll: 0, banner: "stale" }).lines[1]).toContain("stale");
	});

	test("a finished linked run on an in-progress card shows the attention badge", () => {
		expect(renderBody(busy(), { "sub-a3f1": { status: "done" } }, 60).join("\n")).toContain("collect results");
	});

	test("compact widget lines list open cards first and fit", () => {
		const lines = compactLines(busy(), runs, 50, PLAIN_STYLE);
		expect(lines[0]).toContain("Kanban");
		expect(lines[1]).toContain("k1");
		for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(50);
		expect(compactLines(emptyState(), {}, 50, PLAIN_STYLE)).toEqual([]);
	});
});

describe("decideSplit", () => {
	test("wide panes split right, keeping pi ≥ 80 columns", () => {
		const d = decideSplit({ width: 251, height: 69 });
		expect(d.kind).toBe("right");
		if (d.kind === "right") expect(Math.round(251 * d.ratio)).toBeGreaterThanOrEqual(80);
	});

	test("the 116/117 boundary", () => {
		expect(decideSplit({ width: 116, height: 20 }).kind).toBe("right");
		expect(decideSplit({ width: 115, height: 40 }).kind).toBe("down");
	});

	test("too small for either is none", () => {
		expect(decideSplit({ width: 100, height: 20 }).kind).toBe("none");
		expect(decideSplit({ width: Number.NaN, height: 40 }).kind).toBe("none");
	});
});

// The quoting under test is POSIX `sh` semantics (single-quote escaping), so it
// can only be round-tripped where a POSIX shell exists. On Windows `/bin/sh` is
// absent from bun's PATH, so these skip rather than fail; the PowerShell twin
// (powershellQuote) is covered by the platform-tagged paneCommand tests.
const sh = process.platform === "win32" ? undefined : "/bin/sh";
describe("shell quoting", () => {
	test.each(["plain", "with space", "it's", "$HOME", "`id`", "a\nb", "", "--flag=x"]).skipIf(!sh)("round-trips %p through sh", (value) => {
		const out = execFileSync(sh!, ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf-8" });
		expect(out).toBe(value);
	});

	test.skipIf(!sh)("join quotes each argument independently", () => {
		const out = execFileSync(sh!, ["-c", `printf '[%s]' ${shellJoin(["a b", "c'd", "e"])}`], { encoding: "utf-8" });
		expect(out).toBe("[a b][c'd][e]");
	});
});

describe("findOnPath", () => {
	test("searches PATH in order, then extras", () => {
		const has = new Set(["/b/bun", "/x/bun"]);
		expect(findOnPath("bun", "/a:/b:/c", (p) => has.has(p), [], "linux")).toBe("/b/bun");
		expect(findOnPath("bun", "/a", (p) => has.has(p), ["/x/bun"], "linux")).toBe("/x/bun");
		expect(findOnPath("bun", undefined, () => false)).toBeUndefined();
	});
	test("posix PATH on linux is unchanged", () => {
		expect(findOnPath("bun", "/a:/b", (p) => p === "/b/bun", [], "linux")).toBe("/b/bun");
	});
	test("windows: ';' separator, drive letters, PATHEXT", () => {
		const want = String.raw`C:\Users\me\.bun\bin\bun.exe`;
		const pathEnv = String.raw`C:\Windows;C:\Users\me\.bun\bin` + "\\"; // trailing separator is stripped
		expect(findOnPath("bun", pathEnv, (p) => p === want, [], "win32", ".COM;.EXE")).toBe(want);
		expect(findOnPath("bun", "", (p) => p === "D:/x/bun.exe", ["D:/x/bun"], "win32", ".EXE")).toBe("D:/x/bun.exe");
	});
});

describe("parseCommand / opFromParams / parseColumn", () => {
	test("columns accept human aliases", () => {
		expect(parseColumn("in-progress")).toBe("in_progress");
		expect(parseColumn("WIP")).toBe("in_progress");
		expect(parseColumn("todo")).toBe("backlog");
		expect(parseColumn("nope")).toBeUndefined();
	});

	test("subcommands", () => {
		// Bare /kanban is what a user types to get the board back after closing it.
		expect(parseCommand("")).toEqual({ kind: "default" });
		expect(parseCommand("   ")).toEqual({ kind: "default" });
		expect(parseCommand("show")).toEqual({ kind: "show" });
		expect(parseCommand("open")).toEqual({ kind: "open" });
		expect(parseCommand("restart")).toEqual({ kind: "restart" });
		expect(parseCommand("add write the docs")).toEqual({ kind: "op", op: { op: "add", titles: ["write the docs"] } });
		expect(parseCommand("move k2 in-progress")).toEqual({ kind: "op", op: { op: "move", id: "k2", column: "in_progress" } });
		expect(parseCommand("move k2 blocked waits on the user")).toEqual({
			kind: "op",
			op: { op: "move", id: "k2", column: "blocked", note: "waits on the user" },
		});
		expect(parseCommand("clear-done")).toEqual({ kind: "op", op: { op: "clear_done" } });
		expect(parseCommand("move k2").kind).toBe("error");
		expect(parseCommand("move k2 sideways").kind).toBe("error");
		expect(parseCommand("frobnicate").kind).toBe("error");
	});

	test("opFromParams refuses missing fields", () => {
		expect(() => opFromParams({ op: "move", id: "k1" })).toThrow(/column/);
		expect(() => opFromParams({ op: "link", id: "k1" })).toThrow(/run_id/);
		expect(() => opFromParams({ op: "add" })).toThrow(/titles/);
		expect(opFromParams({ op: "move", id: "k1", column: "review" })).toEqual({ op: "move", id: "k1", column: "review" });
	});

	test("unwrapQuotes peels a wrapping quote pair, and only that", () => {
		expect(unwrapQuotes('"k3"')).toBe("k3");
		expect(unwrapQuotes("'k3'")).toBe("k3");
		expect(unwrapQuotes("`k3`")).toBe("k3");
		expect(unwrapQuotes("\u201ck3\u201d")).toBe("k3");
		expect(unwrapQuotes('\\"k3\\"')).toBe("k3"); // the doubled escape
		expect(unwrapQuotes("\"'k3'\"")).toBe("k3"); // two layers
		expect(unwrapQuotes('  "k3"  ')).toBe("k3");
		expect(unwrapQuotes("'k3")).toBe("'k3"); // one-sided, so not a pair
		expect(unwrapQuotes('\\"k3"')).toBe('\\"k3"'); // the ends disagree about the escape form
		expect(unwrapQuotes('"k3\\"')).toBe('"k3\\"');
		expect(unwrapQuotes('""')).toBe('""'); // a bare pair is content: the two quote characters, not ""
		expect(unwrapQuotes("''")).toBe("''"); // so `note: "''"` does not clear a note either
		expect(unwrapQuotes("``")).toBe("``");
		expect(unwrapQuotes('the "thing" name')).toBe('the "thing" name'); // interior quotes are content
	});

	test("QUOTE_UNWRAP_MAX bounds the peel instead of carving the value away", () => {
		expect(unwrapQuotes('"""k3"""')).toBe("k3"); // three layers, all of them wrappers
		// Four layers: the loop stops at the cap, so a pair is left over rather than
		// the value being sliced down by a peel that trusted its own input.
		expect(unwrapQuotes('""""k3""""')).toBe('"k3"');
	});

	test("unwrapFreeText peels only a wrapper it can vouch for", () => {
		expect(unwrapFreeText('"ship it"')).toBe("ship it");
		expect(unwrapFreeText('\\"tests green\\"')).toBe("tests green"); // the doubled escape
		expect(unwrapFreeText('"yes" or "no"')).toBe('"yes" or "no"'); // the head quote is content
		expect(unwrapFreeText('"a" and "b"')).toBe('"a" and "b"');
		expect(unwrapFreeText('"it\'s"')).toBe('"it\'s"'); // a quote of another style inside
		expect(unwrapFreeText("''")).toBe("''"); // a bare pair is content, as in unwrapQuotes
		expect(unwrapFreeText('""')).toBe('""'); // so is a double-quote pair: the two characters, not ""
		expect(unwrapFreeText("``")).toBe("``"); // and a backtick pair
		expect(unwrapFreeText('  "ship it"  ')).toBe("ship it"); // trimmed like the token policy
	});

	test("opFromParams unwraps every string parameter", () => {
		expect(opFromParams({ op: "drop", id: '"k16"' })).toEqual({ op: "drop", id: "k16" });
		expect(opFromParams({ op: "drop", id: '\\"k16\\"' })).toEqual({ op: "drop", id: "k16" });
		expect(opFromParams({ op: "move", id: "k2", column: '"done"' })).toEqual({ op: "move", id: "k2", column: "done" });
		expect(opFromParams({ op: "move", id: "k2", column: "done", note: '"tests green"' })).toEqual({
			op: "move",
			id: "k2",
			column: "done",
			note: "tests green",
		});
		expect(opFromParams({ op: "add", titles: ['"write the docs"', "ship it"] })).toEqual({
			op: "add",
			titles: ["write the docs", "ship it"],
		});
		expect(opFromParams({ op: "link", id: "k1", run_id: '"sub-abcd"' })).toEqual({ op: "link", id: "k1", runId: "sub-abcd" });
		expect(opFromParams({ op: "unlink", id: "k1", run_id: '"sub-abcd"' })).toEqual({
			op: "unlink",
			id: "k1",
			runId: "sub-abcd",
		});
		// Free text is not cut open: the outer pair here is indistinguishable from
		// content, so the value is returned as sent and keeps its quotes. This is the
		// deliberate `unwrapFreeText` choice — a mangled title is what gets stored,
		// drawn and persisted, a redundant pair of quotes is only ever cosmetic. (The
		// aggressive peel that used to happen here was dropped on purpose.)
		expect(opFromParams({ op: "rename", id: "k1", title: '"the "thing" name"' })).toEqual({
			op: "rename",
			id: "k1",
			title: '"the "thing" name"',
		});
		// Presence semantics are untouched: an explicit empty note is still explicit.
		expect(opFromParams({ op: "note", id: "k1", note: "" })).toEqual({ op: "note", id: "k1", note: "" });
		expect(opFromParams({ op: "move", id: "k2", column: "blocked", note: "" })).toEqual({
			op: "move",
			id: "k2",
			column: "blocked",
			note: "",
		});
		expect(opFromParams({ op: "move", id: "k2", column: "blocked" })).toEqual({ op: "move", id: "k2", column: "blocked" });
		// The load-bearing case, and the one the token path cannot pin: `note` is free text,
		// so a bare pair is content and `note: '""'` must store the two quote characters
		// rather than read as the `''` the tool description promises for clearing.
		const quotedNote = applyOp(board(), opFromParams({ op: "note", id: "k1", note: '""' }));
		expect(quotedNote.cards.find((c) => c.id === "k1")?.note).toBe('""');
		// The `needs x` refusals fire on the unwrapped value.
		expect(() => opFromParams({ op: "drop", id: "   " })).toThrow(/needs `id`/);
		expect(() => opFromParams({ op: "move", id: "k1", column: '" "' })).toThrow(/needs `column`/);
		expect(() => opFromParams({ op: "link", id: "k1", run_id: '" "' })).toThrow(/needs `run_id`/);
		expect(() => opFromParams({ op: "rename", id: "k1", title: '" "' })).toThrow(/needs `title`/);
		// A bare pair is content, so it is not "missing": the value reaches the op and is refused there.
		expect(() => opFromParams({ op: "move", id: "k1", column: '""' })).toThrow(/Unknown column/);
		// `add`'s optional column is a token field, so the aggressive peel applies.
		expect(opFromParams({ op: "add", titles: ["t"], column: '"done"' })).toEqual({ op: "add", titles: ["t"], column: "done" });
		// An explicitly-sent blank column refuses, like `move`'s does — it must not fall
		// through to the backlog default. Both forms of "blank after repair" are pinned:
		// `'" "'` is what a quoted space reaches this seam as, and `""` is what the shim
		// hands pi once it has peeled and trimmed that same token.
		expect(() => opFromParams({ op: "add", titles: ["t"], column: '" "' })).toThrow(/needs `column`/);
		expect(() => opFromParams({ op: "add", titles: ["t"], column: "" })).toThrow(/needs `column`/);
		// Absent is still absent, and still backlog.
		expect(opFromParams({ op: "add", titles: ["t"] })).toEqual({ op: "add", titles: ["t"] });
		// A control byte is stripped at the funnel, so it cannot ride into the refusal
		// message a terminal draws — and the repaired id still refuses.
		const withEsc = (() => {
			try {
				applyOp(board(), opFromParams({ op: "drop", id: '"k\u001b3"' }));
				return undefined;
			} catch (err) {
				return err as Error;
			}
		})();
		expect(withEsc?.message).toMatch(/^No card k 3/);
		expect(withEsc?.message).not.toContain("\u001b");
	});

	test("an unknown /kanban verb echoes repaired, not raw", () => {
		// The `/kanban` twin of the tool-path ESC assertion above: the unknown-verb refusal
		// was the last message here to interpolate a raw token, and `index.ts` hands it to
		// `ctx.ui.notify`, which draws it in the terminal.
		const unknown = parseCommand("frobnicate\u001b[2J");
		expect(unknown.kind).toBe("error");
		const message = (unknown as Extract<KanbanCommand, { kind: "error" }>).message;
		expect(message.startsWith("Unknown subcommand frobnicate [2J.")).toBe(true);
		expect(message).not.toContain("\u001b");
		// The peel happens before the control-byte strip, so a quoted verb is still a verb.
		expect(parseCommand('"\u001bdrop" k2')).toEqual({ kind: "op", op: { op: "drop", id: "k2" } });
	});

	test("prepareToolArgs repairs the arguments pi is about to validate", () => {
		expect(prepareToolArgs({ op: '"drop"', id: '"k3"' })).toEqual({ op: "drop", id: "k3" });
		expect(prepareToolArgs({ op: "CLEAR-DONE" })).toEqual({ op: "clear_done" });
		// Whitespace folds like it does in `parseColumn`, so a two-word op reaches this
		// module's prose instead of pi's validation dump.
		expect(prepareToolArgs({ op: "CLEAR DONE" })).toEqual({ op: "clear_done" });
		expect(prepareToolArgs({ op: "ADD", titles: ['"one"', "two"] })).toEqual({ op: "add", titles: ["one", "two"] });
		// Token fields get the aggressive peel, free text the conservative one.
		expect(prepareToolArgs({ op: "rename", id: '"k3"', title: '"the "thing" name"' })).toEqual({
			op: "rename",
			id: "k3",
			title: '"the "thing" name"',
		});
		// Inert on garbage it cannot read: same shapes back, and never a throw.
		expect(prepareToolArgs(null)).toBeNull();
		expect(prepareToolArgs("nope")).toBe("nope");
		expect(prepareToolArgs([])).toEqual([]);
		expect(prepareToolArgs({ op: 42, id: { k: 1 } })).toEqual({ op: 42, id: { k: 1 } });
		// Unknown keys survive: the schema decides about them, not this shim.
		expect(prepareToolArgs({ op: '"show"', extra: 1 })).toEqual({ op: "show", extra: 1 });
		// The call pi keeps in the transcript is not mutated.
		const sent = { op: '"drop"', id: '"k3"' };
		prepareToolArgs(sent);
		expect(sent).toEqual({ op: '"drop"', id: '"k3"' });
	});

	test("the shim's output is what opFromParams and applyOp consume", () => {
		// Every other assertion here stops at one function's return value. This composes the
		// whole tool path — `prepareArguments` → `opFromParams` → `applyOp` — so the two
		// halves are proven to fit rather than each correct in isolation.
		const prepared = prepareToolArgs({ op: '"drop"', id: '"k1"' }) as Parameters<typeof opFromParams>[0];
		const after = applyOp(board(), opFromParams(prepared));
		expect(after.cards.find((c) => c.id === "k1")).toBeUndefined();
		expect(after.cards.map((c) => c.id)).toEqual(["k2", "k3"]);
	});

	test("/kanban arguments are unwrapped too", () => {
		expect(parseCommand('drop "k2"')).toEqual({ kind: "op", op: { op: "drop", id: "k2" } });
		expect(parseCommand('add "write the docs"')).toEqual({ kind: "op", op: { op: "add", titles: ["write the docs"] } });
		expect(parseCommand('move "k2" "in-progress" "waiting on user"')).toEqual({
			kind: "op",
			op: { op: "move", id: "k2", column: "in_progress", note: "waiting on user" },
		});
		expect(parseCommand('note "k2" "waiting on the user"')).toEqual({
			kind: "op",
			op: { op: "note", id: "k2", note: "waiting on the user" },
		});
		expect(parseCommand('rename "k2" "wire the pane"')).toEqual({
			kind: "op",
			op: { op: "rename", id: "k2", title: "wire the pane" },
		});
		expect(parseCommand('link "k2" "sub-abcd"')).toEqual({ kind: "op", op: { op: "link", id: "k2", runId: "sub-abcd" } });
		// The verb is unwrapped too, so a quoted subcommand does not die on the switch.
		expect(parseCommand('"drop" k2')).toEqual({ kind: "op", op: { op: "drop", id: "k2" } });
		expect(parseCommand('"clear-done"')).toEqual({ kind: "op", op: { op: "clear_done" } });
	});

	test("a mangled id still refuses, and the refusal names the shape", () => {
		const state = board();
		// A fully quoted id unwraps to a well-shaped one, so the plain refusal is the right one.
		// Added in order, so the expected message can be pinned exactly: no shape hint
		// may be appended to a well-formed id.
		const ordered = run({ op: "add", titles: ["one", "two", "three"] });
		expect(() => applyOp(ordered, opFromParams({ op: "drop", id: '"k16"' }))).toThrow(/^No card k16\. Existing ids: k1, k2, k3\.$/);
		// A half-quoted id survives unwrapping, so the message says what a good id looks like.
		expect(() => applyOp(state, opFromParams({ op: "drop", id: '\\"k16"' }))).toThrow(/No card .*ids look like k3/);
	});
});

describe("parseBoardArgs", () => {
	test("parses the launch argv", () => {
		expect(parseBoardArgs(["--file", "/r/p.json", "--owner-pid", "42", "--agent-dir", "/a"])).toEqual({
			file: "/r/p.json",
			ownerPid: 42,
			agentDir: "/a",
			once: false,
		});
	});

	test("refuses bad input with usage", () => {
		expect(typeof parseBoardArgs([])).toBe("string");
		expect(parseBoardArgs(["--file", "f", "--owner-pid", "x", "--agent-dir", "a"])).toMatch(/owner-pid/);
		expect(parseBoardArgs(["--bogus"])).toMatch(/unknown argument/);
	});

	test("bounds the frame size: an integer like 1e9 would exhaust memory", () => {
		const base = ["--file", "f", "--owner-pid", "1", "--agent-dir", "a"];
		expect(parseBoardArgs([...base, "--width", "1e9"])).toMatch(/--width/);
		expect(parseBoardArgs([...base, "--height", "100000"])).toMatch(/--height/);
		expect(parseBoardArgs([...base, "--width", "0"])).toMatch(/--width/);
		expect(parseBoardArgs([...base, "--width", "2.5"])).toMatch(/--width/);
		expect(parseBoardArgs([...base, "--width", String(MAX_TERMINAL_DIM)])).toMatchObject({ width: MAX_TERMINAL_DIM });
	});
});

describe("cleanText", () => {
	test("collapses whitespace and removes C0/C1 controls", () => {
		expect(cleanText(" a\tb\r\n\x1b[31mc\x9b ")).toBe("a b [31mc");
	});
});

describe("runs.ts (meta.json reader)", () => {
	const agent = mkdtempSync(join(tmpdir(), "kanban-runs-"));
	const write = (runId: string, meta: unknown, files: Record<string, string> = {}) => {
		const dir = join(agent, "subagent-runs", runId);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), typeof meta === "string" ? meta : JSON.stringify(meta));
		for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
	};
	write("sub-0001", { runId: "sub-0001", agent: "worker", status: "running" });
	write("sub-0002", { runId: "sub-0002", agent: "reviewer", status: "done" });
	write("sub-0003", "{not json");
	write("sub-0004", { runId: "sub-9999", status: "done" });
	write("sub-0005", { runId: "sub-0005", agent: "explorer", status: "running" }, {
		"2026-10-08T00-00-00-000Z_sub-0005.jsonl": "",
		"2026-10-08T00-00-00-000Z_sub-0005.jsonl.exit": "{}",
	});

	test("the region-scan chunk equals the shared evidence cap", () => {
		// `REGION_CHUNK_BYTES` used to be derived from the ladder's top rung;
		// it is now a named constant with its own rationale (measured max line
		// ~1.0 MB; 3 chunks per pass => 12 MiB reach, ~24 MiB peak). The
		// equality with `EVIDENCE_TAIL_BYTES` is deliberate — the board scan
		// and the wake path's evidence read bound at the same 4 MB — so the
		// coupling is pinned here as an explicit tested fact: a
		// wake-path-motivated cap change is a deliberate re-tune of the board
		// scan, not a silent one.
		expect(REGION_CHUNK_BYTES).toBe(EVIDENCE_TAIL_BYTES);
	});

	test("reads status and agent", () => {
		expect(readRunInfo(agent, "sub-0001")).toEqual({ status: "running", agent: "worker" });
		expect(readRunInfo(agent, "sub-0002")).toEqual({ status: "done", agent: "reviewer" });
	});

	test("unreadable, mismatched, missing and malformed ids are unknown", () => {
		expect(readRunInfo(agent, "sub-0003").status).toBe("unknown");
		expect(readRunInfo(agent, "sub-0004").status).toBe("unknown");
		expect(readRunInfo(agent, "sub-ffff").status).toBe("unknown");
		expect(readRunInfo(agent, "../../etc").status).toBe("unknown");
	});

	test("a record whose status is not one of RUN_STATUSES is unknown whole", () => {
		write("sub-0024", { runId: "sub-0024", agent: "worker", status: "weird" });
		expect(readRunInfo(agent, "sub-0024")).toEqual({ status: "unknown" });
	});

	test("a running record whose child wrote its exit sidecar reads as done", () => {
		expect(readRunInfo(agent, "sub-0005")).toEqual({ status: "done", agent: "explorer" });
	});

	test("the tail ladder finds a todo snapshot >32 KB from EOF, and a torn final line is dropped", () => {
		// The measured p90 EOF gap is ~0.4 MB (2026-10-30) — the 32 KB and 512 KB windows
		// both miss, a wider step must find it.
		const todo = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }], nextId: 2 } },
			},
		});
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(2048) } });
		const lines: string[] = [todo, ...Array.from({ length: 40 }, () => filler)];
		write("sub-0008", { runId: "sub-0008", agent: "worker", status: "running" }, {
			// ~80 KB past the snapshot: past step 1 (32 KB), inside step 2 (512 KB).
			"2026-10-09T00-00-00-000Z_sub-0008.jsonl": lines.join("\n") + "\n" + "{\"torn\": true",
		});
		expect(readRunInfo(agent, "sub-0008")).toEqual({
			status: "running",
			agent: "worker",
			todos: { done: 1, total: 1, inProgress: 0, blocked: 0 },
		});
	});

	test("a ladder proven EOF-empty is remembered; a snapshot appended later is found via the appended region", () => {
		// The transcript is append-only: after a covered miss, the next read
		// scans only [scanned, size). The appended region starts at the old EOF,
		// so its first line is complete — no step-1 window needed.
		const name = "2026-10-09T00-00-00-000Z_sub-000e.jsonl";
		const first = JSON.stringify({ type: "message", message: { role: "user", content: "go" } }) + "\n";
		write("sub-000e", { runId: "sub-000e", agent: "worker", status: "running" }, { [name]: first });
		expect(readRunInfo(agent, "sub-000e").todos).toBeUndefined(); // covered: marker set
		const appended =
			JSON.stringify({
				type: "message",
				message: {
					role: "toolResult",
					toolName: "todo",
					details: { state: { items: [{ id: "t1", text: "a", status: "in_progress" }], nextId: 2 } },
				},
			}) + "\n";
		write("sub-000e", { runId: "sub-000e", agent: "worker", status: "running" }, { [name]: first + appended });
		expect(readRunInfo(agent, "sub-000e").todos).toEqual({ done: 0, total: 1, inProgress: 1, blocked: 0 });
	});

	test("a memoed transcript that SHRINKS (sync rewrite) is re-proven, not latched", () => {
		// The board lives under Nextcloud: a sync client replacing the file is
		// not exotic. The old rule read `scanned >= size` as "nothing new" and
		// latched "no list" for the rest of the run.
		const name = "2026-10-09T00-00-00-000Z_sub-0011.jsonl";
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(4096) } });
		write("sub-0011", { runId: "sub-0011", agent: "worker", status: "running" }, {
			[name]: filler + "\n" + filler + "\n", // covered miss: memo armed at EOF
		});
		expect(readRunInfo(agent, "sub-0011").todos).toBeUndefined();
		const todo = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }], nextId: 2 } },
			},
		}) + "\n";
		write("sub-0011", { runId: "sub-0011", agent: "worker", status: "running" }, { [name]: todo }); // smaller
		expect(readRunInfo(agent, "sub-0011").todos).toEqual({ done: 1, total: 1, inProgress: 0, blocked: 0 });
	});

	test("a torn tail is RE-READ whole: the memo resumes at the newline boundary", () => {
		// The memo offset must sit at the end of the last COMPLETE line. Storing
		// the raw EOF put the next region read mid-line: the snapshot's head was
		// never re-read and the board stayed blind until the child touched todo.
		const name = "2026-10-09T00-00-00-000Z_sub-0012.jsonl";
		const head = JSON.stringify({ type: "message", message: { role: "user", content: "go" } }) + "\n";
		const todoLine = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "in_progress" }], nextId: 2 } },
			},
		});
		const cut = Math.floor(todoLine.length / 2);
		write("sub-0012", { runId: "sub-0012", agent: "worker", status: "running" }, { [name]: head + todoLine.slice(0, cut) });
		expect(readRunInfo(agent, "sub-0012").todos).toBeUndefined(); // torn tail popped
		write("sub-0012", { runId: "sub-0012", agent: "worker", status: "running" }, { [name]: head + todoLine + "\n" });
		expect(readRunInfo(agent, "sub-0012").todos).toEqual({ done: 0, total: 1, inProgress: 1, blocked: 0 });
	});

	test("a memoed past-cap transcript finds a snapshot appended DEEP, not at EOF", () => {
		// Board restart mid-run: the first ladder on a 4.75 MiB file proves the cap
		// tail and the memo arms there. The snapshot is then followed by enough
		// filler that it sits BEYOND the 4 MB tail — the ladder can never reach
		// it, and a region read floored at `size - 4 MiB` (6f7f4c1) starts 1.15 MiB
		// past its END and skips it forever. Only the uncapped, chunked region
		// read reaches it, and only the memo makes the read cheap.
		const name = "2026-10-09T00-00-00-000Z_sub-0013.jsonl";
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(4096) } });
		const head = Array.from({ length: 1200 }, () => filler).join("\n") + "\n"; // 4.75 MiB, no list
		write("sub-0013", { runId: "sub-0013", agent: "worker", status: "running" }, { [name]: head });
		expect(readRunInfo(agent, "sub-0013").todos).toBeUndefined(); // memo arms at EOF: the 4 MiB cap tail ends exactly on a newline
		const todo = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }, { id: "t2", text: "b", status: "pending" }], nextId: 3 } },
			},
		}) + "\n";
		// 5.15 MiB AFTER the snapshot, putting it 5.15 MiB from EOF — 1.15 MiB
		// past the 4 MiB ladder tail. A thinner margin (285 KiB at 1080 lines)
		// dies silently if the cap or the fixture moves.
		const pad = Array.from({ length: 1300 }, () => filler).join("\n") + "\n";
		write("sub-0013", { runId: "sub-0013", agent: "worker", status: "running" }, { [name]: head + todo + pad });
		expect(readRunInfo(agent, "sub-0013").todos).toEqual({ done: 1, total: 2, inProgress: 0, blocked: 0 });
	});

	test("a snapshot in a delta bigger than the 4 MB cap stays visible", () => {
		// The floor-removal regression: memo armed at a small EOF, then one append
		// of todo + ~5 MB of filler. The snapshot is ~5 MB from EOF, so the old
		// capped region read (`max(memo.off, size - 4 MB)`) starts past it and
		// never sees it, and the memo means the ladder never re-runs to help.
		const name = "2026-10-09T00-00-00-000Z_sub-0015.jsonl";
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(4096) } });
		const head = Array.from({ length: 3 }, () => filler).join("\n") + "\n";
		write("sub-0015", { runId: "sub-0015", agent: "worker", status: "running" }, { [name]: head });
		expect(readRunInfo(agent, "sub-0015").todos).toBeUndefined(); // memo armed at a small EOF
		const todo = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }, { id: "t2", text: "b", status: "pending" }], nextId: 3 } },
			},
		}) + "\n";
		const pad = Array.from({ length: 1300 }, () => filler).join("\n") + "\n"; // 5.15 MiB after the snapshot
		write("sub-0015", { runId: "sub-0015", agent: "worker", status: "running" }, { [name]: head + todo + pad });
		expect(readRunInfo(agent, "sub-0015").todos).toEqual({ done: 1, total: 2, inProgress: 0, blocked: 0 });
	});

	// The byte fixtures below (sub-0013, sub-0015) write ~15 MiB of temp files
	// (10 + 5) and their appended regions re-read ~5 MB per pass — the past-cap
	// geometries are integration pins for `readRunInfo`; the boundary edges of
	// `scanRegion`/`readLadder` are pinned at C = 256 bytes below instead.
	test("an unreadable transcript fails the open, caches nothing, and recovers", () => {
		// One `open` happens before any scanning, so a write-only chmod (the
		// child keeps appending, the reader cannot read) fails the open: the
		// read returns undefined and caches NOTHING — the next poll re-proves.
		// The scanRegion zero-read guard this test used to pin mid-scan is now
		// pinned directly by the C = 256 read-past-EOF case below.
		const name = "2026-10-09T00-00-00-000Z_sub-0017.jsonl";
		// chmod blocks the OWNER's reads; uid 0 ignores permissions, and
		// Windows chmod maps only the write bit (0o200 stays readable) —
		// the unreadable-mid-scan arm cannot be built on either host.
		if (process.platform === "win32") return;
		if (typeof process.getuid === "function" && process.getuid() === 0) return;
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(512) } });
		const head = filler + "\n";
		write("sub-0017", { runId: "sub-0017", agent: "worker", status: "running" }, { [name]: head });
		expect(readRunInfo(agent, "sub-0017").todos).toBeUndefined(); // memo armed at EOF
		const snapshot = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }, { id: "t2", text: "b", status: "pending" }], nextId: 3 } },
			},
		});
		const file = join(agent, "subagent-runs", "sub-0017", name);
		chmodSync(file, 0o200); // write-only: stat works, reads fail
		appendFileSync(file, snapshot + "\n");
		expect(readRunInfo(agent, "sub-0017").todos).toBeUndefined(); // the open fails: nothing proven, nothing cached
		chmodSync(file, 0o644);
		appendFileSync(file, "\n"); // bump the stamp (the failed open cached nothing; the bump keeps the assertion strict)
		expect(readRunInfo(agent, "sub-0017").todos).toEqual({ done: 1, total: 2, inProgress: 0, blocked: 0 }); // recovery
	});

	test("a failed ladder read recovers on the next good read (the no-arm contract is not observable here)", () => {
		// chmod 0o000 fails the ONE open now (before any ladder), so through
		// `readRunInfo` the ladder's no-arm contract is not observable here —
		// `readLadder`'s closed-fd case pins it directly. Through the reader,
		// this pins the open-failure path: undefined, nothing cached, recovery.
		const name = "2026-10-09T00-00-00-000Z_sub-0018.jsonl";
		// 0o000 is inert on Windows (chmod maps only the write bit) and
		// under uid 0 (root ignores permissions): the read would succeed,
		// the test would pass, and pin nothing.
		if (process.platform === "win32") return;
		if (typeof process.getuid === "function" && process.getuid() === 0) return;
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(512) } });
		write("sub-0018", { runId: "sub-0018", agent: "worker", status: "running" }, { [name]: filler + "\n" });
		const file = join(agent, "subagent-runs", "sub-0018", name);
		chmodSync(file, 0o000); // stat succeeds, every read fails
		expect(readRunInfo(agent, "sub-0018").todos).toBeUndefined();
		chmodSync(file, 0o644);
		const snapshot = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }], nextId: 2 } },
			},
		});
		appendFileSync(file, snapshot + "\n");
		expect(readRunInfo(agent, "sub-0018").todos).toEqual({ done: 1, total: 1, inProgress: 0, blocked: 0 });
	});

	test("a snapshot torn across two polls on the MEMO path is found once complete", () => {
		// Pins the region scan's torn-tail INVARIANT: a poll that sees a PARTIAL
		// snapshot line arms the boundary at the line's START, so completing the
		// line next poll surfaces the snapshot. Not a regression pin for this
		// commit — the string-carry version computed the same offset (slice(0)
		// on a newline-free region); the point is that the byte-carry rewrite
		// keeps it, so a future rewrite that offsets PAST a partial line would
		// make the completed line a permanent fragment and this test catches it.
		const name = "2026-10-09T00-00-00-000Z_sub-0016.jsonl";
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(512) } });
		write("sub-0016", { runId: "sub-0016", agent: "worker", status: "running" }, { [name]: filler + "\n" });
		expect(readRunInfo(agent, "sub-0016").todos).toBeUndefined(); // memo armed at EOF
		const snapshot = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }, { id: "t2", text: "b", status: "pending" }], nextId: 3 } },
			},
		});
		write("sub-0016", { runId: "sub-0016", agent: "worker", status: "running" }, { [name]: filler + "\n" + snapshot.slice(0, 40) });
		expect(readRunInfo(agent, "sub-0016").todos).toBeUndefined(); // partial line popped, memo at its start
		write("sub-0016", { runId: "sub-0016", agent: "worker", status: "running" }, { [name]: filler + "\n" + snapshot + "\n" });
		expect(readRunInfo(agent, "sub-0016").todos).toEqual({ done: 1, total: 2, inProgress: 0, blocked: 0 });
	});

	test("a SIZE-EQUAL in-place rewrite (sync restore) is not latched by the memo", () => {
		// The shrink rule covers sizes that go down; an append always changes the
		// size; so a stamp that moves while the size does not is a REPLACED file.
		// The old rule read `scanned === size` as "nothing new" and stayed blind
		// to the rewritten prefix for the rest of the run.
		const name = "2026-10-09T00-00-00-000Z_sub-0014.jsonl";
		const dir = join(agent, "subagent-runs", "sub-0014");
		const todo = JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "todo",
				details: { state: { items: [{ id: "t1", text: "a", status: "done" }], nextId: 2 } },
			},
		});
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(todo.length) } });
		const body1 = filler + "\n";
		write("sub-0014", { runId: "sub-0014", agent: "worker", status: "running" }, { [name]: body1 });
		expect(readRunInfo(agent, "sub-0014").todos).toBeUndefined(); // memo: off = size
		const body2 = todo + "\n" + " ".repeat(body1.length - todo.length - 1); // exact same bytes
		expect(Buffer.byteLength(body2)).toBe(Buffer.byteLength(body1));
		write("sub-0014", { runId: "sub-0014", agent: "worker", status: "running" }, { [name]: body2 });
		utimesSync(join(dir, name), new Date(Date.now()), new Date(Date.now() + 60_000)); // stamp must move
		expect(readRunInfo(agent, "sub-0014").todos).toEqual({ done: 1, total: 1, inProgress: 0, blocked: 0 });
	});

	test("a resumed run dir reads the newest session file; a sidecar-terminal run drops its cache entry", () => {
		const todo = (text: string) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "toolResult",
					toolName: "todo",
					details: { state: { items: [{ id: "t1", text, status: "done" }], nextId: 2 } },
				},
			}) + "\n";
		// Two session files (a relaunch): the ISO prefix sorts chronologically.
		write("sub-000c", { runId: "sub-000c", agent: "worker", status: "running" }, {
			"2026-10-08T00-00-00-000Z_sub-000c.jsonl": todo("old session"),
			"2026-10-09T00-00-00-000Z_sub-000c.jsonl": todo("new session"),
		});
		expect(readRunInfo(agent, "sub-000c").todos).toEqual({ done: 1, total: 1, inProgress: 0, blocked: 0 });
		// The sidecar terminal transition (meta `running` + `.exit`): reads as
		// done, renders no todos — and the cache entry must be DROPPED, not
		// pinned. Assert the drop through behaviour: no todos on the terminal read.
		write("sub-000d", { runId: "sub-000d", agent: "worker", status: "running" }, {
			"2026-10-09T00-00-00-000Z_sub-000d.jsonl": todo("live"),
		});
		expect(readRunInfo(agent, "sub-000d").todos).toBeDefined();
		write("sub-000d", { runId: "sub-000d", agent: "worker", status: "running" }, {
			"2026-10-09T00-00-00-000Z_sub-000d.jsonl": todo("live"),
			"2026-10-09T00-00-00-000Z_sub-000d.jsonl.exit": "{}",
		});
		expect(readRunInfo(agent, "sub-000d")).toEqual({ status: "done", agent: "worker" });
	});

	test("readRunInfos maps every id", () => {
		expect(Object.keys(readRunInfos(agent, ["sub-0001", "sub-0002"]))).toEqual(["sub-0001", "sub-0002"]);
	});

	test("the todo sub-row renders for a live run and not for a terminal one", () => {
		const todoLine = (items: Array<{ id: string; text: string; status: string }>, nextId: number) =>
			JSON.stringify({
				type: "message",
				message: {
					role: "toolResult",
					toolName: "todo",
					details: { state: { items, nextId } },
				},
			}) + "\n";
		write("sub-0006", { runId: "sub-0006", agent: "worker", status: "running" }, {
			"2026-10-09T00-00-00-000Z_sub-0006.jsonl": todoLine(
				[
					{ id: "t1", text: "a", status: "done" },
					{ id: "t2", text: "b", status: "in_progress" },
				],
				3,
			),
		});
		write("sub-0007", { runId: "sub-0007", agent: "worker", status: "running" }, {
			"2026-10-09T00-00-00-000Z_sub-0007.jsonl": todoLine(
				[
					{ id: "t1", text: "a", status: "done" },
					{ id: "t2", text: "b", status: "in_progress" },
					{ id: "t3", text: "c", status: "pending" },
				],
				4,
			),
			"2026-10-09T00-00-00-000Z_sub-0007.jsonl.exit": "{}",
		});

		const infos = readRunInfos(agent, ["sub-0006", "sub-0007"]);
		expect(infos["sub-0006"]).toEqual({ status: "running", agent: "worker", todos: { done: 1, total: 2, inProgress: 1, blocked: 0 } });
		// Terminal (exit sidecar): the session file is not read, so no todos.
		expect(infos["sub-0007"]).toEqual({ status: "done", agent: "worker" });

		const state = run(
			{ op: "add", titles: ["live card", "terminal card"] },
			{ op: "link", id: "k1", runId: "sub-0006" },
			{ op: "link", id: "k2", runId: "sub-0007" },
		);

		// renderBody: the live run's progress sub-row is present; the terminal
		// run's snapshot (different counts) is not rendered at all.
		const body = renderBody(state, infos, 100).join("\n");
		expect(body).toContain("1/2");
		expect(body).not.toContain("1/3");

		// compactLines: the same rule in the widget line.
		const compact = compactLines(state, infos, 100, PLAIN_STYLE).join("\n");
		expect(compact).toContain("1/2");
		expect(compact).not.toContain("1/3");
	});
});

describe("runs.ts pure decisions", () => {
	const C = 256; // small chunks make every reach/carry edge a few hundred bytes
	const dir = mkdtempSync(join(tmpdir(), "kanban-scan-"));
	let seq = 0;

	const snapLine = (items: Array<{ id: string; text: string; status: string }>, nextId: number) =>
		JSON.stringify({
			type: "message",
			message: { role: "toolResult", toolName: "todo", details: { state: { items, nextId } } },
		}) + "\n";
	const snapA = snapLine([{ id: "t1", text: "a", status: "done" }, { id: "t2", text: "b", status: "pending" }], 3);
	const snapB = snapLine([{ id: "t1", text: "b", status: "in_progress" }], 2);

	const mk = (body: string) => {
		const file = join(dir, `${seq++}.jsonl`);
		writeFileSync(file, body);
		return file;
	};
	const scan = (file: string, from = 0, size?: number, chunk = C) => {
		const fd = openSync(file, "r");
		try {
			return scanRegion(fd, from, size ?? fstatSync(fd).size, chunk);
		} finally {
			closeSync(fd);
		}
	};

	test("memoDecision: the five memo states pick hit, scan, or ladder", () => {
		expect(memoDecision(undefined, 100, "100:1")).toEqual({ kind: "ladder" });
		// the file shrank: the marker proves nothing
		expect(memoDecision({ off: 101, stamp: "101:1" }, 100, "100:9")).toEqual({ kind: "ladder" });
		// proven at EOF under the same stamp: nothing new above it
		expect(memoDecision({ off: 100, stamp: "100:1" }, 100, "100:1")).toEqual({ kind: "hit" });
		// proven at EOF, new stamp: a size-equal in-place rewrite
		expect(memoDecision({ off: 100, stamp: "100:1" }, 100, "100:2")).toEqual({ kind: "ladder" });
		// grown past the proven offset: read only the appended region
		expect(memoDecision({ off: 40, stamp: "40:1" }, 100, "100:2")).toEqual({ kind: "scan", from: 40 });
	});

	test("eofBoundary: end of the last COMPLETE line, counted in bytes", () => {
		expect(eofBoundary("a\nb", 10)).toBe(9);
		expect(eofBoundary("abc", 10)).toBe(7); // no newline: the region's start
		expect(eofBoundary("a\n", 10)).toBe(10); // complete to EOF
		expect(eofBoundary("\u00e9\nx", Buffer.byteLength("\u00e9\nx"))).toBe(Buffer.byteLength("\u00e9\n"));
	});

	test("scanRegion reach edge at 3C - 1: the closed line's snapshot is FOUND", () => {
		// its terminating newline is the last byte the 3-chunk window touches
		// (replaces the 12 MiB sub-0022-thin fixture at scale).
		const body = "x".repeat(3 * C - 1) + "\n" + snapA;
		const r = scan(mk(body));
		expect(r.todos).toEqual({ done: 1, total: 2, inProgress: 0, blocked: 0 });
		expect(r.boundary).toBe(Buffer.byteLength(body));
	});

	test("scanRegion reach edge at 3C: the newline is outside the window, invisible", () => {
		// closed or not, the scan can never advance past the line (replaces
		// the 12 MiB sub-0023 and the 20 MB sub-0020 fixtures at scale).
		const r = scan(mk("y".repeat(3 * C) + "\n" + snapA));
		expect(r.todos).toBeUndefined();
		expect(r.boundary).toBe(0);
	});

	test("scanRegion: a 2.25-chunk torn line proves nothing; once closed, found", () => {
		// replaces the 9 MB sub-0021 fixture at scale.
		const file = mk("z".repeat(Math.round(2.25 * C)));
		expect(scan(file).todos).toBeUndefined();
		appendFileSync(file, "\n" + snapA);
		expect(scan(file).todos).toEqual({ done: 1, total: 2, inProgress: 0, blocked: 0 });
	});

	test("scanRegion: a 1.25-chunk line torn, then closed, re-read whole and found", () => {
		// replaces the 5 MB sub-0019 fixture at scale: the multi-chunk line
		// keeps the boundary at its START; the closed line parses next scan.
		const file = mk("w".repeat(Math.round(1.25 * C)));
		expect(scan(file).boundary).toBe(0); // the whole region is ONE partial line
		appendFileSync(file, "\n" + snapB);
		expect(scan(file).todos).toEqual({ done: 0, total: 1, inProgress: 1, blocked: 0 });
	});

	test("scanRegion: a zero-length read stops at `pos` — the loop cannot spin", () => {
		// The size lies past EOF (the mid-scan shrink arm): the read delivers
		// NOTHING, and the scan stops at the start of the line in flight — a
		// real boundary, re-proven next poll, never a byte-identical spin.
		const body = "a\nb\n";
		const r = scan(mk(body), 0, Buffer.byteLength(body) + 100);
		expect(r.todos).toBeUndefined();
		expect(r.boundary).toBe(Buffer.byteLength(body));
		expect(r.failed).toBe(false);
	});

	test("scanRegion: two snapshots in different chunks — the later one wins", () => {
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "u".repeat(2 * C) } }) + "\n";
		const r = scan(mk(snapA + filler + snapB));
		expect(r.todos).toEqual({ done: 0, total: 1, inProgress: 1, blocked: 0 });
	});

	test("scanRegion: a region ending mid-line puts the boundary at its START", () => {
		const r = scan(mk("a\n" + "b".repeat(4)));
		expect(r.boundary).toBe(2);
	});

	test("readLadder: a rung-1 miss is found at rung 2; a covered miss arms at EOF", () => {
		const filler = JSON.stringify({ type: "message", message: { role: "user", content: "f".repeat(400) } });
		const body = filler + "\n" + snapA + "z".repeat(40) + "\n"; // snapshot 40 B of content from EOF
		const fdOf = (b: string) => {
			const file = mk(b);
			const fd = openSync(file, "r");
			return { fd, size: fstatSync(fd).size };
		};
		const a = fdOf(body);
		try {
			const r = readLadder(a.fd, a.size, [64, 256, 1024]); // 64 B rips the tail; 256 B spans the line
			expect(r.todos).toEqual({ done: 1, total: 2, inProgress: 0, blocked: 0 });
			expect(r.boundary).toBe(Buffer.byteLength(body));
		} finally {
			closeSync(a.fd);
		}
		const b = fdOf("abcdefghi\n"); // 10 B, no list: rung 1 covers the file
		try {
			const dry = readLadder(b.fd, b.size, [16, 64, 256]);
			expect(dry.todos).toBeUndefined();
			expect(dry.boundary).toBe(10);
			expect(dry.failed).toBe(false);
		} finally {
			closeSync(b.fd);
		}
	});

	test("readLadder: a failed read proves nothing and arms nothing", () => {
		const file = mk("anything\n");
		const fd = openSync(file, "r");
		closeSync(fd);
		expect(readLadder(fd, 9, [16, 64])).toEqual({ boundary: 0, failed: true });
	});
});

describe("staleRuntimeOwner", () => {
	test("reads the pid from our two dir-name shapes", () => {
		expect(staleRuntimeOwner("3592375-Mwsq7H", "")).toBe(3592375);
		expect(staleRuntimeOwner("pi-kanban-42-abc123", "pi-kanban-")).toBe(42);
	});

	test("ignores every name that is not ours", () => {
		for (const name of ["", "projection.json", "3592375", "3592375-", "3592375-ab", "x3592375-Mwsq7H", "0-Mwsq7H", "-5-Mwsq7H", "12-Mwsq7H.bak"]) {
			expect(staleRuntimeOwner(name, "")).toBeUndefined();
		}
		// A stranger's dir in a shared tmpdir: our prefix or nothing.
		expect(staleRuntimeOwner("systemd-private-42-abc123", "pi-kanban-")).toBeUndefined();
		expect(staleRuntimeOwner("42-abc123", "pi-kanban-")).toBeUndefined();
	});
});

describe("paneCommand", () => {
	test("posix shells exec", () => {
		expect(paneCommand(["/b/bun", "x y"], "linux")).toBe("exec /b/bun 'x y'");
	});
	test("windows uses PowerShell call operator and exits", () => {
		expect(paneCommand([String.raw`C:\b\bun.exe`, "it's"], "win32")).toBe(
			String.raw`& 'C:\b\bun.exe' 'it''s'; exit $LASTEXITCODE`,
		);
	});
});
