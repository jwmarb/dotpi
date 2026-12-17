/**
 * Tests for scripts/pi-web/sessions.ts — D3's tree, on a live capture.
 *
 * The fixture is `fixtures/snapshot.json`: the **captured** `session.snapshot`
 * reply from the Phase A spike (see its `_source`), not a hand-written mock —
 * the anti-guessing record the plan names as this suite's evidence. In it:
 *
 *   - `w5:p1`  — a parent pi session (`agent/sessions/…jsonl`);
 *   - `w5:p61` — herdr's Kanban side pane: not a pi session, appears nowhere;
 *   - `w5:p65` — a subagent (`agent/subagent-runs/sub-b545/…jsonl`, label
 *     `worker sub-b545`), whose `meta.json` carries `ownerPane: "w5:p1"`.
 *
 * The plan's verify list, each pinned below: the parents/children/orphans
 * partition; the `-sub-` grammar cases; a child with a **missing** `meta.json`
 * still classifies by path (into `orphans`, never top level); and `parentCount`
 * ignoring children.
 *
 * Run from the repo root: `bun test scripts/pi-web/sessions.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { classify, parentCount, runIdFromName, runIdFromPath, classifyPane } from "./sessions.js";
import type { SessionPane } from "./sessions.js";
import { snapshotFromReply } from "./snapshot.js";
import type { RunRecord } from "../../agent/extensions/subagent-herdr/rundir.js";

/** The captured snapshot (spike 1), through the module that reads it. */
const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "snapshot.json"), "utf8"));
const snapshot = snapshotFromReply({ ok: true, result: fixture.reply.result });

/** A `RunRecord` stand-in: `classify` only reads `ownerPane`. */
const record = (ownerPane: string): RunRecord =>
	({ runId: "sub-a3f1", agent: "worker", task: "t", cwd: "C:\\x", status: "running", startedAt: 0, ownerPane }) as RunRecord;

/** The pane the fixture's shape makes easiest: a child by path, at any pane id. */
const childPane = (paneId: string, runId: string, extra: Partial<SessionPane> = {}): SessionPane => ({
	paneId,
	focused: false,
	status: "working",
	sessionPath: `C:\\Users\\diept\\.pi\\agent\\subagent-runs\\${runId}\\2026-12-17T00-00-00-000Z_${runId}.jsonl`,
	...extra,
});

const parentPane = (paneId: string, extra: Partial<SessionPane> = {}): SessionPane => ({
	paneId,
	focused: false,
	status: "idle",
	sessionPath: `C:\\Users\\diept\\.pi\\agent\\sessions\\--C--Users-diept-.pi--\\2026-12-17T00-00-00-000Z_01a2.jsonl`,
	...extra,
});

describe("the captured snapshot", () => {
	test("parses through snapshot.ts into typed panes", () => {
		expect(snapshot).toBeDefined();
		expect(snapshot!.version).toBe("0.9.3");
		expect(snapshot!.protocol).toBe(22);
		expect(snapshot!.panes.map((p) => p.paneId)).toEqual(["w5:p1", "w5:p61", "w5:p65"]);
		expect(snapshot!.focusedPaneId).toBe("w5:p65");
	});

	test("parents / children / orphans partition the capture", () => {
		const tree = classify(snapshot!.panes, () => record("w5:p1"));
		expect(tree.parents.map((c) => c.pane.paneId)).toEqual(["w5:p1"]);
		expect([...tree.childrenByOwnerPane.keys()]).toEqual(["w5:p1"]);
		expect(tree.childrenByOwnerPane.get("w5:p1")!.map((c) => c.pane.paneId)).toEqual(["w5:p65"]);
		expect(tree.orphans).toEqual([]);
		// The Kanban side pane (w5:p61) is in NO group: not a pi session.
		const all = [...tree.parents, ...[...tree.childrenByOwnerPane.values()].flat(), ...tree.orphans];
		expect(all.some((c) => c.pane.paneId === "w5:p61")).toBe(false);
	});

	test("the child's run id comes from the path, its grouping from metaFor", () => {
		const tree = classify(snapshot!.panes, (runId) => {
			expect(runId).toBe("sub-b545"); // what the daemon asks disk about
			return record("w5:p1");
		});
		expect(tree.childrenByOwnerPane.get("w5:p1")![0]!.runId).toBe("sub-b545");
	});

	test("a child whose meta.json is GONE is classified by path and orphaned", () => {
		// The design's 351/351 is about records that exist; a pruned run dir is
		// the common case on a long-lived host. It is a CHILD (path says so) and
		// an ORPHAN (no owner proof) — never a top-level node.
		const tree = classify(snapshot!.panes, () => undefined);
		expect(tree.parents.map((c) => c.pane.paneId)).toEqual(["w5:p1"]);
		expect(tree.orphans.map((c) => c.pane.paneId)).toEqual(["w5:p65"]);
		expect(tree.orphans[0]!.role).toBe("child");
		expect(tree.childrenByOwnerPane.size).toBe(0);
	});

	test("an ownerPane naming a CHILD pane (not a live parent) → orphan", () => {
		const panes = [parentPane("w5:p1"), childPane("w5:p2", "sub-1111"), childPane("w5:p3", "sub-2222")];
		const meta = new Map<string, string>([["sub-1111", "w5:p1"], ["sub-2222", "w5:p2"]]);
		const tree = classify(panes, (runId) => record(meta.get(runId) ?? ""));
		expect(tree.childrenByOwnerPane.get("w5:p1")!.map((c) => c.pane.paneId)).toEqual(["w5:p2"]);
		expect(tree.orphans.map((c) => c.pane.paneId)).toEqual(["w5:p3"]);
	});

	test("the capture's cwd, label and statuses are the tree's chips", () => {
		const byId = new Map(snapshot!.panes.map((p) => [p.paneId, p]));
		expect(byId.get("w5:p1")!.cwd).toBe("C:\\Users\\diept\\.pi");
		expect(byId.get("w5:p65")!.label).toBe("worker sub-b545");
		expect(byId.get("w5:p1")!.status).toBe("idle");
		expect(byId.get("w5:p65")!.status).toBe("working");
		expect(byId.get("w5:p61")!.status).toBe("unknown"); // side pane: herdr's own "no agent"
	});
});

