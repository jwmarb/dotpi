import { describe, expect, test } from "bun:test";
import {
	MAX_OUTPUT_CHARS,
	MAX_TIMEOUT_SECONDS,
	KILL_GRACE_MS,
	WAKE_MARKER,
	classifyExit,
	validateTimeout,
	watchIdFor,
	createOutputAccumulator,
	truncateOutput,
	formatWakeMessage,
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
describe("createOutputAccumulator", () => {
	test("keeps everything under the limit and reports no drops", () => {
		const acc = createOutputAccumulator(20);
		acc.append("hello "); acc.append("world");
		expect(acc.snapshot()).toEqual({ text: "hello world", totalChars: 11, droppedChars: 0 });
	});
	test("keeps head and tail, drops the middle, counts every dropped char", () => {
		const acc = createOutputAccumulator(20);
		for (let i = 0; i < 10; i++) acc.append("0123456789");        // 100 chars
		const s = acc.snapshot();
		expect(s.text.startsWith("0123456789")).toBe(true);
		expect(s.text.endsWith("0123456789")).toBe(true);
		expect(s.totalChars).toBe(100);
		expect(s.droppedChars).toBe(100 - s.text.length);
		expect(s.text.length).toBeLessThanOrEqual(20);
	});
	test("stdout and stderr interleaved into one stream keep arrival order", () => {
		const acc = createOutputAccumulator(100);
		acc.append("a"); acc.append("B"); acc.append("c");
		expect(acc.snapshot().text).toBe("aBc");
	});
});

describe("truncateOutput", () => {
	test("short text passes through untouched", () => expect(truncateOutput("abc")).toBe("abc"));
	test("a text exactly at the cap passes through untouched", () => {
		const text = "x".repeat(MAX_OUTPUT_CHARS);
		expect(truncateOutput(text)).toBe(text);
	});
	test("head + marker + tail, with the dropped count in the marker", () => {
		const text = "H".repeat(10) + "M".repeat(10) + "T".repeat(10);
		const out = truncateOutput(text, 20);
		expect(out.startsWith("H".repeat(10))).toBe(true);
		expect(out.endsWith("T".repeat(10))).toBe(true);
		expect(out).toContain("[…truncated 10 chars…]");
	});
	test("the marker reports the char count, not the rendered length", () => {
		const out = truncateOutput("z".repeat(MAX_OUTPUT_CHARS + 1), MAX_OUTPUT_CHARS);
		expect(out).toContain("[…truncated 1 chars…]");
	});
});

const base = { id: "halt-7", command: "python3 ./long.py", cwd: "/work", elapsedMs: 42_000, output: "done\n" };

test("success: marker line first, then id, command, outcome, exit code, output", () => {
	const msg = formatWakeMessage({ ...base, outcome: "success", exitCode: 0, signal: null, killPhase: null });
	expect(msg.startsWith("[on_halt] watch halt-7 — success\n")).toBe(true);
	expect(msg).toContain("command: python3 ./long.py");
	expect(msg).toContain("cwd: /work");
	expect(msg).toContain("exit code: 0");
	expect(msg).toContain("elapsed: 42s");
	expect(msg).toContain("done\n");
	expect(msg).toContain("End of [on_halt] watch halt-7.");
});

test("error: names the exit code and no signal line", () => {
	const msg = formatWakeMessage({ ...base, outcome: "error", exitCode: 3, signal: null, killPhase: null });
	expect(msg).toContain("[on_halt] watch halt-7 — error");
	expect(msg).toContain("exit code: 3");
	expect(msg).not.toContain("signal:");
});

test("signal death: names the signal and no exit code", () => {
	const msg = formatWakeMessage({ ...base, outcome: "error", exitCode: null, signal: "SIGSEGV", killPhase: null });
	expect(msg).toContain("signal: SIGSEGV");
	expect(msg).not.toContain("exit code:");
});

test("timeout: says timed out, the timeout, and which signals were used", () => {
	const msg = formatWakeMessage({ ...base, outcome: "timeout", exitCode: null, signal: "SIGKILL", killPhase: "SIGTERM+SIGKILL", timeoutMs: 300_000 });
	expect(msg).toContain("timed out after 300s");
	expect(msg).toContain("SIGTERM+SIGKILL");
});

test("a big output is truncated and the marker appears in the message", () => {
	const msg = formatWakeMessage({ ...base, outcome: "success", exitCode: 0, signal: null, killPhase: null, output: "q".repeat(20_000) });
	expect(msg).toContain("[…truncated 4000 chars…]");
	expect(msg.length).toBeLessThan(20_000);
});

test("no output says so rather than printing an empty fence", () => {
	const msg = formatWakeMessage({ ...base, output: "", outcome: "success", exitCode: 0, signal: null, killPhase: null });
	expect(msg).toContain("(no output)");
});
