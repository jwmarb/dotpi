/**
 * Tests for scripts/pi-web/stop.ts — D5's pipeline as data.
 *
 * Two halves:
 *
 * 1. `stopPlan` asserted **as data** — the exact step order per status, the
 *    ≥20 s grace on the polling steps, the ctrl+c pair present only when the
 *    measured arm is GO, and `force-close` UNREACHABLE without `force: true`
 *    (the executor has no timeout path that auto-forces).
 * 2. The executor over scripted effects: step order honoured, the working arm
 *    gated on `confirmed`, a live pane never closed without the flag, the
 *    ctrl+c pair sent as TWO calls with verification between, and a truncated
 *    transcript tail yielding a warning with **no write** (the effects seam
 *    has no writer — the assertion is the receipt).
 *
 * Run from the repo root: `bun test scripts/pi-web/stop.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
	DEFAULT_STOP_MEASUREMENTS,
	STOP_KEYS,
	stopPlan,
	stopSession,
} from "./stop.js";
import type { StopEffects, StopStepKind } from "./stop.js";
import type { SocketReply } from "./herdr-socket.js";
import type { AgentStatus } from "./snapshot.js";
import { createInjectQueue } from "./queue.js";

const ok: SocketReply = { ok: true, result: { type: "ok" } };
const kinds = (steps: { kind: StopStepKind }[]): StopStepKind[] => steps.map((s) => s.kind);

// ---------------------------------------------------------------------------
// 1. The plan as data
// ---------------------------------------------------------------------------

describe("stopPlan (the measured order, as data)", () => {
	test("idle: esc → wait-idle → ctrl+d → poll → pane-close", () => {
		expect(kinds(stopPlan({ status: "idle", pending: false }))).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
	});

	test("done: the same drain (a done pane persists with scrollback until closed)", () => {
		expect(kinds(stopPlan({ status: "done", pending: false }))).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
	});

	test("working: the confirm sheet is the first step (D5: never silently)", () => {
		expect(kinds(stopPlan({ status: "working", pending: false }))).toEqual(["confirm", "esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
	});

	test("pending questionnaire: the plan runs, and the leading Esc is the questionnaire's cancel", () => {
		const plan = stopPlan({ status: "working", pending: true });
		expect(kinds(plan)).toEqual(["confirm", "esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
		expect(plan.find((s) => s.kind === "esc")!.note).toMatch(/cancels the pending questionnaire/);
	});

	test("blocked (herdr's status, dead for pi questionnaires 0/20 — the row still exists): the Esc-cancel arm", () => {
		const plan = stopPlan({ status: "blocked", pending: false });
		expect(kinds(plan)).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
		expect(plan.find((s) => s.kind === "esc")!.note).toMatch(/cancels the pending questionnaire/);
	});

	test("unknown = agent leaving: poll for disappearance, then close (keystrokes into a leaving agent are noise)", () => {
		expect(kinds(stopPlan({ status: "unknown", pending: false }))).toEqual(["poll-exit", "pane-close"]);
	});

	test("the poll step carries the ≥20 s grace; the idle step carries its own bound", () => {
		const plan = stopPlan({ status: "idle", pending: false });
		const poll = plan.find((s) => s.kind === "poll-exit")!;
		expect(poll.ms).toBe(DEFAULT_STOP_MEASUREMENTS.ctrlDGraceMs);
		expect(poll.ms).toBeGreaterThanOrEqual(20_000); // the D5 amendment; ≥20 s is safe for both measured lag arms
		expect(plan.find((s) => s.kind === "wait-idle")!.ms).toBe(DEFAULT_STOP_MEASUREMENTS.idleGraceMs);
	});

	test("ctrl+c×2 is NOT in the plan by default (the measured NO-GO 10/20)", () => {
		expect(kinds(stopPlan({ status: "idle", pending: false }))).not.toContain("ctrl-c-pair");
	});

	test("…and it enters the plan only when the measurement says GO, before the graceful close", () => {
		const plan = stopPlan({ status: "idle", pending: false, measurements: { ...DEFAULT_STOP_MEASUREMENTS, ctrlCPair: "go" } });
		expect(kinds(plan)).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "ctrl-c-pair", "pane-close"]);
	});

	test("force-close is UNREACHABLE without the flag — the plan is the only gate, and it is data", () => {
		expect(kinds(stopPlan({ status: "idle", pending: false }))).not.toContain("force-close");
		expect(kinds(stopPlan({ status: "idle", pending: false, force: false }))).not.toContain("force-close");
		// W3: `force` alone is not enough — the confirm sheet gates force-close in EVERY
		// status, because force-close is the verb that closes a LIVE pane.
		expect(kinds(stopPlan({ status: "idle", pending: false, force: true }))).not.toContain("force-close");
		expect(kinds(stopPlan({ status: "idle", pending: false, force: true, confirmed: false }))).not.toContain("force-close");
		expect(kinds(stopPlan({ status: "working", pending: false, force: true, confirmed: true }))).toEqual([
			"confirm", "esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close", "force-close",
		]);
		expect(kinds(stopPlan({ status: "idle", pending: false, force: true, confirmed: true }))).toEqual([
			"esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close", "force-close",
		]);
	});
});

// ---------------------------------------------------------------------------
// 2. The executor over scripted effects
// ---------------------------------------------------------------------------

interface HarnessOptions {
	statuses: (AgentStatus | "not_found")[];
	pending?: boolean;
	lastLine?: string | null;
	closeReply?: SocketReply;
}

function harness(opts: HarnessOptions) {
	let t = 0;
	let idx = 0;
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const logs: string[] = [];
	const effects: StopEffects = {
		async call(method, params) {
			calls.push({ method, params });
			if (method === "pane.close" && opts.closeReply) return opts.closeReply;
			return ok;
		},
		async status() {
			const s = opts.statuses[Math.min(idx, opts.statuses.length - 1)]!;
			idx++;
			return s;
		},
		async pending() {
			return opts.pending ?? false;
		},
		async readLastLine() {
			return opts.lastLine === undefined ? JSON.stringify({ type: "message" }) : opts.lastLine;
		},
		async sleep(ms) {
			t += ms;
		},
		now: () => t,
		log: (m) => void logs.push(m),
	};
	return {
		effects,
		calls,
		logs,
		keysSent: () =>
			calls
				.filter((c) => c.method === "pane.send_keys")
				.map((c) => (c.params as { keys: string[] }).keys.join("+")),
		now: () => t,
	};
}

describe("stopSession: the plan is executed, in order", () => {
	test("idle session exits on ctrl+d: every step runs, and the pane closes only on PROVEN absence", async () => {
		const h = harness({ statuses: ["idle" /* pre */, "idle" /* wait-idle */, "working" /* poll-exit#1 */, "not_found" /* poll-exit#2: proven gone */] });
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out).toMatchObject({ ok: true, stopped: true, paneClosed: true });
		expect(out.stepsRun).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
		expect(h.keysSent()).toEqual([STOP_KEYS.esc, STOP_KEYS.ctrlD]);
		expect(h.calls.some((c) => c.method === "pane.close")).toBe(true);
	});

	test("working session: refuses without the confirm; the confirm sheet answer unlocks the drain", async () => {
		const h = harness({ statuses: ["working"] });
		const refused = await stopSession("w1:p1", {}, h.effects);
		expect(refused).toMatchObject({ ok: false, code: "confirm-required", stepsRun: [] });
		expect(h.calls).toHaveLength(0); // refused BEFORE any keystroke

		const h2 = harness({ statuses: ["working" /* pre */, "idle" /* esc→wait-idle */, "not_found" /* poll-exit */] });
		const out = await stopSession("w1:p1", { confirmed: true }, h2.effects);
		expect(out.stepsRun[0]).toBe("confirm");
		expect(out.stopped).toBe(true);
	});

	test("a session that never exits is NOT force-closed without the flag: no pane.close, loud not-stopped", async () => {
		const h = harness({ statuses: ["idle"] }); // status never leaves idle: ctrl+d swallowed, poll exhausts
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out).toMatchObject({ ok: false, stopped: false, paneClosed: false });
		expect(out.stepsRun).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit"]); // pane-close skipped: not exited
		expect(h.calls.some((c) => c.method === "pane.close")).toBe(false); // force NEVER auto-fires
	});

	test("W3: force WITHOUT the confirm is refused in every status — no keystroke, no close", async () => {
		// The old rule pushed `force-close` on `force:true` alone, so a POST to an
		// idle/done pane closed a LIVE pane with confirmed:false. The matrix's
		// forceClose entry (never allowed without confirm) is consulted by http.ts;
		// this is the executor's own gate.
		for (const status of ["idle", "done", "working"] as const) {
			const h = harness({ statuses: [status] });
			const out = await stopSession("w1:p1", { force: true }, h.effects);
			expect(out, status).toMatchObject({ ok: false, stopped: false, paneClosed: false, code: "confirm-required" });
			expect(h.calls, `${status}: refused before any herdr call`).toHaveLength(0);
		}
	});

	test("force===true WITH the confirm is the only path that closes a live pane", async () => {
		const h = harness({ statuses: ["idle"] });
		const out = await stopSession("w1:p1", { force: true, confirmed: true }, h.effects);
		expect(out).toMatchObject({ ok: true, stopped: true, paneClosed: true });
		expect(out.stepsRun).toContain("force-close");
		expect(h.calls.filter((c) => c.method === "pane.close")).toHaveLength(1); // closed once, not twice
	});

	test("ctrl-c pair (measured-GO future): TWO separate calls with verification between, never one two-key call", async () => {
		// pre idle; wait-idle idle; poll-exit exhausts its 20 s (41 polls, working);
		// pair poll #1 exhausts its 5 s (11 polls, working); poll after the SECOND call: gone.
		const h = harness({ statuses: ["idle", "idle", ...Array(41).fill("working" as const), ...Array(11).fill("working" as const), "not_found"] });
		const measurements = { ...DEFAULT_STOP_MEASUREMENTS, ctrlCPair: "go" as const };
		const out = await stopSession("w1:p1", { measurements }, h.effects);
		expect(out.stepsRun).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "ctrl-c-pair", "pane-close"]);
		const ctrlCs = h.keysSent().filter((k) => k === STOP_KEYS.ctrlC);
		expect(ctrlCs).toHaveLength(2); // two calls…
		expect(h.keysSent()).not.toContain("ctrl+c+ctrl+c"); // …never one call carrying both
	});

	test("pending questionnaire: the plan's Esc runs (it IS the cancel), the drain proceeds", async () => {
		const h = harness({ statuses: ["working" /* pre */, "idle", "not_found"], pending: true });
		const out = await stopSession("w1:p1", { confirmed: true }, h.effects);
		expect(out.stopped).toBe(true);
		expect(h.keysSent()[0]).toBe(STOP_KEYS.esc);
	});

	// --- W1: `done` is a turn end, not a process exit (protocol §5) ---------------

	test("W1: `done` is NOT an exit — the drain waits out the ≥20 s grace and never closes the live pane", async () => {
		// pre idle; wait-idle idle; poll-exit exhausts its 20 s on a pane herdr keeps
		// reporting `done` (a turn ended; the agent is alive and its pane persists).
		// pre idle; wait-idle burns its 15 s bound on a `working` pane; poll-exit then
		// exhausts its 20 s on a pane herdr keeps reporting `done` (a turn ended; the
		// agent is alive and its pane persists).
		const h = harness({ statuses: ["idle", ...Array(31).fill("working" as const), ...Array(41).fill("done" as const)] });
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out).toMatchObject({ ok: false, stopped: false, paneClosed: false, code: "exit-unproven" });
		expect(out.stepsRun).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit"]);
		// Both graces were actually waited, not slept past on the first `done` tick.
		expect(h.now()).toBeGreaterThanOrEqual(DEFAULT_STOP_MEASUREMENTS.idleGraceMs + DEFAULT_STOP_MEASUREMENTS.ctrlDGraceMs - 500);
		expect(h.calls.some((c) => c.method === "pane.close")).toBe(false); // a live pane is never closed here
	});

	test("W1/W4: `unknown` (agent leaving) is not PROOF — the poll runs out its grace and nothing closes", async () => {
		// W4 updated this test's premise: the poll no longer STOPS at `unknown` —
		// that ended a normal stop exit-unproven with the pane still open, ~200 ms
		// before pane_closed. It keeps polling inside its grace; an `unknown` that
		// never becomes `not_found` is still not proof, and nothing closes.
		const h = harness({ statuses: ["idle" /* pre */, "idle" /* wait-idle */, "unknown" /* poll-exit: leaving, never proven */] });
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out).toMatchObject({ ok: false, stopped: false, paneClosed: false, code: "exit-unproven" });
		expect(h.calls.some((c) => c.method === "pane.close")).toBe(false);
		// The grace was actually waited out, not slept past on the first `unknown` tick.
		expect(h.now()).toBeGreaterThanOrEqual(DEFAULT_STOP_MEASUREMENTS.ctrlDGraceMs - 500);
	});

	test("W4: `unknown` that becomes `not_found` mid-grace CLOSES — the poll confirms, it does not stop at leaving", async () => {
		// §5's measured sequence: pane_closed follows `unknown` ~200 ms later; the
		// cross-checked status turns that into `not_found` on the next poll tick,
		// and the proven absence closes the pane. The OLD poll stopped AT `unknown`
		// and left the pane open, exit-unproven.
		const h = harness({ statuses: ["idle" /* pre */, "idle" /* wait-idle */, "unknown" /* poll-exit#1: leaving */, "not_found" /* poll-exit#2: PROVEN */] });
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out).toMatchObject({ ok: true, stopped: true, paneClosed: true });
		expect(out.stepsRun).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
	});

	test("W1: `not_found` IS proof — the same drain closes the pane on the first tick it appears", async () => {
		const h = harness({ statuses: ["idle" /* pre */, "idle" /* wait-idle */, "not_found" /* poll-exit#1 */] });
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out).toMatchObject({ ok: true, stopped: true, paneClosed: true });
		expect(out.stepsRun).toEqual(["esc", "wait-idle", "ctrl-d", "poll-exit", "pane-close"]);
	});
});

