/**
 * Tests for scripts/pi-web/lifecycle.ts — D11's single instance and D3's
 * parent-count lifetime, on a virtual clock.
 *
 * The plan's five cases, plus the two rules that make them meaningful:
 *
 *   - **zero parents at start ⇒ exits at 60 s, not 0 s** — the grace is the
 *     rule, not a delay before it;
 *   - a parent returning inside the grace **cancels** the exit, and a fresh
 *     zero-window opens again afterwards (the rule is a grace, not a latch);
 *   - a **child-only** pane list never extends the daemon's life (D3);
 *   - a **stale** lock is reclaimed; a **live** one makes the second instance a
 *     silent no-op;
 *   - an unreadable herdr is a failed observation, not "zero parents".
 *
 * Every effect is injected — a manual scheduler advances the clock, so no test
 * sleeps, spawns, or binds. Run from the repo root: `bun test scripts/pi-web/lifecycle.test.ts`.
 */

import { describe, expect, test } from "bun:test";

import {
	GRACE_MS,
	HEARTBEAT_INTERVAL_MS,
	HEARTBEAT_STALE_MS,
	LIFETIME_POLL_MS,
	acquireLock,
	createLifetimeWatch,
	decideLock,
	observe,
	parentCountOf,
	releaseLock,
} from "./lifecycle.js";
import type { LifetimeEffects, LifetimeState, LockProbe } from "./lifecycle.js";
import type { SnapshotPane } from "./snapshot.js";

// ---------------------------------------------------------------------------
// The virtual clock: `sleep` advances time instead of waiting for it
// ---------------------------------------------------------------------------

interface Clock {
	now(): number;
	advance(ms: number): void;
	sleep(ms: number): Promise<void>;
	elapsed: number;
}

function virtualClock(startMs = 1_700_000_000_000): Clock {
	let t = startMs;
	let elapsed = 0;
	return {
		now: () => t,
		advance: (ms: number) => {
			t += ms;
			elapsed += ms;
		},
		sleep: async (ms: number) => {
			t += ms;
			elapsed += ms;
		},
		get elapsed() {
			return elapsed;
		},
	} as Clock;
}

/** The watchdog over a scripted parent-count sequence, on the virtual clock. */
function watch(counts: number[] | (() => number), over: Partial<LifetimeEffects> = {}, options: { graceMs?: number; pollMs?: number } = {}) {
	const clock = virtualClock();
	const log: string[] = [];
	const exits: string[] = [];
	let beats = 0;
	let i = 0;
	const effects: LifetimeEffects = {
		parentCount: async () => (typeof counts === "function" ? counts() : (counts[i++] ?? counts[counts.length - 1]!)),
		now: () => clock.now(),
		sleep: (ms) => clock.sleep(ms),
		heartbeat: () => {
			beats++;
		},
		log: (message) => log.push(message),
		onExit: (reason) => exits.push(reason),
		...over,
	};
	return { watch: createLifetimeWatch(effects, { pollMs: LIFETIME_POLL_MS, ...options }), clock, log, exits, beatsOf: () => beats };
}

const pane = (over: Partial<SnapshotPane> = {}): SnapshotPane => ({ paneId: "w5:p1", focused: false, status: "idle", ...over });

const parentPane = (): SnapshotPane => pane({ paneId: "w5:p1", sessionPath: "C:\\Users\\x\\.pi\\agent\\sessions\\--C--x--\\2026-12-17.jsonl" });
const childPane = (): SnapshotPane => pane({ paneId: "w5:p2", name: "worker-sub-b545", sessionPath: "C:\\Users\\x\\.pi\\agent\\subagent-runs\\sub-b545\\run.jsonl" });

// ---------------------------------------------------------------------------
// The grace
// ---------------------------------------------------------------------------

