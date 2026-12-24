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

// ---------------------------------------------------------------------------
// File routes (Task 6) — authenticated, read-only
// ---------------------------------------------------------------------------

import type { FileAdapter } from "./files.js";

function coded(code: string, message: string): Error & { code: string } {
	return Object.assign(new Error(`${code}: ${message}`), { code });
}

function makeFilesDeps(calls: { list: unknown[]; read: unknown[] }, faults: { throwOnList?: string | Error; throwOnRead?: string | Error } = {}): AppDeps {
	const throwFault = (fault: string | Error | undefined): never => {
		if (fault instanceof Error) throw fault;
		throw coded(fault, "refused");
	};
	const files: FileAdapter = {
		list: async (pane, relative) => {
			calls.list.push({ pane, relative });
			if (faults.throwOnList) throwFault(faults.throwOnList);
			return { root: pane.cwd, entries: [{ name: "hello.txt", path: "hello.txt", isDirectory: false }] };
		},
		read: async (pane, relative) => {
			calls.read.push({ pane, relative });
			if (faults.throwOnRead) throwFault(faults.throwOnRead);
			return { path: relative, text: "hello\n", truncated: false };
		},
	};
	return {
		token: () => TOKEN,
		trust: "mesh",
		sessions: async () => ({ panes: [] }),
		transcript: async (session: string) => ({ session, entries: [] }),
		paneState: async () => ({ status: "idle", pending: false }),
		controls,
		events: { subscribe: () => () => {}, ring: new ReplayRing(200) },
		exchangeCode: () => ({ ok: false, reason: "invalid code" }),
		health: () => ({ daemonVersion: "1.2.3", webhookFailures: 0 }),
		extensions: [
			createAdditionalApi({
				workspace: async () => payload,
				files,
			}),
		],
	};
}

