/**
 * Tests for scripts/pi-web/state.ts — D10's control × state matrix.
 *
 * The plan's verification is "the full matrix table (5 herdr states × pending
 * ∈ {true,false})", so the core of this suite is a `describe.each` over all ten
 * cells asserting the *allow-set* (which controls are allowed) as data. The
 * table is the spec; the reasons are asserted by their contract (a refusal
 * always carries a non-empty reason the UI/409 can show), not by exact wording,
 * except the questionnaire-owns-pane reason the server's 409 test matches on.
 *
 * The measured law the table must encode: `pending` (JSONL) dominates — an open
 * questionnaire reads `working` in herdr (0/20 `blocked`), so the answer/cancel
 * row is keyed on `pending`, and `abort` must not fire there.
 *
 * Run from the repo root: `bun test scripts/pi-web/state.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { allowedControls } from "./state.js";
import type { ControlName } from "./state.js";

const ALL_CONTROLS: readonly ControlName[] = [
	"prompt",
	"steer",
	"answer",
	"cancel",
	"abort",
	"model",
	"thinking",
	"start",
	"stop",
	"forceClose",
];

/** The controls allowed for a cell, as a sorted set — the shape the table asserts. */
function allowedSet(status: string, pending: boolean): Set<ControlName> {
	const m = allowedControls({ status: status as never, pending });
	return new Set(ALL_CONTROLS.filter((c) => m[c].allowed));
}

// ---------------------------------------------------------------------------
// The full 5 × 2 matrix, asserted as data
// ---------------------------------------------------------------------------

// The READY set (idle/done, pending:false): every INPUT control that acts on
// a live composer, plus lifecycle. `answer`/`cancel` are absent by design —
// they act on a *pending questionnaire*, and with pending:false there is
// nothing to answer. The design's D10 idle/done row lists "prompt,
// model/thinking switch, start, stop" (not answer/cancel); the task's "idle/done
// ⇒ all" shorthand is read against that authoritative enumeration, and
// `answer`/`cancel` are gated on `pending` alone (symmetric with
// "pending ⇒ answer/cancel only").
const READY: ControlName[] = ["prompt", "steer", "abort", "model", "thinking", "start", "stop", "forceClose"];
const WORKING: ControlName[] = ["steer", "abort", "start", "stop", "forceClose"];
const PENDING_ROW: ControlName[] = ["answer", "cancel", "start", "stop", "forceClose"];
const LIFECYCLE_ONLY: ControlName[] = ["start", "stop", "forceClose"];

// status × pending → the exact allow-set. This table IS the D10 matrix.
const TABLE: { status: string; pending: boolean; allowed: ControlName[] }[] = [
	{ status: "idle", pending: false, allowed: READY },
	{ status: "idle", pending: true, allowed: PENDING_ROW },
	{ status: "done", pending: false, allowed: READY },
	{ status: "done", pending: true, allowed: PENDING_ROW },
	{ status: "working", pending: false, allowed: WORKING },
	{ status: "working", pending: true, allowed: PENDING_ROW },
	// blocked + JSONL-pending is the real questionnaire cell (0/20 blocked readings).
	{ status: "blocked", pending: true, allowed: PENDING_ROW },
	// blocked with no JSONL questionnaire, and unknown (agent leaving): not
	// confirmed ready ⇒ every input control refused, lifecycle stays legal.
	{ status: "blocked", pending: false, allowed: LIFECYCLE_ONLY },
	{ status: "unknown", pending: false, allowed: LIFECYCLE_ONLY },
	{ status: "unknown", pending: true, allowed: PENDING_ROW },
];
describe("D10 matrix — the full 5 states × pending table", () => {
	for (const row of TABLE) {
		test(`${row.status} / pending:${row.pending} → {${row.allowed.join(", ")}}`, () => {
			const got = allowedSet(row.status, row.pending);
			expect([...got].sort()).toEqual([...row.allowed].sort());
		});
	}
});

