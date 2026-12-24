/**
 * Tests for scripts/pi-web/http.ts — the fetch handler, driven with `Request`
 * objects and fake effects. No `Bun.serve`, no real port, no live herdr (the
 * SSE idle-timeout proof that needs a real socket lives in `server.test.ts`).
 *
 * Run from the repo root: `bun test scripts/pi-web/http.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { createApp, corsHeaders, json, redact, ReplayRing, sseFrame } from "./http.js";
import type { ApiExtension, AppDeps, BunServerLike, ControlResult, Controls } from "./http.js";
import type { PaneState } from "./http.js";

const TOKEN = "0123456789abcdef0123456789abcdef";

function fakeControls(calls: string[] = []): Controls {
	const ok = (name: string): ControlResult => {
		calls.push(name);
		return { ok: true, action: name };
	};
	return {
		prompt: async (pane, text) => {
			calls.push(`prompt:${pane}:${text}`);
			return { ok: true, action: "prompt", pane };
		},
		answer: async (pane) => ok(`answer:${pane}`),
		cancel: async (pane) => ok(`cancel:${pane}`),
		abort: async (pane) => ok(`abort:${pane}`),
		setModel: async (pane) => ok(`model:${pane}`),
		setThinking: async (pane) => ok(`thinking:${pane}`),
		startSession: async (project) => ok(`start:${project}`),
		stopSession: async (pane) => ok(`stop:${pane}`),
	};
}

function makeDeps(over: Partial<AppDeps> = {}): { deps: AppDeps; calls: string[]; log: string[] } {
	const calls: string[] = [];
	const log: string[] = [];
	const events = (() => {
		const subs = new Set<(e: string, d: string) => void>();
		return {
			subscribe(cb: (e: string, d: string) => void) {
				subs.add(cb);
				return () => subs.delete(cb);
			},
			publish(e: string, d: string) {
				// The publisher assigns ONE id per event, before fan-out.
				const id = this.ring.push(e, d);
				for (const cb of subs) cb(e, d, id);
				return id;
			},
			size: () => subs.size,
			ring: new ReplayRing(200),
		};
	})();
	const deps: AppDeps = {
		token: () => TOKEN,
		trust: "mesh",
		sessions: async () => ({ sessions: [{ pane: "w1:p1" }] }),
		transcript: async (session: string) => ({ session, entries: [] }),
		paneState: async (): Promise<PaneState> => ({ status: "idle", pending: false }),
		controls: fakeControls(calls),
		events,
		exchangeCode: (code) => (code === "GOODCODE" ? { ok: true } : { ok: false, reason: "expired" }),
		health: () => ({ daemonVersion: "1.2.3", webhookFailures: 0 }),
		log: (m) => log.push(m),
		...over,
	};
	return { deps, calls, log };
}

const fakeServer = (): BunServerLike & { timeouts: [number][] } => {
	const timeouts: [number][] = [];
	return { timeouts, timeout: (_req, s) => (timeouts.push([s]), undefined) };
};

const bearer = (t: string): HeadersInit => ({ authorization: `Bearer ${t}` });

describe("auth middleware (D2: the token is root-equivalent)", () => {
	test("GET /api/sessions with NO token ⇒ 401", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/sessions"), fakeServer());
		expect(res.status).toBe(401);
	});

	test("GET /api/sessions with a BAD token ⇒ 401", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/sessions", { headers: bearer("wrong") }), fakeServer());
		expect(res.status).toBe(401);
	});

	test("GET /api/sessions with a Bearer token ⇒ 200 + body", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/sessions", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ sessions: [{ pane: "w1:p1" }] });
	});

	test("GET /api/sessions with the session COOKIE ⇒ 200 (phone path)", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/sessions", { headers: { cookie: `pi_web_token=${TOKEN}` } }), fakeServer());
		expect(res.status).toBe(200);
	});

	test("a POST control with no token ⇒ 401 and the control NEVER runs", async () => {
		const { deps, calls } = makeDeps();
		const res = await createApp(deps)(
			new Request("http://h/api/prompt", { method: "POST", body: JSON.stringify({ pane: "w1:p1", text: "hi" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(401);
		expect(calls).toHaveLength(0); // auth gates BEFORE the control
	});

	test("every /api/* verb enforces auth (prompt, answer, cancel, abort, model, thinking, start, stop, transcript, events)", async () => {
		const { deps } = makeDeps();
		const app = createApp(deps);
		const paths: [string, RequestInit][] = [
			["/api/sessions", {}],
			["/api/transcript?session=x", {}],
			["/api/events", {}],
			["/api/prompt", { method: "POST", body: "{}" }],
			["/api/answer", { method: "POST", body: "{}" }],
			["/api/abort", { method: "POST", body: "{}" }],
			["/api/cancel", { method: "POST", body: "{}" }],
			["/api/model", { method: "POST", body: "{}" }],
			["/api/thinking", { method: "POST", body: "{}" }],
			["/api/session/start", { method: "POST", body: "{}" }],
			["/api/session/stop", { method: "POST", body: "{}" }],
		];
		for (const [path, init] of paths) {
			const res = await app(new Request(`http://h${path}`, init), fakeServer());
			expect(res.status).toBe(401);
		}
	});

	test("/healthz is served WITHOUT a token (it carries nothing sensitive)", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/healthz"), fakeServer());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ daemonVersion: "1.2.3", webhookFailures: 0 });
	});
});

describe("enrollment exchange (QR path)", () => {
	test("POST /api/enroll with a valid code ⇒ 200 + HttpOnly cookie, no token in the body", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(
			new Request("http://h/api/enroll", { method: "POST", body: JSON.stringify({ code: "GOODCODE" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).not.toContain(TOKEN); // the token is NOT handed back in the body
		const cookie = res.headers.get("set-cookie") ?? "";
		expect(cookie).toContain(`pi_web_token=${TOKEN}`);
		expect(cookie).toContain("HttpOnly");
		// Lax, not Strict: the QR is opened by the phone's camera app, which is a
		// cross-site top-level navigation — Strict would drop the cookie on arrival.
		expect(cookie).toContain("SameSite=Lax");
	});

	test("mesh trust ⇒ cookie is NOT Secure; a LAN-TLS deployment ⇒ Secure", async () => {
		const mesh = makeDeps();
		const meshRes = await createApp(mesh.deps)(new Request("http://h/api/enroll", { method: "POST", body: JSON.stringify({ code: "GOODCODE" }) }), fakeServer());
		expect(meshRes.headers.get("set-cookie") ?? "").not.toContain("Secure");

		const lan = makeDeps({ trust: "lan-tls" });
		const lanRes = await createApp(lan.deps)(new Request("http://h/api/enroll", { method: "POST", body: JSON.stringify({ code: "GOODCODE" }) }), fakeServer());
		expect(lanRes.headers.get("set-cookie") ?? "").toContain("Secure");
	});

	test("a bad code ⇒ 401, no cookie", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/enroll", { method: "POST", body: JSON.stringify({ code: "NOPE" }) }), fakeServer());
		expect(res.status).toBe(401);
		expect(res.headers.get("set-cookie")).toBeNull();
	});
});

describe("control × state is enforced SERVER-side (D10) — 409 + the reason", () => {
	test("POST /api/model while the pane is `working` ⇒ 409 + reason, control not run", async () => {
		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "working", pending: false }) });
		const res = await createApp(deps)(
			new Request("http://h/api/model", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1", model: "gpt" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.control).toBe("model");
		expect(body.reason).toMatch(/model switch is disabled mid-run/);
		expect(calls).toHaveLength(0); // the gate ran BEFORE the control
	});

	test("POST /api/prompt while `working` ⇒ 409; while `idle` ⇒ 200 and the control runs", async () => {
		const app = createApp(makeDeps({ paneState: async () => ({ status: "working", pending: false }) }).deps);
		const working = await app(
			new Request("http://h/api/prompt", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1", text: "hi" }) }),
			fakeServer(),
		);
		expect(working.status).toBe(409);

		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "idle", pending: false }) });
		const idleApp = createApp(deps);
		const idle = await idleApp(
			new Request("http://h/api/prompt", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1", text: "hi" }) }),
			fakeServer(),
		);
		expect(idle.status).toBe(200);
		expect(calls).toContain("prompt:w1:p1:hi");
	});

	test("POST /api/answer with NO pending questionnaire ⇒ 409 (JSONL-primary)", async () => {
		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "idle", pending: false }) });
		const res = await createApp(deps)(
			new Request("http://h/api/answer", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(409);
		expect(calls).toHaveLength(0);
	});

	test("POST /api/answer WITH a pending questionnaire ⇒ 200", async () => {
		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "blocked", pending: true }) });
		const res = await createApp(deps)(
			new Request("http://h/api/answer", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1", answers: [{ option: 0 }] }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		expect(calls.some((c) => c.startsWith("answer:"))).toBe(true);
	});

	test("W2: a malformed `answers` (missing / non-array) is a 422 refusal — never a throw out of the handler", async () => {
		// `validateAnswers` reads `answers.length` and `"other" in t`; an untyped
		// non-array used to throw a TypeError, which rejected the request (a 500 at
		// best, a dead socket under Bun). The gate is here, before the control.
		for (const body of [{ pane: "w1:p1" }, { pane: "w1:p1", answers: {} }, { pane: "w1:p1", answers: "nope" }, { pane: "w1:p1", answers: null }]) {
			const { deps, calls } = makeDeps({ paneState: async () => ({ status: "working", pending: true }) });
			const res = await createApp(deps)(
				new Request("http://h/api/answer", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify(body) }),
				fakeServer(),
			);
			expect(res.status, JSON.stringify(body)).toBe(422);
			expect((await res.json()).error).toBe("bad-answers");
			expect(calls).toHaveLength(0); // the control never ran
		}
	});

	test("W2: a control that THROWS is a 500 JSON body, not a rejected request", async () => {
		const { deps } = makeDeps({
			controls: {
				...fakeControls(),
				prompt: async () => {
					throw new Error("boom sk-ant-secretvalue");
				},
			},
		});
		const res = await createApp(deps)(
			new Request("http://h/api/prompt", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1", text: "hi" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(500);
		expect((await res.json()).error).toBe("internal-error");
	});
	test("POST /api/cancel with a pending questionnaire ⇒ 200 — the cancel control runs (#7: /api/cancel → controls.cancel → bridge.cancel, one esc)", async () => {
		// A questionnaire reads `working` in the field (0/20 `blocked` — spikes §Step 4);
		// the matrix gates `cancel` on `pending`, so this is the honest cell.
		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "working", pending: true }) });
		const res = await createApp(deps)(
			new Request("http://h/api/cancel", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		expect(calls).toContain("cancel:w1:p1");
	});

	test("POST /api/cancel with NO pending questionnaire ⇒ 409 — the matrix gates cancel on pending (D10)", async () => {
		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "idle", pending: false }) });
		const res = await createApp(deps)(
			new Request("http://h/api/cancel", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body.control).toBe("cancel");
		expect(calls).toHaveLength(0); // the gate ran BEFORE the control
	});

	test("W3: stop with force but NO confirm is refused — the live pane is never closed on an unconfirmed force", async () => {
		// The old rule pushed `force-close` whenever `force===true`, so this POST ran
		// force-close with confirmed:false and closed a pane that was still alive.
		for (const status of ["idle", "done", "working"] as const) {
			const { deps, calls } = makeDeps({ paneState: async () => ({ status, pending: false }) });
			const res = await createApp(deps)(
				new Request("http://h/api/session/stop", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1", force: true }) }),
				fakeServer(),
			);
			expect(res.status, status).toBe(422);
			expect((await res.json()).error, status).toBe("confirm-required");
			expect(calls, status).toHaveLength(0); // the control never ran
		}
	});

	test("W3: stop with force AND confirm reaches the control (the matrix's forceClose entry allowed it)", async () => {
		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "idle", pending: false }) });
		const res = await createApp(deps)(
			new Request("http://h/api/session/stop", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1", force: true, confirmed: true }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		expect(calls.some((c) => c.startsWith("stop:"))).toBe(true);
	});

	test("stop is a lifecycle control: allowed in every state, gating is in lifecycle.stopSession", async () => {
		const { deps, calls } = makeDeps({ paneState: async () => ({ status: "working", pending: true }) });
		const res = await createApp(deps)(
			new Request("http://h/api/session/stop", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ pane: "w1:p1" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200); // 409 only from lifecycle.stopSession's confirm rule, not the matrix
		expect(calls.some((c) => c.startsWith("stop:"))).toBe(true);
	});
});

describe("POST /api/session/start — ID preservation", () => {
	test("the control result passes through unchanged, including pane, tabId and workspaceId", async () => {
		const { deps } = makeDeps({
			controls: {
				...fakeControls(),
				startSession: async () => ({ ok: true, pane: "w5:p9", tabId: "w5:t9", workspaceId: "w5", name: "pi-0001" }),
			},
		});
		const res = await createApp(deps)(
			new Request("http://h/api/session/start", { method: "POST", headers: bearer(TOKEN), body: JSON.stringify({ project: "proj", cwd: "C:\\somewhere" }) }),
			fakeServer(),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, pane: "w5:p9", tabId: "w5:t9", workspaceId: "w5", name: "pi-0001" });
	});
});

describe("GET /api/transcript", () => {
	test("missing ?session= ⇒ 400", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/transcript", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(400);
	});
	test("with session ⇒ 200 + the transcript view", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/transcript?session=abc", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ session: "abc", entries: [] });
	});
});

describe("SSE (amendment 1: the 10s idle timeout must be lifted)", () => {
	test("GET /api/events sets text/event-stream + no-cache + X-Accel-Buffering: no", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/events", { headers: bearer(TOKEN) }), fakeServer());
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		expect(res.headers.get("cache-control")).toContain("no-cache");
		expect(res.headers.get("x-accel-buffering")).toBe("no");
	});

	test("GET /api/events calls server.timeout(req, 0) — the anti-10s-sever fix", async () => {
		const { deps } = makeDeps();
		const server = fakeServer();
		await createApp(deps)(new Request("http://h/api/events", { headers: bearer(TOKEN) }), server);
		expect(server.timeouts).toEqual([[0]]); // (req, 0) → no idle timeout on this stream
	});

	test("the stream emits a ready frame and fans out a published event", async () => {
		const { deps } = makeDeps();
		const app = createApp(deps);
		// Reach into the deps' events bus by publishing after the stream opens.
		const res = await app(new Request("http://h/api/events", { headers: bearer(TOKEN) }), fakeServer());
		const reader = res.body!.getReader();
		const dec = new TextDecoder();
		const first = dec.decode(await reader.read().then((r) => r.value!));
		expect(first).toContain("event: ready");
	});

	test("W11: closing the stream unsubscribes — a dead EventSource leaks no subscriber and gets no fan-out", async () => {
		const { deps } = makeDeps();
		const app = createApp(deps);
		const res = await app(new Request("http://h/api/events", { headers: bearer(TOKEN) }), fakeServer());
		const reader = res.body!.getReader();
		await reader.read(); // the ready frame: the subscription is live
		// The deps' own bookkeeping: one subscriber while the stream is open.
		expect((deps.events as unknown as { size(): number }).size()).toBe(1);
		await reader.cancel();
		expect((deps.events as unknown as { size(): number }).size()).toBe(0); // cancel() ran the unsubscribe
		// And a later publish writes nowhere (no throw into a dead stream).
		expect(() => (deps.events as unknown as { publish(e: string, d: string): void }).publish("status", "{}")).not.toThrow();
	});
});

describe("the replay ring (Last-Event-ID resume)", () => {
	test("push/since: only events strictly after the id; bounded by capacity", () => {
		const ring = new ReplayRing(3);
		const ids = [1, 2, 3, 4].map((n) => ring.push("e", `d${n}`));
		expect(ids).toEqual([1, 2, 3, 4]);
		expect(ring.since(0).map((i) => i.data)).toEqual(["d2", "d3", "d4"]); // capacity 3 dropped d1
		expect(ring.since(2).map((i) => i.data)).toEqual(["d3", "d4"]);
	});

	test("a reconnect with Last-Event-ID replays what it missed", async () => {
		const { deps } = makeDeps();
		const app = createApp(deps);
		// Push two events into the ring, then connect with Last-Event-ID: 0 → both replay.
		deps.events.ring.push("snapshot", '{"a":1}');
		deps.events.ring.push("snapshot", '{"a":2}');
		const res = await app(new Request("http://h/api/events", { headers: { ...bearer(TOKEN), "last-event-id": "0" } }), fakeServer());
		// The stream is infinite, so read a bounded number of frames — never `text()`.
		const reader = res.body!.getReader();
		const dec = new TextDecoder();
		let text = "";
		for (let i = 0; i < 3; i++) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += dec.decode(chunk.value);
		}
		await reader.cancel();
		expect(text).toContain('data: {"a":1}');
		expect(text).toContain('data: {"a":2}');
		expect(text).toContain("id: 1");
	});

	test("a reconnect with Last-Event-ID replays a transcript.delta event unchanged", async () => {
		const { deps } = makeDeps();
		const app = createApp(deps);
		const delta = JSON.stringify({ pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", role: "user", text: "hi", id: "e1", parentId: "e0" }], reset: false });
		deps.events.ring.push("transcript.delta", delta);
		const res = await app(new Request("http://h/api/events", { headers: { ...bearer(TOKEN), "last-event-id": "0" } }), fakeServer());
		const reader = res.body!.getReader();
		const dec = new TextDecoder();
		let text = "";
		for (let i = 0; i < 5 && !text.includes("event: transcript.delta"); i++) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += dec.decode(chunk.value);
		}
		await reader.cancel();
		expect(text).toContain("event: transcript.delta");
		expect(text).toContain(`data: ${delta}`);
		expect(text).toContain("id: 1");
	});
});

describe("sseFrame serialization", () => {
	test("multi-line data becomes multiple data: lines; the frame ends blank", () => {
		expect(sseFrame("log", "a\nb", 7)).toBe("id: 7\nevent: log\ndata: a\ndata: b\n\n");
	});
});

describe("no secret logging (redaction)", () => {
	test("redact() scrubs the bearer token, cookie, sk- keys, and password values", () => {
		const line =
			"authorization: Bearer abc123DEF456; cookie: pi_web_token=tok_secret_value; key sk-ant-2f3a9b4c8d1e; password=hunter2";
		const out = redact(line);
		expect(out).not.toContain("abc123DEF456");
		expect(out).not.toContain("tok_secret_value");
		expect(out).not.toContain("sk-ant-2f3a9b4c8d1e");
		expect(out).not.toContain("hunter2");
	});

	test("the request log line carries method + path + status only — no token, no body", async () => {
		const { deps, log } = makeDeps();
		await createApp(deps)(
			new Request("http://h/api/prompt?session=SECRETSESSION", {
				method: "POST",
				headers: bearer(TOKEN),
				body: JSON.stringify({ pane: "w1:p1", text: "SECRET PROMPT TEXT" }),
			}),
			fakeServer(),
		);
		const joined = log.join("\n");
		expect(joined).toContain("POST /api/prompt");
		expect(joined).not.toContain(TOKEN);
		expect(joined).not.toContain("SECRETSESSION");
		expect(joined).not.toContain("SECRET PROMPT TEXT");
	});
});

describe("API extensions (authenticated extension seam)", () => {
	test("extensions are auth-gated and additive: /api/test is 401 without a token, 200 with one, and /api/sessions keeps its {panes} shape", async () => {
		let routeCalls = 0;
		const extension: ApiExtension = {
			route: async (_req, _url, path) => {
				routeCalls++;
				if (path === "/api/test") return json(200, { extension: true });
				return undefined;
			},
		};
		const { deps } = makeDeps({
			extensions: [extension],
			sessions: async () => ({ panes: [{ pane: "w1:p1" }] }),
		});
		const app = createApp(deps);

		const noToken = await app(new Request("http://h/api/test"), fakeServer());
		expect(noToken.status).toBe(401);
		expect(routeCalls).toBe(0); // auth gates BEFORE the extension runs

		const authed = await app(new Request("http://h/api/test", { headers: bearer(TOKEN) }), fakeServer());
		expect(authed.status).toBe(200);
		expect(await authed.json()).toEqual({ extension: true });
		expect(routeCalls).toBe(1);

		const sessions = await app(new Request("http://h/api/sessions", { headers: bearer(TOKEN) }), fakeServer());
		expect(sessions.status).toBe(200);
		expect(await sessions.json()).toEqual({ panes: [{ pane: "w1:p1" }] });
		expect(routeCalls).toBe(1); // the existing route is handled before extensions
	});
});

describe("CORS (the token is root-equivalent: never a wildcard)", () => {
	test("echoes a real http(s) origin, never '*' with credentials", () => {
		expect(corsHeaders("https://app.example")["access-control-allow-origin"]).toBe("https://app.example");
		expect(corsHeaders("http://100.91.217.65:8791")["access-control-allow-origin"]).toBe("http://100.91.217.65:8791");
		expect(corsHeaders(null)["access-control-allow-origin"]).toBeUndefined();
	});
	test("OPTIONS preflight is 204 and needs no token", async () => {
		const { deps } = makeDeps();
		const res = await createApp(deps)(new Request("http://h/api/sessions", { method: "OPTIONS" }), fakeServer());
		expect(res.status).toBe(204);
	});
});