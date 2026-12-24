/**
 * Tests for scripts/pi-web/workspace.ts — the additive workspace projection.
 *
 * Driven by the same live capture as `snapshot.test.ts`: parent `w5:p1` on
 * `w5:t1`, Kanban side pane `w5:p61` on `w5:t1` (role `none`, no session),
 * child `w5:p65` on `w5:t57`. `projectWorkspace` must keep every existing
 * `SessionRow` field, add workspace/tab identity from the matching
 * `SnapshotPane`, and classify without inventing kinds.
 *
 * Run from the repo root: `bun test scripts/pi-web/workspace.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { RunRecord } from "../../agent/extensions/subagent-herdr/rundir.js";
import { buildSessionsPayload } from "./daemon.js";
import type { SessionRow } from "./daemon.js";
import { snapshotFromReply } from "./snapshot.js";
import type { Snapshot, SnapshotPane } from "./snapshot.js";
import { classifyWorkspacePane, projectWorkspace } from "./workspace.js";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "snapshot.json"), "utf8"));
const snapshot = snapshotFromReply({ ok: true, result: fixture.reply.result })!;

const IDLE_BUSY = { busy: false, reason: "idle", queueDepth: 0 } as const;

async function fixtureRows(): Promise<SessionRow[]> {
	const payload = await buildSessionsPayload(snapshot.panes, {
		metaFor: (runId) =>
			runId === "sub-b545"
				? ({ runId, agent: "worker", task: "t", cwd: "C:\\x", status: "running", startedAt: 0, ownerPane: "w5:p1" } as RunRecord)
				: undefined,
		questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
		busyInfo: () => ({ ...IDLE_BUSY }),
		observe: () => {},
	});
	return payload.panes;
}

describe("projectWorkspace — additive projection over the sessions rows", () => {
	test("keeps every SessionRow field and adds workspace/tab/kind from the matching pane", async () => {
		const rows = await fixtureRows();
		const payload = projectWorkspace(snapshot, rows);

		expect(payload.panes.map((p) => p.pane)).toEqual(["w5:p1", "w5:p61", "w5:p65"]);

		const parent = payload.panes.find((p) => p.pane === "w5:p1")!;
		expect(parent.workspaceId).toBe("w5");
		expect(parent.tabId).toBe("w5:t1");
		expect(parent.kind).toBe("pi");
		expect(parent.terminalId).toBe("term_662cae058ad5b1");
		expect(parent.agentKind).toBe("pi");
		// Every pre-existing field survives untouched.
		expect(parent.role).toBe("parent");
		expect(parent.status).toBe("idle");
		expect(parent.cwd).toBe("C:\\Users\\diept\\.pi");
		expect(parent.sessionPath).toContain("agent\\sessions\\");
		expect(parent.pending).toBe(false);
		expect(parent.modalDisabled).toBe(false);
		expect(parent.busy).toEqual(IDLE_BUSY);
		expect(parent.controls.prompt.allowed).toBe(true);

		const child = payload.panes.find((p) => p.pane === "w5:p65")!;
		expect(child.workspaceId).toBe("w5");
		expect(child.tabId).toBe("w5:t57");
		expect(child.kind).toBe("pi");
		expect(child.role).toBe("child");
		expect(child.ownerPane).toBe("w5:p1");
		expect(child.label).toBe("worker sub-b545");

		const side = payload.panes.find((p) => p.pane === "w5:p61")!;
		expect(side.workspaceId).toBe("w5");
		expect(side.tabId).toBe("w5:t1");
		expect(side.kind).toBe("terminal");
		expect(side.role).toBe("none");
		expect(side.label).toBe("Kanban");
	});

	test("carries the snapshot metadata (including workspaces/tabs) alongside the projected panes", async () => {
		const payload = projectWorkspace(snapshot, await fixtureRows());
		expect(payload.version).toBe("0.9.3");
		expect(payload.protocol).toBe(22);
		expect(payload.focusedWorkspaceId).toBe("w5");
		expect(payload.focusedTabId).toBe("w5:t57");
		expect(payload.focusedPaneId).toBe("w5:p65");
		expect(payload.workspaces).toEqual([
			{ workspaceId: "w5", number: 1, label: ".pi", focused: true, paneCount: 3, activeTabId: "w5:t57" },
		]);
		expect(payload.tabs!.find((t) => t.tabId === "w5:t57")!.label).toBe("worker sub-b545");
	});

	test("does not mutate the input rows", async () => {
		const rows = await fixtureRows();
		const before = JSON.parse(JSON.stringify(rows));
		projectWorkspace(snapshot, rows);
		expect(JSON.parse(JSON.stringify(rows))).toEqual(before);
		expect("workspaceId" in rows[0]!).toBe(false);
	});

	test("a row with no matching pane is omitted from WorkspacePayload, never throws", () => {
		const ghost: SessionRow = {
			pane: "w9:p99",
			status: "idle",
			role: "none",
			label: "",
			name: "",
			cwd: "",
			sessionPath: "",
			pending: false,
			modalDisabled: false,
			busy: { ...IDLE_BUSY },
			controls: { prompt: { allowed: true }, abort: { allowed: false }, steer: { allowed: false }, forceClose: { allowed: false } } as SessionRow["controls"],
		};
		const payload = projectWorkspace({ panes: [] }, [ghost]);
		expect(payload.panes).toEqual([]);
	});

	test("rows whose matching pane has no usable workspaceId/tabId are omitted; routable rows keep order", () => {
		const row = (pane: string): SessionRow => ({
			pane,
			status: "idle",
			role: "none",
			label: "",
			name: "",
			cwd: "",
			sessionPath: "",
			pending: false,
			modalDisabled: false,
			busy: { ...IDLE_BUSY },
			controls: {} as SessionRow["controls"],
		});
		const pane = (over: Partial<SnapshotPane>): SnapshotPane => ({ paneId: "w5:p1", focused: false, status: "idle", ...over });
		const snapshot: Snapshot = {
			panes: [
				pane({ paneId: "w5:p1", workspaceId: "w5", tabId: "w5:t1" }),
				pane({ paneId: "w5:p2", tabId: "w5:t1" }), // no workspaceId
				pane({ paneId: "w5:p3", workspaceId: "w5" }), // no tabId
				pane({ paneId: "w5:p4", workspaceId: "", tabId: "w5:t1" }), // empty workspaceId
				pane({ paneId: "w5:p5", workspaceId: "w5", tabId: "" }), // empty tabId
				pane({ paneId: "w5:p6", workspaceId: "w5", tabId: "w5:t2" }),
			],
		};
		const payload = projectWorkspace(snapshot, ["w5:p1", "w5:p2", "w5:p3", "w5:p4", "w5:p5", "w5:p6", "w5:p99"].map(row));
		expect(payload.panes.map((p) => [p.pane, p.workspaceId, p.tabId])).toEqual([
			["w5:p1", "w5", "w5:t1"],
			["w5:p6", "w5", "w5:t2"],
		]);
		for (const p of payload.panes) {
			expect(p.workspaceId).not.toBe("");
			expect(p.tabId).not.toBe("");
		}
	});
});

describe("classifyWorkspacePane — pi / terminal / unknown", () => {
	const pane = (over: Partial<SnapshotPane> = {}): SnapshotPane => ({ paneId: "w5:p1", focused: false, status: "idle", ...over });
	const row = (over: Partial<SessionRow> = {}): SessionRow =>
		({
			pane: "w5:p1",
			status: "idle",
			role: "parent",
			label: "",
			name: "",
			cwd: "",
			sessionPath: "",
			pending: false,
			modalDisabled: false,
			busy: { ...IDLE_BUSY },
			controls: {} as SessionRow["controls"],
			...over,
		});

	test("pi: a non-none role with a session path", () => {
		expect(classifyWorkspacePane(pane({ sessionPath: "s.jsonl" }), row({ role: "child" }))).toBe("pi");
	});

	test("pi: agentKind pi with a session path, even for a role-none row", () => {
		expect(classifyWorkspacePane(pane({ agentKind: "pi", sessionPath: "s.jsonl" }), row({ role: "none" }))).toBe("pi");
	});

	test("terminal: a non-pi agentKind", () => {
		expect(classifyWorkspacePane(pane({ agentKind: "shell" }), row({ role: "none" }))).toBe("terminal");
		expect(classifyWorkspacePane(pane({ agentKind: "shell", sessionPath: "s.jsonl" }), row({ role: "none" }))).toBe("terminal");
	});

	test("terminal: role none with no session path", () => {
		expect(classifyWorkspacePane(pane(), row({ role: "none" }))).toBe("terminal");
	});

	test("unknown: role none with a session path and no agentKind", () => {
		expect(classifyWorkspacePane(pane({ sessionPath: "s.jsonl" }), row({ role: "none" }))).toBe("unknown");
	});

	test("unknown: no session path and no terminal signal", () => {
		expect(classifyWorkspacePane(pane({ agentKind: "pi" }), row({ role: "parent" }))).toBe("unknown");
	});
});

describe("projectWorkspace — remoteStatusFor seam (Task 6)", () => {
	test("attaches remote only for session-bearing panes, and only when the seam returns a status", async () => {
		const payload = projectWorkspace(snapshot, await fixtureRows(), (pane) =>
			pane.paneId === "w5:p1" ? { kind: "remote", host: "eagle", state: "ready", liveSessions: 1, here: true } : undefined,
		);
		const parent = payload.panes.find((p) => p.pane === "w5:p1")!;
		expect(parent.remote).toEqual({ kind: "remote", host: "eagle", state: "ready", liveSessions: 1, here: true });
		for (const p of payload.panes.filter((x) => x.pane !== "w5:p1")) {
			expect("remote" in p).toBe(false);
		}
	});

	test("an unknown status is attached for a session-bearing pane; without the seam no pane carries remote", async () => {
		const withSeam = projectWorkspace(snapshot, await fixtureRows(), () => ({ kind: "unknown", reason: "unrecoverable" }));
		const parent = withSeam.panes.find((p) => p.pane === "w5:p1")!;
		expect(parent.remote).toEqual({ kind: "unknown", reason: "unrecoverable" });
		const side = withSeam.panes.find((p) => p.pane === "w5:p61")!;
		expect("remote" in side).toBe(false);

		const without = projectWorkspace(snapshot, await fixtureRows());
		for (const p of without.panes) expect("remote" in p).toBe(false);
	});
});