describe("the headline rows, stated as the design states them", () => {
	test("idle and done enable every composer + lifecycle control (answer/cancel are pending-only)", () => {
		expect([...allowedSet("idle", false)].sort()).toEqual([...READY].sort());
		expect([...allowedSet("done", false)].sort()).toEqual([...READY].sort());
		// The only controls idle/done-without-pending do NOT offer are the two that
		// act on a questionnaire that is not there.
		expect(allowedSet("idle", false).has("answer")).toBe(false);
		expect(allowedSet("idle", false).has("cancel")).toBe(false);
		expect(allowedSet("idle", true).has("answer")).toBe(true);
	});

	test("working: abort + steer only among input controls (model OFF, stop opens the confirm sheet)", () => {
		const m = allowedControls({ status: "working", pending: false });
		expect(m.abort.allowed).toBe(true);
		expect(m.steer.allowed).toBe(true);
		// model switch is OFF mid-run, and the reason says so.
		expect(m.model.allowed).toBe(false);
		expect(m.model.reason).toMatch(/mid-run|busy/i);
		expect(m.prompt.allowed).toBe(false);
		expect(m.thinking.allowed).toBe(false);
		// Stop is available, carrying the confirm-sheet semantics (a reason, not a refusal).
		expect(m.stop.allowed).toBe(true);
		expect(m.stop.reason).toMatch(/confirm/i);
	});

	test("blocked-ish (pending from JSONL): answer/cancel only — no prompt/abort/model", () => {
		const m = allowedControls({ status: "working", pending: true });
		expect(m.answer.allowed).toBe(true);
		expect(m.cancel.allowed).toBe(true);
		expect(m.prompt.allowed).toBe(false);
		expect(m.abort.allowed).toBe(false); // the questionnaire owns Esc
		expect(m.model.allowed).toBe(false);
		expect(m.steer.allowed).toBe(false);
		expect(m.thinking.allowed).toBe(false);
	});

	test("model/thinking switch only when idle+ready and not pending", () => {
		expect(allowedControls({ status: "idle", pending: false }).model.allowed).toBe(true);
		expect(allowedControls({ status: "idle", pending: false }).thinking.allowed).toBe(true);
		expect(allowedControls({ status: "working", pending: false }).model.allowed).toBe(false);
		expect(allowedControls({ status: "idle", pending: true }).model.allowed).toBe(false);
	});
});

describe("pending dominates the status (the 0/20 blocked law)", () => {
	test("an open questionnaire reads working in herdr — the matrix keys on pending, not status", () => {
		// working+pending and blocked+pending and idle+pending all collapse to the same answer/cancel row.
		const working = allowedSet("working", true);
		const blocked = allowedSet("blocked", true);
		const idle = allowedSet("idle", true);
		expect([...working].sort()).toEqual([...PENDING_ROW].sort());
		expect([...blocked].sort()).toEqual([...working].sort());
		expect([...idle].sort()).toEqual([...working].sort());
	});

	test("a questionnaire-owns-pane refusal names the fix (answer/cancel) and the source (JSONL)", () => {
		const m = allowedControls({ status: "working", pending: true });
		expect(m.prompt.allowed).toBe(false);
		expect(m.prompt.reason).toMatch(/answer or cancel/i);
		expect(m.prompt.reason).toMatch(/JSONL/i);
	});
});

describe("the conservative rows", () => {
	test("blocked (no JSONL questionnaire) and unknown refuse every input control, keep lifecycle", () => {
		for (const status of ["blocked", "unknown"]) {
			const m = allowedControls({ status: status as never, pending: false });
			for (const c of ["prompt", "steer", "answer", "cancel", "abort", "model", "thinking"] as const) {
				expect(m[c].allowed).toBe(false);
			}
			expect(m.stop.allowed).toBe(true);
			expect(m.forceClose.allowed).toBe(true);
		}
	});
});

describe("the reason contract (every decision is explainable)", () => {
	test("every cell carries a non-empty reason (a 409 must always say why)", () => {
		for (const row of TABLE) {
			const m = allowedControls({ status: row.status as never, pending: row.pending });
			for (const c of ALL_CONTROLS) {
				expect(m[c].reason.length).toBeGreaterThan(0);
			}
		}
	});

	test("the matrix is exactly the ten declared controls, no more, no less", () => {
		const m = allowedControls({ status: "idle", pending: false });
		expect(Object.keys(m).sort()).toEqual([...ALL_CONTROLS].sort());
	});

	test("stop is legal in every cell (a pending session must be stoppable)", () => {
		for (const row of TABLE) {
			expect(allowedControls({ status: row.status as never, pending: row.pending }).stop.allowed).toBe(true);
		}
	});

	test("forceClose is legal in every cell, confirm-gated, never auto-fires", () => {
		for (const row of TABLE) {
			const fc = allowedControls({ status: row.status as never, pending: row.pending }).forceClose;
			expect(fc.allowed).toBe(true);
			expect(fc.reason).toMatch(/confirm/i);
		}
	});
});

describe("determinism (pure table)", () => {
	test("same input → identical table (no clock, no fs, no herdr)", () => {
		const a = allowedControls({ status: "working", pending: true });
		const b = allowedControls({ status: "working", pending: true });
		expect(a).toEqual(b);
	});
});