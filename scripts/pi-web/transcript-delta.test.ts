/**
 * Tests for scripts/pi-web/transcript-delta.ts — incremental transcript deltas
 * over the existing authenticated SSE channel (Task 4).
 *
 * The contract these pin:
 *
 *   - a pure prefix extension is an append suffix (`reset: false`);
 *   - any non-prefix change, a missing stable `id`, or a rewrite is a reset
 *     with no suffix entries (the client refetches instead of merging);
 *   - `prime` records what `/api/transcript` just served and emits nothing;
 *   - a repeated growth with an unchanged branch emits no duplicate;
 *   - baselines are tracked per path.
 *
 * Run from the repo root: `bun test scripts/pi-web/transcript-delta.test.ts`
 */
import { describe, expect, test } from "bun:test";

import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { branchDelta, createTranscriptDeltaTracker } from "./transcript-delta.js";
import type { TranscriptGrowth } from "./transcript-cache.js";

const entry = (id: string, parentId: string | null, text = id): TranscriptEntry =>
	({ kind: "message", ts: "t", role: "user", text, id, parentId }) as TranscriptEntry;

const noId = (parentId: string | null): TranscriptEntry =>
	({ kind: "message", ts: "t", role: "user", text: "no-id" }) as TranscriptEntry;

describe("branchDelta — common-prefix comparison by stable id and parentId", () => {
	test("a pure prefix extension returns only the suffix, reset: false", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const c = entry("c", "b");
		expect(branchDelta([a, b], [a, b, c])).toEqual({ entries: [c], reset: false });
	});

	test("an identical branch returns no entries and no reset", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		expect(branchDelta([a, b], [a, b])).toEqual({ entries: [], reset: false });
	});

	test("an empty previous branch appends the whole next branch", () => {
		const a = entry("a", null);
		expect(branchDelta([], [a])).toEqual({ entries: [a], reset: false });
	});

	test("a divergent entry resets with no suffix entries", () => {
		expect(branchDelta([entry("a", null), entry("b", "a")], [entry("a", null), entry("c", "a")])).toEqual({ entries: [], reset: true });
	});

	test("a shortened branch resets", () => {
		expect(branchDelta([entry("a", null), entry("b", "a")], [entry("a", null)])).toEqual({ entries: [], reset: true });
	});

	test("a branch switch (different root) resets", () => {
		expect(branchDelta([entry("a", null), entry("b", "a")], [entry("x", null), entry("y", "x")])).toEqual({ entries: [], reset: true });
	});

	test("the same id with a different parentId is not a prefix match", () => {
		expect(branchDelta([entry("a", null)], [entry("a", "other")])).toEqual({ entries: [], reset: true });
	});

	test("a compaction that replaces earlier entries resets", () => {
		const compaction: TranscriptEntry = { kind: "compaction", ts: "t", id: "c1", parentId: "a" };
		expect(branchDelta([entry("a", null), entry("b", "a"), entry("d", "b")], [entry("a", null), compaction])).toEqual({ entries: [], reset: true });
	});

	test("a missing stable id in the prefix resets", () => {
		expect(branchDelta([noId(null), entry("b", null)], [noId(null), entry("b", null), entry("c", "b")])).toEqual({ entries: [], reset: true });
	});

	test("a missing stable id in the suffix resets", () => {
		expect(branchDelta([entry("a", null)], [entry("a", null), noId("a")])).toEqual({ entries: [], reset: true });
	});
});

