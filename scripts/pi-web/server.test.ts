/**
 * Tests for scripts/pi-web/server.ts — a LIGHT live check on top of the pure
 * `http.test.ts` suite: a real `Bun.serve` bound to 127.0.0.1 with a fake token
 * and fake effects, driven by real `fetch`. Proves the wiring the pure handler
 * cannot: the bind guard reaches `Bun.serve`, the placeholder index is served,
 * and 401/200/409 survive an actual socket.
 *
 * Run from the repo root: `bun test scripts/pi-web/server.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer, PLACEHOLDER_INDEX } from "./server.js";
import type { RunningServer, BindRefusal } from "./server.js";
import { ReplayRing } from "./http.js";
import type { AppDeps, Controls } from "./http.js";
import type { Config } from "./config.js";

const TOKEN = "servertesttoken0123456789abcdef";

const baseConfig = (over: Partial<Config> = {}): Config => ({
	trust: "mesh",
	// resolveBind treats `interfaces` as the ADDRESSES to bind (D2: a named mesh
	// address, never a wildcard). Loopback + port 0 keeps the test bindable and
	// collision-free.
	interfaces: ["127.0.0.1"],
	port: 0,
	tls: { cert: "", key: "" },
	projects: [],
	webhook: { on: false, url: "" },
	graceMs: 60_000,
	maxInitialEntries: 200,
	...over,
});

const controls = (calls: string[] = []): Controls => ({
	prompt: async (pane) => {
		calls.push(`prompt:${pane}`);
		return { ok: true };
	},
	answer: async () => ({ ok: true }),
	abort: async () => ({ ok: true }),
	setModel: async () => ({ ok: true }),
	setThinking: async () => ({ ok: true }),
	startSession: async () => ({ ok: true }),
	stopSession: async () => ({ ok: true }),
});

/** A fake event bus: `publish` assigns each event ONE id, then fans out. */
function makeBus() {
	const subs = new Set<(e: string, d: string, id: number) => void>();
	const ring = new ReplayRing(50);
	return {
		subs,
		ring,
		publish(e: string, d: string): number {
			const id = ring.push(e, d);
			for (const cb of subs) cb(e, d, id);
			return id;
		},
	};
}
type Bus = ReturnType<typeof makeBus>;

function makeApp(state: { status: "idle" | "working" | "blocked"; pending: boolean }, calls: string[] = [], bus?: Bus): AppDeps {
	const subs = bus?.subs ?? new Set<(e: string, d: string, id: number) => void>();
	const ring = bus?.ring ?? new ReplayRing(50);
	return {
		token: () => TOKEN,
		trust: "mesh",
		sessions: async () => ({ sessions: [] }),
		transcript: async (s) => ({ session: s, entries: [] }),
		paneState: async () => ({ status: state.status, pending: state.pending }),
		controls: controls(calls),
		events: { subscribe: (cb) => (subs.add(cb), () => subs.delete(cb)), ring },
		exchangeCode: (c) => (c === "GOOD" ? { ok: true } : { ok: false }),
		health: () => ({ daemonVersion: "test", webhookFailures: 0 }),
	};
}

const isRefusal = (r: RunningServer | BindRefusal): r is BindRefusal => "ok" in r && r.ok === false;

function boot(over: { status?: "idle" | "working" | "blocked"; pending?: boolean; config?: Partial<Config>; webRoot?: string } = {}) {
	const calls: string[] = [];
	const state = { status: over.status ?? "idle", pending: over.pending ?? false };
	const result = startServer({
		config: baseConfig(over.config),
		app: makeApp(state, calls),
		webRoot: over.webRoot,
	});
	if (isRefusal(result)) throw new Error(`bind refused: ${result.reason}`);
	return { server: result, base: result.url, calls, state };
}

