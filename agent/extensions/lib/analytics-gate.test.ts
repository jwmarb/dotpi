/**
 * Tests for the two-split acceptance gate (lib/analytics-gate.ts): the
 * Tests for the two-split acceptance gate (lib/analytics-gate.ts): the
 * improvement loop's acceptance mechanism — a candidate config is accepted
 * only when the held-in fixtures resolve (every held-in fixture's candidate
 * metric matches its recorded baseline) AND the held-out fixtures show
 * no regression (no held-out fixture gets worse); a rejected candidate is
 * logged, the baseline is never touched, and every resolution is a provenance
 * record (stable id, trigger, measured effect, rollback). An unrecognized
 * split throws — the gate fails closed.
 *
 * The fixtures here are inline; the shared suite (`analytics-fixtures.ts`) is
 * the improvement loop's acceptance input. The gate is a pure function of its
 * inputs, so this suite covers only the verdict rule.
 *
 * Run from the repo root: `bun test agent/extensions/lib/analytics-gate.test.ts`
 */
import { describe, expect, test } from "bun:test";

import type { Fixture, Split } from "./analytics-gate.js";
import { gate } from "./analytics-gate.js";

/** A fixture with the suite's defaults; each test overrides what it needs. */
const fixture = (over: Partial<Fixture> = {}): Fixture => ({
	split: "held-in",
	id: "h1",
	trigger: "high-gap-share fired on the sample",
	baseline: { metric: 10, resolvedIds: ["o1"] },
	evaluate: () => ({ metric: 10, resolvedIds: [] }),
	...over,
});

describe("gate", () => {
	test("a candidate that resolves held-in but regresses held-out is rejected", () => {
		const fixtures: Fixture[] = [
			fixture({ id: "h1", evaluate: () => ({ metric: 10, resolvedIds: ["o1"] }) }),
			fixture({ split: "held-out", id: "h2", baseline: { metric: 5, resolvedIds: [] }, evaluate: () => ({ metric: 6, resolvedIds: [] }) }),
		];
		const result = gate(fixtures, {});
		expect(result.accepted).toBe(false);
		expect(result.heldInResolved).toBe(true);
		expect(result.heldOutRegressed).toBe(true);
	});

	test("a candidate that resolves held-in with no regression is accepted, with provenance", () => {
		const fixtures: Fixture[] = [
			fixture({ id: "h1", trigger: "high-gap-share fired on the sample", evaluate: () => ({ metric: 10, resolvedIds: ["o1"] }) }),
			fixture({ split: "held-out", id: "h2", baseline: { metric: 5, resolvedIds: [] }, evaluate: () => ({ metric: 5, resolvedIds: [] }) }),
		];
		const result = gate(fixtures, {});
		expect(result.accepted).toBe(true);
		expect(result.heldInResolved).toBe(true);
		expect(result.heldOutRegressed).toBe(false);
		expect(result.provenance).toEqual([
			{ id: "o1", trigger: "high-gap-share fired on the sample", effect: "baseline 10 → candidate 10", rollback: "restore baseline 10 (h1)" },
		]);
	});

	test("an unresolved held-in fixture rejects the candidate", () => {
		const fixtures: Fixture[] = [fixture({ evaluate: () => ({ metric: 11, resolvedIds: [] }) })];
		const result = gate(fixtures, {});
		expect(result.accepted).toBe(false);
		expect(result.heldInResolved).toBe(false);
		expect(result.heldOutRegressed).toBe(false);
		expect(result.provenance).toEqual([]);
	});

	test("a non-finite held-in metric leaves the candidate unresolved", () => {
		const fixtures: Fixture[] = [
			fixture({ id: "h1", evaluate: () => ({ metric: Number.NaN, resolvedIds: ["o1"] }) }),
			fixture({ split: "held-out", id: "h2", baseline: { metric: 5, resolvedIds: [] }, evaluate: () => ({ metric: 5, resolvedIds: [] }) }),
		];
		const result = gate(fixtures, {});
		expect(result.heldInResolved).toBe(false);
		expect(result.heldOutRegressed).toBe(false);
		expect(result.accepted).toBe(false);
		expect(result.provenance).toEqual([]);
	});

	test("a non-finite held-out metric counts as a regression — the guard fails closed", () => {
		const fixtures: Fixture[] = [
			fixture({ id: "h1", evaluate: () => ({ metric: 10, resolvedIds: ["o1"] }) }),
			fixture({ split: "held-out", id: "h2", baseline: { metric: 5, resolvedIds: [] }, evaluate: () => ({ metric: Number.NaN, resolvedIds: [] }) }),
		];
		const result = gate(fixtures, {});
		expect(result.heldInResolved).toBe(true);
		expect(result.heldOutRegressed).toBe(true);
		expect(result.accepted).toBe(false);
	});

	test("a rejected candidate is logged; an accepted one is not", () => {
		const lines: string[] = [];
		const log = (line: string): void => lines.push(line);
		gate([fixture({ evaluate: () => ({ metric: 11, resolvedIds: [] }) })], {}, log);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("rejected");
		gate([fixture({ evaluate: () => ({ metric: 10, resolvedIds: ["o1"] }) })], {}, log);
		expect(lines).toHaveLength(1);
	});

	test("an empty suite accepts vacuously — no crash, no provenance", () => {
		expect(gate([], {})).toEqual({ accepted: true, heldInResolved: true, heldOutRegressed: false, provenance: [] });
	});

	test("the gate is pure: one evaluate call per fixture, the baseline untouched", () => {
		let calls = 0;
		const count = (): void => { calls++; };
		const heldIn = fixture({ evaluate: () => { count(); return { metric: 8, resolvedIds: ["o1"] }; } });
		const heldOut = fixture({
			split: "held-out",
			id: "h2",
			baseline: { metric: 5, resolvedIds: [] },
			evaluate: () => { count(); return { metric: 5, resolvedIds: [] }; },
		});
		const baselines = [heldIn.baseline, heldOut.baseline].map((baseline) => ({ ...baseline }));
		gate([heldIn, heldOut], {});
		expect(calls).toBe(2);
		expect([heldIn.baseline, heldOut.baseline]).toEqual(baselines);
	});
	test("an unrecognized split throws — the gate fails closed", () => {
		const bogus: Fixture = { ...fixture(), split: "both" as unknown as Split };
		expect(() => gate([bogus], {})).toThrow(/unrecognized split/);
	});

});