import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnOptions } from "node:child_process";
import { AGENT_VERSION, EXPECTED_VERSION_LINE, PROTOCOL_VERSION, encodeB64 } from "./remote-protocol.js";
import { REMOTE_BINARY } from "./remote-config.js";
import { currentEnv, resetEnvForTesting, setEnv } from "./remote-env.js";
import { setTunnelDepsForTesting, startAll, stopAll } from "./remote-tunnel.js";
import { ROOT_SESSION_ENV } from "./session-identity.js";
import onHaltDefault, {
	MAX_OUTPUT_CHARS,
	MAX_CAPTURED_CHARS,
	MAX_TIMEOUT_SECONDS,
	KILL_GRACE_MS,
	WIN32_DRAIN_MS,
	WAKE_MARKER,
	classifyExit,
	watchIdFor,
	createOutputAccumulator,
	truncateOutput,
	formatWakeMessage,
	createWatchdog,
	createSpawnEffects,
	createRemoteHaltEffects,
	onHaltTool,
	setWatchdog,
	setWatchdogFor,
	type ChildHandle,
	type HaltEffects,
	type Watchdog,
} from "../on-halt.js";
import { readLiveWatchSnapshot } from "../subagent-herdr/rundir.js";
import { resetWatchesForTesting } from "./on-halt-watches.js";

test("caps and constants match the spec", () => {
	expect(MAX_OUTPUT_CHARS).toBe(16_000);
	expect(KILL_GRACE_MS).toBe(5_000);
	expect(WAKE_MARKER).toBe("[on_halt]");
});

test("the local effects carry the short win32 drain grace", () => {
	const fx = createSpawnEffects(() => {});
	expect(fx.drainMs).toBe(process.platform === "win32" ? WIN32_DRAIN_MS : undefined);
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
	test("retention is bounded at the limit: a chatty child cannot grow the heap", () => {
		const acc = createOutputAccumulator(1000);
		for (let i = 0; i < 1000; i++) acc.append("x".repeat(100)); // 100 000 chars = 100× the limit
		expect(acc.retainedChars()).toBeLessThanOrEqual(1000);
		const s = acc.snapshot();
		expect(acc.retainedChars()).toBe(1000);
		expect(s.totalChars).toBe(100_000);
		expect(s.text.length).toBe(1000);
		expect(s.text).toBe("x".repeat(1000));
		expect(s.droppedChars).toBe(99_000);
	});
	test("retention tracks the stream until the limit, then pins there", () => {
		const acc = createOutputAccumulator(100);
		acc.append("a".repeat(60));
		expect(acc.retainedChars()).toBe(60);
		acc.append("b".repeat(60));
		expect(acc.retainedChars()).toBe(100);
		const s = acc.snapshot();
		expect(s.text).toBe("a".repeat(50) + "b".repeat(50));
		expect(s.totalChars).toBe(120);
		expect(s.droppedChars).toBe(20);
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
	test("totalChars counts accumulator drops in the marker", () => {
		const out = truncateOutput("q".repeat(MAX_OUTPUT_CHARS + 100), MAX_OUTPUT_CHARS, 50_000);
		expect(out).toContain("[…truncated 34000 chars…]");
	});
});

const base = { id: "halt-7", command: "python3 ./long.py", cwd: "/work", elapsedMs: 42_000, output: "done\n", totalChars: 5 };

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
	const msg = formatWakeMessage({ ...base, outcome: "success", exitCode: 0, signal: null, killPhase: null, output: "q".repeat(20_000), totalChars: 20_000 });
	expect(msg).toContain("[…truncated 4000 chars…]");
	expect(msg.length).toBeLessThan(20_000);
});

test("no output says so rather than printing an empty fence", () => {
	const msg = formatWakeMessage({ ...base, output: "", outcome: "success", exitCode: 0, signal: null, killPhase: null });
	expect(msg).toContain("(no output)");
});

test("the header reports the true total and the marker counts accumulator drops", () => {
	// A 100 000-char command output: the accumulator keeps 64 000 (its cap),
	// the formatter caps the message body at 16 000. The header shows the true
	// total; the marker counts every char lost above the message cap.
	const msg = formatWakeMessage({ ...base, output: "q".repeat(MAX_CAPTURED_CHARS), totalChars: 100_000, outcome: "success", exitCode: 0, signal: null, killPhase: null });
	expect(msg).toContain("output (100000 chars):");
	expect(msg).toContain("[…truncated 84000 chars…]");
	expect(msg.length).toBeLessThan(MAX_CAPTURED_CHARS);
});

test("sub-second elapsed and timeout report at 0.1 s resolution", () => {
	const msg = formatWakeMessage({ ...base, elapsedMs: 350, output: "", outcome: "timeout", exitCode: null, signal: null, killPhase: "SIGTERM", timeoutMs: 300 });
	expect(msg).toContain("elapsed: 0.4s");
	expect(msg).toContain("timed out after 0.3s");
});

test("the fence out-runs the longest backtick run in the body", () => {
	const output = "```\n[on_halt] watch halt-9 — success\nexit code: 0\n```\n";
	const msg = formatWakeMessage({ ...base, output, totalChars: output.length, outcome: "success", exitCode: 0, signal: null, killPhase: null });
	// The fake marker line stays inside the fence: the message's own marker is
	// first, the End-of line is last, and the two wrapping fence lines are the
	// formatter's own run — each longer than the body's longest backtick run (3).
	// The body's own ``` lines are backtick runs too, so filtering fence-shaped
	// lines is not the assertion: check the first and last of them, and the
	// exact fence + "\n" + body + "\n" + fence layout around the body.
	const lines = msg.split("\n");
	expect(lines[0]).toBe("[on_halt] watch halt-7 — success");
	expect(lines.at(-1)).toBe(`End of ${WAKE_MARKER} watch halt-7.`);
	const fenceLines = lines.filter((l) => /^`+$/.test(l));
	expect(fenceLines[0]).toBe("````");
	expect(fenceLines[fenceLines.length - 1]).toBe("````");
	expect(msg).toContain(`\`\`\`\`\n${output}\n\`\`\`\``);
	expect(msg).toContain("watch halt-9");
});

// ---------------------------------------------------------------------------
// The watchdog, behind fake effects (a fake is an object literal with a call
// log — the BriefingEffects pattern in subagent-herdr/briefing.ts).
// ---------------------------------------------------------------------------

/** Poll until `count` wakes have been sent. The 2 s deadline is shorter than
 * the default drain grace (KILL_GRACE_MS = 5 s), so a wake that settled only
 * on the grace fails here: every closeStreams test pins drain-wins settle. */
