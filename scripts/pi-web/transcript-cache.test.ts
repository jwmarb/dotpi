/**
 * Tests for scripts/pi-web/transcript-cache.ts — the W7 fix: one parse per
 * transcript per growth, not one per request.
 *
 * Real temp files, hand-driven polls (the tailer suite's technique): nothing here
 * depends on `fs.watch` timing, which is what would make this flaky on Windows.
 *
 * The contract these pin:
 *
 *   - a quiet transcript is served from the cache — **zero** parses on the second
 *     read (the 32 MB file is not re-parsed per poll);
 *   - an append invalidates, and the next read re-parses and sees the new entry;
 *   - a whole-file rewrite (a compaction, D9) invalidates too, and REPORTS, so the
 *     daemon can fan an SSE event out;
 *   - a file that does not exist is "no transcript yet", never a throw;
 *   - `prune` follows the snapshot (memory does not grow with every session ever
 *     listed) and `stop` drops the tailers.
 *
 * Run from the repo root: `bun test scripts/pi-web/transcript-cache.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseTranscript } from "../../agent/extensions/lib/analytics.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { activeBranch } from "./branch.js";
import { createTranscriptCache } from "./transcript-cache.js";
import type { TranscriptGrowth } from "./transcript-cache.js";

/** One JSONL line per entry, so "the file grew" is measurable. */
const line = (n: number): string => `${JSON.stringify({ timestamp: "2026-12-17T00:00:00.000Z", id: `e${n}`, parentId: n === 0 ? null : `e${n - 1}`, type: "message", message: { role: "user", content: [{ type: "text", text: `m${n}` }] } })}\n`;