describe("file routes — authenticated, read-only", () => {
	test("list and read require auth and never run the adapter without a token", async () => {
		const calls = { list: [] as unknown[], read: [] as unknown[] };
		const app = createApp(makeFilesDeps(calls));
		expect((await app(new Request("http://h/api/files/list?pane=w5:p1"), fakeServer())).status).toBe(401);
		expect((await app(new Request("http://h/api/files/read?pane=w5:p1&path=hello.txt"), fakeServer())).status).toBe(401);
		expect(calls).toEqual({ list: [], read: [] });
	});

	test("GET /api/files/list and /api/files/read forward pane and relative path", async () => {
		const calls = { list: [] as unknown[], read: [] as unknown[] };
		const app = createApp(makeFilesDeps(calls));
		const list = await app(new Request("http://h/api/files/list?pane=w5:p1&path=sub", { headers: bearer(TOKEN) }), fakeServer());
		expect(list.status).toBe(200);
		expect(await list.json()).toEqual({ root: "C:\\x", entries: [{ name: "hello.txt", path: "hello.txt", isDirectory: false }] });
		const read = await app(new Request("http://h/api/files/read?pane=w5:p1&path=hello.txt", { headers: bearer(TOKEN) }), fakeServer());
		expect(read.status).toBe(200);
		expect(await read.json()).toEqual({ path: "hello.txt", text: "hello\n", truncated: false });
		expect(calls.read).toHaveLength(1);
	});

	test("missing pane is 400; unknown pane is 404", async () => {
		const calls = { list: [] as unknown[], read: [] as unknown[] };
		const app = createApp(makeFilesDeps(calls));
		expect((await app(new Request("http://h/api/files/list", { headers: bearer(TOKEN) }), fakeServer())).status).toBe(400);
		const missing = await app(new Request("http://h/api/files/list?pane=w9:p9", { headers: bearer(TOKEN) }), fakeServer());
		expect(missing.status).toBe(404);
		expect(await missing.json()).toMatchObject({ error: "pane-not-found" });
		expect(calls.list).toEqual([]);
	});

	test("adapter refusals map: path-outside-root to 403, not-pi-pane to 404", async () => {
		const outCalls = { list: [] as unknown[], read: [] as unknown[] };
		const outApp = createApp(makeFilesDeps(outCalls, { throwOnList: "path-outside-root" }));
		const out = await outApp(new Request("http://h/api/files/list?pane=w5:p1&path=../outside", { headers: bearer(TOKEN) }), fakeServer());
		expect(out.status).toBe(403);
		expect(await out.json()).toMatchObject({ error: "path-outside-root" });

		const piCalls = { list: [] as unknown[], read: [] as unknown[] };
		const piApp = createApp(makeFilesDeps(piCalls, { throwOnRead: "not-pi-pane" }));
		const pi = await piApp(new Request("http://h/api/files/read?pane=w5:p1&path=hello.txt", { headers: bearer(TOKEN) }), fakeServer());
		expect(pi.status).toBe(404);
		expect(await pi.json()).toMatchObject({ error: "not-pi-pane" });
	});

	test("raw and remote-wire errors normalize: ENOENT 404, EACCES 403, not_found 404, uncoded outside-roots 403", async () => {
		const cases: Array<{ fault: Error; status: number; error: string }> = [
			{ fault: Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }), status: 404, error: "not-found" },
			{ fault: Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }), status: 403, error: "permission-denied" },
			{ fault: Object.assign(new Error("no such file"), { code: "not_found" }), status: 404, error: "not-found" },
			{ fault: Object.assign(new Error("access denied"), { code: "permission" }), status: 403, error: "permission-denied" },
			{ fault: new Error('remote host "eagle": path "C:\\x" is outside the roots this session can reach'), status: 403, error: "path-outside-root" },
			{ fault: new Error("head: secret.txt: Permission denied"), status: 403, error: "permission-denied" },
		];
		for (const c of cases) {
			const calls = { list: [] as unknown[], read: [] as unknown[] };
			const app = createApp(makeFilesDeps(calls, { throwOnRead: c.fault }));
			const res = await app(new Request("http://h/api/files/read?pane=w5:p1&path=hello.txt", { headers: bearer(TOKEN) }), fakeServer());
			expect(res.status).toBe(c.status);
			expect(await res.json()).toMatchObject({ error: c.error });
		}
	});

	test("directory/permission/not-found normalization: EISDIR/ENOTDIR codes and uncoded messages", async () => {
		const cases: Array<{ fault: Error; status: number; error: string }> = [
			{ fault: Object.assign(new Error("EISDIR: is a directory"), { code: "EISDIR" }), status: 422, error: "is-a-directory" },
			{ fault: Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" }), status: 422, error: "not-a-directory" },
			{ fault: Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }), status: 403, error: "permission-denied" },
			{ fault: new Error("head: sub: Is a directory"), status: 422, error: "is-a-directory" },
			{ fault: new Error("head: x: Not a directory"), status: 422, error: "not-a-directory" },
			{ fault: new Error("head: x: operation not permitted"), status: 403, error: "permission-denied" },
			{ fault: new Error("head: x: No such file or directory"), status: 404, error: "not-found" },
		];
		for (const c of cases) {
			const calls = { list: [] as unknown[], read: [] as unknown[] };
			const app = createApp(makeFilesDeps(calls, { throwOnRead: c.fault }));
			const res = await app(new Request("http://h/api/files/read?pane=w5:p1&path=hello.txt", { headers: bearer(TOKEN) }), fakeServer());
			expect(res.status).toBe(c.status);
			expect(await res.json()).toMatchObject({ error: c.error });
		}
	});

	test("error-ordering: structured containment/coded errors and specific permission/directory messages beat generic no-such-file", async () => {
		const cases: Array<{ fault: Error; status: number; error: string }> = [
			{ fault: coded("path-outside-root", '"../no such file" resolves outside the session cwd'), status: 403, error: "path-outside-root" },
			{ fault: coded("not-pi-pane", "pane no such file is not a Pi pane"), status: 404, error: "not-pi-pane" },
			{ fault: coded("permission-denied", "cannot read no such file"), status: 403, error: "permission-denied" },
			{ fault: coded("is-a-directory", "no such file is a directory"), status: 422, error: "is-a-directory" },
			{ fault: coded("not-a-directory", "no such file is not a directory"), status: 422, error: "not-a-directory" },
			{ fault: coded("listing-too-large", "listing for no such file exceeds limit"), status: 422, error: "listing-too-large" },
			{ fault: new Error('remote host "eagle": path "C:\\x\\no such file" is outside the roots this session can reach'), status: 403, error: "path-outside-root" },
			{ fault: new Error("head: no such file: Permission denied"), status: 403, error: "permission-denied" },
			{ fault: new Error("head: no such file: Is a directory"), status: 422, error: "is-a-directory" },
			{ fault: new Error("head: no such file: Not a directory"), status: 422, error: "not-a-directory" },
		];
		for (const c of cases) {
			const calls = { list: [] as unknown[], read: [] as unknown[] };
			const app = createApp(makeFilesDeps(calls, { throwOnRead: c.fault }));
			const res = await app(new Request("http://h/api/files/read?pane=w5:p1&path=hello.txt", { headers: bearer(TOKEN) }), fakeServer());
			expect(res.status).toBe(c.status);
			expect(await res.json()).toMatchObject({ error: c.error });
		}
	});

	test("no write route exists: POST /api/files/* and write paths are 404", async () => {
		const calls = { list: [] as unknown[], read: [] as unknown[] };
		const app = createApp(makeFilesDeps(calls));
		for (const req of [
			new Request("http://h/api/files/list?pane=w5:p1", { method: "POST", headers: bearer(TOKEN), body: "{}" }),
			new Request("http://h/api/files/read?pane=w5:p1", { method: "POST", headers: bearer(TOKEN), body: "{}" }),
			new Request("http://h/api/files/write?pane=w5:p1", { method: "POST", headers: bearer(TOKEN), body: "{}" }),
		]) {
			expect((await app(req, fakeServer())).status).toBe(404);
		}
		expect(calls).toEqual({ list: [], read: [] });
	});
});