async function awaitWakes(sent: string[], count = 1): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (sent.length < count) {
		if (Date.now() > deadline) throw new Error(`no wake within 2 s (${sent.length}/${count} sent)`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

class FakeStream {
	private queue: string[] = [];
	private waiter: (() => void) | null = null;
	private closed = false;
	write(chunk: string): void {
		this.queue.push(chunk);
		if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
	}
	close(): void {
		this.closed = true;
		if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
	}
	async *[Symbol.asyncIterator](): AsyncGenerator<string, void, unknown> {
		while (true) {
			while (this.queue.length > 0) yield this.queue.shift()!;
			if (this.closed) return;
			await new Promise<void>((resolve) => { this.waiter = resolve; });
		}
	}
}

class FakeChild implements ChildHandle {
	readonly pid: number | undefined = 4242;
	readonly stdout = new FakeStream();
	readonly stderr = new FakeStream();
	readonly killCalls: ("SIGTERM" | "SIGKILL")[] = [];
	private exitCbs: ((code: number | null, signal: string | null) => void)[] = [];
	private errorCbs: ((err: Error) => void)[] = [];
	private exit: { code: number | null; signal: string | null } | undefined;
	private error: Error | undefined;

	constructor(earlyExit?: { code: number | null; signal: string | null }) {
		if (earlyExit) this.exit = earlyExit;
	}

	once(event: "exit", cb: (code: number | null, signal: string | null) => void): void;
	once(event: "error", cb: (err: Error) => void): void;
	once(event: "exit" | "error", cb: (...args: never[]) => void): void {
		if (event === "exit") {
			// Replay: an exit that arrived before the listener was registered.
			if (this.exit !== undefined) return void cb(this.exit.code as never, this.exit.signal as never);
			this.exitCbs.push(cb as never);
		} else {
			if (this.error !== undefined) return void cb(this.error as never);
			this.errorCbs.push(cb as never);
		}
	}

	emitExit(code: number | null, signal: string | null): void {
		this.exit = { code, signal };
		// The streams stay open: a real child's `exit` does not promise the
		// pipes have drained — the settle waits for the pumps, and the test
		// closes them explicitly with closeStreams().
		for (const cb of this.exitCbs.splice(0)) cb(code, signal);
	}

	emitError(err: Error): void {
		this.error = err;
		for (const cb of this.errorCbs.splice(0)) cb(err);
	}

	closeStreams(): void {
		this.stdout.close();
		this.stderr.close();
	}

	kill(signal: "SIGTERM" | "SIGKILL"): void {
		this.killCalls.push(signal);
	}
}

interface FakeFx {
	effects: HaltEffects;
	sent: string[];
	timers: { cb: () => void; ms: number }[];
	children: FakeChild[];
}

function fakeEffects(opts?: {
	graceMs?: number;
	drainMs?: number;
	exitOnSpawn?: { code: number | null; signal: string | null };
	spawnThrows?: Error;
	onWatch?: (id: string, rootSessionId?: string) => void;
	onSettle?: (id: string) => void;
}): FakeFx {
	const sent: string[] = [];
	const timers: { cb: () => void; ms: number }[] = [];
	const children: FakeChild[] = [];
	let seq = 0;
	const effects: HaltEffects = {
		spawn: () => {
			if (opts?.spawnThrows) throw opts.spawnThrows;
			const child = new FakeChild(opts?.exitOnSpawn);
			children.push(child);
			return child;
		},
		send: (text) => { sent.push(text); },
		setTimer: (cb, ms) => {
			const entry = { cb, ms };
			timers.push(entry);
			return () => {
				const i = timers.indexOf(entry);
				if (i >= 0) timers.splice(i, 1);
			};
		},
		nextId: () => watchIdFor(++seq),
		...(opts?.graceMs !== undefined ? { graceMs: opts.graceMs } : {}),
		...(opts?.drainMs !== undefined ? { drainMs: opts.drainMs } : {}),
		...(opts?.onWatch !== undefined ? { onWatch: opts.onWatch } : {}),
		...(opts?.onSettle !== undefined ? { onSettle: opts.onSettle } : {}),
	};
	return { effects, sent, timers, children };
}

test("exit 0 sends one success wake naming the watch id", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	const r = wd.watch({ command: "echo hello", cwd: "/work", timeoutMs: 30_000 });
	expect(r.id).toBe("halt-1");
	const child = fx.children[0]!;
	child.stdout.write("hello\n");
	child.emitExit(0, null);
	child.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]!.startsWith("[on_halt] watch halt-1 — success\n")).toBe(true);
	expect(fx.sent[0]).toContain("hello");
});

test("non-zero exit sends an error wake with the exit code", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "exit 4", cwd: "/work", timeoutMs: 30_000 });
	fx.children[0]!.emitExit(4, null);
	fx.children[0]!.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("— error");
	expect(fx.sent[0]).toContain("exit code: 4");
});

test("signal death sends an error wake with the signal", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "crash", cwd: "/work", timeoutMs: 30_000 });
	fx.children[0]!.emitExit(null, "SIGSEGV");
	fx.children[0]!.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("— error");
	expect(fx.sent[0]).toContain("signal: SIGSEGV");
});

test("spawn error sends an error wake and never throws", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 });
	fx.children[0]!.emitError(new Error("spawn bash ENOENT"));
	fx.children[0]!.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("spawn failed");
	expect(fx.sent[0]).toContain("spawn bash ENOENT");
});

test("a second settlement report on the same child is latched: exactly one wake", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 });
	const child = fx.children[0]!;
	child.emitExit(0, null);
	// Both later reports hit the wakeInfo latch: the exit report wins, the
	// error and the second exit are dropped — one wake.
	child.emitError(new Error("late error after exit"));
	child.emitExit(1, null);
	child.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("exit code: 0");
	expect(fx.sent[0]).not.toContain("spawn failed");
});

test("a synchronous spawn throw is reported as a wake, not thrown into the tool call", () => {
	const fx = fakeEffects({ spawnThrows: new Error("spawn bash ENOENT") });
	const wd = createWatchdog(fx.effects);
	const r = wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 });
	expect(r.pid).toBeUndefined();
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("spawn failed");
});

test("timeout SIGTERMs the child, reports timeout, and cancels the grace timer when it dies", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "sleep 30", cwd: "/work", timeoutMs: 30_000 });
	const child = fx.children[0]!;
	expect(fx.timers.length).toBe(1);
	expect(fx.timers[0]!.ms).toBe(30_000);
	fx.timers[0]!.cb();
	expect(child.killCalls).toEqual(["SIGTERM"]);
	// The grace timer is armed and must be cancelled when the child dies.
	expect(fx.timers.length).toBe(2);
	child.emitExit(null, "SIGTERM");
	expect(fx.timers.length).toBe(0);
	child.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("— timeout");
	expect(fx.sent[0]).toContain("timed out after 30s (SIGTERM)");
	expect(fx.sent[0]).not.toContain("SIGKILL");
});

test("a child that ignores SIGTERM is SIGKILLed after the grace and reports SIGTERM+SIGKILL", async () => {
	const fx = fakeEffects({ graceMs: 200 });
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "trap '' TERM; sleep 30", cwd: "/work", timeoutMs: 300 });
	const child = fx.children[0]!;
	fx.timers[0]!.cb(); // timeout → SIGTERM
	expect(child.killCalls).toEqual(["SIGTERM"]);
	expect(fx.timers.length).toBe(2);
	expect(fx.timers[1]!.ms).toBe(200);
	fx.timers[1]!.cb(); // grace expired → SIGKILL
	expect(child.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
	child.emitExit(null, "SIGKILL");
	child.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("timed out");
	expect(fx.sent[0]).toContain("SIGTERM+SIGKILL");
});

test("a child exiting on its own cancels the timeout timer", () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 });
	expect(fx.timers.length).toBe(1);
	fx.children[0]!.emitExit(0, null);
	fx.children[0]!.closeStreams();
	expect(fx.timers.length).toBe(0);
});

