/**
 * Tests for scripts/pi-web/branch.ts — D9's active-branch walk.
 *
 * The plan's fixtures, plus the two properties the real corpus forced into the
 * contract:
 *
 *   - an entry with no `id` is unreachable, so it is not in any branch;
 *   - an entry the parser could not type (`kind:"unknown"`, e.g. a real
 *     `thinking_level_change` record) still carries its tree link, so the walk
 *     **crosses** it — the last case below proves that through
 *     `parseTranscript` over a real temp file, which is the joint pin on step 8
 *     (the widened union) and step 9 (the walk that consumes it).
 *
 * Run from the repo root: `bun test scripts/pi-web/branch.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseTranscript } from "../../agent/extensions/lib/analytics.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { activeBranch, capTail, compactionBoundaryIndex, lastLeafId } from "./branch.js";

const TS = "2026-12-17T00:00:00.000Z";
const tsAt = (n: number): string => `2026-12-17T00:00:${String(n).padStart(2, "0")}.000Z`;

/** A user message at `id`, parented on `parentId` (omitted = a root). */
const msg = (id: string, parentId: string | undefined, text: string): TranscriptEntry => ({
	kind: "message",
	ts: TS,
	role: "user",
	text,
	...(id === undefined ? {} : { id }),
	...(parentId === undefined ? {} : { parentId }),
});

const ids = (branch: readonly TranscriptEntry[]): string[] => branch.map((e) => e.id!);

describe("lastLeafId", () => {
	test("the last entry carrying an id — a positional leaf, not a graph leaf", () => {
		// The `session` entry is never referenced as a parent, so a graph-theoretic
		// "node with no children" would name it and every transcript would read from
		// the wrong end. Measured: the last id-bearing entry is the true leaf in
		// 83/83 real session files.
		const entries: TranscriptEntry[] = [
			{ kind: "session", ts: TS, id: "root", cwd: "/x" },
			msg("a", "root", "first"),
			msg("b", "a", "second"),
		];
		expect(lastLeafId(entries)).toBe("b");
	});

	test("no id anywhere yields undefined, and the walk renders nothing", () => {
		// Every line malformed, or a file pi has not written to yet.
		const entries: TranscriptEntry[] = [{ kind: "unknown", line: "{not json" }];
		expect(lastLeafId(entries)).toBeUndefined();
		expect(activeBranch(entries)).toEqual([]);
		expect(activeBranch([])).toEqual([]);
	});
});

describe("activeBranch", () => {
	test("two siblings off one parent: only the leaf's branch returns", () => {
		// `abandoned` is the branch the owner forked away from. It stays in the file
		// and must never render (D9).
		const entries: TranscriptEntry[] = [
			{ kind: "session", ts: TS, id: "root", cwd: "/x" },
			msg("shared", "root", "the shared parent"),
			msg("abandoned", "shared", "text that was branched away"),
			msg("active", "shared", "the branch we are on"),
			msg("leaf", "active", "the newest entry"),
		];
		const branch = activeBranch(entries);
		expect(ids(branch)).toEqual(["root", "shared", "active", "leaf"]);
		expect(branch.some((e) => e.id === "abandoned")).toBe(false);
	});

	test("an explicit leafId selects the other branch, and an unknown leaf yields []", () => {
		const entries: TranscriptEntry[] = [
			{ kind: "session", ts: TS, id: "root", cwd: "/x" },
			msg("shared", "root", "parent"),
			msg("abandoned", "shared", "the old branch"),
			msg("active", "shared", "the current one"),
		];
		expect(ids(activeBranch(entries, "abandoned"))).toEqual(["root", "shared", "abandoned"]);
		// A leaf that is not in the file must not fall back to the newest branch:
		// showing a different conversation than the one asked for is the failure.
		expect(activeBranch(entries, "no-such-id")).toEqual([]);
	});

	test("model_change, custom and tool_result entries survive the walk", () => {
		// The renderer needs these (the model picker is verified from `model_change`,
		// D10), and none of them is a `message` — the walk is on the tree, not on a
		// filter.
		const entries: TranscriptEntry[] = [
			{ kind: "session", ts: TS, id: "root", cwd: "/x" },
			msg("m1", "root", "hi"),
			{ kind: "model_change", ts: tsAt(1), id: "mc", parentId: "m1", provider: "openrouter", modelId: "qwen4" },
			{ kind: "custom", ts: tsAt(2), id: "cu", parentId: "mc", customType: "note" },
			{ kind: "tool_result", ts: tsAt(3), id: "tr", parentId: "cu", toolCallId: "call_1" },
			msg("m2", "tr", "done"),
		];
		expect(ids(activeBranch(entries))).toEqual(["root", "m1", "mc", "cu", "tr", "m2"]);
		expect(activeBranch(entries).map((e) => e.kind)).toEqual(["session", "message", "model_change", "custom", "tool_result", "message"]);
	});

	test("an orphan parentId terminates the walk without throwing", () => {
		// A partial slice, or a file whose parent was pruned: the chain stops where it
		// stops, and the caller gets the resolvable prefix — here a then b, in branch
		// order, with `missing-parent` simply absent.
		const entries: TranscriptEntry[] = [msg("a", "missing-parent", "top"), msg("b", "a", "child")];
		expect(ids(activeBranch(entries))).toEqual(["a", "b"]);
		expect(activeBranch(entries)).toEqual([entries[0], entries[1]]);
	});
	test("a cycle terminates — an unguarded walk would spin in the daemon", () => {
		// Corrupt ids pointing at each other. The assertion is termination and
		// membership, not an order: which of the two comes first is an artifact of
		// where the walk happened to start, and a cycle has no root to order from.
		const entries: TranscriptEntry[] = [msg("x", "y", "mutually parented"), msg("y", "x", "on a corrupt file")];
		const branch = ids(activeBranch(entries));
		expect(branch).toEqual(["x", "y"]); // leaf y → parent x → y already seen → stop
		expect(new Set(branch).size).toBe(2);
	});
	test("an entry with no id is in no branch", () => {
		// A line that failed to parse has no link, so nothing can reach it. Dropping
		// it matches the parser's own contract for malformed lines.
		const entries: TranscriptEntry[] = [
			msg("a", undefined, "root"),
			{ kind: "unknown", line: '{"truncated":tru' },
			msg("b", "a", "child"),
		];
		expect(ids(activeBranch(entries))).toEqual(["a", "b"]);
	});

	test("a branch is a fresh array — the caller's entries are not mutated", () => {
		const entries: TranscriptEntry[] = [msg("a", undefined, "root"), msg("b", "a", "child")];
		const before = ids(entries);
		activeBranch(entries);
		expect(ids(entries)).toEqual(before);
		expect(activeBranch(entries)).not.toBe(entries);
	});
});