describe("createTranscriptDeltaTracker — one baseline per path", () => {
	function harness(initial: readonly TranscriptEntry[]) {
		let current: readonly TranscriptEntry[] = initial;
		const tracker = createTranscriptDeltaTracker(() => current);
		return {
			tracker,
			set(next: readonly TranscriptEntry[]): void {
				current = next;
			},
		};
	}

	test("prime emits no delta; a repeated growth with an unchanged branch emits no duplicate", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const { tracker } = harness([a, b]);
		expect(tracker.prime("s.jsonl", [a, b])).toBeUndefined();
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
	});

	test("growth after prime returns the append suffix and updates the baseline", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const c = entry("c", "b");
		const { tracker, set } = harness([a, b]);
		tracker.prime("s.jsonl", [a, b]);
		set([a, b, c]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [c], reset: false });
		// The baseline moved: the same growth again is a duplicate, not a second delta.
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
	});

	test("prime re-baselines to what was just served", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const c = entry("c", "b");
		const { tracker, set } = harness([a, b]);
		tracker.prime("s.jsonl", [a, b]);
		set([a, b, c]);
		tracker.prime("s.jsonl", [a, b, c]); // /api/transcript served [a, b, c]
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
	});

	test("a rewrite emits reset: true with no entries, then appends diff against the rewritten branch", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const x = entry("x", null);
		const y = entry("y", "x");
		const { tracker, set } = harness([a, b]);
		tracker.prime("s.jsonl", [a, b]);
		set([x]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "rewrite" })).toEqual({ path: "s.jsonl", kind: "rewrite", entries: [], reset: true });
		set([x, y]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [y], reset: false });
	});

	test("a divergent append resets with no suffix entries", () => {
		const a = entry("a", null);
		const { tracker, set } = harness([a, entry("b", "a")]);
		tracker.prime("s.jsonl", [a, entry("b", "a")]);
		set([a, entry("c", "a")]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
	});

	test("growth before any prime resets (no baseline to diff against) and establishes one", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const { tracker, set } = harness([a]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
		set([a, b]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [b], reset: false });
	});

	test("baselines are independent per path", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		let currentByPath: Record<string, readonly TranscriptEntry[]> = { "one.jsonl": [a], "two.jsonl": [a] };
		const tracker = createTranscriptDeltaTracker((path) => currentByPath[path] ?? []);
		tracker.prime("one.jsonl", [a]);
		currentByPath = { "one.jsonl": [a, b], "two.jsonl": [a] };
		expect(tracker.onGrowth({ path: "one.jsonl", kind: "append" })).toEqual({ path: "one.jsonl", kind: "append", entries: [b], reset: false });
		expect(tracker.onGrowth({ path: "two.jsonl", kind: "append" })).toEqual({ path: "two.jsonl", kind: "append", entries: [], reset: true });
	});
});

describe("review edge cases — compaction, identical growth, prune, capped prime", () => {
	function harness(initial: readonly TranscriptEntry[]) {
		let current: readonly TranscriptEntry[] = initial;
		const tracker = createTranscriptDeltaTracker(() => current);
		return { tracker, set(next: readonly TranscriptEntry[]): void { current = next; } };
	}
	test("an appended compaction resets even when the prefix is intact", () => {
		const compaction: TranscriptEntry = { kind: "compaction", ts: "t", id: "c1", parentId: "b" };
		expect(branchDelta([entry("a", null), entry("b", "a")], [entry("a", null), entry("b", "a"), compaction])).toEqual({ entries: [], reset: true });
	});

	test("identical rewrite growth emits nothing, repeatedly, and a later append still diffs", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const c = entry("c", "b");
		const { tracker, set } = harness([a, b]);
		tracker.prime("s.jsonl", [a, b]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "rewrite" })).toBeUndefined();
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "rewrite" })).toBeUndefined();
		set([a, b, c]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [c], reset: false });
	});

	test("identical missing-ID growth emits nothing, and a missing-ID reset is not repeated", () => {
		const b = entry("b", "a");
		const c = entry("c", "b");
		const { tracker, set } = harness([noId(null), b]);
		tracker.prime("s.jsonl", [noId(null), b]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
		set([noId(null), b, c]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
	});

	test("prime records the exact served (capped) branch, not a re-read of the full branch", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const c = entry("c", "b");
		const { tracker, set } = harness([a, b, c]); // branchOf would return the full branch
		tracker.prime("s.jsonl", [b, c]); // /api/transcript served only the capped tail
		set([a, b, c, entry("d", "c")]);
		// The capped baseline is not a prefix of the full branch: reset, never a
		// suffix computed against a full branch the client never received.
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
	});

	test("prune drops baselines for paths that left the snapshot, keeping live ones", () => {
		const a = entry("a", null);
		const b = entry("b", "a");
		const { tracker, set } = harness([a]);
		tracker.prime("s.jsonl", [a]);
		tracker.prune([]);
		set([a, b]);
		// No baseline survived the prune: reset, not an append against the stale one.
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
		tracker.prime("s.jsonl", [a, b]);
		tracker.prune(["s.jsonl"]);
		set([a, b, entry("c", "b")]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [entry("c", "b")], reset: false });
	});
});