// ---------------------------------------------------------------------------
// Catalog routes (Task 7) — authenticated, credential-free
// ---------------------------------------------------------------------------

import type { ModelCatalogResponse } from "./catalog.js";
import type { CompletionCatalogResponse } from "./completion-catalog.js";

function makeCatalogDeps(calls: { models: number; completions: number }): AppDeps {
	return {
		token: () => TOKEN,
		trust: "mesh",
		sessions: async () => ({ panes: [] }),
		transcript: async (session: string) => ({ session, entries: [] }),
		paneState: async () => ({ status: "idle", pending: false }),
		controls,
		events: { subscribe: () => () => {}, ring: new ReplayRing(200) },
		exchangeCode: () => ({ ok: false, reason: "invalid code" }),
		health: () => ({ daemonVersion: "1.2.3", webhookFailures: 0 }),
		extensions: [
			createAdditionalApi({
				workspace: async () => payload,
				models: async (): Promise<ModelCatalogResponse> => {
					calls.models++;
					return { items: [{ id: "qwen/x", name: "qwen/x", reasoning: true, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 262_144 }] };
				},
				completions: async (): Promise<CompletionCatalogResponse> => {
					calls.completions++;
					return {
						commands: [{ kind: "command", name: "model", description: "Select model (opens selector UI)", parameterHint: "<provider/model>", insertText: "/model " }],
						skills: [{ kind: "skill", name: "brainstorming", description: "You MUST use this before any creative work", insertText: "/skill:brainstorming " }],
					};
				},
			}),
		],
	};
}

describe("catalog routes — authenticated, credential-free", () => {
	test("both routes return 401 without a token and never run their deps", async () => {
		const calls = { models: 0, completions: 0 };
		const app = createApp(makeCatalogDeps(calls));
		expect((await app(new Request("http://h/api/catalog/models"), fakeServer())).status).toBe(401);
		expect((await app(new Request("http://h/api/catalog/completions"), fakeServer())).status).toBe(401);
		expect(calls).toEqual({ models: 0, completions: 0 });
	});

	test("bearer ⇒ 200 with the catalog payloads; POST is 404", async () => {
		const calls = { models: 0, completions: 0 };
		const app = createApp(makeCatalogDeps(calls));
		const models = await app(new Request("http://h/api/catalog/models", { headers: bearer(TOKEN) }), fakeServer());
		expect(models.status).toBe(200);
		expect(await models.json()).toEqual({
			items: [{ id: "qwen/x", name: "qwen/x", reasoning: true, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 262_144 }],
		});
		const completions = await app(new Request("http://h/api/catalog/completions", { headers: bearer(TOKEN) }), fakeServer());
		expect(completions.status).toBe(200);
		expect(await completions.json()).toEqual({
			commands: [{ kind: "command", name: "model", description: "Select model (opens selector UI)", parameterHint: "<provider/model>", insertText: "/model " }],
			skills: [{ kind: "skill", name: "brainstorming", description: "You MUST use this before any creative work", insertText: "/skill:brainstorming " }],
		});
		expect(calls).toEqual({ models: 1, completions: 1 });
		const post = await app(new Request("http://h/api/catalog/models", { method: "POST", headers: bearer(TOKEN), body: "{}" }), fakeServer());
		expect(post.status).toBe(404);
	});

	test("an unavailable model catalog still serves 200 with the error marker", async () => {
		const app = createApp({
			...makeCatalogDeps({ models: 0, completions: 0 }),
			extensions: [
				createAdditionalApi({
					workspace: async () => payload,
					models: async () => ({ items: [], error: "catalog-unavailable" }),
				}),
			],
		});
		const res = await app(new Request("http://h/api/catalog/models", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ items: [], error: "catalog-unavailable" });
	});
});