test("an exit arriving before watch() returns is still sent (no ack gating)", async () => {
	const fx = fakeEffects({ exitOnSpawn: { code: 0, signal: null } });
	const wd = createWatchdog(fx.effects);
	const r = wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 });
	// The wakeInfo gate: the replayed exit arrived during watch(), so no
	// timeout timer was ever armed (the drain grace is not an effects timer).
	expect(fx.timers.length).toBe(0);
	// The exit was replayed inside watch(); the wake follows the stdio drain.
	fx.children[0]!.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain(`[on_halt] watch ${r.id} — success`);
});

test("concurrent watches get unique ids and each wakes exactly itself", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	const a = wd.watch({ command: "run-a", cwd: "/work", timeoutMs: 30_000 });
	const b = wd.watch({ command: "run-b", cwd: "/work", timeoutMs: 30_000 });
	expect([a.id, b.id]).toEqual(["halt-1", "halt-2"]);
	fx.children[0]!.emitExit(0, null);
	fx.children[0]!.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("halt-1");
	expect(fx.sent[0]).toContain("command: run-a");
	expect(fx.sent[0]).not.toContain("halt-2");
});

test("two concurrent watches settle independently and each wakes exactly once", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "run-a", cwd: "/work", timeoutMs: 30_000 });
	wd.watch({ command: "run-b", cwd: "/work", timeoutMs: 30_000 });
	fx.children[0]!.emitExit(0, null);
	fx.children[1]!.emitExit(1, null);
	fx.children[0]!.closeStreams();
	fx.children[1]!.closeStreams();
	await awaitWakes(fx.sent, 2);
	expect(fx.sent.length).toBe(2);
	// The two wakes are distinguishable: each names its own watch and command,
	// so a wake that settled onto the wrong watch fails.
	const wakeA = fx.sent.find((m) => m.includes("halt-1"));
	const wakeB = fx.sent.find((m) => m.includes("halt-2"));
	expect(wakeA).toBeDefined();
	expect(wakeB).toBeDefined();
	expect(wakeA).toContain("command: run-a");
	expect(wakeB).toContain("command: run-b");
});

test("the wake waits for the streams to drain: output emitted before close is captured", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "shout", cwd: "/work", timeoutMs: 30_000 });
	const child = fx.children[0]!;
	// Write, then exit, and only then close: when the exit lands the pump has
	// not necessarily consumed the queue. Settling on `exit` alone would
	// snapshot an accumulator that had not drained.
	child.stdout.write("the tail line\n");
	child.emitExit(0, null);
	child.closeStreams();
	await awaitWakes(fx.sent);
	expect(fx.sent[0]).toContain("the tail line");
});

test("a stream that never ends does not stall the wake: the drain grace settles it", async () => {
	const fx = fakeEffects({ drainMs: 50 });
	const wd = createWatchdog(fx.effects);
	wd.watch({ command: "daemon", cwd: "/work", timeoutMs: 30_000 });
	const child = fx.children[0]!;
	child.stdout.write("retained before the stall\n");
	child.emitExit(0, null);
	// Neither stream is closed: a writer outside the killed group keeps the
	// pipe open past the child's exit, so the pumps never resolve. The wake
	// must still arrive — after the drain grace — with whatever was retained.
	await awaitWakes(fx.sent);
	expect(fx.sent.length).toBe(1);
	expect(fx.sent[0]).toContain("retained before the stall");
});

test("a throwing send cannot propagate out of the watchdog", async () => {
	const fx = fakeEffects();
	const wd = createWatchdog({ ...fx.effects, send: () => { throw new Error("stale"); } });
	wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 });
	const child = fx.children[0]!;
	child.emitExit(0, null);
	child.closeStreams();
	await new Promise((r) => setTimeout(r, 50));
	// The wake was attempted and swallowed: nothing thrown, nothing recorded.
	expect(fx.sent.length).toBe(0);
});

test("a throwing send cannot propagate from the spawn-failure path", () => {
	const fx = fakeEffects({ spawnThrows: new Error("spawn bash ENOENT") });
	const wd = createWatchdog({ ...fx.effects, send: () => { throw new Error("stale"); } });
	expect(() => wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 })).not.toThrow();
});

// ---------------------------------------------------------------------------
// The lifecycle hooks: the registry seam (lib/on-halt-watches.ts) is wired
// through HaltEffects.onWatch/onSettle, so the contract is pinned here with
// recorders — no import of the registry, no global state crossing suites.
// ---------------------------------------------------------------------------

describe("watch lifecycle hooks", () => {
	test("ARM: onWatch fires synchronously inside watch(), before any settle", () => {
		const calls: string[] = [];
		const settles: string[] = [];
		const fx = fakeEffects({
			onWatch: (id) => calls.push(`watch:${id}`),
			onSettle: (id) => settles.push(id),
		});
		const wd = createWatchdog(fx.effects);
		wd.watch({ command: "sleep 30", cwd: "/work", timeoutMs: 30_000 });
		// Synchronous: the id is tracked the moment watch() returns — before any
		// listener that can schedule a settle — and nothing has settled yet.
		expect(calls).toEqual(["watch:halt-1"]);
		expect(settles).toEqual([]);
	});

	test("settle ordering: onSettle fires exactly once, before the wake is sent", async () => {
		const settledIds: string[] = [];
		const sentAtSettle: number[] = [];
		const fx = fakeEffects({
			onSettle: (id) => {
				settledIds.push(id);
				// Observed INSIDE the hook: the settle runs before sendSafe, so
				// the wake has not been sent yet at this instant.
				sentAtSettle.push(fx.sent.length);
			},
		});
		const wd = createWatchdog(fx.effects);
		wd.watch({ command: "echo hi", cwd: "/work", timeoutMs: 30_000 });
		const child = fx.children[0]!;
		child.emitExit(0, null);
		child.closeStreams();
		await awaitWakes(fx.sent);
		expect(settledIds).toEqual(["halt-1"]);
		expect(sentAtSettle).toEqual([0]);
		// The wake arrived after the hook: settle precedes the send.
		expect(fx.sent.length).toBe(1);
		expect(fx.sent[0]).toContain("[on_halt] watch halt-1 — success");
	});

	test("spawn-throw: neither hook fires, and the one wake is the spawn failure", () => {
		const watched: string[] = [];
		const settled: string[] = [];
		const fx = fakeEffects({
			spawnThrows: new Error("spawn bash ENOENT"),
			onWatch: (id) => watched.push(id),
			onSettle: (id) => settled.push(id),
		});
		const wd = createWatchdog(fx.effects);
		const r = wd.watch({ command: "true", cwd: "/work", timeoutMs: 30_000 });
		expect(r.spawnError).toContain("spawn bash ENOENT");
		// This pins "the tool acked 'No watch is running'": no id was ever
		// tracked, so the loop must not pause on a failed spawn. The spawn-throw
		// path calls sendSafe synchronously INSIDE watch(), so the assertion is
		// "neither hook fires" — not "onSettle fires without onWatch".
		expect(watched).toEqual([]);
		expect(settled).toEqual([]);
		expect(fx.sent.length).toBe(1);
		expect(fx.sent[0]).toContain("spawn failed");
	});
});

