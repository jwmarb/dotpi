/**
 * Tests for scripts/pi-web/tailer.ts — incremental, read-only transcript watching.
 * Real filesystem, no builtins mocked: the module's whole job is byte offsets
 * against a real file, and a mocked `fs` would test my arithmetic against my own
 * assumptions. It also keeps this suite in check.sh's *grouped* run, which is the
 * plan's stated reason for using temp files — and that classifier reads the
 * suite's text, which is why this paragraph names the technique only in prose.
 *
 * The events are driven by hand through `poll()` with `watch` injected as a
 * no-op, so nothing here depends on the OS's notification timing — which is the
 * thing that would make a flaky test on Windows.
 *
 * The contract these pin, in one line each:
 *
 *   - the **first** observation of a path sets the offset and reports nothing —
 *     the caller builds its initial view by reading the file, so the tailer
 *     reports only what arrives after it started watching;
 *   - one `append` per poll, carrying every line that completed in it;
 *   - a size regression or a new file identity is a `rewrite`, and it is
 *     terminal — the caller re-walks, so the new bytes are not also appended;
 *   - an incomplete trailing line is held and warned about once, and the file is
 *     never written to.
 *
 * Run from the repo root: `bun test scripts/pi-web/tailer.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTailer } from "./tailer.js";
import type { TailEvent } from "./tailer.js";

/** A temp dir per test, removed after — the suite leaves nothing behind. */
function withTempFile<T>(fn: (file: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-tailer-"));
	try {
		return fn(join(dir, "session.jsonl"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Drive the tailer by hand: no fs.watch, every change is an explicit poll. */
const manual = { watch: () => () => {} };

/** Collect events so a test can assert on the exact sequence, not just the last. */
function collector() {
	const events: TailEvent[] = [];
	return {
		events,
		on: (e: TailEvent) => events.push(e),
		kinds: () => events.map((e) => e.kind),
		texts: () => events.filter((e) => e.kind === "append").map((e) => (e as { text: string }).text),
	};
}

type Collected = ReturnType<typeof collector>;

/**
 * A tailer already positioned at the end of `file`.
 *
 * Every test that cares about *change* starts here, because the first poll of a
 * path is a silent baseline. Testing the baseline itself is a separate case.
 */
function watching(file: string): { tailer: ReturnType<typeof createTailer>; c: Collected } {
	const c = collector();
	const tailer = createTailer(file, c.on, manual);
	tailer.poll(); // baseline
	c.events.length = 0; // the baseline says nothing; keep the log clean for the assertions
	return { tailer, c };
}

const line = (n: number): string => `{"n":${n}}\n`;

describe("the baseline", () => {
	test("the first poll of a path sets the offset and reports nothing", () => {
		withTempFile((file) => {
			writeFileSync(file, line(1) + line(2), "utf8");
			const c = collector();
			const tailer = createTailer(file, c.on, manual);
			tailer.poll();
			// The caller read these bytes already; reporting them would double-deliver.
			expect(c.events).toEqual([]);
			expect(tailer.status().readPos).toBe(Buffer.byteLength(line(1) + line(2), "utf8"));

			// …and what arrives next is reported.
			writeFileSync(file, line(1) + line(2) + line(3), "utf8");
			tailer.poll();
			expect(c.texts()).toEqual([line(3)]);
		});
	});

	test("a path that never existed is silent, not an error", () => {
		withTempFile((file) => {
			const c = collector();
			const tailer = createTailer(file, c.on, manual);
			tailer.poll();
			expect(c.events).toEqual([]);

			// The file appears: the first poll that sees it is still the baseline.
			writeFileSync(file, line(1), "utf8");
			tailer.poll();
			expect(c.events).toEqual([]);
			expect(tailer.status().readPos).toBe(line(1).length);
		});
	});
});

describe("append", () => {
	test("one poll delivers exactly the appended bytes, and only once", () => {
		withTempFile((file) => {
			writeFileSync(file, line(1), "utf8");
			const { tailer, c } = watching(file);

			writeFileSync(file, line(1) + line(2), "utf8");
			tailer.poll();
			expect(c.kinds()).toEqual(["append"]);
			expect(c.texts()).toEqual([line(2)]);

			// A second poll with nothing new is a no-op, not a re-report.
			tailer.poll();
			expect(c.texts()).toEqual([line(2)]);
		});
	});

	test("a burst of lines in one append is one event carrying all of them", () => {
		withTempFile((file) => {
			writeFileSync(file, "", "utf8");
			const { tailer, c } = watching(file);

			// pi writes a burst per turn: three entries land before the next poll.
			writeFileSync(file, line(1) + line(2) + line(3), "utf8");
			tailer.poll();
			expect(c.kinds()).toEqual(["append"]);
			expect(c.texts()).toEqual([line(1) + line(2) + line(3)]);
			expect(tailer.status().pendingBytes).toBe(0);
		});
	});

	test("an idle poll is a no-op", () => {
		withTempFile((file) => {
			writeFileSync(file, line(1), "utf8");
			const { tailer, c } = watching(file);
			for (let i = 0; i < 3; i++) tailer.poll();
			expect(c.events).toEqual([]);
		});
	});
});

describe("whole-file rewrite (D9: compaction rewrites in place)", () => {
	test("a shrinking file emits rewrite, and the offset is usable afterwards", () => {
		withTempFile((file) => {
			writeFileSync(file, "aaaaaaaaaa\n" + "bbbbbbbbbb\n", "utf8"); // 22 bytes
			const { tailer, c } = watching(file);

			// Compaction: the file is replaced by something smaller.
			writeFileSync(file, "cc\n", "utf8");
			tailer.poll();
			// Terminal: the caller re-walks, so the new bytes are not appended too.
			expect(c.kinds()).toEqual(["rewrite"]);
			expect(tailer.status().rewrites).toBe(1);

			// And the tailer is positioned at the new end, not wedged at the old one.
			writeFileSync(file, "cc\ndd\n", "utf8");
			tailer.poll();
			expect(c.texts()).toEqual(["dd\n"]);
		});
	});

	test("a file replaced at the same path (new identity) is a rewrite even if it grew", () => {
		withTempFile((file) => {
			writeFileSync(file, "old\n", "utf8");
			const { tailer, c } = watching(file);

			// Remove and recreate: a new inode, and LARGER than the old offset, so
			// only the identity check can see it.
			rmSync(file);
			writeFileSync(file, "a much longer replacement\n", "utf8");
			tailer.poll();
			expect(c.kinds()).toEqual(["rewrite"]);
			expect(tailer.status().rewrites).toBe(1);
		});
	});
});

describe("truncated tail: held, warned, never repaired", () => {
	test("a half-written line produces no append, then one on completion", () => {
		withTempFile((file) => {
			writeFileSync(file, line(1), "utf8");
			const { tailer, c } = watching(file);

			// Half a line: no newline, so nothing is complete.
			writeFileSync(file, line(1) + '{"n":2,"partial":tr', "utf8");
			tailer.poll();
			expect(c.texts()).toEqual([]); // the partial is NOT reported
			expect(c.kinds()).toEqual(["truncatedTail"]);

			// The writer finishes the line.
			writeFileSync(file, line(1) + '{"n":2,"partial":true}\n', "utf8");
			tailer.poll();
			expect(c.texts()).toEqual(['{"n":2,"partial":true}\n']);
			expect(tailer.status().pendingBytes).toBe(0);
		});
	});

	test("the held tail warns once, not once per poll", () => {
		withTempFile((file) => {
			writeFileSync(file, "", "utf8");
			const { tailer, c } = watching(file);

			writeFileSync(file, '{"n":2,"partial":tr', "utf8");
			for (let i = 0; i < 4; i++) tailer.poll();
			expect(c.kinds().filter((k) => k === "truncatedTail")).toEqual(["truncatedTail"]);
			expect(tailer.status().pendingBytes).toBe('{"n":2,"partial":tr'.length);

			// Completing the line re-arms the warning, so the next truncated tail is
			// reported too — an edge-triggered warning that never re-arms would hide
			// every truncation after the first.
			writeFileSync(file, '{"n":2,"partial":true}\n', "utf8");
			tailer.poll();
			appendFileSync(file, '{"n":3,"partial":ab', "utf8");
			tailer.poll();
			tailer.poll();
			expect(c.kinds().filter((k) => k === "truncatedTail")).toHaveLength(2);
		});
	});

	test("read-only proof: bytes, mtime, and the warning's payload, in one pass", () => {
		// The anti-goal in a single assertion set: the tailer reports a truncated
		// tail, holds it, and leaves the file exactly as broken as it found it.
		withTempFile((file) => {
			const partial = '{"n":2,"partial":tr';
			writeFileSync(file, "", "utf8");
			const { tailer, c } = watching(file);

			writeFileSync(file, line(1) + partial, "utf8");
			const bytes = readFileSync(file);
			const mtime = statSync(file).mtimeMs;
			for (let i = 0; i < 3; i++) tailer.poll();

			// The complete line is delivered; the tail is held and warned about once.
			expect(c.events).toEqual([{ kind: "append", text: line(1) }, { kind: "truncatedTail", text: partial }]);
			expect(tailer.status().pendingBytes).toBe(partial.length);
			expect(tailer.status().truncatedTails).toBe(1);

			// …and the file is byte-identical: never repaired, never written back.
			expect(readFileSync(file)).toEqual(bytes);
			expect(statSync(file).mtimeMs).toBe(mtime);
		});
	});
});

describe("session switch", () => {
	test("retarget resets the offset, reports the new path, and baselines it", () => {
		withTempFile((file) => {
			const other = `${file}.other`;
			writeFileSync(file, line(1), "utf8");
			writeFileSync(other, '{"other":true}\n', "utf8");
			const { tailer, c } = watching(file);

			tailer.retarget(other);
			expect(c.kinds()).toEqual(["reset"]);
			expect(c.events[0]).toEqual({ kind: "reset", path: other });
			expect(tailer.path).toBe(other);
			expect(tailer.status().readPos).toBe(0);

			// The new file's existing content is a baseline, not an append.
			tailer.poll();
			expect(c.texts()).toEqual([]);
			// …and what arrives after it is.
			writeFileSync(other, '{"other":true}\n{"more":1}\n', "utf8");
			tailer.poll();
			expect(c.texts()).toEqual(['{"more":1}\n']);
		});
	});

	test("retargeting the same path is a no-op, not a reset", () => {
		withTempFile((file) => {
			writeFileSync(file, line(1), "utf8");
			const { tailer, c } = watching(file);
			tailer.retarget(file);
			expect(c.events).toEqual([]);
		});
	});

	test("a held partial does not leak across a retarget", () => {
		withTempFile((file) => {
			const other = `${file}.other`;
			writeFileSync(file, line(1), "utf8");
			const { tailer, c } = watching(file);

			writeFileSync(file, line(1) + '{"half":tr', "utf8");
			tailer.poll();
			expect(c.kinds()).toContain("truncatedTail");
			expect(tailer.status().pendingBytes).toBe('{"half":tr'.length);

			writeFileSync(other, "complete\n", "utf8");
			tailer.retarget(other);
			tailer.poll(); // baseline of the new file
			writeFileSync(other, "complete\nfinished\n", "utf8");
			tailer.poll();
			// Only the new file's line arrives; the abandoned partial is gone.
			expect(c.texts()).toEqual(["finished\n"]);
			expect(tailer.status().pendingBytes).toBe(0);
		});
	});
});

describe("a file that disappears", () => {
	test("one that was there and went away reports missing", () => {
		withTempFile((file) => {
			writeFileSync(file, line(1), "utf8");
			const { tailer, c } = watching(file);

			rmSync(file);
			tailer.poll();
			expect(c.kinds()).toEqual(["missing"]);
			expect(c.events[0]).toEqual({ kind: "missing", path: file });

			// It comes back: a fresh baseline, not a replay of the old offset.
			writeFileSync(file, line(9), "utf8");
			tailer.poll();
			expect(c.texts()).toEqual([]);
			writeFileSync(file, line(9) + line(10), "utf8");
			tailer.poll();
			expect(c.texts()).toEqual([line(10)]);
		});
	});
});

describe("start/stop", () => {
	test("start installs the injected watcher once; stop removes it; both are idempotent", () => {
		withTempFile((file) => {
			writeFileSync(file, "", "utf8");
			let installed = 0;
			let torn = 0;
			const tailer = createTailer(file, () => {}, {
				watch: () => {
					installed++;
					return () => {
						torn++;
					};
				},
			});
			tailer.start();
			tailer.start(); // already running: no second watcher
			expect(installed).toBe(1);
			tailer.stop();
			tailer.stop(); // already stopped: no throw
			expect(torn).toBe(1);
		});
	});

	test("the default watch effect installs and tears down against a real file", () => {
		withTempFile((file) => {
			writeFileSync(file, "", "utf8");
			const tailer = createTailer(file, () => {});
			tailer.start();
			expect(typeof tailer.status().path).toBe("string");
			tailer.stop();
		});
	});

	test("a watcher callback in flight after stop reports nothing; start re-arms", () => {
		withTempFile((file) => {
			writeFileSync(file, line(1), "utf8");
			const c = collector();
			const callbacks: (() => void)[] = [];
			const tailer = createTailer(file, c.on, { watch: (_path, onChange) => { callbacks.push(onChange); return () => {}; } });
			tailer.start();
			tailer.poll(); // baseline
			c.events.length = 0;
			tailer.stop();
			appendFileSync(file, line(2), "utf8");
			callbacks[0]!(); // stale in-flight callback after stop
			expect(c.events).toEqual([]);
			tailer.start();
			callbacks[callbacks.length - 1]!();
			expect(c.texts()).toEqual([line(2)]);
		});
	});
});

describe("multi-byte content", () => {
	test("a transcript with non-ASCII splits on bytes, not characters", () => {
		withTempFile((file) => {
			const first = '{"text":"héllo → \u4e16\u754c"}\n';
			writeFileSync(file, "", "utf8");
			const { tailer, c } = watching(file);

			// One write carrying a complete line plus a partial that ends mid-character.
			// The split point is found in byte space, so the multi-byte text survives.
			writeFileSync(file, first + '{"text":"\u4e16\u754c', "utf8");
			tailer.poll();
			expect(c.texts()).toEqual([first]);
			expect(tailer.status().pendingBytes).toBe(Buffer.byteLength('{"text":"\u4e16\u754c', "utf8"));

			// Finishing the line reassembles it byte-for-byte.
			appendFileSync(file, '"}\n', "utf8");
			tailer.poll();
			expect(c.texts()).toEqual([first, '{"text":"\u4e16\u754c"}\n']);
		});
	});
});
