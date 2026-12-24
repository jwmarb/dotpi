/**
 * Tests for scripts/pi-web/terminal.ts — verified terminal transport.
 *
 * Every wire shape is the approved Task 0 spike
 * (`fixtures/terminal-spike.json`, herdr 0.9.3 / protocol 22): socket
 * `recent_unwrapped` (CLI `recent-unwrapped`), text at `result.read.text`,
 * `tab.create` root pane at `result.root_pane.pane_id`, and `revision`
 * staying 0. No live herdr: `call` and the queue are injected fakes, plus
 * one real-queue integration check for the human-wins lease order.
 *
 * Run from the repo root: `bun test scripts/pi-web/terminal.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { SocketReply } from "./herdr-socket.js";
import { createInjectQueue } from "./queue.js";
import type { PaneInjectQueue } from "./queue.js";
import type { WorkspacePane } from "./workspace.js";
import {
	createTerminalPane,
	injectTerminalInput,
	readTerminalPane,
	selectTerminalTarget,
} from "./terminal.js";
import type { TerminalInputBody } from "./terminal.js";

type Call = (method: string, params: Record<string, unknown>) => Promise<SocketReply>;

const recordedCall = (replies: Record<string, SocketReply>): { call: Call; calls: { method: string; params: Record<string, unknown> }[] } => {
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const call: Call = async (method, params) => {
		calls.push({ method, params });
		return replies[method] ?? { ok: false, code: "unscripted", message: `${method} was not scripted` };
	};
	return { call, calls };
};

function pane(over: Partial<WorkspacePane> & { pane: string }): WorkspacePane {
	return {
		status: "idle",
		role: "none",
		label: "",
		name: "",
		cwd: "C:\\x",
		sessionPath: "",
		pending: false,
		modalDisabled: false,
		busy: { busy: false, reason: "idle", queueDepth: 0 },
		controls: {} as WorkspacePane["controls"],
		workspaceId: "w5",
		tabId: "w5:t1",
		kind: "terminal",
		...over,
	};
}

describe("selectTerminalTarget", () => {
	test("matches only a terminal pane in the same workspace and cwd", () => {
		const panes = [
			pane({ pane: "w5:p1", kind: "pi", role: "parent", sessionPath: "s.jsonl" }),
			pane({ pane: "w5:p2", cwd: "C:\\other" }),
			pane({ pane: "w9:p3", workspaceId: "w9" }),
			pane({ pane: "w5:p4" }),
		];
		expect(selectTerminalTarget(panes, { workspaceId: "w5", cwd: "C:\\x" })?.pane).toBe("w5:p4");
	});

	test("never matches a parent or orphan across workspace", () => {
		const panes = [
			pane({ pane: "w9:p1", workspaceId: "w9", kind: "pi", role: "parent", sessionPath: "s.jsonl" }),
			pane({ pane: "w9:p2", workspaceId: "w9", kind: "pi", role: "child", sessionPath: "s.jsonl" }),
		];
		expect(selectTerminalTarget(panes, { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		expect(selectTerminalTarget(panes, { workspaceId: "w9", cwd: "C:\\x" })).toBeUndefined();
	});

	test("host, when supplied, must match the pane's host", () => {
		const local = pane({ pane: "w5:p1", host: "local" } as Partial<WorkspacePane> & { pane: string; host: string });
		const remote = pane({ pane: "w5:p2", host: "hornet.lan" } as Partial<WorkspacePane> & { pane: string; host: string });
		expect(selectTerminalTarget([local, remote], { workspaceId: "w5", cwd: "C:\\x", host: "hornet.lan" })?.pane).toBe("w5:p2");
		expect(selectTerminalTarget([local], { workspaceId: "w5", cwd: "C:\\x", host: "hornet.lan" })).toBeUndefined();
		expect(selectTerminalTarget([local], { workspaceId: "w5", cwd: "C:\\x" })?.pane).toBe("w5:p1");
	});

	test("rejects role-child, session, ownerPane and pi panes even when kind is terminal", () => {
		expect(selectTerminalTarget([pane({ pane: "w5:p1", kind: "terminal", role: "child" })], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		expect(selectTerminalTarget([pane({ pane: "w5:p1", kind: "terminal", sessionPath: "s.jsonl" })], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		expect(selectTerminalTarget([pane({ pane: "w5:p1", kind: "terminal", ownerPane: "w5:p0" })], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		expect(selectTerminalTarget([pane({ pane: "w5:p1", kind: "terminal", agentKind: "pi" })], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
	});

	test("unknown remote evidence fails closed; a known remote host does not match when host is unspecified", () => {
		const unknownRemote = pane({ pane: "w5:p1", remote: { kind: "remote" } } as Partial<WorkspacePane> & { pane: string; remote: unknown });
		expect(selectTerminalTarget([unknownRemote], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		const remote = pane({ pane: "w5:p2", host: "hornet.lan" } as Partial<WorkspacePane> & { pane: string; host: string });
		expect(selectTerminalTarget([remote], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		expect(selectTerminalTarget([remote], { workspaceId: "w5", cwd: "C:\\x", host: "local" })).toBeUndefined();
	});

	test("remote.kind takes precedence over remote.host: unknown kind with host local fails closed", () => {
		const unknownKind = pane({ pane: "w5:p1", remote: { kind: "unknown", host: "local" } } as Partial<WorkspacePane> & { pane: string; remote: unknown });
		expect(selectTerminalTarget([unknownKind], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		expect(selectTerminalTarget([unknownKind], { workspaceId: "w5", cwd: "C:\\x", host: "local" })).toBeUndefined();
		const invalidKind = pane({ pane: "w5:p2", remote: { kind: "bogus", host: "local" } } as Partial<WorkspacePane> & { pane: string; remote: unknown });
		expect(selectTerminalTarget([invalidKind], { workspaceId: "w5", cwd: "C:\\x", host: "local" })).toBeUndefined();
		const missingKind = pane({ pane: "w5:p3", remote: { host: "local" } } as Partial<WorkspacePane> & { pane: string; remote: unknown });
		expect(selectTerminalTarget([missingKind], { workspaceId: "w5", cwd: "C:\\x", host: "local" })).toBeUndefined();
	});

	test("remote.kind local wins over a remote-looking host; kind remote requires its host", () => {
		const localKind = pane({ pane: "w5:p1", remote: { kind: "local", host: "hornet.lan" } } as Partial<WorkspacePane> & { pane: string; remote: unknown });
		expect(selectTerminalTarget([localKind], { workspaceId: "w5", cwd: "C:\\x" })?.pane).toBe("w5:p1");
		expect(selectTerminalTarget([localKind], { workspaceId: "w5", cwd: "C:\\x", host: "hornet.lan" })).toBeUndefined();
		const remoteKind = pane({ pane: "w5:p2", remote: { kind: "remote", host: "hornet.lan" } } as Partial<WorkspacePane> & { pane: string; remote: unknown });
		expect(selectTerminalTarget([remoteKind], { workspaceId: "w5", cwd: "C:\\x", host: "hornet.lan" })?.pane).toBe("w5:p2");
		expect(selectTerminalTarget([remoteKind], { workspaceId: "w5", cwd: "C:\\x" })).toBeUndefined();
		const remoteKindLocalHost = pane({ pane: "w5:p3", remote: { kind: "remote", host: "local" } } as Partial<WorkspacePane> & { pane: string; remote: unknown });
		expect(selectTerminalTarget([remoteKindLocalHost], { workspaceId: "w5", cwd: "C:\\x", host: "local" })).toBeUndefined();
	});
});

describe("createTerminalPane", () => {
	test("no match path: tab.create with focus:false, no agent.start, IDs from the reply", async () => {
		const { call, calls } = recordedCall({
			"tab.create": {
				ok: true,
				result: {
					type: "tab_created",
					tab: { tab_id: "w5:t9", workspace_id: "w5" },
					root_pane: { pane_id: "w5:p9" },
				},
			},
		});
		const created = await createTerminalPane(call, { workspaceId: "w5", cwd: "C:\\x", label: "term" });
		expect(created).toEqual({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" });
		expect(calls).toEqual([{ method: "tab.create", params: { workspace_id: "w5", cwd: "C:\\x", label: "term", focus: false } }]);
		expect(calls.map((c) => c.method)).not.toContain("agent.start");
	});

	test("omits workspace_id when no workspace is given", async () => {
		const { call, calls } = recordedCall({
			"tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9", workspace_id: "w5" }, root_pane: { pane_id: "w5:p9" } } },
		});
		await createTerminalPane(call, { cwd: "C:\\x", label: "term" });
		expect(calls[0]?.params).toEqual({ cwd: "C:\\x", label: "term", focus: false });
	});

	test("malformed tab.create reply is a structured refusal, not a fake pane", async () => {
		const { call } = recordedCall({ "tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9" } } } });
		await expect(createTerminalPane(call, { workspaceId: "w5", cwd: "C:\\x", label: "term" })).rejects.toThrow(/malformed_tab_reply/);
	});

	test("herdr refusal propagates its own code", async () => {
		const { call } = recordedCall({ "tab.create": { ok: false, code: "workspace_not_found", message: "no such workspace" } });
		await expect(createTerminalPane(call, { workspaceId: "w9", cwd: "C:\\x", label: "term" })).rejects.toThrow(/workspace_not_found/);
	});

	test("accepts the nested result shape and falls back to the requested workspace when the reply omits workspace_id", async () => {
		const { call } = recordedCall({
			"tab.create": { ok: true, result: { result: { type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } } } },
		});
		const created = await createTerminalPane(call, { workspaceId: "w5", cwd: "C:\\x", label: "term" });
		expect(created).toEqual({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" });
	});

	test("nested reply with workspace_id wins over the requested workspace", async () => {
		const { call } = recordedCall({
			"tab.create": { ok: true, result: { result: { type: "tab_created", tab: { tab_id: "w9:t9", workspace_id: "w9" }, root_pane: { pane_id: "w9:p9" } } } },
		});
		const created = await createTerminalPane(call, { workspaceId: "w5", cwd: "C:\\x", label: "term" });
		expect(created).toEqual({ workspaceId: "w9", tabId: "w9:t9", paneId: "w9:p9" });
	});
});

function fakeQueue(held: boolean) {
	const events: string[] = [];
	const queue: PaneInjectQueue = {
		acquire(paneId, owner, opts) {
			events.push(`acquire:${paneId}:${owner}:${opts?.observed === true}`);
			if (held) return { ok: false, reason: "lease-held", holder: "other", expiresAt: 999 };
			return { ok: true, lease: { paneId, owner, acquiredAt: 0, expiresAt: 999, observed: opts?.observed === true } };
		},
		release(paneId, owner) {
			events.push(`release:${paneId}:${owner ?? ""}`);
		},
		enqueue() {
			events.push("enqueue");
			return { ok: true, position: 0 };
		},
		inject() {
			events.push("inject");
			return { ok: true, sent: true };
		},
		observeTerminalActivity(paneId) {
			events.push(`observe:${paneId}`);
			return { paneId, owner: "terminal", acquiredAt: 0, expiresAt: 999, observed: true };
		},
		observeTerminalActivityFor(paneId, owner) {
			events.push(`observe:${paneId}:${owner}`);
			if (held) return { ok: false, reason: "lease-held", holder: "other", expiresAt: 999 };
			return { ok: true, lease: { paneId, owner, acquiredAt: 0, expiresAt: 999, observed: true } };
		},
		busyInfo() {
			return { busy: false, reason: "idle" as const, queueDepth: 0 };
		},
		evictStale() {
			return 0;
		},
	};
	return { queue, events };
}

describe("injectTerminalInput", () => {
	test("held queue returns lease-held with zero socket calls, after observe", async () => {
		const { queue, events } = fakeQueue(true);
		const { call, calls } = recordedCall({});
		const result = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "echo hi" }, { call, queue, now: () => 0, id: () => "id-1" });
		expect(result).toMatchObject({ ok: false, code: "lease-held" });
		expect(calls).toEqual([]);
		expect(events[0]).toBe("observe:w5:p1:id-1");
	});

	test("text sends exactly pane.send_text {pane_id, text} — no implicit Enter — and releases", async () => {
		const { queue, events } = fakeQueue(false);
		const { call, calls } = recordedCall({ "pane.send_text": { ok: true, result: { type: "ok" } } });
		const result = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "echo hi" }, { call, queue, now: () => 0, id: () => "id-1" });
		expect(result).toEqual({ ok: true });
		expect(calls).toEqual([{ method: "pane.send_text", params: { pane_id: "w5:p1", text: "echo hi" } }]);
		expect(events.filter((e) => e.startsWith("observe"))).toHaveLength(1);
		expect(events.at(-1)).toBe("release:w5:p1:id-1");
	});

	test("keys send exactly pane.send_keys {pane_id, keys} and release even when the send fails", async () => {
		const { queue, events } = fakeQueue(false);
		const { call, calls } = recordedCall({ "pane.send_keys": { ok: false, code: "pane_not_found", message: "gone" } });
		const result = await injectTerminalInput("w5:p1", { pane: "w5:p1", keys: ["enter"] }, { call, queue, now: () => 0, id: () => "id-1" });
		expect(result).toMatchObject({ ok: false, code: "send-failed" });
		expect(calls).toEqual([{ method: "pane.send_keys", params: { pane_id: "w5:p1", keys: ["enter"] } }]);
		expect(events.filter((e) => e.startsWith("release"))).toHaveLength(1);
	});

	test("malformed bodies refuse without touching queue or socket", async () => {
		const { queue, events } = fakeQueue(false);
		const { call, calls } = recordedCall({});
		const deps = { call, queue, now: () => 0, id: () => "id-1" };
		expect(await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "x", keys: ["enter"] } as unknown as TerminalInputBody, deps)).toMatchObject({ ok: false, code: "bad-terminal-input" });
		expect(await injectTerminalInput("w5:p1", { pane: "w5:p1", keys: [] }, deps)).toMatchObject({ ok: false, code: "bad-terminal-input" });
		expect(await injectTerminalInput("", { pane: "", text: "x" }, deps)).toMatchObject({ ok: false, code: "bad-terminal-input" });
		expect(events).toEqual([]);
		expect(calls).toEqual([]);
	});

	test("real queue: browser input pre-empts a machine lease (human wins) and sends", async () => {
		const queue = createInjectQueue({ now: () => 0, send: () => {} });
		queue.acquire("w5:p1", "machine");
		const { call, calls } = recordedCall({ "pane.send_text": { ok: true, result: { type: "ok" } } });
		const result = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "echo hi" }, { call, queue, now: () => 0, id: () => "id-1" });
		expect(result).toEqual({ ok: true });
		expect(calls).toHaveLength(1);
	});

	test("per-request owners: a second request is lease-held while the first send is in flight", async () => {
		const queue = createInjectQueue({ now: () => 0, send: () => {} });
		let releaseFirst!: () => void;
		const firstSend = new Promise<SocketReply>((resolve) => { releaseFirst = () => resolve({ ok: true, result: { type: "ok" } }); });
		const calls: { method: string; params: Record<string, unknown> }[] = [];
		const call: Call = async (method, params) => {
			calls.push({ method, params });
			return method === "pane.send_text" && calls.length === 1 ? firstSend : { ok: true, result: { type: "ok" } };
		};
		const first = injectTerminalInput("w5:p1", { pane: "w5:p1", text: "first" }, { call, queue, now: () => 0, id: () => "req-1" });
		for (let i = 0; i < 10; i++) await Promise.resolve(); // first acquires and blocks in send
		const second = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "second" }, { call, queue, now: () => 0, id: () => "req-2" });
		expect(second).toMatchObject({ ok: false, code: "lease-held" });
		expect(calls).toHaveLength(1);
		releaseFirst();
		expect(await first).toEqual({ ok: true });
	});

	test("deferred send: a second request stays lease-held after fake time passes the 3000 ms observed TTL", async () => {
		let now = 0;
		const queue = createInjectQueue({ now: () => now, send: () => {} });
		let releaseFirst!: () => void;
		const firstSend = new Promise<SocketReply>((resolve) => { releaseFirst = () => resolve({ ok: true, result: { type: "ok" } }); });
		const calls: { method: string; params: Record<string, unknown> }[] = [];
		const call: Call = async (method, params) => {
			calls.push({ method, params });
			return method === "pane.send_text" && calls.length === 1 ? firstSend : { ok: true, result: { type: "ok" } };
		};
		const first = injectTerminalInput("w5:p1", { pane: "w5:p1", text: "first" }, { call, queue, now: () => now, id: () => "req-1" });
		for (let i = 0; i < 10; i++) await Promise.resolve(); // first acquires and blocks in send
		now = 5_000; // past OBSERVED_LEASE_TTL_MS (3000), still inside the send lease
		const second = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "second" }, { call, queue, now: () => now, id: () => "req-2" });
		expect(second).toMatchObject({ ok: false, code: "lease-held" });
		expect(calls).toHaveLength(1);
		releaseFirst();
		expect(await first).toEqual({ ok: true });
		// After the first send releases, the second request can proceed.
		const third = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "third" }, { call, queue, now: () => now, id: () => "req-3" });
		expect(third).toEqual({ ok: true });
	});
	test("non-expiring send lease: a second owner stays lease-held past 45_000 ms until the first send settles", async () => {
		let now = 0;
		const queue = createInjectQueue({ now: () => now, send: () => {} });
		let releaseFirst!: () => void;
		const firstSend = new Promise<SocketReply>((resolve) => { releaseFirst = () => resolve({ ok: true, result: { type: "ok" } }); });
		const calls: { method: string; params: Record<string, unknown> }[] = [];
		const call: Call = async (method, params) => {
			calls.push({ method, params });
			return method === "pane.send_text" && calls.length === 1 ? firstSend : { ok: true, result: { type: "ok" } };
		};
		const first = injectTerminalInput("w5:p1", { pane: "w5:p1", text: "first" }, { call, queue, now: () => now, id: () => "req-1" });
		for (let i = 0; i < 10; i++) await Promise.resolve(); // first acquires and blocks in send
		now = 46_000; // beyond the former 45_000 ms send-lease TTL, still pending
		const second = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "second" }, { call, queue, now: () => now, id: () => "req-2" });
		expect(second).toMatchObject({ ok: false, code: "lease-held" });
		expect(calls).toHaveLength(1); // zero second sends while the first is in flight
		releaseFirst();
		expect(await first).toEqual({ ok: true });
		// Settlement (the finally release), not time expiry, frees the pane.
		const third = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "third" }, { call, queue, now: () => now, id: () => "req-3" });
		expect(third).toEqual({ ok: true });
		expect(calls).toHaveLength(2);
	});


	test("validatePane refusal happens before observe, with zero socket calls", async () => {
		const { queue, events } = fakeQueue(false);
		const { call, calls } = recordedCall({});
		const result = await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "x" }, {
			call, queue, now: () => 0, id: () => "id-1",
			validatePane: () => false,
		});
		expect(result).toMatchObject({ ok: false, code: "not-terminal-pane" });
		expect(events).toEqual([]);
		expect(calls).toEqual([]);
	});

	test("presence of both arms is malformed even when the second arm is undefined", async () => {
		const { queue, events } = fakeQueue(false);
		const { call, calls } = recordedCall({});
		const deps = { call, queue, now: () => 0, id: () => "id-1" };
		expect(await injectTerminalInput("w5:p1", { pane: "w5:p1", text: "x", keys: undefined } as unknown as TerminalInputBody, deps)).toMatchObject({ ok: false, code: "bad-terminal-input" });
		expect(events).toEqual([]);
		expect(calls).toEqual([]);
	});
});

describe("readTerminalPane", () => {
	test("extracts result.read.text from the recorded spike reply", async () => {
		const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "terminal-spike.json"), "utf8"));
		const { call, calls } = recordedCall({ "pane.read": { ok: true, result: fixture.paneRead.replyEnvelope.result } });
		const read = await readTerminalPane(call, "w5:pEX", "recent");
		expect(read.text).toBe(fixture.paneRead.replyEnvelope.result.read.text);
		expect(read.source).toBe("recent");
		expect(read.revision).toBe(0);
		expect(read.truncated).toBe(false);
		expect(calls).toEqual([{ method: "pane.read", params: { pane_id: "w5:pEX", source: "recent" } }]);
	});

	test("uses the socket spelling recent_unwrapped", async () => {
		const { call, calls } = recordedCall({
			"pane.read": { ok: true, result: { type: "pane_read", read: { pane_id: "w5:p1", source: "recent_unwrapped", text: "PS> ", revision: 0, truncated: false } } },
		});
		const read = await readTerminalPane(call, "w5:p1", "recent_unwrapped");
		expect(read).toMatchObject({ text: "PS> ", source: "recent_unwrapped" });
		expect(calls[0]?.params.source).toBe("recent_unwrapped");
	});

	test("refuses malformed replies: result.text, missing read, non-string text, bad source", async () => {
		const malformed: SocketReply[] = [
			{ ok: true, result: { type: "pane_read", text: "wrong place" } },
			{ ok: true, result: { type: "pane_read", read: { source: "recent", text: 42 } } },
			{ ok: true, result: { type: "pane_read", read: { source: "recent-unwrapped", text: "x" } } },
			{ ok: true, result: { type: "ok", read: { source: "recent", text: "x" } } },
		];
		for (const reply of malformed) {
			const { call } = recordedCall({ "pane.read": reply });
			await expect(readTerminalPane(call, "w5:p1", "recent")).rejects.toThrow(/malformed_pane_read/);
		}
	});

	test("refuses replies for another pane, another source, or without boolean truncated", async () => {
		const mismatched: SocketReply[] = [
			{ ok: true, result: { type: "pane_read", read: { pane_id: "w5:p2", source: "recent", text: "x", truncated: false } } },
			{ ok: true, result: { type: "pane_read", read: { pane_id: "w5:p1", source: "visible", text: "x", truncated: false } } },
			{ ok: true, result: { type: "pane_read", read: { pane_id: "w5:p1", source: "recent", text: "x" } } },
			{ ok: true, result: { type: "pane_read", read: { pane_id: "w5:p1", source: "recent", text: "x", truncated: "no" } } },
			{ ok: true, result: { type: "pane_read", read: { source: "recent", text: "x", truncated: false } } },
		];
		for (const reply of mismatched) {
			const { call } = recordedCall({ "pane.read": reply });
			await expect(readTerminalPane(call, "w5:p1", "recent")).rejects.toThrow(/malformed_pane_read/);
		}
	});

	test("herdr refusal propagates its own code", async () => {
		const { call } = recordedCall({ "pane.read": { ok: false, code: "pane_not_found", message: "gone" } });
		await expect(readTerminalPane(call, "w5:p1", "recent")).rejects.toThrow(/pane_not_found/);
	});

	test("invalid source argument refuses before any call", async () => {
		const { call, calls } = recordedCall({});
		await expect(readTerminalPane(call, "w5:p1", "recent-unwrapped" as never)).rejects.toThrow(/bad-terminal-read/);
		expect(calls).toEqual([]);
	});
});