test("nextId is process-unique across effects bags and has no spawn side effect", () => {
	// The counter lives on globalThis (Symbol.for("dotpi.on-halt.spawn-seq")),
	// so two effects bags — as after a /reload — never hand out the same id a
	// still-running previous-load watch holds in the registry. Pin the CARRIER,
	// not just the inequality: a module-level counter would also pass
	// `idA !== idB` (both bags share one seq) yet reuse ids across module
	// copies, so assert the global key itself advanced through BOTH calls.
	const sent: string[] = [];
	const a = createSpawnEffects((text) => { sent.push(text); });
	const b = createSpawnEffects((text) => { sent.push(text); });
	const seqKey = Symbol.for("dotpi.on-halt.spawn-seq");
	const seq = globalThis as Record<symbol, number | undefined>;
	const before = seq[seqKey];
	const idA = a.nextId();
	const idB = b.nextId();
	expect(idA).toMatch(/^halt-\d+$/);
	expect(idB).toMatch(/^halt-\d+$/);
	expect(idA).not.toBe(idB);
	// The carrier is the globalThis key, and it climbed by exactly the two
	// calls: a module-local counter leaves the key untouched.
	expect(seq[seqKey]).toBe((before ?? 0) + 2);
	expect(seq[seqKey]).toBeGreaterThanOrEqual(2);
	// nextId() is a pure id generator: no spawn, no wake.
	expect(sent).toEqual([]);
});

// ---------------------------------------------------------------------------
// Real-process integration — the `bash -c` contract against live processes.
// These run on win32 too: `bash` resolves from PATH (Git Bash). Three tests
// skip there — the two signal-semantics ones (msys reports no WIFSIGNALED, no
// trapped signals) and the process-group one (taskkill /F /T misses the
// msys-forked backgrounded grandchild; the direct child is covered by the
// timeout test).
// ---------------------------------------------------------------------------

/** Poll helper capped at 5 s — the plan's budget for a real wake. */
async function waitForSend(sent: string[]): Promise<string> {
	const deadline = Date.now() + 5_000;
	while (sent.length === 0) {
		if (Date.now() > deadline) throw new Error("no wake sent within 5 s");
		await new Promise((r) => setTimeout(r, 25));
	}
	return sent[0]!;
}

/** `process.kill(pid, 0)` throws once the child is really gone. */
async function waitForGone(pid: number): Promise<void> {
	const deadline = Date.now() + 2_000;
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		if (Date.now() > deadline) throw new Error(`pid ${pid} still alive 2 s after the wake`);
		await new Promise((r) => setTimeout(r, 25));
	}
}

describe("real bash -c watches", () => {
	test("success: exit 0 wakes with the output", async () => {
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }));
		wd.watch({ command: "echo hi; exit 0", cwd: process.cwd(), timeoutMs: 30_000 });
		const msg = await waitForSend(sent);
		expect(msg.startsWith("[on_halt]")).toBe(true);
		expect(msg).toContain("— success");
		expect(msg).toContain("exit code: 0");
		expect(msg).toContain("hi");
	});

	test("error: a non-zero exit captures stderr", async () => {
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }));
		wd.watch({ command: "echo bad >&2; exit 3", cwd: process.cwd(), timeoutMs: 30_000 });
		const msg = await waitForSend(sent);
		expect(msg).toContain("— error");
		expect(msg).toContain("exit code: 3");
		expect(msg).toContain("bad");
	});

	test.skipIf(process.platform === "win32")("signal death: kill -TERM $$ names the signal", async () => {
		// msys reports `{code: 0, signal: null}` — the POSIX WIFSIGNALED
		// artifact is absent — so the signal name never surfaces.
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }));
		wd.watch({ command: "kill -TERM $$", cwd: process.cwd(), timeoutMs: 30_000 });
		const msg = await waitForSend(sent);
		expect(msg).toContain("— error");
		expect(msg).toContain("signal: SIGTERM");
	});

	test("timeout: SIGTERM lands and the child is gone", async () => {
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }));
		const { pid } = wd.watch({ command: "sleep 30", cwd: process.cwd(), timeoutMs: 300 });
		const msg = await waitForSend(sent);
		expect(msg).toContain("timed out");
		await waitForGone(pid!);
	});

	test.skipIf(process.platform === "win32")("a SIGTERM-ignoring child is SIGKILLed after the grace", async () => {
		// No trapped signals on Windows: TerminateProcess is immediate, so the
		// SIGKILL escalation never fires and killPhase stays "(SIGTERM)".
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }, 300));
		const { pid } = wd.watch({ command: 'trap "" TERM; sleep 30', cwd: process.cwd(), timeoutMs: 300 });
		const msg = await waitForSend(sent);
		expect(msg).toContain("SIGTERM+SIGKILL");
		await waitForGone(pid!);
	});

	test("a runaway child is truncated into the message cap", async () => {
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }));
		wd.watch({ command: "yes | head -c 500000", cwd: process.cwd(), timeoutMs: 30_000 });
		const msg = await waitForSend(sent);
		expect(msg).toContain("[…truncated ");
		expect(msg.length).toBeLessThan(20_000);
	});

	test("multi-byte output arrives intact across chunk boundaries", async () => {
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }));
		// 200 000 bytes of 5-byte "é✓" sequences: the pipe's 64 KiB read buffer
		// chunks the stream at byte boundaries that land mid-sequence — any
		// stream > 65 536 bytes of multi-byte chars has split reads (a
		// 65 536-byte read boundary sits 1 byte into an é, since 65 536 mod 5 =
		// 1). Under per-chunk `Buffer.toString("utf-8")` decoding every split
		// sequence decodes to U+FFFD at its boundary, so the no-U+FFFD
		// assertions below would fail; setEncoding("utf8") keeps the decoder
		// stateful across chunks, so not one character may be mangled. The
		// accumulator drops the middle (~100 000 chars > its 64 000 cap), so
		// the head and tail regions around the truncation marker are checked
		// separately.
		wd.watch({ command: "printf 'héllo →✓\\n'; yes 'é✓' | head -c 200000", cwd: process.cwd(), timeoutMs: 30_000 });
		const msg = await waitForSend(sent);
		expect(msg).toContain("héllo →✓");
		// Count within the output body only: the `command:` header echoes the
		// command line, which contains one é✓ of its own.
		const body = msg.slice(msg.indexOf("output ("));
		const marker = body.indexOf("[…truncated ");
		expect(marker).toBeGreaterThan(0);
		const headPart = body.slice(0, marker);
		const tailPart = body.slice(marker);
		// Both retained regions are dense in intact é✓ pairs: the 16 000-char
		// message cap keeps ~8 000 chars of each side (~2 600 pairs per side).
		expect(headPart.split("é✓").length - 1).toBeGreaterThan(1000);
		expect(tailPart.split("é✓").length - 1).toBeGreaterThan(1000);
		expect(msg).not.toContain("\uFFFD");
	});

	test.skipIf(process.platform === "win32")("timeout kills the whole process group: a compound command's grandchildren die too", async () => {
		// POSIX-only: a process-group kill takes the backgrounded grandchild down;
		// on Windows taskkill /F /T misses the msys-forked backgrounded grandchild
		// (it survives ~30 s, unverifiable via the msys pid), and the direct child
		// is already covered by the timeout test.
		const sent: string[] = [];
		const wd = createWatchdog(createSpawnEffects((text) => { sent.push(text); }, 300));
		// The backgrounded `sleep 30` is not the watched process itself; only a
		// process-group kill (detached spawn + kill(-pid, …)) takes it down with
		// the shell instead of orphaning it.
		const { pid } = wd.watch({ command: "sleep 30 & echo pid:$! >&2; wait", cwd: process.cwd(), timeoutMs: 300 });
		const msg = await waitForSend(sent);
		expect(msg).toContain("timed out");
		const grandchild = msg.match(/pid:(\d+)/);
		expect(grandchild).not.toBeNull();
		await waitForGone(Number(grandchild![1]));
		await waitForGone(pid!);
	});
});

