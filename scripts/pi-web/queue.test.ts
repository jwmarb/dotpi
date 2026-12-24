/**
 * Tests for scripts/pi-web/queue.ts — D7's per-pane arbitration.
 *
 * Pure module, pure suite: the clock and the sender are injected, so every
 * staleness and ordering property is pinned by data, not by wall time. The
 * plan's four required cases (serialisation, depth bound, stale-lease
 * reclaim, release-with-no-lease) each get a named test, plus the D7 clauses
 * the header promises: contended inject is a structured refusal (not
 * last-write-wins), the human-at-the-terminal lease pre-empts, and the queue
 * pumps exactly one command per release (serial by construction).
 *
 * Run from the repo root: `bun test scripts/pi-web/queue.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
	MAX_QUEUE_DEPTH,
	OBSERVED_LEASE_TTL_MS,
	STALE_CMD_TTL_MS,
	TERMINAL_OWNER,
	createInjectQueue,
} from "./queue.js";
import type { InjectCommand, QueueEffects } from "./queue.js";

/** A clock the test advances by hand; a `sent` log the test reads. */
function harness(start = 1_000) {
	let t = start;
	const sent: InjectCommand[] = [];
	const logs: string[] = [];
	const effects: QueueEffects = {
		now: () => t,
		send: (cmd) => void sent.push(cmd),
		log: (m) => void logs.push(m),
	};
	const q = createInjectQueue(effects);
	return {
		q,
		sent,
		logs,
		advance: (ms: number) => {
			t += ms;
		},
		now: () => t,
		cmd: (paneId: string, owner: string, id = `${owner}-${Math.random().toString(36).slice(2, 6)}`): InjectCommand => ({
			id,
			paneId,
			owner,
			issuedAt: t,
			payload: { prompt: `from ${owner}` },
		}),
	};
}

describe("serialisation (the D7 core)", () => {
	test("two concurrent injects serialise in arrival order", () => {
		const h = harness();
		const a = h.cmd("w1:p1", "req-A");
		const b = h.cmd("w1:p1", "req-B");

		expect(h.q.inject("w1:p1", a)).toEqual({ ok: true, sent: true });
		// B arrives while A holds the lease: refused, not applied over it.
		expect(h.q.inject("w1:p1", b)).toMatchObject({ ok: false, reason: "lease-held", holder: "req-A" });
		// B's owner explicitly queues; on A's release it is dispatched, in order.
		expect(h.q.enqueue("w1:p1", b)).toEqual({ ok: true, position: 0 });
		h.q.release("w1:p1", "req-A");
		expect(h.sent.map((c) => c.owner)).toEqual(["req-A", "req-B"]);
	});

	test("the pump dispatches ONE command per release — serial, never a burst", () => {
		const h = harness();
		expect(h.q.inject("w1:p1", h.cmd("w1:p1", "A")).ok).toBe(true);
		for (const owner of ["B", "C", "D"]) {
			expect(h.q.enqueue("w1:p1", h.cmd("w1:p1", owner)).ok).toBe(true);
		}
		h.q.release("w1:p1", "A");
		expect(h.sent.map((c) => c.owner)).toEqual(["A", "B"]); // C and D wait for B's release
		h.q.release("w1:p1", "B");
		expect(h.sent.map((c) => c.owner)).toEqual(["A", "B", "C"]);
		h.q.release("w1:p1", "C");
		expect(h.sent.map((c) => c.owner)).toEqual(["A", "B", "C", "D"]);
		h.q.release("w1:p1", "D");
		expect(h.sent).toHaveLength(4); // an empty queue dispatches nothing
	});

	test("panes are independent: a busy pane never blocks another", () => {
		const h = harness();
		expect(h.q.inject("w1:p1", h.cmd("w1:p1", "A")).ok).toBe(true);
		expect(h.q.inject("w1:p2", h.cmd("w1:p2", "B"))).toEqual({ ok: true, sent: true });
	});
});