describe("Step 3c — complete-payload comparison, not just id/parentId/kind", () => {
	function harness(initial: readonly TranscriptEntry[]) {
		let current: readonly TranscriptEntry[] = initial;
		const tracker = createTranscriptDeltaTracker(() => current);
		return { tracker, set(next: readonly TranscriptEntry[]): void { current = next; } };
	}
	const noIdText = (text: string, parentId: string | null): TranscriptEntry =>
		({ kind: "message", ts: "t", role: "user", text, parentId }) as TranscriptEntry;

	test("branchDelta: same id/parentId/kind but changed text in the prefix resets", () => {
		expect(branchDelta([entry("a", null, "before")], [entry("a", null, "after")])).toEqual({ entries: [], reset: true });
	});

	test("branchDelta: same id/parentId/kind but changed ts resets", () => {
		const before: TranscriptEntry = { kind: "message", ts: "t1", role: "user", text: "a", id: "a", parentId: null };
		const after: TranscriptEntry = { kind: "message", ts: "t2", role: "user", text: "a", id: "a", parentId: null };
		expect(branchDelta([before], [after])).toEqual({ entries: [], reset: true });
	});

	test("branchDelta: same id/parentId/kind but changed toolCalls resets", () => {
		const before: TranscriptEntry = { kind: "message", ts: "t", role: "assistant", text: "a", id: "a", parentId: null, toolCalls: [{ id: "c1", name: "bash" }] };
		const after: TranscriptEntry = { kind: "message", ts: "t", role: "assistant", text: "a", id: "a", parentId: null, toolCalls: [{ id: "c2", name: "bash" }] };
		expect(branchDelta([before], [after])).toEqual({ entries: [], reset: true });
	});

	test("a rewrite with stable ids but a changed payload resets, then exact repeats stay idempotent", () => {
		const a = entry("a", null, "before");
		const b = entry("b", "a");
		const aChanged = entry("a", null, "after");
		const c = entry("c", "b");
		const { tracker, set } = harness([a, b]);
		tracker.prime("s.jsonl", [a, b]);
		set([aChanged, b]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "rewrite" })).toEqual({ path: "s.jsonl", kind: "rewrite", entries: [], reset: true });
		// Exact repeat of the rewritten branch: no duplicate reset.
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "rewrite" })).toBeUndefined();
		set([aChanged, b, c]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [c], reset: false });
	});

	test("an append whose prefix payload changed resets instead of emitting a suffix", () => {
		const a = entry("a", null, "before");
		const b = entry("b", "a");
		const aChanged = entry("a", null, "after");
		const c = entry("c", "b");
		const d = entry("d", "c");
		const { tracker, set } = harness([a, b]);
		tracker.prime("s.jsonl", [a, b]);
		set([aChanged, b, c]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
		set([aChanged, b, c, d]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [d], reset: false });
	});

	test("a changed missing-ID entry resets, while an exact missing-ID repeat stays idempotent", () => {
		const b = entry("b", "a");
		const c = entry("c", "b");
		const { tracker, set } = harness([noIdText("before", null), b]);
		tracker.prime("s.jsonl", [noIdText("before", null), b]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
		set([noIdText("after", null), b]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
		set([noIdText("after", null), b, c]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toEqual({ path: "s.jsonl", kind: "append", entries: [], reset: true });
	});

	test("exact repeats of a rich-payload entry stay idempotent", () => {
		const rich: TranscriptEntry = { kind: "message", ts: "t", role: "assistant", text: "a", id: "a", parentId: null, usage: { input: 1, output: 2, cacheRead: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false } }, toolCalls: [{ id: "c1", name: "bash", arguments: { command: "ls" } }] };
		const { tracker } = harness([rich]);
		tracker.prime("s.jsonl", [rich]);
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "append" })).toBeUndefined();
		expect(tracker.onGrowth({ path: "s.jsonl", kind: "rewrite" })).toBeUndefined();
	});
});