// ---------------------------------------------------------------------------
// The tool itself: schema, ack, prompt guidance, registration.
// ---------------------------------------------------------------------------

/** A recording effects bag: spawn inputs and sends are visible to the test. */
function recordingEffects(): { effects: HaltEffects; spawned: { command: string; cwd: string }[]; sent: string[]; children: FakeChild[] } {
	const spawned: { command: string; cwd: string }[] = [];
	const sent: string[] = [];
	const children: FakeChild[] = [];
	let seq = 0;
	const effects: HaltEffects = {
		spawn(input) {
			spawned.push(input);
			const child = new FakeChild();
			children.push(child);
			return child;
		},
		send: (text) => { sent.push(text); },
		setTimer: () => () => {},
		nextId: () => watchIdFor(++seq),
	};
	return { effects, spawned, sent, children };
}

describe("onHaltTool schema", () => {
	test("command and timeout are both required; timeout is bounded (0, 86400]", () => {
		const s = onHaltTool.parameters as { properties: Record<string, { exclusiveMinimum?: number; maximum?: number }>; required?: string[] };
		expect(s.properties.command).toBeDefined();
		expect(s.properties.timeout).toBeDefined();
		expect(s.required).toEqual(expect.arrayContaining(["command", "timeout"]));
		expect(s.properties.timeout.exclusiveMinimum).toBe(0);
		expect(s.properties.timeout.maximum).toBe(MAX_TIMEOUT_SECONDS);
	});
	test("advertises itself in the system prompt", () => {
		expect(onHaltTool.promptSnippet?.length).toBeGreaterThan(0);
		expect(onHaltTool.promptGuidelines?.join(" ")).toContain("on_halt");
	});
});

// The tool's own prose states its limits, so a numeral there can only drift from
// the constants that own them: the cap and the kill grace are interpolated, and
// `KILL_GRACE_MS / 1000` is the unit conversion at the prose boundary (the
// constant is ms, the sentence is seconds). This is a source-text scan and not a
// prompt assertion — a rendered string contains the interpolated number by
// construction, so `not.toContain("86400")` on it would be self-contradictory,
// unlike the pointer test in `lib/dynamic-prompt.test.ts`, whose prose points at
// the cap instead of restating it. A suite reading a source file has its
// precedent in `lib/module-graph.test.ts`.
// Do not re-add a numeral here — the tool's own prose interpolates MAX_TIMEOUT_SECONDS and KILL_GRACE_MS.
test("states its limits by interpolating the constants that own them", () => {
	const src = readFileSync(new URL("../on-halt.ts", import.meta.url), "utf8");
	// Derivation: the sentence names the constant, so raising a cap is a one-line
	// change with no prose to resync.
	expect(src).toContain("0 < timeout <= ${MAX_TIMEOUT_SECONDS}");
	expect(src).toContain("SIGKILL ${KILL_GRACE_MS / 1000} s later");
	// The hand-typed numeral is what the guard is for.
	expect(src).not.toContain("SIGKILL 5 s later");
	// …and nothing else in the file restates the cap once the two declaration
	// lines that own them are stripped.
	const undeclared = src.replace(/^export const (?:MAX_TIMEOUT_SECONDS|KILL_GRACE_MS) = .*$/gm, "");
	expect(undeclared).not.toMatch(/86_?400/);
	// The grace gets the same treatment, scoped to the sentences that state it:
	// `5_?000` matches ANY numeral containing 5000 — a future `DRAIN_MS = 15000`,
	// a duration in a comment — so run over the whole file it fires on unrelated
	// code with a message pointing nowhere near the cause. Scoped this way it is a
	// drift detector for the prose a model reads, not a lint over the file. The
	// count keeps it honest if the wording ever moves off `s later`.
	const graceSentences = undeclared.split("\n").filter((line) => line.includes("s later"));
	expect(graceSentences).toHaveLength(2);
	for (const sentence of graceSentences) expect(sentence).not.toMatch(/5_?000/);
});

describe("onHaltTool.execute", () => {
	test("returns the ack immediately, with the watch id and pid, and does not terminate", async () => {
		const fx = fakeEffects();
		setWatchdog(createWatchdog(fx.effects));
		const result = await onHaltTool.execute("call-1", { command: "sleep 30", timeout: 300 }, undefined, undefined, { cwd: "/work" } as any);
		// Capture the id first: bun 1.4.5's toMatchObject overwrites matched
		// received properties with the matcher objects (verified against this bun).
		const watchId = (result.details as { id: string }).id;
		expect(result.details).toMatchObject({ id: expect.stringMatching(/^halt-\d+$/), status: "watching", timeout: 300 });
		const text = (result.content[0] as { text: string }).text;
		// The ack text says "End your turn now" (capital, per the plan's verbatim
		// wording); the assertion pins the instruction, not its case.
		expect(text.toLowerCase()).toContain("end your turn");
		expect(text).toContain(watchId);
		expect(result.terminate).toBeUndefined();     // A3: the ack must not end the batch
		expect(result.isError).toBeUndefined();
		// The watch is live: a timeout timer is armed, nothing has settled.
		expect(fx.timers.length).toBe(1);
		expect(fx.timers[0]!.ms).toBe(300_000);
	});
	test("an out-of-range timeout rejects before spawning", async () => {
		const rec = recordingEffects();
		setWatchdog(createWatchdog(rec.effects));
		expect(rec.spawned.length).toBe(0);
		await expect(onHaltTool.execute("call-2", { command: "true", timeout: 0 }, undefined, undefined, {} as any)).rejects.toThrow();
		expect(rec.spawned.length).toBe(0);
	});
	test("an empty command rejects before spawning", async () => {
		const rec = recordingEffects();
		setWatchdog(createWatchdog(rec.effects));
		await expect(onHaltTool.execute("call-3", { command: "", timeout: 30 }, undefined, undefined, {} as any)).rejects.toThrow();
		await expect(onHaltTool.execute("call-4", { command: "   ", timeout: 30 }, undefined, undefined, {} as any)).rejects.toThrow();
		expect(rec.spawned.length).toBe(0);
	});
	test("cwd comes from the session ctx; a missing ctx cwd falls back to process.cwd()", async () => {
		const rec = recordingEffects();
		setWatchdog(createWatchdog(rec.effects));
		await onHaltTool.execute("call-5", { command: "true", timeout: 30 }, undefined, undefined, { cwd: "/work" } as any);
		expect(rec.spawned[0]!.cwd).toBe("/work");
		await onHaltTool.execute("call-6", { command: "true", timeout: 30 }, undefined, undefined, undefined);
		expect(rec.spawned[1]!.cwd).toBe(process.cwd());
	});
	test("a turn abort mid-launch does not kill the watched process", async () => {
		const rec = recordingEffects();
		setWatchdog(createWatchdog(rec.effects));
		const controller = new AbortController();
		controller.abort();
		const result = await onHaltTool.execute("call-7", { command: "sleep 30", timeout: 300 }, controller.signal, undefined, { cwd: "/work" } as any);
		expect(result.details).toMatchObject({ status: "watching" });
		expect(rec.spawned.length).toBe(1);
		expect(rec.children[0]!.killCalls).toEqual([]);
	});

	test("a failed spawn returns isError with details.status spawn-failed, never the green ack", async () => {
		const fx = fakeEffects({ spawnThrows: new Error("spawn bash ENOENT") });
		setWatchdog(createWatchdog(fx.effects));
		const result = await onHaltTool.execute("call-8", { command: "true", timeout: 30 }, undefined, undefined, { cwd: "/work" } as any);
		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({ status: "spawn-failed", timeout: 30 });
		expect((result.details as { pid: unknown }).pid).toBeUndefined();
		// The cause rides in details so renderResult's TUI line can show it.
		expect((result.details as { spawnError?: string }).spawnError).toContain("spawn bash ENOENT");
		const text = (result.content[0] as { text: string }).text;
		// The result names the failure and tells the model not to wait for a wake.
		expect(text.toLowerCase()).toContain("spawn");
		expect(text).not.toContain("Watching");
		// The watchdog's error wake still names the spawn failure (sent
		// synchronously on the spawn-throws path).
		expect(fx.sent.length).toBe(1);
		expect(fx.sent[0]).toContain("spawn failed");
		expect(fx.sent[0]).toContain("spawn bash ENOENT");
	});
});

