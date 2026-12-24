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
	selectKanbanProjection,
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
	test("a valid projection keeps exact card, column and state fields", () => {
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
			expect(readKanbanProjection(file)).toEqual(expected);
			expect(readFileSync(file, "utf8")).toBe(before); // read-only: file untouched
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("approved spike liveCapture values survive the parse", () => {
		const spike = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "kanban-spike.json"), "utf8")) as {
			liveCapture: { values: { seq: number; ownerPid: number; sessionId: string; generatedAt: string; cwd: string } };
		};
		const v = spike.liveCapture.values;
		const dir = tempDir("pi-web-kanban-spike-");
		try {
			const file = writeProjectionFile(dir, "projection.json", projection({ seq: v.seq, ownerPid: v.ownerPid, sessionId: v.sessionId, cwd: v.cwd, generatedAt: v.generatedAt }));
			const parsed = readKanbanProjection(file);
			expect(parsed?.seq).toBe(v.seq);
			expect(parsed?.ownerPid).toBe(v.ownerPid);
			expect(parsed?.sessionId).toBe(v.sessionId);
			expect(parsed?.generatedAt).toBe(v.generatedAt);
			expect(parsed?.cwd).toBe(v.cwd);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("malformed JSON and a missing file are undefined, never a throw", () => {
		const dir = tempDir("pi-web-kanban-bad-");
		try {
			expect(readKanbanProjection(writeProjectionFile(dir, "bad.json", "{not json"))).toBeUndefined();
			expect(readKanbanProjection(join(dir, "missing.json"))).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("schemaVersion mismatch and missing/non-integer seq/ownerPid are rejected by parseProjection", () => {
		const dir = tempDir("pi-web-kanban-reject-");
		try {
			const base = projection();
			expect(readKanbanProjection(writeProjectionFile(dir, "a.json", { ...base, schemaVersion: 2 }))).toBeUndefined();
			expect(readKanbanProjection(writeProjectionFile(dir, "b.json", { ...base, seq: 1.5 }))).toBeUndefined();
			expect(readKanbanProjection(writeProjectionFile(dir, "c.json", { ...base, seq: undefined }))).toBeUndefined();
			const noOwner = { ...base } as Record<string, unknown>;
			delete noOwner.ownerPid;
			expect(readKanbanProjection(writeProjectionFile(dir, "d.json", noOwner))).toBeUndefined();
			expect(readKanbanProjection(writeProjectionFile(dir, "e.json", { ...base, ownerPid: "9180" }))).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("createKanbanReader — discover then parse, total on failure", () => {
	test("returns the parsed projection for the discovered path", async () => {
		const seen: string[] = [];
		const reader = createKanbanReader(async () => "p/projection.json", (path) => {
			seen.push(path);
			return projection();
		});
		expect(await reader.read("w5")).toEqual(projection());
		expect(seen).toEqual(["p/projection.json"]);
	});

	test("no discovered path or an unparseable one is undefined; a throwing discover is undefined", async () => {
		const noPath = createKanbanReader(async () => undefined, () => projection());
		expect(await noPath.read("w5")).toBeUndefined();
		const unparseable = createKanbanReader(async () => "p/projection.json", () => undefined);
		expect(await unparseable.read("w5")).toBeUndefined();
		const throwing = createKanbanReader(async () => {
			throw new Error("scan failed");
		}, () => projection());
		expect(await throwing.read("w5")).toBeUndefined();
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
			panes: async () => [{ sessionPath: "s.jsonl", cwd: "C:\\x" }],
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
			expect(await discoverer({ header: () => undefined, panes: async () => [{ sessionPath: "s.jsonl" }], roots })("w5")).toBeUndefined(); // no id, no cwd
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