describe("the grace (D3: zero parents for GRACE_MS)", () => {
	test("GRACE_MS is 60 s — the constant the plan names", () => {
		expect(GRACE_MS).toBe(60_000);
	});

	test("zero parents at start: the window OPENS, it does not exit at t=0", () => {
		const d = observe({ parents: 0, zeroSince: undefined }, 0, 1_000);
		expect(d.action).toBe("stay");
		expect(d.state.zeroSince).toBe(1_000);
	});

	test("a daemon that starts with no parents exits at 60 s, not 0 s", async () => {
		const w = watch(() => 0);
		await w.watch.start();
		// The virtual clock ran the whole loop: it ended on the grace, not on
		// the first observation.
		expect(w.exits).toHaveLength(1);
		expect(w.clock.elapsed).toBeGreaterThanOrEqual(GRACE_MS);
		expect(w.exits[0]).toMatch(/zero parents for 60s/);
	});

	test("one poll short of the grace still stays", () => {
		const state: LifetimeState = { parents: 0, zeroSince: 0 };
		const almost = observe(state, 0, GRACE_MS - 1);
		expect(almost.action).toBe("stay");
		expect(observe(state, 0, GRACE_MS).action).toBe("exit");
		expect(observe(state, 0, GRACE_MS + 1).action).toBe("exit");
	});

	test("a parent returning inside the grace CANCELS the exit", () => {
		const state: LifetimeState = { parents: 0, zeroSince: 0 };
		const back = observe(state, 1, 30_000);
		expect(back.action).toBe("stay");
		expect(back.state.zeroSince).toBeUndefined();
		expect(back.reason).toMatch(/cancelled/);
		// …and the next zero opens a NEW window: 30 s later it is still not time.
		const reopened = observe(back.state, 0, 40_000);
		expect(reopened.action).toBe("stay");
		expect(reopened.state.zeroSince).toBe(40_000);
		expect(observe(reopened.state, 0, 99_000).action).toBe("stay");
		expect(observe(reopened.state, 0, 100_000).action).toBe("exit");
	});

	test("a parent appearing mid-watch cancels the exit and re-opens the window", async () => {
		// Scripted by VIRTUAL time, not by call index: the parent is present
		// from 15 s to 25 s, so the window that opened at t=0 is cancelled at
		// 15 s and a fresh one opens at 25 s — which is when the next 60 s
		// starts counting from.
		const w = watch(() => 0, {
			parentCount: async () => (w.clock.elapsed >= 15_000 && w.clock.elapsed < 25_000 ? 1 : 0),
		});
		await w.watch.start();
		expect(w.exits).toHaveLength(1);
		// 25 s (the re-open) + the 60 s grace = 85 s of virtual time, and the
		// log says the exit was cancelled on the way there.
		expect(w.clock.elapsed).toBe(85_000);
		expect(w.log.join("\n")).toMatch(/cancelled/);
	});

	test("the loop re-reads the count every poll and beats the heartbeat on its own cadence", async () => {
		const w = watch(() => 1, {}, { pollMs: LIFETIME_POLL_MS });
		w.watch.stop();
		await w.watch.start(); // stopped before the first observation
		expect(w.exits).toEqual([]);

		const running = watch(() => 1, {}, { pollMs: LIFETIME_POLL_MS });
		const timer = running.watch.start();
		running.clock.advance(HEARTBEAT_INTERVAL_MS * 3);
		await Promise.resolve();
		running.watch.stop();
		await timer;
		expect(running.beatsOf()).toBeGreaterThan(0);
	});

	test("a herdr that cannot be read is a FAILED observation, not zero parents", async () => {
		const w = watch(
			() => {
				throw new Error("ECONNREFUSED");
			},
			{},
			{},
		);
		// With a scripted throw on every read the watch never sees a parent, but
		// it also never sees zero: it stays up and says so.
		const timer = w.watch.start();
		w.clock.advance(200_000);
		w.watch.stop();
		await timer;
		expect(w.exits).toEqual([]);
		expect(w.log.join("\n")).toMatch(/parent count unavailable/);
	});

	test("stop() ends the watch without an exit", async () => {
		const w = watch(() => 1);
		const timer = w.watch.start();
		w.clock.advance(LIFETIME_POLL_MS * 2);
		w.watch.stop();
		await timer;
		expect(w.exits).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Children never extend the life
// ---------------------------------------------------------------------------

describe("children never keep the daemon alive (D3)", () => {
	test("a child-only pane list counts zero parents", () => {
		expect(parentCountOf([childPane()])).toBe(0);
		expect(parentCountOf([childPane(), childPane()])).toBe(0);
	});

	test("a child-only daemon exits at the grace, exactly like an empty one", async () => {
		const counts = () => parentCountOf([childPane()]);
		const w = watch(counts);
		await w.watch.start();
		expect(w.exits).toHaveLength(1);
		expect(w.clock.elapsed).toBeGreaterThanOrEqual(GRACE_MS);
	});

	test("a parent plus children counts the parent only", () => {
		expect(parentCountOf([parentPane(), childPane(), childPane()])).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Single instance
// ---------------------------------------------------------------------------

const probe = (over: Partial<LockProbe> = {}): LockProbe => ({
	readPid: () => undefined,
	isPidAlive: () => true,
	heartbeatAgeMs: () => 0,
	...over,
});

describe("single instance (D11)", () => {
	test("no lock ⇒ acquire, and no pid is reclaimed", () => {
		const claimed: number[] = [];
		const d = acquireLock({ probe: probe(), now: () => 0, claim: (pid) => claimed.push(pid), log: () => {} });
		expect(d.status).toBe("acquired");
		expect(claimed).toHaveLength(1);
	});

	test("a live pid with a fresh heartbeat ⇒ already-running, and NOTHING is claimed", () => {
		const claimed: number[] = [];
		const logged: string[] = [];
		const d = acquireLock({
			probe: probe({ readPid: () => 4242, isPidAlive: () => true, heartbeatAgeMs: () => 1_000 }),
			now: () => 0,
			claim: (pid) => claimed.push(pid),
			log: (m) => logged.push(m),
		});
		expect(d).toEqual({ status: "already-running", pid: 4242 });
		expect(claimed).toEqual([]); // the second instance is a no-op
		expect(logged.join("\n")).toMatch(/already running/);
	});

	test("a stale lock is reclaimed (dead pid)", () => {
		const claimed: number[] = [];
		const logged: string[] = [];
		const d = acquireLock({
			probe: probe({ readPid: () => 991, isPidAlive: () => false }),
			now: () => 0,
			claim: (pid) => claimed.push(pid),
			log: (m) => logged.push(m),
		});
		expect(d).toEqual({ status: "acquired", reclaimed: 991 });
		expect(claimed).toHaveLength(1);
		expect(logged.join("\n")).toMatch(/reclaimed a stale lock \(pid 991/);
	});

	test("a recycled pid with a stale heartbeat is reclaimed too (Windows recycles pids)", () => {
		const d = decideLock(probe({ readPid: () => 77, isPidAlive: () => true, heartbeatAgeMs: () => HEARTBEAT_STALE_MS + 1 }), 0);
		expect(d).toEqual({ status: "acquired", reclaimed: 77 });
	});

	test("a live pid with NO heartbeat file is a half-written lock, not a daemon", () => {
		const d = decideLock(probe({ readPid: () => 77, isPidAlive: () => true, heartbeatAgeMs: () => undefined }), 0);
		expect(d).toEqual({ status: "acquired", reclaimed: 77 });
	});

	test("a garbage pid file (not a pid) is no lock at all", () => {
		expect(decideLock(probe({ readPid: () => undefined }), 0)).toEqual({ status: "acquired" });
		expect(decideLock(probe({ readPid: () => 0 }), 0)).toEqual({ status: "acquired" });
		expect(decideLock(probe({ readPid: () => -1 }), 0)).toEqual({ status: "acquired" });
		expect(decideLock(probe({ readPid: () => 1.5 }), 0)).toEqual({ status: "acquired" });
	});

	test("releaseLock drops the lock, and a failure to drop it is logged, not thrown", () => {
		let dropped = 0;
		releaseLock({
			release: () => {
				dropped++;
			},
			log: () => {},
		});
		expect(dropped).toBe(1);
		const logged: string[] = [];
		expect(() =>
			releaseLock({
				release: () => {
					throw new Error("EBUSY");
				},
				log: (m) => logged.push(m),
			}),
		).not.toThrow();
		expect(logged.join("\n")).toMatch(/EBUSY/);
	});
});