describe("live bind (resolveBind reaches Bun.serve)", () => {
	test("a listed wildcard address 0.0.0.0 is ALLOWED (owner opt-in 2026-12-18) — Bun.serve binds it", () => {
		const r = startServer({ config: baseConfig({ interfaces: ["0.0.0.0"] }), app: makeApp({ status: "idle", pending: false }) });
		expect(isRefusal(r)).toBe(false);
		if (!isRefusal(r)) r.close();
	});

	test("a non-address wildcard spelling is REFUSED before Bun.serve is called", () => {
		const r = startServer({ config: baseConfig({ interfaces: ["*"] }), app: makeApp({ status: "idle", pending: false }) });
		expect(isRefusal(r)).toBe(true);
		if (isRefusal(r)) expect(r.code).toBe("wildcard-bind");
	});

	test("lan-tls without a cert is REFUSED with a firewall-rule hint", () => {
		const r = startServer({ config: baseConfig({ trust: "lan-tls" }), app: makeApp({ status: "idle", pending: false }) });
		expect(isRefusal(r)).toBe(true);
		if (isRefusal(r)) {
			expect(r.code).toBe("lan-tls-missing-tls");
			expect(r.firewallHint).toContain("New-NetFirewallRule");
		}
	});

	test("W9: lan-tls whose cert PATH cannot be read is a NAMED refusal, not a TLS parser error at bind", () => {
		// The config names paths and `Bun.serve` takes PEM strings: nothing read the
		// files, so a correct config failed inside the TLS layer. The refusal names
		// the field and the path, before anything is bound.
		const r = startServer({
			config: baseConfig({ trust: "lan-tls", interfaces: ["127.0.0.1"], tls: { cert: "C:\\no\\such\\cert.pem", key: "C:\\no\\such\\key.pem" } }),
			app: makeApp({ status: "idle", pending: false }),
			readTlsFile: () => {
				throw Object.assign(new Error("no such file"), { code: "ENOENT" });
			},
		});
		expect(isRefusal(r)).toBe(true);
		if (isRefusal(r)) {
			expect(r.code).toBe("lan-tls-unreadable-tls");
			expect(r.reason).toContain("tls.cert");
			expect(r.reason).toContain("ENOENT");
			expect(r.firewallHint).toContain("New-NetFirewallRule");
		}
	});

	test("W9: a readable cert with an unreadable KEY still refuses — and names the key", () => {
		const r = startServer({
			config: baseConfig({ trust: "lan-tls", interfaces: ["127.0.0.1"], tls: { cert: "C:\\cert.pem", key: "C:\\key.pem" } }),
			app: makeApp({ status: "idle", pending: false }),
			readTlsFile: (path) => (path.endsWith("cert.pem") ? "-----BEGIN CERTIFICATE-----" : (() => {
				throw Object.assign(new Error("denied"), { code: "EACCES" });
			})()),
		});
		expect(isRefusal(r)).toBe(true);
		if (isRefusal(r)) expect(r.reason).toContain("tls.key");
	});
	test("boots on the named address; /healthz answers with no token", async () => {
		const { server, base } = boot();
		try {
			expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			const res = await fetch(`${base}/healthz`);
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ daemonVersion: "test", webhookFailures: 0 });
		} finally {
			server.close();
		}
	});

	test("an address this machine does not own fails the start (no half-bound listener)", () => {
		const r = startServer({ config: baseConfig({ interfaces: ["203.0.113.77"] }), app: makeApp({ status: "idle", pending: false }) });
		expect(isRefusal(r)).toBe(true);
		if (isRefusal(r)) expect(r.code).toBe("bind-failed");
	});
});

describe("live 401 / 200 / 409 (an actual socket, not the pure handler)", () => {
	test("GET /api/sessions with no token ⇒ 401 over the wire", async () => {
		const { server, base } = boot();
		try {
			expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
		} finally {
			server.close();
		}
	});

	test("GET /api/sessions with the bearer token ⇒ 200", async () => {
		const { server, base } = boot();
		try {
			const res = await fetch(`${base}/api/sessions`, { headers: { authorization: `Bearer ${TOKEN}` } });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ sessions: [] });
		} finally {
			server.close();
		}
	});

	test("POST /api/model while `working` ⇒ 409 + reason; the control is NOT run", async () => {
		const { server, base, calls } = boot({ status: "working" });
		try {
			const res = await fetch(`${base}/api/model`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
				body: JSON.stringify({ pane: "w1:p1", model: "gpt" }),
			});
			expect(res.status).toBe(409);
			expect((await res.json()).control).toBe("model");
			expect(calls).toHaveLength(0);
		} finally {
			server.close();
		}
	});

	test("POST /api/prompt while `idle` ⇒ 200 and the control runs", async () => {
		const { server, base, calls } = boot({ status: "idle" });
		try {
			const res = await fetch(`${base}/api/prompt`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
				body: JSON.stringify({ pane: "w1:p1", text: "hello" }),
			});
			expect(res.status).toBe(200);
			expect(calls).toContain("prompt:w1:p1");
		} finally {
			server.close();
		}
	});

	test("POST /api/enroll with a good code sets an HttpOnly cookie over the wire", async () => {
		const { server, base } = boot();
		try {
			const res = await fetch(`${base}/api/enroll`, { method: "POST", body: JSON.stringify({ code: "GOOD" }) });
			expect(res.status).toBe(200);
			expect(res.headers.get("set-cookie") ?? "").toContain("HttpOnly");
		} finally {
			server.close();
		}
	});
});