// ---------------------------------------------------------------------------
// Kanban route (Task 8) — authenticated, read-only
// ---------------------------------------------------------------------------
import type { KanbanProjection } from "../../agent/extensions/kanban/lib.js";

const kanbanProjection: KanbanProjection = {
	schemaVersion: 1,
	seq: 5,
	ownerPid: 9180,
	sessionId: "01a2a579-cf88-71d9-8737-c5b189d06ca6",
	cwd: "C:\\x",
	leafId: null,
	generatedAt: "2026-12-24T03:39:32.895Z",
	state: { schemaVersion: 1, cards: [{ id: "k1", title: "Do it", column: "in_progress" }], nextId: 2, revision: 1 },
};

function makeKanbanDeps(calls: { kanban: string[] }, overrides: Partial<AdditionalApiDeps> = {}): AppDeps {
	return {
		token: () => TOKEN,
		trust: "mesh",
		sessions: async () => ({ panes: [] }),
		transcript: async (session: string) => ({ session, entries: [] }),
		paneState: async () => ({ status: "idle", pending: false }),
		controls,
		events: { subscribe: () => () => {}, ring: new ReplayRing(200) },
		exchangeCode: () => ({ ok: false, reason: "invalid code" }),
		health: () => ({ daemonVersion: "1.2.3", webhookFailures: 0 }),
		extensions: [
			createAdditionalApi({
				workspace: async () => payload,
				kanban: async (workspaceId) => { calls.kanban.push(workspaceId); return kanbanProjection; },
				...overrides,
			}),
		],
	};
}

describe("GET /api/kanban — authenticated, read-only", () => {
	test("no token ⇒ 401 and the kanban dep never runs", async () => {
		const calls = { kanban: [] as string[] };
		const res = await createApp(makeKanbanDeps(calls))(new Request("http://h/api/kanban?workspace=w5"), fakeServer());
		expect(res.status).toBe(401);
		expect(calls.kanban).toEqual([]);
	});

	test("bearer ⇒ 200 with the projection for ?workspace=w5", async () => {
		const calls = { kanban: [] as string[] };
		const res = await createApp(makeKanbanDeps(calls))(new Request("http://h/api/kanban?workspace=w5", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual(kanbanProjection);
		expect(calls.kanban).toEqual(["w5"]);
	});

	test("missing ?workspace= is 400 and never runs the dep", async () => {
		const calls = { kanban: [] as string[] };
		const res = await createApp(makeKanbanDeps(calls))(new Request("http://h/api/kanban", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(400);
		expect(calls.kanban).toEqual([]);
	});

	test("no projection is an empty 200 (null), not a 500; a throwing dep degrades the same way", async () => {
		const empty = await createApp(makeKanbanDeps({ kanban: [] }, { kanban: async () => undefined }))(new Request("http://h/api/kanban?workspace=w5", { headers: bearer(TOKEN) }), fakeServer());
		expect(empty.status).toBe(200);
		expect(await empty.json()).toBeNull();
		const throwing = await createApp(makeKanbanDeps({ kanban: [] }, { kanban: async () => { throw new Error("boom"); } }))(new Request("http://h/api/kanban?workspace=w5", { headers: bearer(TOKEN) }), fakeServer());
		expect(throwing.status).toBe(200);
		expect(await throwing.json()).toBeNull();
	});

	test("no write/mutation route exists: POST, PATCH, DELETE and write paths are 404", async () => {
		const calls = { kanban: [] as string[] };
		const app = createApp(makeKanbanDeps(calls));
		for (const req of [
			new Request("http://h/api/kanban?workspace=w5", { method: "POST", headers: bearer(TOKEN), body: "{}" }),
			new Request("http://h/api/kanban?workspace=w5", { method: "PATCH", headers: bearer(TOKEN), body: "{}" }),
			new Request("http://h/api/kanban?workspace=w5", { method: "DELETE", headers: bearer(TOKEN) }),
			new Request("http://h/api/kanban/write?workspace=w5", { method: "POST", headers: bearer(TOKEN), body: "{}" }),
		]) {
			expect((await app(req, fakeServer())).status).toBe(404);
		}
		expect(calls.kanban).toEqual([]);
	});

	test("without a kanban dep the route falls through to 404", async () => {
		const app = createApp({
			...makeKanbanDeps({ kanban: [] }),
			extensions: [createAdditionalApi({ workspace: async () => payload })],
		});
		expect((await app(new Request("http://h/api/kanban?workspace=w5", { headers: bearer(TOKEN) }), fakeServer())).status).toBe(404);
	});
});