describe("lease lifecycle", () => {
	test("a contended acquire names the holder and the expiry (409 material)", () => {
		const h = harness(500);
		const got = h.q.acquire("w1:p1", "req-A", { ttlMs: 10_000 });
		expect(got.ok).toBe(true);
		if (!got.ok) throw new Error("unreachable");
		expect(got.lease).toMatchObject({ paneId: "w1:p1", owner: "req-A", acquiredAt: 500, expiresAt: 10_500, observed: false });
		const second = h.q.acquire("w1:p1", "req-B");
		expect(second).toEqual({ ok: false, reason: "lease-held", holder: "req-A", expiresAt: 10_500 });
	});

	test("a stale lease is reclaimable at the injected now", () => {
		const h = harness();
		expect(h.q.acquire("w1:p1", "req-A", { ttlMs: 1_000 }).ok).toBe(true);
		h.advance(999);
		expect(h.q.acquire("w1:p1", "req-B").ok).toBe(false); // not yet
		h.advance(1); // now === expiresAt: the lease has expired
		const reclaimed = h.q.acquire("w1:p1", "req-B", { ttlMs: 1_000 });
		expect(reclaimed.ok).toBe(true);
	});

	test("release with no lease is a no-op, not a throw", () => {
		const h = harness();
		expect(() => h.q.release("w1:p1", "nobody")).not.toThrow();
		expect(() => h.q.release("w1:p1")).not.toThrow();
		expect(h.sent).toHaveLength(0);
	});

	test("a foreign owner cannot release a lease it does not hold", () => {
		const h = harness();
		h.q.acquire("w1:p1", "req-A");
		h.q.release("w1:p1", "req-B"); // steals nothing
		expect(h.q.busyInfo("w1:p1")).toMatchObject({ busy: true, owner: "req-A" });
		h.q.release("w1:p1", "req-A"); // the owner can
		expect(h.q.busyInfo("w1:p1")).toMatchObject({ busy: false, reason: "idle" });
	});

	test("release with no owner argument force-releases (the daemon's cleanup path)", () => {
		const h = harness();
		h.q.acquire("w1:p1", "req-A");
		h.q.release("w1:p1");
		expect(h.q.busyInfo("w1:p1").busy).toBe(false);
	});
});

describe("queue bounds", () => {
	test("the depth bound rejects with a reason, never a silent drop", () => {
		const h = harness();
		h.q.acquire("w1:p1", "A"); // hold the lease so nothing pumps
		for (let i = 0; i < MAX_QUEUE_DEPTH; i++) {
			expect(h.q.enqueue("w1:p1", h.cmd("w1:p1", `q${i}`))).toEqual({ ok: true, position: i });
		}
		expect(h.q.enqueue("w1:p1", h.cmd("w1:p1", "overflow"))).toEqual({
			ok: false,
			reason: "queue-full",
			depth: MAX_QUEUE_DEPTH,
		});
	});

	test("a command older than STALE_CMD_TTL_MS is evicted, not dispatched", () => {
		const h = harness();
		h.q.acquire("w1:p1", "A");
		const old = h.cmd("w1:p1", "old");
		expect(h.q.enqueue("w1:p1", old).ok).toBe(true);
		h.advance(STALE_CMD_TTL_MS + 1);
		expect(h.q.enqueue("w1:p1", h.cmd("w1:p1", "new")).ok).toBe(true); // issued at the advanced time
		expect(h.q.evictStale("w1:p1")).toBe(0); // the enqueue already evicted `old` (eviction runs on every touch)
		h.q.release("w1:p1", "A");
		expect(h.sent.map((c) => c.owner)).toEqual(["new"]);
	});

	test("eviction frees depth for a fresh command", () => {
		const h = harness();
		h.q.acquire("w1:p1", "A");
		for (let i = 0; i < MAX_QUEUE_DEPTH; i++) expect(h.q.enqueue("w1:p1", h.cmd("w1:p1", `q${i}`)).ok).toBe(true);
		h.advance(STALE_CMD_TTL_MS + 1);
		expect(h.q.enqueue("w1:p1", h.cmd("w1:p1", "fresh")).ok).toBe(true); // evicted to make room
	});
});

