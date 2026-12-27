/**
 * Tests for the async reconciliation loop (`reconciliation.ts`): the
 * unref'd, single-timer poll/grace machine that resumes a paused
 * ralph/ulw loop once the current root session's async work is gone
 * and the completion-coalesce grace has elapsed.
 *
 * Run from the repo root: `bun test agent/extensions/ralph-loop/reconciliation.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
	RECONCILE_POLL_MS,
	RESUME_GRACE_MS,
	createAsyncReconciler,
} from "./reconciliation.js";
import { NOTICE_COALESCE_MS } from "../subagent-herdr/release-ledger.js";
import type { SessionAsyncActivity } from "../lib/session-async.js";

interface FakeTimer {
	id: number;
	cb: () => void;
	due: number;
	unrefCalls: number;
	cleared: boolean;
	fired: boolean;
}

class FakeClock {
	now = 0;
	timers: FakeTimer[] = [];
	nextId = 1;

	setTimer = (cb: () => void, delayMs: number): { unref(): void } => {
		const timer: FakeTimer = {
			id: this.nextId++,
			cb,
			due: this.now + delayMs,
			unrefCalls: 0,
			cleared: false,
			fired: false,
		};
		this.timers.push(timer);
		return {
			unref: () => {
				timer.unrefCalls += 1;
			},
		};
	};

	clearTimer = (handle: unknown): void => {
		// The reconciler passes back exactly the handle object it was given;
		// find the timer by identity through the stored handle map below.
		const timer = handleByObject.get(handle as object);
		if (timer) timer.cleared = true;
	};

	/** Number of timers that have been scheduled but neither fired nor cleared. */
	outstanding(): number {
		return this.timers.filter((t) => !t.fired && !t.cleared).length;
	}

	advance(ms: number): void {
		const target = this.now + ms;
		for (;;) {
			const next = this.timers
				.filter((t) => !t.fired && !t.cleared && t.due <= target)
				.sort((a, b) => a.due - b.due || a.id - b.id)[0];
			if (!next) break;
			this.now = next.due;
			next.fired = true;
			next.cb();
		}
		this.now = target;
	}
}

const handleByObject = new WeakMap<object, FakeTimer>();

interface Harness {
	clock: FakeClock;
	reconciler: ReturnType<typeof createAsyncReconciler>;
	setActivity: (activity: SessionAsyncActivity) => void;
	setQueued: (queued: boolean) => void;
	resumeCalls: () => number;
}

function makeHarness(options: { resumeThrows?: boolean } = {}): Harness {
	const clock = new FakeClock();
	let activity: SessionAsyncActivity = { pending: true, count: 1 };
	let queued = false;
	let resumeCount = 0;
	const reconciler = createAsyncReconciler({
		probe: () => activity,
		resume: () => {
			resumeCount += 1;
			if (options.resumeThrows) throw new Error("resume blew up");
		},
		hasPendingMessages: () => queued,
		now: () => clock.now,
		setTimer: (cb, delayMs) => {
			const handle = clock.setTimer(cb, delayMs);
			// The clock tracks unref on the timer it created; link the
			// handle object back to it for clearTimer.
			const created = clock.timers[clock.timers.length - 1]!;
			handleByObject.set(handle, created);
			return handle;
		},
		clearTimer: (handle) => clock.clearTimer(handle),
	});
	return {
		clock,
		reconciler,
		setActivity: (next) => {
			activity = next;
		},
		setQueued: (next) => {
			queued = next;
		},
		resumeCalls: () => resumeCount,
	};
}

const pending = (count = 1): SessionAsyncActivity => ({ pending: true, count });
const zero: SessionAsyncActivity = { pending: false, count: 0 };

describe("reconciliation constants", () => {
	test("poll is 500 ms and grace is the coalesce window plus 300 ms", () => {
		expect(RECONCILE_POLL_MS).toBe(500);
		expect(RESUME_GRACE_MS).toBe(NOTICE_COALESCE_MS + 300);
		expect(RESUME_GRACE_MS).toBe(1500);
		expect(RESUME_GRACE_MS).toBeGreaterThan(NOTICE_COALESCE_MS);
	});
});

