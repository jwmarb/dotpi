/**
 * The three wait rules `on_halt` and `sleep` share.
 *
 * The messages are asserted word for word, not as a bare `.toThrow()`: no test
 * in this repo ever pinned them (every assertion in the two suites these cases
 * moved out of was bare), and they are what a model reads when it passes a bad
 * timeout. Byte-identical wording is the design policy this suite exists to
 * hold — a green `.toThrow()` would not notice a rewrite.
 *
 * The limit is a parameter here, which is the point: `MAX_TIMEOUT_SECONDS` was
 * one exported name meaning two numbers (86 400 in `on-halt.ts`, 3600 in
 * `sleep.ts`). The two ceiling messages below are that fact asserted.
 *
 * Run: `bun test agent/extensions/lib/wait-budget.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { elapsedSeconds, formatElapsed, validateTimeout } from "./wait-budget.js";

const HALT_LIMIT = 86_400;
const SLEEP_LIMIT = 3600;

describe("validateTimeout", () => {
	test("returns ordinary and fractional seconds unchanged", () => {
		expect(validateTimeout(300, HALT_LIMIT)).toBe(300);
		expect(validateTimeout(0.5, HALT_LIMIT)).toBe(0.5);
		expect(validateTimeout(30, SLEEP_LIMIT)).toBe(30);
	});

	test("accepts each caller's own limit — the ceiling is inclusive", () => {
		expect(validateTimeout(HALT_LIMIT, HALT_LIMIT)).toBe(HALT_LIMIT);
		expect(validateTimeout(SLEEP_LIMIT, SLEEP_LIMIT)).toBe(SLEEP_LIMIT);
	});

	test("rejects a non-number, with what it got in the message", () => {
		expect(() => validateTimeout("300", HALT_LIMIT)).toThrow("timeout must be a finite number of seconds, got 300");
		expect(() => validateTimeout(null, HALT_LIMIT)).toThrow("timeout must be a finite number of seconds, got null");
		expect(() => validateTimeout(undefined, HALT_LIMIT)).toThrow("timeout must be a finite number of seconds, got undefined");
		expect(() => validateTimeout(Number.NaN, HALT_LIMIT)).toThrow("timeout must be a finite number of seconds, got NaN");
	});

	test("rejects an infinite value as not finite", () => {
		expect(() => validateTimeout(Number.POSITIVE_INFINITY, HALT_LIMIT)).toThrow("timeout must be a finite number of seconds, got Infinity");
		expect(() => validateTimeout(Number.NEGATIVE_INFINITY, HALT_LIMIT)).toThrow("timeout must be a finite number of seconds, got -Infinity");
	});

	test("rejects zero and negatives as not greater than 0", () => {
		expect(() => validateTimeout(0, HALT_LIMIT)).toThrow("timeout must be greater than 0 seconds, got 0");
		expect(() => validateTimeout(-1, HALT_LIMIT)).toThrow("timeout must be greater than 0 seconds, got -1");
	});

	test("names the caller's own limit in the ceiling message", () => {
		expect(() => validateTimeout(HALT_LIMIT + 1, HALT_LIMIT)).toThrow("timeout must be at most 86400 seconds, got 86401");
		expect(() => validateTimeout(SLEEP_LIMIT + 1, SLEEP_LIMIT)).toThrow("timeout must be at most 3600 seconds, got 3601");
		expect(() => validateTimeout(HALT_LIMIT + 0.001, HALT_LIMIT)).toThrow("timeout must be at most 86400 seconds, got 86400.001");
	});
	test("refuses a caller's own bad limit instead of accepting every timeout", () => {
		// The limit is a parameter, so a bad one is a caller error the validator
		// has to catch itself: `timeout > NaN` is `false`, which would leave the
		// ceiling arm a no-op and admit every finite positive timeout. Both live
		// callers pass a literal const today — this is the widened interface being
		// made honest, not a bug anyone hit.
		expect(() => validateTimeout(300, Number.NaN)).toThrow("timeout limit must be a finite number of seconds, got NaN");
		expect(() => validateTimeout(300, Number.POSITIVE_INFINITY)).toThrow(
			"timeout limit must be a finite number of seconds, got Infinity",
		);
		expect(() => validateTimeout(300, undefined as unknown as number)).toThrow(
			"timeout limit must be a finite number of seconds, got undefined",
		);
	});

});

describe("elapsedSeconds", () => {
	test("reports milliseconds at 0.1 s resolution", () => {
		expect(elapsedSeconds(350)).toBe(0.4);
		expect(elapsedSeconds(42_000)).toBe(42);
		expect(elapsedSeconds(300)).toBe(0.3);
		expect(elapsedSeconds(0)).toBe(0);
	});
});

describe("formatElapsed", () => {
	test("renders the same numbers the wake message prints", () => {
		expect(formatElapsed(350)).toBe("0.4s");
		expect(formatElapsed(42_000)).toBe("42s");
		expect(formatElapsed(300)).toBe("0.3s");
	});
});