describe("the -sub- grammar (RUN_ID_PATTERN applied, never restated)", () => {
	test("measured name/label shapes", () => {
		expect(runIdFromName("worker-sub-b545")).toBe("sub-b545"); // agent name (agent.list)
		expect(runIdFromName("worker sub-b545")).toBe("sub-b545"); // pane label (space, from the capture)
		expect(runIdFromName("sub-a3f1")).toBe("sub-a3f1"); // bare run id
		expect(runIdFromName("librarian-sub-ffff")).toBe("sub-ffff");
	});

	test("non-runs are not children", () => {
		for (const name of ["piwebfin01", "pi-1a2b", "worker-sub-zzzz", "worker-sub-b54g", "worker-SUB-b545", "worker-sub-b5455", "", "kanban"]) {
			expect(runIdFromName(name), `name ${JSON.stringify(name)} must not classify`).toBeUndefined();
		}
	});

	test("runIdFromPath: the segment after subagent-runs/, validated by the pattern", () => {
		expect(runIdFromPath("C:\\x\\agent\\subagent-runs\\sub-a3f1\\s.jsonl")).toBe("sub-a3f1");
		expect(runIdFromPath("/home/j/.pi/agent/subagent-runs/sub-a3f1/s.jsonl")).toBe("sub-a3f1");
		expect(runIdFromPath("C:\\x\\agent\\subagent-runs\\sub-XYZW\\s.jsonl")).toBeUndefined();
		expect(runIdFromPath("C:\\x\\agent\\sessions\\p.jsonl")).toBeUndefined();
		expect(runIdFromPath(undefined)).toBeUndefined();
	});

	test("classifyPane arms: path-parent, path-child, name-child, none", () => {
		expect(classifyPane(parentPane("w5:p1"))?.role).toBe("parent");
		expect(classifyPane(childPane("w5:p2", "sub-a3f1"))?.role).toBe("child");
		// A child whose transcript file pi has not created yet: no path, name decides.
		expect(classifyPane({ paneId: "w5:p9", focused: false, status: "unknown", name: "worker-sub-0f0f" })).toEqual({
			pane: { paneId: "w5:p9", focused: false, status: "unknown", name: "worker-sub-0f0f" },
			role: "child",
			runId: "sub-0f0f",
		});
		expect(classifyPane({ paneId: "w5:p61", focused: false, status: "unknown", label: "Kanban" })).toBeUndefined();
	});
});

describe("parentCount — the lifetime signal", () => {
	test("counts parents; children, side panes and shells are invisible to it", () => {
		const panes = [
			parentPane("w5:p1"),
			parentPane("w5:p7"),
			childPane("w5:p2", "sub-1111"),
			childPane("w5:p3", "sub-2222"),
			{ paneId: "w5:p61", focused: false, status: "unknown" as const, label: "Kanban" },
		];
		expect(parentCount(panes)).toBe(2);
	});

	test("zero parents with live children is ZERO — children never keep the daemon alive", () => {
		const tree = classify([childPane("w5:p2", "sub-1111")], () => undefined);
		expect(tree.parents.length).toBe(0);
		expect(parentCount([childPane("w5:p2", "sub-1111")])).toBe(0);
		expect(tree.orphans.length).toBe(1); // and the child is not top level
	});
});