describe("observed terminal activity (the human wins)", () => {
	test("a keystroke lease pre-empts a machine lease", () => {
		const h = harness();
		h.q.acquire("w1:p1", "req-A", { ttlMs: 30_000 });
		const lease = h.q.observeTerminalActivity("w1:p1");
		expect(lease).toMatchObject({ owner: TERMINAL_OWNER, observed: true, expiresAt: h.now() + OBSERVED_LEASE_TTL_MS });
		// The browser's next inject is refused by the human, not by the machine.
		expect(h.q.acquire("w1:p1", "req-B")).toMatchObject({ ok: false, holder: TERMINAL_OWNER });
	});

	test("refreshing the observed lease is idempotent, and it lapses in silence", () => {
		const h = harness();
		h.q.observeTerminalActivity("w1:p1");
		h.advance(1_000);
		h.q.observeTerminalActivity("w1:p1"); // refresh at +1 s
		expect(h.q.acquire("w1:p1", "req-A").ok).toBe(false); // typing continues: +1 s < TTL(3 s)
		h.advance(OBSERVED_LEASE_TTL_MS + 1);
		expect(h.q.acquire("w1:p1", "req-A").ok).toBe(true); // silence: the pane is free again
	});

	test("per-request observed owners serialise: a second owner is lease-held until the first releases", () => {
		const h = harness();
		expect(h.q.observeTerminalActivityFor("w1:p1", "req-1")).toMatchObject({ ok: true, lease: { owner: "req-1", observed: true } });
		expect(h.q.observeTerminalActivityFor("w1:p1", "req-2")).toMatchObject({ ok: false, reason: "lease-held", holder: "req-1" });
		h.q.release("w1:p1", "req-2"); // foreign release steals nothing
		expect(h.q.busyInfo("w1:p1")).toMatchObject({ busy: true, owner: "req-1" });
		h.q.release("w1:p1", "req-1");
		expect(h.q.observeTerminalActivityFor("w1:p1", "req-2")).toMatchObject({ ok: true, lease: { owner: "req-2", observed: true } });
	});

	test("per-request observed owner pre-empts a machine lease, and the same owner refreshes", () => {
		const h = harness();
		h.q.acquire("w1:p1", "machine", { ttlMs: 30_000 });
		expect(h.q.observeTerminalActivityFor("w1:p1", "req-1")).toMatchObject({ ok: true, lease: { owner: "req-1", observed: true } });
		h.advance(1_000);
		expect(h.q.observeTerminalActivityFor("w1:p1", "req-1")).toMatchObject({ ok: true, lease: { owner: "req-1" } });
	});

	test("observeTerminalActivityFor honours an explicit ttlMs so an awaited send outlives the 3000 ms default", () => {
		const h = harness();
		const got = h.q.observeTerminalActivityFor("w1:p1", "req-1", { ttlMs: 45_000 });
		expect(got).toMatchObject({ ok: true, lease: { owner: "req-1", observed: true, expiresAt: h.now() + 45_000 } });
		h.advance(5_000);
		expect(h.q.observeTerminalActivityFor("w1:p1", "req-2")).toMatchObject({ ok: false, reason: "lease-held", holder: "req-1" });
	});
});

describe("busyInfo (the UI's 'in use at the terminal' chip)", () => {
	test("idle → machine lease → terminal activity, with queue depth", () => {
		const h = harness();
		expect(h.q.busyInfo("w1:p1")).toEqual({ busy: false, reason: "idle", queueDepth: 0 });
		h.q.acquire("w1:p1", "req-A");
		expect(h.q.busyInfo("w1:p1")).toMatchObject({ busy: true, owner: "req-A", reason: "lease-held", queueDepth: 0 });
		h.q.enqueue("w1:p1", h.cmd("w1:p1", "req-B"));
		expect(h.q.busyInfo("w1:p1")).toMatchObject({ queueDepth: 1, queueOldestAgeMs: 0 });
		h.q.observeTerminalActivity("w1:p1");
		expect(h.q.busyInfo("w1:p1")).toMatchObject({ busy: true, owner: TERMINAL_OWNER, reason: "terminal-activity" });
	});

	test("an expired lease reads idle, not busy", () => {
		const h = harness();
		h.q.acquire("w1:p1", "req-A", { ttlMs: 100 });
		h.advance(101);
		expect(h.q.busyInfo("w1:p1")).toMatchObject({ busy: false, reason: "idle" });
	});
});