function withTempFile<T>(fn: (file: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-cache-"));
	try {
		return fn(join(dir, "session.jsonl"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The cache over a counting `parse`, driven by hand (no fs.watch). */
function harness(file: string) {
	const growth: TranscriptGrowth[] = [];
	let parses = 0;
	let teardowns = 0;
	const cache = createTranscriptCache(
		{
			parse: (path): readonly TranscriptEntry[] => {
				parses++;
				return activeBranch(parseTranscript(path)); // throws on a missing file, like the real reader
			},
			tailer: { watch: () => () => {
				teardowns++;
			} },
		},
		(g) => growth.push(g),
	);
	return { cache, growth, parses: () => parses, teardowns: () => teardowns };
}

describe("transcript-cache (W7: cached parse, invalidated by growth)", () => {
	test("surface contract: the cache exposes exactly branch, poll, prune, stop", () => {
		withTempFile((file) => {
			const h = harness(file);
			expect(Object.keys(h.cache).sort()).toEqual(["branch", "poll", "prune", "stop"]);
		});
	});

	test("a quiet transcript parses ONCE — the second read is served from the cache", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0) + line(1), "utf8");
			const h = harness(file);
			const first = h.cache.branch(file);
			expect(first.length).toBeGreaterThan(0);
			expect(h.parses()).toBe(1);
			// Five more reads of an unchanged file: no parse each time.
			for (let i = 0; i < 5; i++) expect(h.cache.branch(file).length).toBe(first.length);
			expect(h.parses()).toBe(1);
		});
	});

	test("an append invalidates: the next read re-parses and sees the new entry", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0), "utf8");
			const h = harness(file);
			const before = h.cache.branch(file);
			expect(before.length).toBe(1);
			appendFileSync(file, line(1), "utf8");
			const after = h.cache.branch(file); // polls → the tailer sees growth → dirty → re-parse
			expect(after.length).toBe(2);
			expect(h.parses()).toBe(2);
			expect(h.growth.map((g) => g.kind)).toEqual(["append"]);
			expect(h.growth[0]!.path).toBe(file);
		});
	});

	test("a whole-file rewrite (a compaction, D9) invalidates AND reports", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0) + line(1) + line(2), "utf8");
			const h = harness(file);
			expect(h.cache.branch(file).length).toBe(3);
			// Compaction: the file is replaced with something smaller.
			writeFileSync(file, line(9), "utf8");
			const after = h.cache.branch(file);
			expect(after.length).toBe(1);
			expect(h.parses()).toBe(2);
			expect(h.growth.map((g) => g.kind)).toContain("rewrite");
		});
	});

	test("a missing transcript is 'no transcript yet', never a throw — and is retried once it appears", () => {
		withTempFile((file) => {
			const h = harness(file);
			expect(h.cache.branch(file)).toEqual([]); // pi creates the file lazily (protocol §4.5)
			writeFileSync(file, line(0), "utf8");
			expect(h.cache.branch(file).length).toBe(1); // the appearance is a growth: re-derive
		});
	});

	test("poll() sweeps every watched path cheaply and still reports growth", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0), "utf8");
			const h = harness(file);
			h.cache.branch(file);
			appendFileSync(file, line(1), "utf8");
			h.cache.poll(); // the daemon's request path: no read of the branch itself
			expect(h.growth.map((g) => g.kind)).toEqual(["append"]);
			expect(h.parses()).toBe(1); // poll does not parse — the next branch() does
			expect(h.cache.branch(file).length).toBe(2);
			expect(h.parses()).toBe(2);
		});
	});

	test("W2: the tailer is STARTED with the entry — growth is push-driven, not request-polled", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0), "utf8");
			const growth: TranscriptGrowth[] = [];
			const watchers: (() => void)[] = [];
			let teardowns = 0;
			const cache = createTranscriptCache(
				{
					parse: (path): readonly TranscriptEntry[] => activeBranch(parseTranscript(path)),
					// The fake watcher captures the derivation callback: `start()` arms it
					// at entry creation, and the test fires it by hand (the tailer suite's
					// technique — no fs.watch timing).
					tailer: {
						watch: (_path, onChange) => {
							watchers.push(onChange);
							return () => {
								teardowns++;
							};
						},
					},
				},
				(g) => growth.push(g),
			);
			cache.branch(file); // entry creation: the tailer is started, the watcher armed
			expect(watchers.length).toBe(1);
			expect(growth).toHaveLength(0); // the first sight is the silent baseline (the tailer's own rule)
			appendFileSync(file, line(1), "utf8");
			watchers[0]!(); // fs.watch fired — the derivation runs with NO poll()/branch() call
			expect(growth.map((g) => g.kind)).toEqual(["append"]); // push-driven: the daemon fans the SSE event out
			expect(growth[0]!.path).toBe(file);
			cache.prune([]); // the entry leaves the snapshot: the tailer is torn down with it
			expect(teardowns).toBe(1);
		});
	});

	test("prune follows the snapshot; stop drops the tailers", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0), "utf8");
			const h = harness(file);
			h.cache.branch(file);
			expect(h.cache.prune([file])).toBe(0); // still tracked
			expect(h.cache.prune([])).toBe(1); // gone from the snapshot: dropped
			// A pruned path is re-watched from scratch on the next read (baseline, no replay).
			expect(h.cache.branch(file).length).toBe(1);
			expect(h.teardowns()).toBe(1); // the pruned entry's tailer was torn down with it
			h.cache.stop();
			expect(h.teardowns()).toBe(2); // stop tore down the remaining entry's tailer
			expect(h.cache.prune([])).toBe(0); // stop cleared the entry map: nothing left to evict
			h.cache.stop(); // idempotent
			expect(h.teardowns()).toBe(2); // the second stop tears nothing down again
		});
	});

	test("an onGrowth that throws cannot take the read path down", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0), "utf8");
			let parses = 0;
			const cache = createTranscriptCache(
				{
					parse: (path): readonly TranscriptEntry[] => {
						parses++;
						readFileSync(path, "utf8"); // throws on a missing file, like the real reader
						return [];
					},
					tailer: { watch: () => () => {} },
				},
				() => {
					throw new Error("a fan-out that throws");
				},
			);
			cache.branch(file);
			appendFileSync(file, line(1), "utf8");
			expect(() => cache.branch(file)).not.toThrow();
			expect(parses).toBe(2);
		});
	});

	test("a stale tailer callback after prune does not resurrect the entry or fire growth", () => {
		withTempFile((file) => {
			writeFileSync(file, line(0), "utf8");
			const growth: TranscriptGrowth[] = [];
			const watchers: (() => void)[] = [];
			const cache = createTranscriptCache(
				{
					parse: (path): readonly TranscriptEntry[] => activeBranch(parseTranscript(path)),
					tailer: { watch: (_path, onChange) => { watchers.push(onChange); return () => {}; } },
				},
				(g) => growth.push(g),
			);
			cache.branch(file);
			expect(watchers).toHaveLength(1);
			cache.prune([]); // snapshot dropped the path; tailer torn down
			appendFileSync(file, line(1), "utf8");
			watchers[0]!(); // a callback already in flight from the stopped tailer
			expect(growth).toHaveLength(0);
			expect(cache.prune([])).toBe(0); // no entry was recreated by the stale callback
		});
	});
});