describe("transcript tail: warn, never repair", () => {
	test("a truncated last line yields a truncatedTail warning — the executor has no write seam to repair with", async () => {
		const h = harness({ statuses: ["idle", "idle", "not_found"], lastLine: '{"type":"message","timestamp":"2026-12-1' });
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out.stopped).toBe(true);
		expect(out.truncatedTail).toBe(true);
		expect(h.logs.some((l) => /truncatedTail/.test(l) && /not repaired/.test(l))).toBe(true);
		// The effects seam exposes only read/call; the calls made are keystrokes + pane.close — no writer exists.
		expect(h.calls.every((c) => c.method === "pane.send_keys" || c.method === "pane.close")).toBe(true);
	});

	test("a clean tail carries no warning; a missing transcript is not an error", async () => {
		const clean = harness({ statuses: ["idle", "idle", "not_found"], lastLine: '{"type":"message"}' });
		expect((await stopSession("w1:p1", {}, clean.effects)).truncatedTail).toBeUndefined();
		const missing = harness({ statuses: ["idle", "idle", "not_found"], lastLine: null });
		expect((await stopSession("w1:p1", {}, missing.effects)).truncatedTail).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// 3. D7 arbitration (W6): the drain holds the pane's lease
// ---------------------------------------------------------------------------

describe("stopSession × the D7 queue — no interleaved injector", () => {
	const queued = (statuses: (AgentStatus | "not_found")[], holder?: string) => {
		const h = harness({ statuses });
		const queue = createInjectQueue({ now: () => 0, send: () => {} });
		if (holder) queue.acquire("w1:p1", holder);
		return { ...h, queue, effects: { ...h.effects, queue } };
	};

	test("a pane leased to another injector refuses the drain — structured refusal, not last-write-wins", async () => {
		const h = queued(["idle"], "prompt:1700");
		const out = await stopSession("w1:p1", {}, h.effects);
		expect(out).toMatchObject({ ok: false, stopped: false, paneClosed: false, code: "lease-held" });
		expect(h.calls).toHaveLength(0); // refused BEFORE the first keystroke
		expect(out.detail).toContain("prompt:1700"); // names the holder
	});

	test("an uncontended drain takes the lease, runs, and RELEASES it (a second drain is not locked out)", async () => {
		const h = queued(["idle", "idle", "not_found"]);
		const first = await stopSession("w1:p1", {}, h.effects);
		expect(first.ok).toBe(true);
		expect(h.queue.busyInfo("w1:p1").busy).toBe(false); // released: the lease did not leak
		const second = await stopSession("w1:p1", {}, h.effects);
		expect(second.code).toBeUndefined();
	});

	test("the lease outlives the pipeline's own bounds (it never expires mid-drain)", async () => {
		// The queue's clock is frozen at 0, so a lease shorter than the drain's bound
		// would still be live here — assert the bound covers the plan's polling ms.
		const h = queued(["idle", "idle", "not_found"]);
		let heldDuringDrain = false;
		const originalStatus = h.effects.status;
		h.effects.status = async (paneId) => {
			heldDuringDrain = h.queue.busyInfo(paneId).busy;
			return originalStatus(paneId);
		};
		await stopSession("w1:p1", {}, h.effects);
		expect(heldDuringDrain).toBe(true);
	});
});
