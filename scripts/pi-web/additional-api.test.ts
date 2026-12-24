/**
 * Tests for scripts/pi-web/additional-api.ts — the additive workspace API.
 *
 * The extension runs only after the auth gate and after the built-in routes
 * (http.ts's seam), so: no token ⇒ 401 without the dep running, bearer ⇒ 200,
 * POST ⇒ 404 (only GET is implemented), and `/api/sessions` keeps its exact
 * old row key set.
 *
 * Run from the repo root: `bun test scripts/pi-web/additional-api.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createApp, ReplayRing } from "./http.js";
import type { AppDeps, BunServerLike, Controls } from "./http.js";
import { buildSessionsPayload } from "./daemon.js";
import type { SessionRow } from "./daemon.js";
import { snapshotFromReply } from "./snapshot.js";
import { createAdditionalApi } from "./additional-api.js";
import type { WorkspacePayload } from "./workspace.js";

const TOKEN = "0123456789abcdef0123456789abcdef";

const fakeServer = (): BunServerLike => ({ timeout: () => undefined });
const bearer = (t: string): HeadersInit => ({ authorization: `Bearer ${t}` });

const controls: Controls = {
	prompt: async () => ({ ok: true }),
	answer: async () => ({ ok: true }),
	cancel: async () => ({ ok: true }),
	abort: async () => ({ ok: true }),
	setModel: async () => ({ ok: true }),
	setThinking: async () => ({ ok: true }),
	startSession: async () => ({ ok: true }),
	stopSession: async () => ({ ok: true }),
};

function makeDeps(workspace: WorkspacePayload, calls: { workspace: number }): AppDeps {
	return {
		token: () => TOKEN,
		trust: "mesh",
		sessions: async () => ({ panes: [{ pane: "w1:p1" }] }),
		transcript: async (session: string) => ({ session, entries: [] }),
		paneState: async () => ({ status: "idle", pending: false }),
		controls,
		events: {
			subscribe: () => () => {},
			ring: new ReplayRing(200),
		},
		exchangeCode: () => ({ ok: false, reason: "invalid code" }),
		health: () => ({ daemonVersion: "1.2.3", webhookFailures: 0 }),
		extensions: [
			createAdditionalApi({
				workspace: async () => {
					calls.workspace++;
					return workspace;
				},
			}),
		],
	};
}

const payload: WorkspacePayload = {
	version: "0.9.3",
	protocol: 22,
	focusedWorkspaceId: "w5",
	workspaces: [{ workspaceId: "w5", number: 1, label: ".pi", focused: true, paneCount: 3, activeTabId: "w5:t57" }],
	tabs: [{ tabId: "w5:t57", workspaceId: "w5", number: 167, label: "worker sub-b545", focused: true, paneCount: 1 }],
	panes: [
		{
			pane: "w5:p1",
			status: "idle",
			role: "parent",
			label: "",
			name: "",
			cwd: "C:\\x",
			sessionPath: "s.jsonl",
			pending: false,
			modalDisabled: false,
			busy: { busy: false, reason: "idle", queueDepth: 0 },
			controls: {} as SessionRow["controls"],
			workspaceId: "w5",
			tabId: "w5:t1",
			kind: "pi",
		},
	],
};

describe("GET /api/workspaces — additive, authenticated", () => {
	test("no token ⇒ 401 and the workspace dep never runs", async () => {
		const calls = { workspace: 0 };
		const res = await createApp(makeDeps(payload, calls))(new Request("http://h/api/workspaces"), fakeServer());
		expect(res.status).toBe(401);
		expect(calls.workspace).toBe(0);
	});

	test("bearer ⇒ 200 with the workspace payload", async () => {
		const calls = { workspace: 0 };
		const res = await createApp(makeDeps(payload, calls))(new Request("http://h/api/workspaces", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual(payload);
		expect(calls.workspace).toBe(1);
	});

	test("POST /api/workspaces ⇒ 404 (only GET is implemented)", async () => {
		const calls = { workspace: 0 };
		const res = await createApp(makeDeps(payload, calls))(
			new Request("http://h/api/workspaces", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({}) }),
			fakeServer(),
		);
		expect(res.status).toBe(404);
		expect(calls.workspace).toBe(0);
	});
});

describe("/api/sessions — unchanged by the workspace API", () => {
	test("the old row key set is exact: parent/kanban have no ownerPane, child adds only ownerPane", async () => {
		const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "snapshot.json"), "utf8"));
		const snapshot = snapshotFromReply({ ok: true, result: fixture.reply.result })!;
		const built = await buildSessionsPayload(snapshot.panes, {
			metaFor: (runId) =>
				runId === "sub-b545"
					? ({ runId, agent: "worker", task: "t", cwd: "C:\\x", status: "running", startedAt: 0, ownerPane: "w5:p1" } as never)
					: undefined,
			questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
			busyInfo: () => ({ busy: false, reason: "idle", queueDepth: 0 }),
			observe: () => {},
		});
		const CONTRACT_FIELDS = ["pane", "status", "role", "label", "name", "cwd", "sessionPath", "pending", "modalDisabled", "busy", "controls"];
		const parent = built.panes.find((r) => r.pane === "w5:p1")!;
		const kanban = built.panes.find((r) => r.pane === "w5:p61")!;
		const child = built.panes.find((r) => r.pane === "w5:p65")!;
		expect(Object.keys(parent).sort()).toEqual([...CONTRACT_FIELDS].sort());
		expect(Object.keys(kanban).sort()).toEqual([...CONTRACT_FIELDS].sort());
		expect(Object.keys(child).sort()).toEqual([...CONTRACT_FIELDS, "ownerPane"].sort());
		expect(built.panes.map((r) => r.pane)).toEqual(["w5:p1", "w5:p61", "w5:p65"]);
	});
});

// ---------------------------------------------------------------------------
// Terminal routes (Task 5) — authenticated, no D10 gate
// ---------------------------------------------------------------------------

import type { AdditionalApiDeps } from "./additional-api.js";
import type { TerminalRead } from "./terminal.js";

function makeTerminalDeps(calls: { input: unknown[]; create: unknown[]; read: unknown[]; attach: string[] }, overrides: Partial<AdditionalApiDeps> = {}): AppDeps {
	return {
		token: () => TOKEN,
		trust: "mesh",
		sessions: async () => ({ panes: [] }),
		transcript: async (session: string) => ({ session, entries: [] }),
		paneState: async () => ({ status: "working", pending: false }),
		controls,
		events: { subscribe: () => () => {}, ring: new ReplayRing(200) },
		exchangeCode: () => ({ ok: false, reason: "invalid code" }),
		health: () => ({ daemonVersion: "1.2.3", webhookFailures: 0 }),
		extensions: [
			createAdditionalApi({
				workspace: async () => payload,
				terminalInput: async (pane, body) => { calls.input.push({ pane, body }); return { ok: true }; },
				terminalCreate: async (options) => { calls.create.push(options); return { workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" }; },
				terminalRead: async (paneId, source) => { calls.read.push({ paneId, source }); return { text: "PS> ", source, revision: 0, truncated: false } as TerminalRead; },
				attachTerminalOutput: (paneId) => { calls.attach.push(paneId); },
				...overrides,
			}),
		],
	};
}

describe("terminal routes — authenticated, bypass the Pi D10 matrix", () => {
	test("all three routes require auth and never run their deps without a token", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const app = createApp(makeTerminalDeps(calls));
		for (const req of [
			new Request("http://h/api/terminal/input", { method: "POST", body: JSON.stringify({ pane: "w5:p1", text: "x" }) }),
			new Request("http://h/api/terminal/create", { method: "POST", body: JSON.stringify({ cwd: "C:\\x", label: "term" }) }),
			new Request("http://h/api/terminal/read?pane=w5:p1"),
		]) {
			expect((await app(req, fakeServer())).status).toBe(401);
		}
		expect(calls).toEqual({ input: [], create: [], read: [], attach: [] });
	});

	test("POST /api/terminal/input forwards text and attaches output, even while working", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const res = await createApp(makeTerminalDeps(calls))(
			new Request("http://h/api/terminal/input", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w5:p1", text: "echo hi" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		expect(calls.input).toEqual([{ pane: "w5:p1", body: { pane: "w5:p1", text: "echo hi" } }]);
		expect(calls.attach).toEqual(["w5:p1"]);
	});

	test("POST /api/terminal/input forwards keys and maps a refusal to 422", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const app = createApp(makeTerminalDeps(calls, { terminalInput: async () => ({ ok: false, code: "lease-held", reason: "held" }) }));
		const res = await app(new Request("http://h/api/terminal/input", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w5:p1", keys: ["enter"] }) }), fakeServer());
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ error: "lease-held" });
		expect(calls.attach).toEqual([]);
	});

	test("POST /api/terminal/create forwards options and attaches the new pane", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const res = await createApp(makeTerminalDeps(calls))(
			new Request("http://h/api/terminal/create", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ workspaceId: "w5", cwd: "C:\\x", label: "term" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" });
		expect(calls.create).toEqual([{ workspaceId: "w5", cwd: "C:\\x", label: "term" }]);
		expect(calls.attach).toEqual(["w5:p9"]);
	});

	test("POST /api/terminal/create without cwd or label is 400", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const res = await createApp(makeTerminalDeps(calls))(
			new Request("http://h/api/terminal/create", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ label: "term" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(400);
		expect(calls.create).toEqual([]);
	});

	test("GET /api/terminal/read defaults to recent_unwrapped and attaches output", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const res = await createApp(makeTerminalDeps(calls))(
			new Request("http://h/api/terminal/read?pane=w5:p1", { headers: bearer(TOKEN) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ text: "PS> ", source: "recent_unwrapped" });
		expect(calls.read).toEqual([{ paneId: "w5:p1", source: "recent_unwrapped" }]);
		expect(calls.attach).toEqual(["w5:p1"]);
	});

	test("GET /api/terminal/read honours an explicit source and rejects a bad one", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const app = createApp(makeTerminalDeps(calls));
		const ok = await app(new Request("http://h/api/terminal/read?pane=w5:p1&source=visible", { headers: bearer(TOKEN) }), fakeServer());
		expect(ok.status).toBe(200);
		expect(calls.read.at(-1)).toEqual({ paneId: "w5:p1", source: "visible" });
		const bad = await app(new Request("http://h/api/terminal/read?pane=w5:p1&source=recent-unwrapped", { headers: bearer(TOKEN) }), fakeServer());
		expect(bad.status).toBe(400);
	});

	test("POST /api/terminal/input rejects both arms present, even when the second arm is malformed", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const app = createApp(makeTerminalDeps(calls));
		for (const body of [
			{ pane: "w5:p1", text: "x", keys: "enter" },
			{ pane: "w5:p1", text: "x", keys: ["enter"] },
			{ pane: "w5:p1", keys: "enter" },
			{ pane: "w5:p1", keys: [] },
			{ pane: "w5:p1", text: "" },
		]) {
			const res = await app(new Request("http://h/api/terminal/input", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify(body) }), fakeServer());
			expect(res.status).toBe(400);
		}
		expect(calls.input).toEqual([]);
		expect(calls.attach).toEqual([]);
	});

	test("GET /api/terminal/read attaches output only for recent_unwrapped", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const app = createApp(makeTerminalDeps(calls));
		expect((await app(new Request("http://h/api/terminal/read?pane=w5:p1&source=visible", { headers: bearer(TOKEN) }), fakeServer())).status).toBe(200);
		expect(calls.attach).toEqual([]);
		expect((await app(new Request("http://h/api/terminal/read?pane=w5:p1&source=recent_unwrapped", { headers: bearer(TOKEN) }), fakeServer())).status).toBe(200);
		expect(calls.attach).toEqual(["w5:p1"]);
	});

	test("input and read refuse a non-pure pane via the purity dep before running their deps", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const app = createApp(makeTerminalDeps(calls, { isPureTerminalPane: async () => false }));
		const input = await app(new Request("http://h/api/terminal/input", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w5:p1", text: "x" }) }), fakeServer());
		expect(input.status).toBe(422);
		expect(await input.json()).toMatchObject({ error: "not-terminal-pane" });
		const read = await app(new Request("http://h/api/terminal/read?pane=w5:p1", { headers: bearer(TOKEN) }), fakeServer());
		expect(read.status).toBe(422);
		expect(calls.input).toEqual([]);
		expect(calls.read).toEqual([]);
		expect(calls.attach).toEqual([]);
	});

	test("GET /api/terminal/read without pane is 400; a throwing read dep is 422", async () => {
		const calls = { input: [] as unknown[], create: [] as unknown[], read: [] as unknown[], attach: [] as string[] };
		const app = createApp(makeTerminalDeps(calls, { terminalRead: async () => { throw Object.assign(new Error("pane_not_found: gone"), { code: "pane_not_found" }); } }));
		expect((await app(new Request("http://h/api/terminal/read", { headers: bearer(TOKEN) }), fakeServer())).status).toBe(400);
		const res = await app(new Request("http://h/api/terminal/read?pane=w5:p1", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ error: "pane_not_found" });
	});
});
