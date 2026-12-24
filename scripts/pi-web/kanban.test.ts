/**
 * Tests for scripts/pi-web/kanban.ts — the read-only Kanban projection adapter.
 *
 * The adapter consumes the extension's projection through the existing
 * `parseProjection` only (no second parser, no writer): a valid file keeps its
 * exact card/column/state fields, malformed/missing files are `undefined`,
 * discovery selects by the session JSONL first-line id (cwd fallback only),
 * drops dead owners, and breaks ties on `generatedAt` then per-process `seq`.
 *
 * Run from the repo root: `bun test scripts/pi-web/kanban.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProjection, emptyState, type KanbanProjection } from "../../agent/extensions/kanban/lib.js";
import {
	createKanbanDiscoverer,
	createKanbanReader,
	readKanbanProjection,
	readSessionHeader,
	selectKanbanProjection,
	SESSION_HEADER_READ_LIMIT,
} from "./kanban.js";
const DEAD_PID = 2_000_000_000;

function stateWith(cards: KanbanProjection["state"]["cards"], revision = 0): KanbanProjection["state"] {
	return { ...emptyState(), cards, nextId: cards.length + 1, revision };
}

function projection(over: Partial<KanbanProjection> & { state?: KanbanProjection["state"] } = {}): KanbanProjection {
	return buildProjection({
		seq: over.seq ?? 1,
		ownerPid: over.ownerPid ?? process.pid,
		sessionId: over.sessionId ?? "sess-1",
		...(over.sessionName ? { sessionName: over.sessionName } : {}),
		...(over.cwd ? { cwd: over.cwd } : {}),
		leafId: over.leafId ?? null,
		generatedAt: over.generatedAt ?? "2026-12-24T01:00:00.000Z",
		state: over.state ?? stateWith([{ id: "k1", title: "Do it", column: "in_progress" }]),
		...(over.changedFiles ? { changedFiles: over.changedFiles } : {}),
		...(over.hosts ? { hosts: over.hosts } : {}),
	});
}

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function writeProjectionFile(dir: string, name: string, value: unknown): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, name);
	writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
	return file;
}

describe("readKanbanProjection — existing parseProjection only", () => {
	test("a valid projection keeps exact card, column and state fields", async () => {
		const dir = tempDir("pi-web-kanban-read-");
		try {
			const expected = projection({
				seq: 2428,
				sessionId: "01a2a579-cf88-71d9-8737-c5b189d06ca6",
				cwd: "C:\\Users\\diept\\.pi",
				generatedAt: "2026-12-24T03:39:32.895Z",
				state: stateWith(
					[
						{ id: "k1", title: "First", column: "backlog" },
						{ id: "k2", title: "Second", column: "review", note: "checked", runIds: ["sub-a3f1"] },
						{ id: "k3", title: "Third", column: "done" },
					],
					7,
				),
			});
			const file = writeProjectionFile(dir, "projection.json", expected);
			const before = readFileSync(file, "utf8");
			expect(await readKanbanProjection(file)).toEqual(expected);
			expect(readFileSync(file, "utf8")).toBe(before); // read-only: file untouched
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("approved spike liveCapture values survive the parse", async () => {
		const spike = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "kanban-spike.json"), "utf8")) as {
			liveCapture: { values: { seq: number; ownerPid: number; sessionId: string; generatedAt: string; cwd: string } };
		};
		const v = spike.liveCapture.values;
		const dir = tempDir("pi-web-kanban-spike-");
		try {
			const file = writeProjectionFile(dir, "projection.json", projection({ seq: v.seq, ownerPid: v.ownerPid, sessionId: v.sessionId, cwd: v.cwd, generatedAt: v.generatedAt }));
			const parsed = await readKanbanProjection(file);
			expect(parsed?.seq).toBe(v.seq);
			expect(parsed?.ownerPid).toBe(v.ownerPid);
			expect(parsed?.sessionId).toBe(v.sessionId);
			expect(parsed?.generatedAt).toBe(v.generatedAt);
			expect(parsed?.cwd).toBe(v.cwd);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("malformed JSON and a missing file are undefined, never a throw", async () => {
		const dir = tempDir("pi-web-kanban-bad-");
		try {
			expect(await readKanbanProjection(writeProjectionFile(dir, "bad.json", "{not json"))).toBeUndefined();
			expect(await readKanbanProjection(join(dir, "missing.json"))).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("schemaVersion mismatch and missing/non-integer seq/ownerPid are rejected by parseProjection", async () => {
		const dir = tempDir("pi-web-kanban-reject-");
		try {
			const base = projection();
			expect(await readKanbanProjection(writeProjectionFile(dir, "a.json", { ...base, schemaVersion: 2 }))).toBeUndefined();
			expect(await readKanbanProjection(writeProjectionFile(dir, "b.json", { ...base, seq: 1.5 }))).toBeUndefined();
			expect(await readKanbanProjection(writeProjectionFile(dir, "c.json", { ...base, seq: undefined }))).toBeUndefined();
			const noOwner = { ...base } as Record<string, unknown>;
			delete noOwner.ownerPid;
			expect(await readKanbanProjection(writeProjectionFile(dir, "d.json", noOwner))).toBeUndefined();
			expect(await readKanbanProjection(writeProjectionFile(dir, "e.json", { ...base, ownerPid: "9180" }))).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("readKanbanProjection is async and lazily imports the parser — no static pi-tui load at module scope", async () => {
		const dir = tempDir("pi-web-kanban-lazy-");
		try {
			const file = writeProjectionFile(dir, "projection.json", projection());
			const pending = readKanbanProjection(file);
			expect(pending instanceof Promise).toBe(true);
			expect(await pending).toEqual(projection());
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const source = readFileSync(join(import.meta.dir, "kanban.ts"), "utf8");
		expect(source).not.toContain("import { parseProjection");
		expect(source).toContain('await import("../../agent/extensions/kanban/lib.js")');
		expect(source).not.toMatch(/^import[^;\n]*@earendil-works\/pi-tui/m);
	});
});

describe("createKanbanReader — discover then parse, total on failure", () => {
	test("returns the parsed projection for the discovered path", async () => {
		const seen: string[] = [];
		const reader = createKanbanReader(async () => "p/projection.json", async (path) => {
			seen.push(path);
			return projection();
		});
		expect(await reader.read("w5")).toEqual(projection());
		expect(seen).toEqual(["p/projection.json"]);
	});

	test("no discovered path or an unparseable one is undefined; a throwing discover or parse is undefined", async () => {
		const noPath = createKanbanReader(async () => undefined, async () => projection());
		expect(await noPath.read("w5")).toBeUndefined();
		const unparseable = createKanbanReader(async () => "p/projection.json", async () => undefined);
		expect(await unparseable.read("w5")).toBeUndefined();
		const throwing = createKanbanReader(async () => {
			throw new Error("scan failed");
		}, async () => projection());
		expect(await throwing.read("w5")).toBeUndefined();
		// The lazy parser's optional pi-tui dependency failing is a parse failure,
		// not a daemon-startup failure: the reader degrades to undefined.
		const parseThrows = createKanbanReader(async () => "p/projection.json", async () => {
			throw new Error("@earendil-works/pi-tui unavailable");
		});
		expect(await parseThrows.read("w5")).toBeUndefined();
	});
});

describe("selectKanbanProjection — spike selection rule", () => {
	const alive = (pid: number): boolean => pid !== DEAD_PID;

	test("a stale (dead) owner is excluded even when its generatedAt is newer", () => {
		const picked = selectKanbanProjection(
			[
				projection({ sessionId: "live", ownerPid: process.pid, generatedAt: "2026-12-24T01:00:00.000Z", seq: 5 }),
				projection({ sessionId: "live", ownerPid: DEAD_PID, generatedAt: "2026-12-24T02:00:00.000Z", seq: 9 }),
			],
			{ sessionId: "live" },
			alive,
		);
		expect(picked?.seq).toBe(5);
	});

	test("another session at the same cwd is excluded when a sessionId is known", () => {
		const picked = selectKanbanProjection(
			[
				projection({ sessionId: "mine", cwd: "C:\\x", generatedAt: "2026-12-24T01:00:00.000Z" }),
				projection({ sessionId: "theirs", cwd: "C:\\x", generatedAt: "2026-12-24T02:00:00.000Z" }),
			],
			{ sessionId: "mine" },
			alive,
		);
		expect(picked?.sessionId).toBe("mine");
	});

	test("newest generatedAt wins; ties break on the higher per-process seq, never on state.revision", () => {
		const older = projection({ sessionId: "s", generatedAt: "2026-12-24T01:00:00.000Z", seq: 1, state: stateWith([], 99) });
		const newer = projection({ sessionId: "s", generatedAt: "2026-12-24T03:00:00.000Z", seq: 2, state: stateWith([], 0) });
		expect(selectKanbanProjection([older, newer], { sessionId: "s" }, alive)?.seq).toBe(2); // revision fell, seq/generatedAt rule still wins
		const tieLow = projection({ sessionId: "s", generatedAt: "2026-12-24T03:00:00.000Z", seq: 1 });
		const tieHigh = projection({ sessionId: "s", generatedAt: "2026-12-24T03:00:00.000Z", seq: 7 });
		expect(selectKanbanProjection([tieLow, tieHigh], { sessionId: "s" }, alive)?.seq).toBe(7);
	});

	test("cwd is only a fallback when no sessionId is known", () => {
		const picked = selectKanbanProjection(
			[
				projection({ sessionId: "a", cwd: "C:\\x", generatedAt: "2026-12-24T01:00:00.000Z" }),
				projection({ sessionId: "b", cwd: "C:\\x", generatedAt: "2026-12-24T02:00:00.000Z" }),
			],
			{ cwd: "C:\\x" },
			alive,
		);
		expect(picked?.sessionId).toBe("b");
	});

	test("all-dead candidates, no match, and no selection basis are empty", () => {
		expect(selectKanbanProjection([projection({ sessionId: "live", ownerPid: DEAD_PID })], { sessionId: "live" }, alive)).toBeUndefined();
		expect(selectKanbanProjection([projection({ sessionId: "other" })], { sessionId: "mine" }, alive)).toBeUndefined();
		expect(selectKanbanProjection([projection()], {}, alive)).toBeUndefined();
	});
});

describe("createKanbanDiscoverer — approved roots, session header, cwd fallback", () => {
	function discoverer(over: Partial<Parameters<typeof createKanbanDiscoverer>[0]> = {}) {
		return createKanbanDiscoverer({
			panes: async () => [{ sessionPath: "s.jsonl", cwd: "C:\\x", kind: "pi" }],
			header: () => ({ id: "sess-1" }),
			roots: () => [],
			isAlive: (pid) => pid !== DEAD_PID,
			...over,
		});
	}

	test("selects the workspace session's live-owner projection, not another session's newer board", async () => {
		const base = tempDir("pi-web-kanban-discover-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			const liveDir = join(xdgRoot, `${process.pid}-abc`);
			const otherDir = join(xdgRoot, `${process.pid}-xyz`);
			const liveFile = writeProjectionFile(liveDir, "projection.json", projection({ sessionId: "sess-1", generatedAt: "2026-12-24T01:00:00.000Z", seq: 5 }));
			writeProjectionFile(otherDir, "projection.json", projection({ sessionId: "other", generatedAt: "2026-12-24T02:00:00.000Z", seq: 9 }));
			const discover = discoverer({ roots: () => [{ root: xdgRoot, entryPrefix: null }] });
			expect(await discover("w5")).toBe(liveFile);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("a run-id session header (subagent pane) still selects by that id", async () => {
		const base = tempDir("pi-web-kanban-runid-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			const runDir = join(xdgRoot, "111-abc");
			const runFile = writeProjectionFile(runDir, "projection.json", projection({ sessionId: "sub-f9de", ownerPid: 111 }));
			const discover = discoverer({
				header: () => ({ id: "sub-f9de" }),
				roots: () => [{ root: xdgRoot, entryPrefix: null }],
				isAlive: (pid) => pid === 111,
			});
			expect(await discover("w5")).toBe(runFile);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("unreadable JSONL falls back to the pane cwd; tmp roots only accept pi-kanban- entries", async () => {
		const base = tempDir("pi-web-kanban-cwd-");
		try {
			const tmpRoot = join(base, "tmp");
			const goodDir = join(tmpRoot, `pi-kanban-${process.pid}-abc`);
			const badDir = join(tmpRoot, "unrelated-abc");
			const goodFile = writeProjectionFile(goodDir, "projection.json", projection({ sessionId: "whoever", cwd: "C:\\x", generatedAt: "2026-12-24T02:00:00.000Z" }));
			writeProjectionFile(badDir, "projection.json", projection({ sessionId: "other", cwd: "C:\\x", generatedAt: "2026-12-24T03:00:00.000Z" }));
			const discover = discoverer({
				header: () => undefined,
				roots: () => [{ root: tmpRoot, entryPrefix: "pi-kanban-" }],
			});
			expect(await discover("w5")).toBe(goodFile);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("malformed projections are skipped; all-dead and basis-less targets are empty", async () => {
		const base = tempDir("pi-web-kanban-empty-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			const deadDir = join(xdgRoot, `${DEAD_PID}-abc`);
			writeProjectionFile(deadDir, "projection.json", projection({ sessionId: "sess-1", ownerPid: DEAD_PID }));
			writeProjectionFile(join(xdgRoot, "999-abc"), "projection.json", "{not json");
			const roots = () => [{ root: xdgRoot, entryPrefix: null }];
			expect(await discoverer({ roots })("w5")).toBeUndefined(); // only dead/malformed candidates
			expect(await discoverer({ panes: async () => [], roots })("w5")).toBeUndefined(); // no pane, no basis
			expect(await discoverer({ header: () => undefined, panes: async () => [{ sessionPath: "s.jsonl", kind: "pi" }], roots })("w5")).toBeUndefined(); // no id, no cwd
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
	test("a terminal/unknown pane preceding Pi panes never supplies the basis; every Pi pane is tried", async () => {
		const base = tempDir("pi-web-kanban-multipane-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			const terminalFile = writeProjectionFile(join(xdgRoot, `${process.pid}-term`), "projection.json", projection({ sessionId: "terminal-sess", generatedAt: "2026-12-24T03:00:00.000Z", seq: 9 }));
			const unknownFile = writeProjectionFile(join(xdgRoot, `${process.pid}-unk`), "projection.json", projection({ sessionId: "unknown-sess", generatedAt: "2026-12-24T03:00:00.000Z", seq: 9 }));
			const piFile = writeProjectionFile(join(xdgRoot, `${process.pid}-pi`), "projection.json", projection({ sessionId: "sess-pi", generatedAt: "2026-12-24T01:00:00.000Z", seq: 1 }));
			const discover = discoverer({
				panes: async () => [
					{ sessionPath: "terminal.jsonl", cwd: "C:\\terminal", kind: "terminal" },
					{ sessionPath: "unknown.jsonl", cwd: "C:\\unknown", kind: "unknown" },
					{ sessionPath: "first-pi.jsonl", cwd: "C:\\first", kind: "pi" },
					{ sessionPath: "second-pi.jsonl", cwd: "C:\\second", kind: "pi" },
				],
				header: (path) => path === "terminal.jsonl" ? { id: "terminal-sess" } : path === "unknown.jsonl" ? { id: "unknown-sess" } : path === "first-pi.jsonl" ? { id: "no-match" } : { id: "sess-pi" },
				roots: () => [{ root: xdgRoot, entryPrefix: null }],
			});
			expect(await discover("w5")).toBe(piFile);
			expect(terminalFile).not.toBe(piFile);
			expect(unknownFile).not.toBe(piFile);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("an unreadable first Pi pane falls through to the next Pi pane", async () => {
		const base = tempDir("pi-web-kanban-fallthrough-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			const piFile = writeProjectionFile(join(xdgRoot, `${process.pid}-pi`), "projection.json", projection({ sessionId: "sess-second", generatedAt: "2026-12-24T01:00:00.000Z" }));
			const discover = discoverer({
				panes: async () => [
					{ sessionPath: "first.jsonl", kind: "pi" },
					{ sessionPath: "second.jsonl", kind: "pi" },
				],
				header: (path) => path === "first.jsonl" ? undefined : { id: "sess-second" },
				roots: () => [{ root: xdgRoot, entryPrefix: null }],
			});
			expect(await discover("w5")).toBe(piFile);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("a throwing first Pi pane falls through to a valid later Pi pane", async () => {
		const base = tempDir("pi-web-kanban-throwing-first-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			const piFile = writeProjectionFile(join(xdgRoot, `${process.pid}-pi`), "projection.json", projection({ sessionId: "sess-second", generatedAt: "2026-12-24T01:00:00.000Z" }));
			const discover = discoverer({
				panes: async () => [
					{ sessionPath: "first.jsonl", kind: "pi" },
					{ sessionPath: "second.jsonl", kind: "pi" },
				],
				header: (path) => {
					if (path === "first.jsonl") throw new Error("first pane header read failed");
					return { id: "sess-second" };
				},
				roots: () => [{ root: xdgRoot, entryPrefix: null }],
			});
			expect(await discover("w5")).toBe(piFile);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("empty pane cwd falls back to a usable header cwd (logical OR, not ??)", async () => {
		const base = tempDir("pi-web-kanban-emptycwd-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			const headerFile = writeProjectionFile(join(xdgRoot, `${process.pid}-hdr`), "projection.json", projection({ sessionId: "whoever", cwd: "C:\\header", generatedAt: "2026-12-24T02:00:00.000Z" }));
			const discover = discoverer({
				panes: async () => [{ sessionPath: "s.jsonl", cwd: "", kind: "pi" }],
				header: () => ({ cwd: "C:\\header" }),
				roots: () => [{ root: xdgRoot, entryPrefix: null }],
			});
			expect(await discover("w5")).toBe(headerFile);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("a throwing (unavailable pi-tui) projection parse degrades the discoverer to undefined", async () => {
		const base = tempDir("pi-web-kanban-degrade-");
		try {
			const xdgRoot = join(base, "pi-kanban");
			writeProjectionFile(join(xdgRoot, `${process.pid}-abc`), "projection.json", projection({ sessionId: "sess-1" }));
			const discover = discoverer({
				roots: () => [{ root: xdgRoot, entryPrefix: null }],
				readProjection: async () => { throw new Error("@earendil-works/pi-tui unavailable"); },
			});
			expect(await discover("w5")).toBeUndefined();
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("readSessionHeader — bounded first-line read", () => {
	test("reads only the first line of a large transcript", () => {
		const dir = tempDir("pi-web-kanban-large-");
		try {
			const file = join(dir, "s.jsonl");
			writeFileSync(file, JSON.stringify({ type: "session", id: "sess-large", cwd: "C:\\large" }) + "\n" + "x".repeat(2 * 1024 * 1024) + "\n" + JSON.stringify({ type: "message", text: "tail" }), "utf8");
			expect(readSessionHeader(file)).toEqual({ id: "sess-large", cwd: "C:\\large" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a first line beyond the read bound is not parsed", () => {
		const dir = tempDir("pi-web-kanban-bound-");
		try {
			const file = join(dir, "s.jsonl");
			const firstLine = '{\"type\":\"session\",\"id\":\"sess-long\",\"cwd\":\"C:\\\\x\",\"pad\":\"' + "x".repeat(SESSION_HEADER_READ_LIMIT) + '\"}';
			writeFileSync(file, firstLine + "\n", "utf8");
			expect(readSessionHeader(file)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("valid JSON plus padding that pushes the first line past the bound is rejected; within-bound padding and EOF lines parse", () => {
		const dir = tempDir("pi-web-kanban-padding-");
		try {
			const headerJson = JSON.stringify({ type: "session", id: "sess-pad", cwd: "C:\\pad" });
			const overlongFile = join(dir, "overlong.jsonl");
			writeFileSync(overlongFile, headerJson + " ".repeat(SESSION_HEADER_READ_LIMIT) + "\n", "utf8");
			expect(readSessionHeader(overlongFile)).toBeUndefined();
			const overlongEofFile = join(dir, "overlong-eof.jsonl");
			writeFileSync(overlongEofFile, headerJson + " ".repeat(SESSION_HEADER_READ_LIMIT), "utf8");
			expect(readSessionHeader(overlongEofFile)).toBeUndefined();
			const withinFile = join(dir, "within.jsonl");
			writeFileSync(withinFile, headerJson + " ".repeat(100) + "\n", "utf8");
			expect(readSessionHeader(withinFile)).toEqual({ id: "sess-pad", cwd: "C:\\pad" });
			const eofFile = join(dir, "eof.jsonl");
			writeFileSync(eofFile, headerJson, "utf8");
			expect(readSessionHeader(eofFile)).toEqual({ id: "sess-pad", cwd: "C:\\pad" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("missing and non-session first lines are undefined", () => {
		const dir = tempDir("pi-web-kanban-header-");
		try {
			expect(readSessionHeader(join(dir, "missing.jsonl"))).toBeUndefined();
			const file = join(dir, "s.jsonl");
			writeFileSync(file, JSON.stringify({ type: "message", text: "hi" }) + "\n", "utf8");
			expect(readSessionHeader(file)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
