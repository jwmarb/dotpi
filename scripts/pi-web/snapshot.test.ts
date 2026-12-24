/**
 * Tests for scripts/pi-web/snapshot.ts — the snapshot's field vocabulary.
 *
 * Driven by the same live capture as `sessions.test.ts` (the fixture is the
 * anti-guessing record), plus the normalisation arms the capture cannot show:
 * an unknown `agent_status`, a pane with no `pane_id`, a reply from the CLI
 * arm, a reply that is not a snapshot.
 *
 * Status is herdr's enum — `idle|working|blocked|done|unknown`, **no
 * "waiting"** — and the Phase A caveat (0/20 `blocked` for questionnaires)
 * lives with the type, not a test: the enum is herdr's, the daemon must not
 * invent members for it.
 *
 * Run from the repo root: `bun test scripts/pi-web/snapshot.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { normalizeAgentStatus, readPane, readSnapshot, readTab, readWorkspace, snapshotFromReply } from "./snapshot.js";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "snapshot.json"), "utf8"));

describe("normalizeAgentStatus — herdr's enum, no invented members", () => {
	test("every measured value passes through", () => {
		for (const s of ["idle", "working", "blocked", "done", "unknown"] as const) {
			expect(normalizeAgentStatus(s)).toBe(s);
		}
	});

	test("anything else reads unknown — the enum's own 'no idea'", () => {
		for (const v of ["waiting", "BUSY", "", null, undefined, 7, {}]) {
			expect(normalizeAgentStatus(v)).toBe("unknown");
		}
	});
});

describe("readPane / readSnapshot — the captured wire shape", () => {
	const snapshot = readSnapshot(fixture.reply.result.snapshot);

	test("the capture parses: version, protocol, focus pointers, panes", () => {
		expect(snapshot!.version).toBe("0.9.3");
		expect(snapshot!.protocol).toBe(22);
		expect(snapshot!.focusedWorkspaceId).toBe("w5");
		expect(snapshot!.focusedTabId).toBe("w5:t57");
		expect(snapshot!.focusedPaneId).toBe("w5:p65");
		expect(snapshot!.panes.length).toBe(3);
	});

	test("the parent pane's accessors: id, cwd, status, agent_session.value", () => {
		const p = snapshot!.panes.find((x) => x.paneId === "w5:p1")!;
		expect(p.workspaceId).toBe("w5");
		expect(p.tabId).toBe("w5:t1");
		expect(p.cwd).toBe("C:\\Users\\diept\\.pi");
		expect(p.status).toBe("idle");
		expect(p.sessionPath).toContain("agent\\sessions\\");
		expect(p.sessionPath!.endsWith(".jsonl")).toBe(true);
		expect(p.agentKind).toBe("pi");
		expect(p.focused).toBe(false);
	});

	test("the child pane: label + subagent-runs path; the side pane: no session", () => {
		const child = snapshot!.panes.find((x) => x.paneId === "w5:p65")!;
		expect(child.label).toBe("worker sub-b545");
		expect(child.sessionPath).toContain("agent\\subagent-runs\\sub-b545\\");
		const side = snapshot!.panes.find((x) => x.paneId === "w5:p61")!;
		expect(side.label).toBe("Kanban");
		expect(side.sessionPath).toBeUndefined();
		expect(side.status).toBe("unknown");
	});

	test("a pane object carrying `name` (the agent.get shape) keeps it", () => {
		const p = readPane({ pane_id: "w5:p9", name: "worker-sub-b545", agent_status: "working" });
		expect(p!.name).toBe("worker-sub-b545");
	});

	test("garbage panes are dropped, not thrown; a pane_id is required", () => {
		expect(readPane(null)).toBeUndefined();
		expect(readPane("pane")).toBeUndefined();
		expect(readPane({ tab_id: "w5:t1" })).toBeUndefined();
		const snapshot = readSnapshot({ panes: [null, 1, "x", { pane_id: "w5:p1" }] });
		expect(snapshot!.panes.map((p) => p.paneId)).toEqual(["w5:p1"]);
	});

	test("a status outside the enum normalises on read", () => {
		const p = readPane({ pane_id: "w5:p1", agent_status: "waiting" });
		expect(p!.status).toBe("unknown");
	});
});


describe("readWorkspace / readTab — the captured workspaces and tabs", () => {
	test("the capture parses the workspace and tabs", () => {
		const snapshot = readSnapshot(fixture.reply.result.snapshot)!;
		expect(snapshot.workspaces).toEqual([
			{ workspaceId: "w5", number: 1, label: ".pi", focused: true, paneCount: 3, activeTabId: "w5:t57" },
		]);
		const tab = snapshot.tabs!.find((t) => t.tabId === "w5:t57")!;
		expect(tab).toEqual({ tabId: "w5:t57", workspaceId: "w5", number: 167, label: "worker sub-b545", focused: true, paneCount: 1 });
		expect(snapshot.tabs!.find((t) => t.tabId === "w5:t1")!.label).toBe("1");
	});

	test("readWorkspace / readTab parse one entry each", () => {
		expect(readWorkspace({ workspace_id: "w5", number: 1, label: ".pi", focused: true, pane_count: 3, active_tab_id: "w5:t57" })).toEqual({
			workspaceId: "w5",
			number: 1,
			label: ".pi",
			focused: true,
			paneCount: 3,
			activeTabId: "w5:t57",
		});
		expect(readTab({ tab_id: "w5:t57", workspace_id: "w5", number: 167, label: "worker sub-b545", focused: true, pane_count: 1 })).toEqual({
			tabId: "w5:t57",
			workspaceId: "w5",
			number: 167,
			label: "worker sub-b545",
			focused: true,
			paneCount: 1,
		});
	});

	test("malformed workspace/tab entries are skipped, never thrown", () => {
		expect(readWorkspace(null)).toBeUndefined();
		expect(readWorkspace("w5")).toBeUndefined();
		expect(readWorkspace({ number: 1 })).toBeUndefined(); // no workspace_id
		expect(readTab(null)).toBeUndefined();
		expect(readTab({ workspace_id: "w5" })).toBeUndefined(); // no tab_id
		const snapshot = readSnapshot({
			panes: [],
			workspaces: [null, 1, "x", { workspace_id: "w5", focused: true }, { number: 2 }],
			tabs: [null, { tab_id: "w5:t1", workspace_id: "w5", focused: false }, { workspace_id: "w5" }],
		});
		expect(snapshot!.workspaces).toEqual([{ workspaceId: "w5", focused: true }]);
		expect(snapshot!.tabs).toEqual([{ tabId: "w5:t1", workspaceId: "w5", focused: false }]);
	});

	test("absent workspaces/tabs stay undefined, not empty", () => {
		const snapshot = readSnapshot({ panes: [] });
		expect(snapshot!.workspaces).toBeUndefined();
		expect(snapshot!.tabs).toBeUndefined();
	});
});

describe("snapshotFromReply — both arms, one shape", () => {
	test("the captured socket reply digs out its snapshot", () => {
		const s = snapshotFromReply({ ok: true, result: fixture.reply.result });
		expect(s!.panes.length).toBe(3);
	});

	test("a transport failure, a foreign type, and a shapeless result all read as 'no snapshot'", () => {
		expect(snapshotFromReply({ ok: false, code: "timeout" })).toBeUndefined();
		expect(snapshotFromReply({ ok: true, result: { type: "ok" } })).toBeUndefined();
		expect(snapshotFromReply({ ok: true, result: {} })).toBeUndefined();
		expect(snapshotFromReply({ ok: true, result: { type: "session_snapshot" } })).toBeUndefined();
	});
});