describe("compactionBoundaryIndex", () => {
	test("a compaction entry yields a boundary, and everything before it is pre-compaction", () => {
		const branch = activeBranch([
			msg("a", undefined, "oldest"),
			msg("b", "a", "pre-compaction text the owner was told is summarised away"),
			{ kind: "compaction", ts: tsAt(1), id: "c1", parentId: "b" },
			msg("d", "c1", "post-compaction"),
		]);
		const boundary = compactionBoundaryIndex(branch);
		expect(boundary).toBe(2);
		expect(branch.slice(0, boundary).map((e) => e.id)).toEqual(["a", "b"]);
		expect(branch[boundary]!.kind).toBe("compaction");
	});

	test("the LAST compaction wins — the most recent boundary is the live one", () => {
		const branch = activeBranch([
			msg("a", undefined, "oldest"),
			{ kind: "compaction", ts: tsAt(1), id: "c1", parentId: "a" },
			msg("b", "c1", "middle"),
			{ kind: "compaction", ts: tsAt(2), id: "c2", parentId: "b" },
			msg("c", "c2", "newest"),
		]);
		expect(compactionBoundaryIndex(branch)).toBe(3);
	});

	test("a branch with no compaction has no boundary", () => {
		expect(compactionBoundaryIndex(activeBranch([msg("a", undefined, "x"), msg("b", "a", "y")]))).toBe(-1);
		expect(compactionBoundaryIndex([])).toBe(-1);
	});

	test("the boundary is computed on the full branch, before the cap cuts it", () => {
		// The documented order: capTail first and the marker silently disappears from
		// a transcript that demonstrably compacted.
		const branch = activeBranch([
			msg("a", undefined, "pre"),
			{ kind: "compaction", ts: tsAt(1), id: "c1", parentId: "a" },
			msg("b", "c1", "post"),
		]);
		expect(compactionBoundaryIndex(branch)).toBe(1);
		expect(compactionBoundaryIndex(capTail(branch, 1))).toBe(-1);
	});
});

describe("capTail", () => {
	const branch = activeBranch(
		Array.from({ length: 5 }, (_, i) => msg(`e${i}`, i === 0 ? undefined : `e${i - 1}`, `entry ${i}`)),
	);

	test("keeps the newest N entries, in branch order", () => {
		expect(ids(capTail(branch, 3))).toEqual(["e2", "e3", "e4"]);
	});

	test("a cap at or above the length is the whole branch, copied", () => {
		expect(ids(capTail(branch, 5))).toEqual(ids(branch));
		expect(ids(capTail(branch, 99))).toEqual(ids(branch));
		expect(capTail(branch, 5)).not.toBe(branch);
	});

	test("a non-positive cap yields nothing — an unbounded payload is the failure", () => {
		expect(capTail(branch, 0)).toEqual([]);
		expect(capTail(branch, -1)).toEqual([]);
	});

	test("the cut is detectable from the lengths alone", () => {
		const capped = capTail(branch, 2);
		expect(branch.length > capped.length).toBe(true);
		expect(capTail(branch, 5).length < branch.length).toBe(false);
	});
});

