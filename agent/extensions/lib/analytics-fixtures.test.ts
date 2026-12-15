/**
 * Tests for the fixture suite (lib/analytics-fixtures.ts): the improvement
 * loop's acceptance inputs — `gate(FIXTURES, BASELINE)` accepts (the baseline
 * config reproduces the recorded expectations: the held-in weakness resolves,
 * the held-out guards do not regress), a candidate that breaks the wake
 * grammar fails held-in (the known failure — an injected wake miscounted as a
 * task start — is not resolved), and a candidate that swallows every message
 * task start — is not resolved), and a candidate that swallows every message
 * fails both splits (overcount: held-in unresolved, the guards regress — the
 * overcount direction the raw-count metric never fired in: the distance
 * encoding makes "worse = larger" bidirectional).
 *
 * Run from the repo root: `bun test agent/extensions/lib/analytics-fixtures.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { BASELINE, FIXTURES } from "./analytics-fixtures.js";
import { gate } from "./analytics-gate.js";

describe("the fixture suite", () => {
	test("gate(FIXTURES, BASELINE) accepts — the baseline matches expectations", () => {
		const result = gate(FIXTURES, BASELINE);
		expect(result.accepted).toBe(true);
		expect(result.heldInResolved).toBe(true);
		expect(result.heldOutRegressed).toBe(false);
		// The held-in fixture resolves without reporting ids: its own id keys
		// the provenance record.
		const heldIn = FIXTURES.find((fixture) => fixture.split === "held-in")!;
		expect(result.provenance).toHaveLength(1);
		expect(result.provenance[0]!.id).toBe(heldIn.id);
		expect(result.provenance[0]!.trigger).toBe(heldIn.trigger);
	});

	test("a candidate that breaks the wake grammar fails held-in", () => {
		const result = gate(FIXTURES, { wakePrefixes: [] });
		expect(result.accepted).toBe(false);
		expect(result.heldInResolved).toBe(false);
	});

	test("a candidate that swallows every message is rejected — the guards fire on overcount", () => {
		// `text.startsWith("")` is true for every message: the swallow candidate
		// overcounts every spec — held-in unresolved (distance 1 against the
		// recorded baseline's 0) AND the guards regress (distance > 0) — the
		// overcount direction the raw-count metric never fired in.
		const result = gate(FIXTURES, { wakePrefixes: [""] });
		expect(result.accepted).toBe(false);
		expect(result.heldInResolved).toBe(false);
		expect(result.heldOutRegressed).toBe(true);
	});
});