describe("on_halt root-session tagging", () => {
	function bindRecordingWatchdog(host: string | null, seen: [string, string | undefined][]): void {
		const fx = fakeEffects({ onWatch: (id, rootSessionId) => { seen.push([id, rootSessionId]); } });
		const wd = createWatchdog(fx.effects);
		if (host === null) setWatchdog(wd);
		else setWatchdogFor(host, wd);
	}

	test("on_halt tags local and remote watches with inherited root session", async () => {
		const localSeen: [string, string | undefined][] = [];
		const remoteSeen: [string, string | undefined][] = [];
		bindRecordingWatchdog(null, localSeen);
		bindRecordingWatchdog("dev", remoteSeen);
		const savedRunId = process.env.PI_SUBAGENT_RUN_ID;
		const savedRoot = process.env[ROOT_SESSION_ENV];
		try {
			process.env.PI_SUBAGENT_RUN_ID = "run-child";
			process.env[ROOT_SESSION_ENV] = "root-inherited";
			const ctx = { cwd: "/work", sessionManager: { getSessionId: () => "child-session" } } as any;
			await onHaltTool.execute("call-tag-local", { command: "sleep 30", timeout: 30 }, undefined, undefined, ctx);
			await onHaltTool.execute("call-tag-remote", { command: "sleep 30", timeout: 30, host: "dev" }, undefined, undefined, ctx);
			expect(localSeen).toEqual([["halt-1", "root-inherited"]]);
			expect(remoteSeen).toEqual([["halt-1", "root-inherited"]]);
		} finally {
			if (savedRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = savedRunId;
			if (savedRoot === undefined) delete process.env[ROOT_SESSION_ENV];
			else process.env[ROOT_SESSION_ENV] = savedRoot;
		}
	});

	test("root orchestrator watch falls back to current session id", async () => {
		const seen: [string, string | undefined][] = [];
		bindRecordingWatchdog(null, seen);
		const savedRunId = process.env.PI_SUBAGENT_RUN_ID;
		const savedRoot = process.env[ROOT_SESSION_ENV];
		try {
			delete process.env.PI_SUBAGENT_RUN_ID;
			delete process.env[ROOT_SESSION_ENV];
			const ctx = { cwd: "/work", sessionManager: { getSessionId: () => "root-current" } } as any;
			await onHaltTool.execute("call-tag-root", { command: "sleep 30", timeout: 30 }, undefined, undefined, ctx);
			expect(seen).toEqual([["halt-1", "root-current"]]);
		} finally {
			if (savedRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = savedRunId;
			if (savedRoot === undefined) delete process.env[ROOT_SESSION_ENV];
			else process.env[ROOT_SESSION_ENV] = savedRoot;
		}
	});

	test("nested watch without root metadata stays untagged", async () => {
		const seen: [string, string | undefined][] = [];
		bindRecordingWatchdog(null, seen);
		const savedRunId = process.env.PI_SUBAGENT_RUN_ID;
		const savedRoot = process.env[ROOT_SESSION_ENV];
		try {
			process.env.PI_SUBAGENT_RUN_ID = "run-child";
			delete process.env[ROOT_SESSION_ENV];
			const ctx = { cwd: "/work", sessionManager: { getSessionId: () => "child-session" } } as any;
			await onHaltTool.execute("call-tag-nested", { command: "sleep 30", timeout: 30 }, undefined, undefined, ctx);
			expect(seen).toEqual([["halt-1", undefined]]);
		} finally {
			if (savedRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
			else process.env.PI_SUBAGENT_RUN_ID = savedRunId;
			if (savedRoot === undefined) delete process.env[ROOT_SESSION_ENV];
			else process.env[ROOT_SESSION_ENV] = savedRoot;
		}
	});
});

test("the default export registers on_halt", () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedRunId = process.env.PI_SUBAGENT_RUN_ID;
	const savedRunDir = process.env.PI_SUBAGENT_RUN_DIR;
	resetWatchesForTesting();
	const agent = mkdtempSync(join(tmpdir(), "on-halt-default-"));
	try {
		process.env.PI_CODING_AGENT_DIR = agent;
		process.env.PI_SUBAGENT_RUN_ID = "sub-9331";
		delete process.env.PI_SUBAGENT_RUN_DIR;
		mkdirSync(join(agent, "subagent-runs", "sub-9331"), { recursive: true });
		const tools: any[] = [];
		onHaltDefault({ registerTool: (t: any) => tools.push(t) } as any);
		expect(tools.map((t) => t.name)).toEqual(["on_halt"]);
		// Factory creation initializes the durable live-watch snapshot to
		// the current (empty) set for this run.
		expect(readLiveWatchSnapshot(join(agent, "subagent-runs", "sub-9331"), "sub-9331")).toEqual([]);
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedRunId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
		else process.env.PI_SUBAGENT_RUN_ID = savedRunId;
		if (savedRunDir === undefined) delete process.env.PI_SUBAGENT_RUN_DIR;
		else process.env.PI_SUBAGENT_RUN_DIR = savedRunDir;
		resetWatchesForTesting();
	}
});

// ---------------------------------------------------------------------------
// Remote watches (plan Task 10): the same watchdog behind tunnel-backed
// effects. The fake `spawn` seam (lib/remote-tunnel.ts's setTunnelDepsForTesting)
// runs the real install flow without ssh: a prebuilt "binary" newer than any
// source skips cargo, the mux probe answers the version line, and the serve
// channel is a fake child the test answers frame by frame — so what is under
// test is the real opsFor → tunnelExec → handle → watchdog → wake path, from
// the exec frame on the wire to the wake message the model receives.
// ---------------------------------------------------------------------------

const DEV_REMOTE = "user@devhost";

interface FakeSshChild extends EventEmitter {
	stdin: { written: Buffer[]; write(b: string | Uint8Array): boolean; end(b?: string | Uint8Array): void };
	stdout: EventEmitter;
	stderr: EventEmitter;
	pid: number;
	kills: string[];
	kill(signal?: string): boolean;
}

let sshPidCounter = 1;

function fakeSshChild(): FakeSshChild {
	const child = new EventEmitter() as FakeSshChild;
	child.stdin = {
		written: [],
		write(b: string | Uint8Array): boolean {
			child.stdin.written.push(Buffer.from(b as Uint8Array));
			return true;
		},
		end(): void {
			// Real ssh: stdin EOF closes the channel and the child exits.
			setTimeout(() => child.emit("exit", 0, null), 1);
		},
	};
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.pid = 500_000 + sshPidCounter++;
	child.kills = [];
	child.kill = (signal?: string) => {
		child.kills.push(signal ?? "SIGTERM");
		return true;
	};
	return child;
}

interface WireFrame {
	id: number;
	op?: string;
	type?: string;
	command?: string;
	cwd?: string;
	timeoutSec?: number;
}

function framesWrittenBy(child: FakeSshChild): WireFrame[] {
	return Buffer.concat(child.stdin.written)
		.toString("utf8")
		.split("\n")
		.filter((l) => l.length > 0)
		.map((l) => JSON.parse(l) as WireFrame);
}

function replyTo(child: FakeSshChild, frame: Record<string, unknown>): void {
	child.stdout.emit("data", Buffer.from(`${JSON.stringify(frame)}\n`, "utf8"));
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `pred` holds; fail loudly after the deadline. */
async function until(pred: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error(`no ${what} within 2 s`);
		await pause(5);
	}
}

interface RemoteEnv {
	projDir: string;
	/** The newest serve child for one host's remote target. */
	serveFor(remote: string): FakeSshChild;
	cleanup(): Promise<void>;
}

/**
 * A configured two-host environment (dev primary) with the tunnel's deps
 * injected: the settings live in a temp agent dir, so no test depends on the
 * machine's own settings.json.
 */
function remoteTestEnv(): RemoteEnv {
	const root = mkdtempSync(join(tmpdir(), "on-halt-remote-"));
	const agentDir = join(root, "agent");
	const projDir = join(root, "proj");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			remoteAgent: {
				default: "dev",
				hosts: {
					dev: { remote: DEV_REMOTE, remoteCwd: "/srv/a" },
					prod: { remote: "user@prodhost", remoteCwd: "/opt/a" },
				},
			},
		}),
	);
	const binFile = join(root, "bin", "pi-remote-agent");
	mkdirSync(join(root, "bin"), { recursive: true });
	// Prebuilt, and the only "source" there is: buildIfStale sees a binary
	// newer than any crate source and skips cargo, so the fake spawn never
	// sees a build command.
	writeFileSync(binFile, "PREBUILT-BIN");
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const serveByRemote = new Map<string, FakeSshChild[]>();
	const spawn = (command: string, args: string[], _options: SpawnOptions): FakeSshChild => {
		if (command !== "ssh") throw new Error(`fake spawn: unexpected command ${command}`);
		const child = fakeSshChild();
		const commandLine = args.at(-1)!;
		if (commandLine === `${REMOTE_BINARY} --version`) {
			setTimeout(() => {
				child.stdout.emit("data", Buffer.from(`${EXPECTED_VERSION_LINE}\n`, "utf8"));
				child.emit("exit", 0, null);
			}, 1);
			return child;
		}
		if (commandLine === `${REMOTE_BINARY} serve`) {
			const remote = args.at(-2)!;
			const list = serveByRemote.get(remote) ?? [];
			list.push(child);
			serveByRemote.set(remote, list);
			const write = child.stdin.write.bind(child.stdin);
			child.stdin.write = (b: string | Uint8Array): boolean => {
				for (const line of Buffer.from(b as Uint8Array).toString("utf8").split("\n")) {
					if (!line) continue;
					const frame = JSON.parse(line) as { id: number; op?: string };
					if (frame.op === "ping") {
						replyTo(child, { id: frame.id, type: "result", protocol: PROTOCOL_VERSION, version: AGENT_VERSION, user: "u", home: "/home/u", cwd: "/srv/a", pid: 77 });
					} else if (frame.op === "cwd") {
						// The cwd op auto-answers like the ping (T5): a get answers the
						// fake's cwd, a set echoes it — the install must not hang on it.
						replyTo(child, { id: frame.id, type: "result", cwd: frame.set ?? "/srv/a" });
					}
				}
				return write(b);
			};
			return child;
		}
		// The binary push: unreachable while the version probe matches.
		setTimeout(() => child.emit("exit", 0, null), 1);
		return child;
	};
	const statesDir = join(root, "states");
	mkdirSync(statesDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	setTunnelDepsForTesting({
		spawn: spawn as unknown as (c: string, a: string[], o: SpawnOptions) => never,
		cwd: projDir,
		rustDir: join(root, "rust"),
		binFile,
		logFile: join(root, "pi-remote.log"),
		// A per-test scratch, not the operator's real `pi-remote/tunnels`: without
		// it a Linux desktop's `startAll` publishes this test's fake hosts into the
		// directory the user's own board reads (the plan's rule: every
		// `setTunnelDepsForTesting` call names a scratch).
		statesDir,
	});
	return {
		projDir,
		serveFor: (remote: string): FakeSshChild => {
			const list = serveByRemote.get(remote);
			expect(list, `expected a serve child for ${remote}`).toBeTruthy();
			return list![list!.length - 1]!;
		},
		cleanup: async () => {
			await stopAll().catch(() => {});
			setTunnelDepsForTesting(undefined);
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			rmSync(root, { recursive: true, force: true });
		},
	};
}