describe("the walk over a real parsed transcript", () => {
	test("an un-typed entry (thinking_level_change) is a link-bearing parent", () => {
		// Measured on all 83 real session files: every entry type carries an `id`,
		// including the ones outside the parser's union. Those land as
		// `{kind:"unknown", …, id, parentId}`, so the walk must CROSS them — a walk
		// that stopped at the first entry it could not name would truncate every
		// real transcript at its first thinking-level change (108 of them in the
		// corpus, 42.5% of entries reachable if it did, vs 99.6% when it does not).
		const dir = mkdtempSync(join(tmpdir(), "pi-web-branch-"));
		try {
			const file = join(dir, "session.jsonl");
			writeFileSync(
				file,
				[
					JSON.stringify({ type: "session", timestamp: TS, id: "root", cwd: "/x" }),
					// A `message` record nests its body under `message` (mapMessage), and
					// carries the tree link at the top level.
					JSON.stringify({ type: "message", timestamp: tsAt(1), id: "m1", parentId: "root", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
					// Outside the union → `unknown`, and an intermediate parent on the chain.
					JSON.stringify({ type: "thinking_level_change", timestamp: tsAt(2), id: "tlc", parentId: "m1", thinkingLevel: "high" }),
					JSON.stringify({ type: "message", timestamp: tsAt(3), id: "m2", parentId: "tlc", message: { role: "assistant", content: [{ type: "text", text: "yo" }] } }),
					// A half-written last line: the parser's `unknown` with no link.
					'{"type":"message","timestamp":"2026-12-17T00:00:04.000Z","id":"m3","parentId":"m2","message":{"role":"user","content":[{"type":"text","tex',
				].join("\n") + "\n",
				"utf8",
			);
			const entries = parseTranscript(file);
			expect(entries.map((e) => e.kind)).toEqual(["session", "message", "unknown", "message", "unknown"]);
			// The truncated tail has no id, so the leaf is the entry before it.
			expect(ids(activeBranch(entries))).toEqual(["root", "m1", "tlc", "m2"]);
			expect(entries[2]!.kind).toBe("unknown");
			expect(entries[2]!.id).toBe("tlc");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// Shared fixtures (fixtures/branch.json) — the same checked-in JSON the SPA
// suite (view-model.test.ts) reads; test-only, never fetched or built.
// ---------------------------------------------------------------------------

const bFixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "branch.json"), "utf8")) as {
	_source: string;
	entries: TranscriptEntry[];
	leafId: string;
	expectedActiveIds: string[];
	expectedCompactionIndex: number;
	cap: number;
	expectedCappedIds: string[];
};

describe("shared fixtures: fixtures/branch.json", () => {
	test("the fixture leaf is the positional leaf, and the walk from it is the expected branch", () => {
		expect(lastLeafId(bFixture.entries)).toBe(bFixture.leafId);
		expect(ids(activeBranch(bFixture.entries, bFixture.leafId))).toEqual(bFixture.expectedActiveIds);
		// Omitting leafId reads from lastLeafId — the same branch, no second walk.
		expect(ids(activeBranch(bFixture.entries))).toEqual(bFixture.expectedActiveIds);
		// The abandoned sibling is in the file and never renders (D9).
		const abandoned = bFixture.entries.find((e) => e.id === "abandoned");
		expect(abandoned).toBeDefined();
		expect(ids(activeBranch(bFixture.entries))).not.toContain("abandoned");
	});

	test("the compaction boundary is the fixture's index on the FULL branch", () => {
		const branch = activeBranch(bFixture.entries, bFixture.leafId);
		expect(compactionBoundaryIndex(branch)).toBe(bFixture.expectedCompactionIndex);
		expect(branch[bFixture.expectedCompactionIndex]!.kind).toBe("compaction");
	});

	test("capTail keeps the fixture's capped tail, in branch order", () => {
		const branch = activeBranch(bFixture.entries, bFixture.leafId);
		const capped = capTail(branch, bFixture.cap);
		expect(ids(capped)).toEqual(bFixture.expectedCappedIds);
		expect(branch.length > capped.length).toBe(true); // the cut is detectable from the lengths
	});
});