describe("createAsyncReconciler", () => {
	test("dropped wake resumes once after grace", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending());
		// The wake never arrives: the probe goes zero on its own.
		h.setActivity(zero);
		h.clock.advance(RECONCILE_POLL_MS); // poll fires, zeroSince recorded
		expect(h.resumeCalls()).toBe(0);
		h.clock.advance(RESUME_GRACE_MS - 1);
		expect(h.resumeCalls()).toBe(0);
		h.clock.advance(1);
		expect(h.resumeCalls()).toBe(1);
		// Deactivated: no duplicate resume however far time runs.
		h.clock.advance(10_000);
		expect(h.resumeCalls()).toBe(1);
		expect(h.reconciler.isPaused(1)).toBe(false);
	});

	test("normal wake is debounced without a duplicate continuation", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending());
		h.setActivity(zero);
		h.reconciler.settled(1, zero); // first zero observation at t=0
		h.clock.advance(100);
		h.reconciler.settled(1, zero); // second wake: must not extend the grace
		expect(h.clock.outstanding()).toBe(1);
		h.clock.advance(RESUME_GRACE_MS - 100);
		expect(h.resumeCalls()).toBe(1);
		h.clock.advance(RESUME_GRACE_MS);
		expect(h.resumeCalls()).toBe(1);
	});

	test("activity reappearing during grace cancels resume", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending());
		h.setActivity(zero);
		h.reconciler.settled(1, zero);
		h.clock.advance(500);
		// Work reappears before the grace expires.
		h.setActivity(pending());
		h.reconciler.settled(1, pending());
		h.clock.advance(RESUME_GRACE_MS + 1000);
		expect(h.resumeCalls()).toBe(0);
		expect(h.reconciler.isPaused(1)).toBe(true);
		// It settles for real: zero, then the full grace from that zero.
		h.setActivity(zero);
		h.clock.advance(RECONCILE_POLL_MS);
		h.clock.advance(RESUME_GRACE_MS);
		expect(h.resumeCalls()).toBe(1);
	});

	test("sidecar zero still waits for the completion-coalesce grace", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending());
		h.setActivity(zero);
		h.reconciler.settled(1, zero);
		h.clock.advance(RESUME_GRACE_MS - 1);
		expect(h.resumeCalls()).toBe(0);
		h.clock.advance(1);
		expect(h.resumeCalls()).toBe(1);
	});

	test("agent start, stop, and shutdown cancel reconciliation", () => {
		// agent_start
		const started = makeHarness();
		started.reconciler.pause(1, pending());
		started.setActivity(zero);
		started.reconciler.agentStart(1);
		expect(started.reconciler.isPaused(1)).toBe(false);
		started.clock.advance(10_000);
		expect(started.resumeCalls()).toBe(0);

		// stop / shutdown go through cancel()
		const stopped = makeHarness();
		stopped.reconciler.pause(1, pending());
		stopped.setActivity(zero);
		stopped.reconciler.cancel(1);
		expect(stopped.reconciler.isPaused(1)).toBe(false);
		stopped.clock.advance(10_000);
		expect(stopped.resumeCalls()).toBe(0);
	});

	test("queued messages and stale epochs cannot dispatch", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending());
		h.setActivity(zero);
		h.reconciler.settled(1, zero);
		h.setQueued(true);
		h.clock.advance(RESUME_GRACE_MS);
		expect(h.resumeCalls()).toBe(0);
		expect(h.reconciler.isPaused(1)).toBe(false);

		// A stale-epoch settled cannot start or steer a different epoch.
		const stale = makeHarness();
		stale.reconciler.pause(1, pending());
		stale.setActivity(zero);
		stale.reconciler.settled(2, zero);
		expect(stale.reconciler.isPaused(1)).toBe(true);
		stale.reconciler.cancel(2); // wrong epoch: no-op
		expect(stale.reconciler.isPaused(1)).toBe(true);
		stale.reconciler.cancel(1);
		stale.clock.advance(10_000);
		expect(stale.resumeCalls()).toBe(0);
	});

	test("only one unref'd reconciliation timer exists", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending());
		for (let i = 0; i < 6; i++) {
			h.clock.advance(RECONCILE_POLL_MS);
			expect(h.clock.outstanding()).toBeLessThanOrEqual(1);
		}
		expect(h.clock.timers.length).toBeGreaterThan(1);
		for (const timer of h.clock.timers) {
			expect(timer.unrefCalls).toBe(1);
		}
		h.reconciler.cancel(1);
		expect(h.clock.outstanding()).toBe(0);
	});

	test("while activity is pending the reconciler polls without resuming", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending(2));
		h.clock.advance(RECONCILE_POLL_MS * 5);
		expect(h.resumeCalls()).toBe(0);
		expect(h.reconciler.isPaused(1)).toBe(true);
	});

	test("a throwing resume is contained and still counts as the one resume", () => {
		const h = makeHarness({ resumeThrows: true });
		h.reconciler.pause(1, pending());
		h.setActivity(zero);
		expect(() => {
			h.reconciler.settled(1, zero);
			h.clock.advance(RESUME_GRACE_MS);
		}).not.toThrow();
		expect(h.resumeCalls()).toBe(1);
		h.clock.advance(10_000);
		expect(h.resumeCalls()).toBe(1);
	});

	test("a poll recheck that finds pending work resumes polling, not grace", () => {
		const h = makeHarness();
		h.reconciler.pause(1, pending());
		h.setActivity(zero);
		h.clock.advance(RECONCILE_POLL_MS); // zero recorded, grace running
		h.setActivity(pending());
		h.clock.advance(RESUME_GRACE_MS);
		expect(h.resumeCalls()).toBe(0);
		expect(h.reconciler.isPaused(1)).toBe(true);
	});
});