describe("live SSE (amendment 1 over a real socket)", () => {
	test("GET /api/events streams with the SSE headers and a ready frame", async () => {
		const { server, base } = boot();
		try {
			const res = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${TOKEN}` } });
			expect(res.headers.get("content-type")).toContain("text/event-stream");
			expect(res.headers.get("cache-control")).toContain("no-cache");
			expect(res.headers.get("x-accel-buffering")).toBe("no");
			const reader = res.body!.getReader();
			expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
			await reader.cancel();
		} finally {
			server.close();
		}
	});

	// Amendment 1: a stream that receives NO bytes for longer than Bun's default
	// idle window must survive, because the route calls server.timeout(req, 0).
	// Bun's default is 10 s, so this test idles 12 s with zero writes and then
	// publishes — the exact shape of a quiet transcript stream.
	test("an SSE stream survives 12s of silence (past Bun's 10s idle timeout) and delivers a later event", async () => {
		const bus = makeBus();
		const app = makeApp({ status: "idle", pending: false }, [], bus);
		const r = startServer({ config: baseConfig(), app });
		if (isRefusal(r)) throw new Error(r.reason);
		const server = r;
		try {
			const res = await fetch(`${server.url}/api/events`, { headers: { authorization: `Bearer ${TOKEN}` } });
			const reader = res.body!.getReader();
			const dec = new TextDecoder();
			await reader.read(); // consume the "ready" frame
			// Now total silence — no writes at all — for 12s.
			await new Promise((resolve) => setTimeout(resolve, 12_000));
			const data = JSON.stringify({ pane: "w1:p1", status: "idle" });
			const id = bus.publish("status", data); // assigns the id, then fans out
			const next = await Promise.race([
				reader.read(),
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
			]);
			expect(next).not.toBeNull(); // the stream was NOT severed at 10s
			expect(dec.decode(next!.value)).toContain(`id: ${id}`);
			expect(dec.decode(next!.value)).toContain('data: {"pane":"w1:p1","status":"idle"}');
			await reader.cancel();
		} finally {
			server.close();
		}
	}, 30_000);
});

describe("static index (the F2 placeholder)", () => {
	test("GET / serves the placeholder index with no token", async () => {
		const { server, base } = boot();
		try {
			const res = await fetch(`${base}/`);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/html");
			expect(await res.text()).toContain("pi-web");
		} finally {
			server.close();
		}
	});

	test("GET / serves a built index.html when webRoot is present", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piweb-web-"));
		writeFileSync(join(dir, "index.html"), "<!doctype html><title>built ui</title>");
		const { server, base } = boot({ webRoot: dir });
		try {
			expect(await (await fetch(`${base}/`)).text()).toContain("built ui");
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a path-traversal request under /assets/ never escapes webRoot", async () => {
		const dir = mkdtempSync(join(tmpdir(), "piweb-web-"));
		writeFileSync(join(dir, "index.html"), "<!doctype html><title>built ui</title>");
		const { server, base } = boot({ webRoot: dir });
		try {
			// A fetch/undici client normalizes `..` away, so the server sees
			// `/Windows/win.ini` — not a static route, so the api-only app 404s it.
			const normalized = await fetch(`${base}/assets/../../../Windows/win.ini`);
			expect(normalized.status).toBe(404);
			expect(await normalized.text()).not.toContain("for 16-bit app support");

			// Encoded dot-segments survive into `url.pathname`; the server's own `..`
			// guard refuses them, and the placeholder is served instead of the file.
			// The client also decodes + normalizes `%2e%2e`, so the server sees a plain
			// out-of-root path: 404 from the api-only app. The property under test is
			// that NO file outside webRoot is ever served, whichever form arrives.
			const encoded = await fetch(`${base}/assets/%2e%2e/%2e%2e/%2e%2e/windows/win.ini`);
			const text = await encoded.text();
			expect([200, 404]).toContain(encoded.status);
			expect(text).not.toContain("for 16-bit app support");
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("built SPA serving (Task 13)", () => {
	/** A temp `web/dist`-shaped root: built index + hashed-style assets. */
	function builtRoot(withIndex = true): string {
		const dir = mkdtempSync(join(tmpdir(), "piweb-spa-"));
		if (withIndex) writeFileSync(join(dir, "index.html"), "<!doctype html><title>built ui</title>");
		mkdirSync(join(dir, "assets"));
		writeFileSync(join(dir, "assets", "app.js"), "console.log('built');");
		writeFileSync(join(dir, "assets", "app.css"), ".built { color: red; }");
		return dir;
	}

	test("GET /, /index.html, and a /w/:workspaceId/t/:tabId/p/:paneId route serve the built index", async () => {
		const dir = builtRoot();
		const { server, base } = boot({ webRoot: dir });
		try {
			for (const path of ["/", "/index.html", "/w/w5/t/w5:t1/p/w5:p1", "/w/w5/t/w5:t1/p/w5:p1?kanban=open"]) {
				const res = await fetch(`${base}${path}`);
				expect(res.status).toBe(200);
				expect(res.headers.get("content-type")).toContain("text/html");
				expect(await res.text()).toContain("built ui");
			}
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("built assets carry their content type", async () => {
		const dir = builtRoot();
		const { server, base } = boot({ webRoot: dir });
		try {
			const js = await fetch(`${base}/assets/app.js`);
			expect(js.status).toBe(200);
			expect(js.headers.get("content-type")).toContain("text/javascript");
			expect(await js.text()).toBe("console.log('built');");
			const css = await fetch(`${base}/assets/app.css`);
			expect(css.status).toBe(200);
			expect(css.headers.get("content-type")).toContain("text/css");
			expect(await css.text()).toBe(".built { color: red; }");
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("missing static assets are a JSON 404, never HTML-as-JS", async () => {
		const dir = builtRoot();
		const { server, base } = boot({ webRoot: dir });
		try {
			for (const path of ["/assets/missing.js", "/assets/missing.css", "/favicon.ico"]) {
				const res = await fetch(`${base}${path}`);
				expect(res.status).toBe(404);
				expect(res.headers.get("content-type")).toContain("application/json");
				const clone = res.clone();
				const body = await res.text();
				expect(body).not.toContain("built ui");
				expect(body).not.toContain("Daemon is serving");
				expect(await clone.json()).toEqual({ error: "not-found" });
			}
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("/api/not-a-route stays a JSON 404 (and unauthenticated stays 401) even with a built webRoot; /healthz stays public", async () => {
		const dir = builtRoot();
		const { server, base } = boot({ webRoot: dir });
		try {
			const health = await fetch(`${base}/healthz`);
			expect(health.status).toBe(200);
			expect(await health.json()).toEqual({ daemonVersion: "test", webhookFailures: 0 });

			expect((await fetch(`${base}/api/not-a-route`)).status).toBe(401);
			const res = await fetch(`${base}/api/not-a-route`, { headers: { authorization: `Bearer ${TOKEN}` } });
			expect(res.status).toBe(404);
			expect(res.headers.get("content-type")).toContain("application/json");
			expect(await res.json()).toEqual({ error: "not-found" });
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("enrollment is unaffected by the SPA fallback", async () => {
		const dir = builtRoot();
		const { server, base } = boot({ webRoot: dir });
		try {
			const good = await fetch(`${base}/api/enroll`, { method: "POST", body: JSON.stringify({ code: "GOOD" }) });
			expect(good.status).toBe(200);
			expect(good.headers.get("set-cookie") ?? "").toContain("HttpOnly");
			const bad = await fetch(`${base}/api/enroll`, { method: "POST", body: JSON.stringify({ code: "BAD" }) });
			expect(bad.status).toBe(401);
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("traversal never reads a file outside webRoot, in plain or encoded form", async () => {
		const outer = mkdtempSync(join(tmpdir(), "piweb-traversal-"));
		const dir = join(outer, "web");
		mkdirSync(dir);
		writeFileSync(join(dir, "index.html"), "<!doctype html><title>built ui</title>");
		writeFileSync(join(outer, "secret.txt"), "SECRET-OUTSIDE-WEBROOT");
		const { server, base } = boot({ webRoot: dir });
		try {
			for (const path of [
				"/assets/../secret.txt",
				"/assets/%2e%2e/secret.txt",
				"/assets/%2e%2e/%2e%2e/secret.txt",
				"/%2e%2e/secret.txt",
			]) {
				const res = await fetch(`${base}${path}`);
				expect(res.status).toBe(404);
				expect(await res.text()).not.toContain("SECRET-OUTSIDE-WEBROOT");
			}
		} finally {
			server.close();
			rmSync(outer, { recursive: true, force: true });
		}
	});

	test("a webRoot with no built index falls back to the placeholder for / and router paths", async () => {
		const dir = builtRoot(false);
		const { server, base } = boot({ webRoot: dir });
		try {
			for (const path of ["/", "/index.html", "/w/w5/t/w5:t1/p/w5:p1"]) {
				const res = await fetch(`${base}${path}`);
				expect(res.status).toBe(200);
				expect(await res.text()).toBe(PLACEHOLDER_INDEX);
			}
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// Referenced so the placeholder export is exercised by the type-checker too.
void PLACEHOLDER_INDEX;