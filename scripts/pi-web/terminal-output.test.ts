/**
 * Tests for scripts/pi-web/terminal-output.ts — 500 ms text-snapshot polling.
 *
 * The snapshot rule is the Task 0 spike's verified rule only
 * (`spike-t0/text-snapshot-diff-spike.ts`): prefix append; strict-suffix
 * truncation replacement BEFORE overlap; longest suffix/prefix overlap
 * append; otherwise reset. `revision` stays 0 in the spike and is not a
 * delta key, and no `pane.output_matched` / input event drives this.
 *
 * Run from the repo root: `bun test scripts/pi-web/terminal-output.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { createTerminalOutputTracker, TERMINAL_OUTPUT_POLL_MS } from "./terminal-output.js";
import type { TerminalOutputDelta, TerminalOutputSource } from "./terminal-output.js";
import type { TerminalRead } from "./terminal.js";

function fakeTimers() {
	const pending = new Map<number, () => void>();
	let next = 1;
	const timers = {
		setTimeout(cb: () => void, _ms: number): number {
			const id = next++;
			pending.set(id, cb);
			return id;
		},
		clearTimeout(handle: unknown): void {
			pending.delete(handle as number);
		},
	};
	const tick = async (): Promise<void> => {
		const callbacks = [...pending.values()];
		pending.clear();
		for (const cb of callbacks) cb();
		// Polls are async: let the awaited read + publish settle.
		for (let i = 0; i < 10; i++) await Promise.resolve();
	};
	return { timers, pending, tick };
}

function sourceFrom(snapshots: string[]): { source: TerminalOutputSource; reads: string[] } {
	const reads: string[] = [];
	let index = 0;
	const source: TerminalOutputSource = {
		async readRecent(paneId: string): Promise<TerminalRead> {
			reads.push(paneId);
			const text = snapshots[Math.min(index, snapshots.length - 1)]!;
			index++;
			return { text, source: "recent_unwrapped", revision: 0, truncated: false };
		},
	};
	return { source, reads };
}

async function collect(snapshots: string[]) {
	const { timers, tick } = fakeTimers();
	const { source, reads } = sourceFrom(snapshots);
	const published: TerminalOutputDelta[] = [];
	const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
	await tracker.attach("w5:p1");
	for (let i = 1; i < snapshots.length; i++) await tick();
	return { published, reads, tracker, tick };
}

function applyAll(deltas: TerminalOutputDelta[]): string {
	let buffer = "";
	for (const delta of deltas) buffer = delta.reset ? delta.text : buffer + delta.text;
	return buffer;
}

describe("createTerminalOutputTracker — snapshot rule", () => {
	test("polls every 500 ms and publishes prefix appends", async () => {
		expect(TERMINAL_OUTPUT_POLL_MS).toBe(500);
		const { published } = await collect(["a\n", "a\nb\n"]);
		expect(published).toEqual([
			{ pane: "w5:p1", text: "a\n", reset: true },
			{ pane: "w5:p1", text: "b\n", reset: false },
		]);
	});

	test("identical snapshots are idempotent: no duplicate publish", async () => {
		const { published, reads } = await collect(["same\n", "same\n", "same\n"]);
		expect(reads).toHaveLength(3);
		expect(published).toEqual([{ pane: "w5:p1", text: "same\n", reset: true }]);
	});

	test("strict-suffix truncation replaces, checked before overlap", async () => {
		const { published } = await collect(["line1\nline2\nline3\nline4\n", "line2\nline3\nline4\n"]);
		expect(published.at(-1)).toEqual({ pane: "w5:p1", text: "line2\nline3\nline4\n", reset: true });
		expect(applyAll(published)).toBe("line2\nline3\nline4\n");
	});

	test("longest suffix/prefix overlap appends only the remainder", async () => {
		const { published } = await collect(["line1\nline2\nline3\nline4\n", "line3\nline4\nline5\n"]);
		expect(published.at(-1)).toEqual({ pane: "w5:p1", text: "line5\n", reset: false });
		expect(applyAll(published)).toBe("line1\nline2\nline3\nline4\nline5\n");
	});

	test("non-overlap resets to the snapshot", async () => {
		const { published } = await collect(["PS C:\\repo> echo A\nA\n", "PS C:\\other> _"]);
		expect(published.at(-1)).toEqual({ pane: "w5:p1", text: "PS C:\\other> _", reset: true });
		expect(applyAll(published)).toBe("PS C:\\other> _");
	});

	test("chained probe: append → append → overlap-append → reset, exact text each step", async () => {
		const { published } = await collect(["a\n", "a\nb\n", "b\nc\n", "z\n"]);
		expect(published).toEqual([
			{ pane: "w5:p1", text: "a\n", reset: true },
			{ pane: "w5:p1", text: "b\n", reset: false },
			{ pane: "w5:p1", text: "c\n", reset: false },
			{ pane: "w5:p1", text: "z\n", reset: true },
		]);
		expect(applyAll(published)).toBe("z\n");
		// The intermediate buffer after the overlap step is the spike's chain result.
		expect(applyAll(published.slice(0, 3))).toBe("a\nb\nc\n");
	});

	test("first attach publishes reset:true even for an empty snapshot", async () => {
		const { published } = await collect([""]);
		expect(published).toEqual([{ pane: "w5:p1", text: "", reset: true }]);
	});
});

describe("createTerminalOutputTracker — lifecycle", () => {
	test("detach stops polling: no further reads or publishes", async () => {
		const { timers, tick } = fakeTimers();
		const { source, reads } = sourceFrom(["a\n", "a\nb\n"]);
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		await tracker.attach("w5:p1");
		tracker.detach("w5:p1");
		await tick();
		await tick();
		expect(reads).toHaveLength(1);
		expect(published).toHaveLength(1);
	});

	test("a read failure keeps the accumulator and the next poll retries", async () => {
		const { timers, tick } = fakeTimers();
		let calls = 0;
		const source: TerminalOutputSource = {
			async readRecent(): Promise<TerminalRead> {
				calls++;
				if (calls === 2) throw new Error("pane.read failed");
				return { text: "a\n", source: "recent_unwrapped", revision: 0, truncated: false };
			},
		};
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		await tracker.attach("w5:p1");
		await tick(); // failing poll
		await tick(); // retry: identical snapshot, still idempotent
		expect(calls).toBe(3);
		expect(published).toHaveLength(1);
	});

	test("attaching the same pane twice does not reset or double-poll", async () => {
		const { timers, tick } = fakeTimers();
		const { source, reads } = sourceFrom(["a\n", "a\nb\n"]);
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		await tracker.attach("w5:p1");
		await tracker.attach("w5:p1");
		await tick();
		expect(reads).toHaveLength(2);
		expect(published).toEqual([
			{ pane: "w5:p1", text: "a\n", reset: true },
			{ pane: "w5:p1", text: "b\n", reset: false },
		]);
	});

	test("requestReset uses the existing poll and publishes one ordered reset", async () => {
		const { timers, pending, tick } = fakeTimers();
		const { source, reads } = sourceFrom(["a\n", "a\nb\n"]);
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		await tracker.attach("w5:p1");
		expect(published).toEqual([{ pane: "w5:p1", text: "a\n", reset: true }]);
		expect(pending.size).toBe(1);
		tracker.requestReset("w5:p1");
		tracker.requestReset("w5:unknown");
		expect(pending.size).toBe(1);
		expect(reads).toHaveLength(1);
		await tick();
		expect(reads).toHaveLength(2);
		expect(published).toEqual([
			{ pane: "w5:p1", text: "a\n", reset: true },
			{ pane: "w5:p1", text: "a\nb\n", reset: true },
		]);
	});

	test("repeated overlap snapshot is idempotent: no reset drops the accumulated head", async () => {
		const { published } = await collect(["a\n", "a\nb\n", "b\nc\n", "b\nc\n"]);
		expect(published).toEqual([
			{ pane: "w5:p1", text: "a\n", reset: true },
			{ pane: "w5:p1", text: "b\n", reset: false },
			{ pane: "w5:p1", text: "c\n", reset: false },
		]);
		expect(applyAll(published)).toBe("a\nb\nc\n");
	});

	test("in-flight read resolving after detach publishes nothing", async () => {
		const { timers } = fakeTimers();
		let resolveRead!: (read: TerminalRead) => void;
		const source: TerminalOutputSource = {
			readRecent: () => new Promise<TerminalRead>((resolve) => { resolveRead = resolve; }),
		};
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		const attaching = tracker.attach("w5:p1");
		tracker.detach("w5:p1");
		resolveRead({ text: "stale\n", source: "recent_unwrapped", revision: 0, truncated: false });
		await attaching;
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(published).toEqual([]);
	});

	test("in-flight read from a detached generation does not publish after reattach", async () => {
		const { timers } = fakeTimers();
		let resolveOld!: (read: TerminalRead) => void;
		let calls = 0;
		const source: TerminalOutputSource = {
			readRecent: () => {
				calls++;
				if (calls === 1) return new Promise<TerminalRead>((resolve) => { resolveOld = resolve; });
				return Promise.resolve({ text: "new\n", source: "recent_unwrapped", revision: 0, truncated: false });
			},
		};
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		const firstAttach = tracker.attach("w5:p1");
		tracker.detach("w5:p1");
		await tracker.attach("w5:p1");
		resolveOld({ text: "old\n", source: "recent_unwrapped", revision: 0, truncated: false });
		await firstAttach;
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(published).toEqual([{ pane: "w5:p1", text: "new\n", reset: true }]); // reattach resets the client buffer
	});

	test("retention is bounded to four panes: attaching a fifth evicts the oldest", async () => {
		const { timers, tick } = fakeTimers();
		const reads: string[] = [];
		const source: TerminalOutputSource = {
			async readRecent(paneId: string): Promise<TerminalRead> {
				reads.push(paneId);
				return { text: `${paneId}\n`, source: "recent_unwrapped", revision: 0, truncated: false };
			},
		};
		const tracker = createTerminalOutputTracker(source, () => {}, timers);
		for (const paneId of ["w5:p1", "w5:p2", "w5:p3", "w5:p4", "w5:p5"]) await tracker.attach(paneId);
		await tick();
		expect(reads.filter((r) => r === "w5:p1")).toHaveLength(1); // evicted: no second poll
		for (const paneId of ["w5:p2", "w5:p3", "w5:p4", "w5:p5"]) expect(reads.filter((r) => r === paneId)).toHaveLength(2);
	});

	test("prune detaches panes not in the live set", async () => {
		const { timers, tick } = fakeTimers();
		const reads: string[] = [];
		const source: TerminalOutputSource = {
			async readRecent(paneId: string): Promise<TerminalRead> {
				reads.push(paneId);
				return { text: `${paneId}\n`, source: "recent_unwrapped", revision: 0, truncated: false };
			},
		};
		const tracker = createTerminalOutputTracker(source, () => {}, timers);
		await tracker.attach("w5:p1");
		await tracker.attach("w5:p2");
		tracker.prune(new Set(["w5:p1"]));
		await tick();
		expect(reads.filter((r) => r === "w5:p1")).toHaveLength(2);
		expect(reads.filter((r) => r === "w5:p2")).toHaveLength(1);
	});

	test("LRU eviction + reattach resets the client buffer instead of appending a duplicate snapshot", async () => {
		const { timers, tick } = fakeTimers();
		const p1Snapshots = ["a\n", "a\nb\n"];
		let p1Index = 0;
		const source: TerminalOutputSource = {
			async readRecent(paneId: string): Promise<TerminalRead> {
				if (paneId === "w5:p1") {
					const text = p1Snapshots[Math.min(p1Index, p1Snapshots.length - 1)]!;
					p1Index++;
					return { text, source: "recent_unwrapped", revision: 0, truncated: false };
				}
				return { text: `${paneId}\n`, source: "recent_unwrapped", revision: 0, truncated: false };
			},
		};
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		for (const paneId of ["w5:p1", "w5:p2", "w5:p3", "w5:p4", "w5:p5"]) await tracker.attach(paneId); // p5 evicts p1
		const before = published.filter((d) => d.pane === "w5:p1");
		expect(before).toEqual([{ pane: "w5:p1", text: "a\n", reset: true }]);
		await tracker.attach("w5:p1");
		const p1Deltas = published.filter((d) => d.pane === "w5:p1");
		expect(p1Deltas.at(-1)).toEqual({ pane: "w5:p1", text: "a\nb\n", reset: true });
		expect(applyAll(p1Deltas)).toBe("a\nb\n");
		await tick();
	});

	test("prune with a same-ID remapped identity detaches; reattach resets", async () => {
		const { timers, tick } = fakeTimers();
		const snapshots = ["a\n", "a\nb\n", "a\nb\nc\n"];
		let index = 0;
		const source: TerminalOutputSource = {
			async readRecent(): Promise<TerminalRead> {
				const text = snapshots[Math.min(index, snapshots.length - 1)]!;
				index++;
				return { text, source: "recent_unwrapped", revision: 0, truncated: false };
			},
		};
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		await tracker.attach("w5:p1", { workspaceId: "w5", tabId: "w5:t1", cwd: "C:\\x" });
		await tick(); // second snapshot appends
		expect(published).toEqual([
			{ pane: "w5:p1", text: "a\n", reset: true },
			{ pane: "w5:p1", text: "b\n", reset: false },
		]);
		tracker.prune([{ paneId: "w5:p1", workspaceId: "w5", tabId: "w5:t2", cwd: "C:\\x" }]); // same ID, new tab: remapped
		const readsBefore = index;
		await tick();
		expect(index).toBe(readsBefore); // detached: no further polls
		await tracker.attach("w5:p1", { workspaceId: "w5", tabId: "w5:t2", cwd: "C:\\x" });
		expect(published.at(-1)).toEqual({ pane: "w5:p1", text: "a\nb\nc\n", reset: true });
		expect(applyAll(published)).toBe("a\nb\nc\n");
	});

	test("eviction during an in-flight poll, then reattach, publishes only the new generation with a reset", async () => {
		const { timers } = fakeTimers();
		let resolveOld!: (read: TerminalRead) => void;
		let calls = 0;
		const source: TerminalOutputSource = {
			readRecent: (paneId: string) => {
				calls++;
				if (calls === 1) return new Promise<TerminalRead>((resolve) => { resolveOld = resolve; });
				return Promise.resolve({ text: paneId === "w5:p1" ? "new\n" : `${paneId}\n`, source: "recent_unwrapped", revision: 0, truncated: false });
			},
		};
		const published: TerminalOutputDelta[] = [];
		const tracker = createTerminalOutputTracker(source, (delta) => published.push(delta), timers);
		const firstAttach = tracker.attach("w5:p1"); // poll in flight
		for (const paneId of ["w5:p2", "w5:p3", "w5:p4", "w5:p5"]) await tracker.attach(paneId); // p5 evicts p1
		await tracker.attach("w5:p1"); // reattach
		resolveOld({ text: "old\n", source: "recent_unwrapped", revision: 0, truncated: false });
		await firstAttach;
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(published.filter((d) => d.pane === "w5:p1")).toEqual([{ pane: "w5:p1", text: "new\n", reset: true }]);
	});
});
