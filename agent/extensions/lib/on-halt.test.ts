import { describe, expect, test } from "bun:test";
import {
	MAX_OUTPUT_CHARS,
	MAX_TIMEOUT_SECONDS,
	KILL_GRACE_MS,
	WAKE_MARKER,
	classifyExit,
	validateTimeout,
	watchIdFor,
} from "../on-halt.js";

test("caps and constants match the spec", () => {
	expect(MAX_OUTPUT_CHARS).toBe(16_000);
	expect(KILL_GRACE_MS).toBe(5_000);
	expect(WAKE_MARKER).toBe("[on_halt]");
});

describe("classifyExit", () => {
	test("exit 0 is success", () => expect(classifyExit({ exitCode: 0, signal: null, timedOut: false })).toBe("success"));
	test("non-zero exit is error", () => expect(classifyExit({ exitCode: 3, signal: null, timedOut: false })).toBe("error"));
	test("killed by signal is error", () => expect(classifyExit({ exitCode: null, signal: "SIGSEGV", timedOut: false })).toBe("error"));
	test("timeout outranks the exit status it caused", () => {
		expect(classifyExit({ exitCode: null, signal: "SIGTERM", timedOut: true })).toBe("timeout");
		expect(classifyExit({ exitCode: 0, signal: null, timedOut: true })).toBe("timeout");
	});
});

describe("validateTimeout", () => {
	test("accepts the range, rejects 0, negatives, NaN, infinity, and the ceiling+ε", () => {
		expect(validateTimeout(300)).toBe(300);
		expect(validateTimeout(0.5)).toBe(0.5);
		expect(validateTimeout(MAX_TIMEOUT_SECONDS)).toBe(MAX_TIMEOUT_SECONDS);
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "300", null, undefined, MAX_TIMEOUT_SECONDS + 0.001])
			expect(() => validateTimeout(bad)).toThrow();
	});
});

test("watchIdFor is the id grammar the wake message names", () => {
	expect(watchIdFor(1)).toBe("halt-1");
	expect(watchIdFor(42)).toBe("halt-42");
});