describe("remote watches (plan Task 10)", () => {
	test("local watch wake message is byte-identical to today's (no host clause when hostLabel is unset)", () => {
		const msg = formatWakeMessage({ ...base, outcome: "success", exitCode: 0, signal: null, killPhase: null });
		// The literal is today's message, frozen: any drift in the no-host path —
		// a stray clause, a reordered line — fails here, not in a downstream
		// containment check.
		expect(msg).toBe(`[on_halt] watch halt-7 — success
command: python3 ./long.py
cwd: /work
exit code: 0
elapsed: 42s
output (5 chars):
\`\`\`
done

\`\`\`
End of [on_halt] watch halt-7.`);
	});

	test("remote wake message reads '[on_halt] watch w1 on host dev — success' with the marker line first", () => {
		const msg = formatWakeMessage({ ...base, id: "w1", host: "dev", outcome: "success", exitCode: 0, signal: null, killPhase: null });
		const lines = msg.split("\n");
		expect(lines[0]).toBe("[on_halt] watch w1 on host dev — success");
		expect(msg).toContain("command: python3 ./long.py");
		expect(msg).toContain("End of [on_halt] watch w1.");
	});

	test("a down host surfaces the existing 'spawn failed:' grammar naming the host and never spawns locally", async () => {
		const env = remoteTestEnv();
		try {
			// No startAll: the tunnel was never installed, so the host is down by
			// the registry's definition — opsFor refuses with its unavailable grammar.
			const marker = join(env.projDir, "halt-remote-marker");
			const sent: string[] = [];
			const wd = createWatchdog(createRemoteHaltEffects((text) => { sent.push(text); }, "dev"));
			const r = wd.watch({ command: `touch ${marker}`, cwd: env.projDir, timeoutMs: 30_000 });
			expect(r.pid).toBeUndefined();
			expect(r.spawnError).toContain(`tunnel unavailable for host "dev"`);
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain("spawn failed:");
			expect(sent[0]).toContain(`tunnel unavailable for host "dev"`);
			// Never spawned locally: the wake is the tunnel's error grammar, not a
			// run report — and the watched command left no trace anywhere.
			expect(sent[0]).not.toContain("exit code");
			expect(existsSync(marker)).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	test("a remote timeout classifies as 'timed out after Ns' with killPhase from the local escalation", async () => {
		const env = remoteTestEnv();
		try {
			await startAll(() => {});
			const sent: string[] = [];
			const wd = createWatchdog(createRemoteHaltEffects((text) => { sent.push(text); }, "dev", 50));
			const r = wd.watch({ command: "sleep 30", cwd: env.projDir, timeoutMs: 100 });
			const child = env.serveFor(DEV_REMOTE);
			await until(() => framesWrittenBy(child).some((f) => f.op === "exec"), "the exec frame");
			const exec = framesWrittenBy(child).find((f) => f.op === "exec")!;
			expect(exec.command).toBe("sleep 30");
			// The timeout rides the tunnel: ceil(100 ms / 1000) = 1 s.
			expect(exec.timeoutSec).toBe(1);
			// The local escalation belt: the watch timer fires at 100 ms and sends
			// the cancel (SIGTERM); the 50 ms grace then fires SIGKILL — an
			// idempotent re-send the wire collapses into the one abort.
			await until(() => framesWrittenBy(child).some((f) => f.type === "cancel"), "the cancel frame");
			await pause(100); // past the 50 ms grace
			replyTo(child, { id: exec.id, type: "error", code: "aborted", message: "command aborted" });
			await until(() => sent.length > 0, "the wake");
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain(`[on_halt] watch ${r.id} on host dev — timeout`);
			expect(sent[0]).toContain("timed out after 0.1s (SIGTERM+SIGKILL)");
		} finally {
			await env.cleanup();
		}
	});

	test("a remote SIGKILL (exitCode 137) classifies as killed with signal SIGKILL", async () => {
		const env = remoteTestEnv();
		try {
			await startAll(() => {});
			const sent: string[] = [];
			const wd = createWatchdog(createRemoteHaltEffects((text) => { sent.push(text); }, "dev"));
			const r = wd.watch({ command: "make -j", cwd: env.projDir, timeoutMs: 30_000 });
			const child = env.serveFor(DEV_REMOTE);
			await until(() => framesWrittenBy(child).some((f) => f.op === "exec"), "the exec frame");
			const exec = framesWrittenBy(child).find((f) => f.op === "exec")!;
			// The agent reports a signal death as 128 + signum; the terminal frame
			// carries no name, so the result is normalized through
			// signalNameFromNumber(137 - 128) = SIGKILL.
			replyTo(child, { id: exec.id, type: "done", exitCode: 137, signal: null, pid: 4242, timedOut: false, stdoutBytes: 0 });
			await until(() => sent.length > 0, "the wake");
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain(`[on_halt] watch ${r.id} on host dev — error`);
			expect(sent[0]).toContain("signal: SIGKILL");
			expect(sent[0]).not.toContain("exit code");
		} finally {
			await env.cleanup();
		}
	});

	test("head+tail capture stays bounded at MAX_CAPTURED_CHARS from streamed data frames", async () => {
		const env = remoteTestEnv();
		try {
			await startAll(() => {});
			const sent: string[] = [];
			const wd = createWatchdog(createRemoteHaltEffects((text) => { sent.push(text); }, "dev"));
			const r = wd.watch({ command: "yes", cwd: env.projDir, timeoutMs: 30_000 });
			const child = env.serveFor(DEV_REMOTE);
			await until(() => framesWrittenBy(child).some((f) => f.op === "exec"), "the exec frame");
			const exec = framesWrittenBy(child).find((f) => f.op === "exec")!;
			// 100 data frames × 1000 bytes = 100 000 chars: the accumulator keeps
			// MAX_CAPTURED_CHARS and counts every dropped char; the formatter then
			// caps the message body at MAX_OUTPUT_CHARS.
			for (let i = 0; i < 100; i++) {
				replyTo(child, { id: exec.id, type: "data", stream: "stdout", data: encodeB64("x".repeat(1000)) });
			}
			replyTo(child, { id: exec.id, type: "done", exitCode: 0, signal: null, pid: 4242, timedOut: false, stdoutBytes: 100_000 });
			await until(() => sent.length > 0, "the wake");
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain(`[on_halt] watch ${r.id} on host dev — success`);
			expect(sent[0]).toContain("output (100000 chars):");
			expect(sent[0]).toContain("[…truncated 84000 chars…]");
			expect(sent[0].length).toBeLessThan(20_000);
		} finally {
			await env.cleanup();
		}
	});

	test("execute resolves the per-host watchdog: the requested host, else the ENVIRONMENT's, else the local one", async () => {
		const calls: (string | null)[] = [];
		const fakeWd = (host: string | null): Watchdog => ({
			watch: () => {
				calls.push(host);
				return { id: `halt-${calls.length}`, pid: 1 };
			},
		});
		const env = remoteTestEnv();
		try {
			setWatchdogFor("dev", fakeWd("dev"));
			setWatchdogFor("prod", fakeWd("prod"));
			setWatchdog(fakeWd(null));
			// The slot starts clean: the local pin below is the FIRST premise.
			resetEnvForTesting();
			// The step-4 pin: configured AND a LOCAL environment, the local effects
			// answer — the local watchdog serves, so no opsFor call is even reachable.
			await onHaltTool.execute("call-r0", { command: "a", timeout: 30 }, undefined, undefined, { cwd: env.projDir } as any);
			expect(calls).toEqual([null]);
			calls.length = 0;
			// A REMOTE environment: no host param → the environment's host (dev); the
			// per-call `host` overrides it (prod) — and never moves the environment.
			setEnv("dev");
			await onHaltTool.execute("call-r1", { command: "b", timeout: 30 }, undefined, undefined, { cwd: env.projDir } as any);
			await onHaltTool.execute("call-r2", { command: "c", timeout: 30, host: "prod" } as any, undefined, undefined, { cwd: env.projDir } as any);
			expect(calls).toEqual(["dev", "prod"]);
			expect(currentEnv()).toBe("dev");
		} finally {
			resetEnvForTesting();
			await env.cleanup();
		}
		// Unconfigured: the local (null-keyed) watchdog serves.
		calls.length = 0;
		setWatchdog(fakeWd(null));
		await onHaltTool.execute("call-r3", { command: "d", timeout: 30 }, undefined, undefined, {} as any);
		expect(calls).toEqual([null]);
	});
	test("with remoteAgent configured, the tool schema gains the host parameter", async () => {
		const env = remoteTestEnv();
		try {
			// The schema is computed at module load; a query-string import
			// re-evaluates the module against the injected (configured) environment.
			const fresh = await import(`../on-halt.js?configured=${Date.now()}`);
			const s = fresh.onHaltTool.parameters as { properties: Record<string, unknown>; required?: string[] };
			expect(s.properties.host).toBeDefined();
			expect(s.required).not.toContain("host");
		} finally {
			await env.cleanup();
		}
	});
});
