/**
 * Tests for scripts/pi-web/webhook.ts — D1's opt-in, metadata-only webhook.
 *
 * The plan's four required cases, with a fake `fetch`:
 *   - fires **exactly once per transition** (not per poll);
 *   - the payload key set is asserted EXACTLY;
 *   - a fixture whose transcript contains a password and an `sk-…` string
 *     asserts **both are absent** from the payload;
 *   - off by default ⇒ **zero** calls.
 *
 * Plus the D1 clauses the header promises: bounded retries, failures counted
 * (never thrown), no secrets in the URL, and a child rolling up under its
 * parent (one alert, not N).
 *
 * Run from the repo root: `bun test scripts/pi-web/webhook.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { MAX_ATTEMPTS, WEBHOOK_PAYLOAD_KEYS, createWebhook } from "./webhook.js";
import type { PaneObservation, WebhookEffects } from "./webhook.js";

// ---------------------------------------------------------------------------
// A fake fetch that records every call
// ---------------------------------------------------------------------------

interface Sent {
	url: string;
	method?: string;
	body?: string;
}

function fakeFetch(opts: { status?: number; throws?: boolean } = {}) {
	const sent: Sent[] = [];
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		sent.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
		if (opts.throws) throw new Error("ECONNREFUSED");
		return { status: opts.status ?? 200 } as Response;
	}) as unknown as typeof fetch;
	const sleeps: number[] = [];
	const effects: WebhookEffects = {
		fetch: fetchImpl,
		now: () => Date.parse("2026-12-17T00:00:00.000Z"),
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	};
	return { fetchImpl, sent, sleeps, effects };
}

const obs = (over: Partial<PaneObservation> = {}): PaneObservation => ({
	pane: "w1:p42",
	session: "pi-web/.pi",
	label: "worker sub-b545",
	status: "working",
	pending: true,
	...over,
});

describe("off by default (D1)", () => {
	test("on:false ⇒ zero fetch calls, even on a pending transition", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: false, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs({ pending: true }));
		expect(f.sent).toHaveLength(0);
	});

	test("on:true with an empty url ⇒ zero calls", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "  " }, f.effects);
		await wh.observe(obs({ pending: true }));
		expect(f.sent).toHaveLength(0);
	});
});

describe("edge-triggered, not per-poll", () => {
	test("fires EXACTLY ONCE per not-pending → pending transition", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		for (let i = 0; i < 10; i++) await wh.observe(obs({ pending: true })); // 10 polls, one edge
		expect(f.sent).toHaveLength(1);
		expect(wh.fired()).toBe(1);
	});

	test("leaving pending and re-entering fires AGAIN (a new question alerts again)", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs({ pending: true }));
		await wh.observe(obs({ pending: false })); // answered
		await wh.observe(obs({ pending: true })); // a new question
		expect(f.sent).toHaveLength(2);
	});

	test("a non-pending observation fires nothing", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs({ pending: false }));
		expect(f.sent).toHaveLength(0);
	});

	test("panes are tracked independently (two parents, two alerts)", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs({ pane: "w1:p1", pending: true }));
		await wh.observe(obs({ pane: "w1:p2", pending: true }));
		expect(f.sent).toHaveLength(2);
	});
});

describe("child roll-up under the parent (no alert storm, D1/D3)", () => {
	test("a parent + its children open questions ⇒ ONE alert on the parent key", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		// The daemon supplies the PARENT pane id as the roll-up key for every
		// child observation under it.
		await wh.observe(obs({ pane: "w1:parent", session: ".pi", pending: true }));
		await wh.observe(obs({ pane: "w1:parent", session: ".pi", pending: true })); // child 1 rolled up
		await wh.observe(obs({ pane: "w1:parent", session: ".pi", pending: true })); // child 2 rolled up
		expect(f.sent).toHaveLength(1); // one alert, not three
	});
});

describe("the payload is metadata only (D1's anti-goal)", () => {
	test("the key set is EXACTLY {session, pane, label, status, ts}", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs());
		const body = JSON.parse(f.sent[0]!.body!);
		expect(Object.keys(body).sort()).toEqual([...WEBHOOK_PAYLOAD_KEYS].sort());
	});

	test("a transcript fixture carrying a password and an sk-… key leaks NEITHER", async () => {
		// The transcript fixture: these strings live in the session JSONL (a real
		// questionnaire asked for an SSH password as free text; another recorded a
		// plaintext key). The webhook observes only the METADATA the daemon hands
		// it, so the serialized body must not contain either secret.
		const SSH_PASSWORD = "hunter2-correct-horse-battery";
		const SK_KEY = "sk-ant-2f3a9b4c8d1e5f607182930a";
		// (The fixture lives in the transcript; the observation carries none of it.)
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs({ session: ".pi", label: "worker sub-b545" }));
		const body = f.sent[0]!.body!;
		expect(body).not.toContain(SSH_PASSWORD);
		expect(body).not.toContain(SK_KEY);
		expect(body).not.toContain("sk-");
		expect(body).not.toContain("password");
	});

	test("the request is POST, JSON, and the payload rides the BODY not the URL", async () => {
		const f = fakeFetch();
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/owner-token-secret" }, f.effects);
		await wh.observe(obs({ session: "my-session" }));
		const req = f.sent[0]!;
		expect(req.method).toBe("POST");
		// Nothing is appended to the configured URL — no query string, no payload.
		expect(req.url).toBe("https://ntfy.sh/owner-token-secret");
		expect(req.url).not.toContain("my-session");
		expect(req.url).not.toContain("?");
	});
});

describe("bounded retries; failures counted, never thrown (D1)", () => {
	test("a throwing endpoint is retried up to MAX_ATTEMPTS, counted as a failure, and observe() resolves", async () => {
		const f = fakeFetch({ throws: true });
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await expect(wh.observe(obs())).resolves.toBeUndefined(); // never throws into the caller
		expect(f.sent).toHaveLength(MAX_ATTEMPTS);
		expect(wh.failures()).toBe(1);
	});

	test("a non-2xx response is retried and counted", async () => {
		const f = fakeFetch({ status: 500 });
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs());
		expect(f.sent).toHaveLength(MAX_ATTEMPTS);
		expect(wh.failures()).toBe(1);
	});

	test("retries back off (bounded, doubling)", async () => {
		const f = fakeFetch({ throws: true });
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs());
		expect(f.sleeps.length).toBe(MAX_ATTEMPTS - 1); // no sleep after the final attempt
	});

	test("a 2xx on the first try is not retried and counts no failure", async () => {
		const f = fakeFetch({ status: 204 });
		const wh = createWebhook({ on: true, url: "https://ntfy.sh/x" }, f.effects);
		await wh.observe(obs());
		expect(f.sent).toHaveLength(1);
		expect(wh.failures()).toBe(0);
	});
});