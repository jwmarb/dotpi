/**
 * Pure `formatLsEntries` (planner step 5): the remote `ls` formatter copied
 * from pi's successful-metadata behaviour in `dist/core/tools/ls.js` —
 * case-insensitive sorting, `/` suffix from `isDir`, dotfiles included,
 * `(empty directory)` with `details: undefined`, entry-limit and byte-
 * truncation notices — with no I/O, no `stat`, and no operations adapter.
 *
 * Run from the repo root: `bun test agent/extensions/pi-remote/ls.test.ts`
 */
import { describe, expect, test } from "bun:test";

import type { ReaddirEntry } from "../lib/remote-protocol.js";

import { formatLsEntries } from "./ls.js";

function entry(name: string, isDir = false): ReaddirEntry {
	return { name, isDir };
}

function textOf(result: ReturnType<typeof formatLsEntries>): string {
	expect(result.content).toHaveLength(1);
	expect(result.content[0].type).toBe("text");
	return (result.content[0] as { type: "text"; text: string }).text;
}

describe("formatLsEntries", () => {
	test("sorts case-insensitively and suffixes directories with /", () => {
		const result = formatLsEntries([entry("dir", true), entry("beta"), entry("Alpha")], undefined);

		expect(textOf(result)).toBe("Alpha\nbeta\ndir/");
		expect(result.details).toBeUndefined();
	});

	test("includes dotfiles", () => {
		const result = formatLsEntries([entry("zeta"), entry(".hidden"), entry("alpha")], undefined);

		expect(textOf(result)).toBe(".hidden\nalpha\nzeta");
		expect(result.details).toBeUndefined();
	});

	test("empty input yields (empty directory) with details undefined", () => {
		const result = formatLsEntries([], undefined);

		expect(result).toEqual({ content: [{ type: "text", text: "(empty directory)" }], details: undefined });
	});

	test("limit 2 keeps the first two sorted entries and reports the entry limit", () => {
		const result = formatLsEntries(
			[entry("delta"), entry("Alpha"), entry("dir", true), entry("beta")],
			2,
		);

		expect(textOf(result)).toBe("Alpha\nbeta\n\n[2 entries limit reached. Use limit=4 for more]");
		expect(result.details?.entryLimitReached).toBe(2);
		expect(result.details?.truncation).toBeUndefined();
	});

	test("exactly at the limit produces no entry-limit notice", () => {
		const result = formatLsEntries([entry("beta"), entry("Alpha")], 2);

		expect(textOf(result)).toBe("Alpha\nbeta");
		expect(result.details).toBeUndefined();
	});

	test("undefined limit defaults to 500 entries", () => {
		const entries = Array.from({ length: 501 }, (_, i) => entry(`file-${String(i).padStart(3, "0")}`));

		const result = formatLsEntries(entries, undefined);

		const text = textOf(result);
		expect(text.split("\n")).toHaveLength(502); // 500 entries, a blank line, and the notice
		expect(text.endsWith("\n\n[500 entries limit reached. Use limit=1000 for more]")).toBe(true);
		expect(text.split("\n")[499]).toBe("file-499");
		expect(result.details?.entryLimitReached).toBe(500);
	});

	test("zero and negative limits clamp to one entry", () => {
		for (const limit of [0, -3]) {
			const result = formatLsEntries([entry("beta"), entry("Alpha")], limit);
			expect(textOf(result)).toBe("Alpha\n\n[1 entries limit reached. Use limit=2 for more]");
			expect(result.details?.entryLimitReached).toBe(1);
		}
	});

	test("fractional limits floor before enforcing the entry cap", () => {
		const result = formatLsEntries([entry("delta"), entry("Alpha"), entry("beta")], 2.9);

		expect(textOf(result)).toBe("Alpha\nbeta\n\n[2 entries limit reached. Use limit=4 for more]");
		expect(result.details?.entryLimitReached).toBe(2);
	});
	test("NaN and non-finite limits fall back to the default 500", () => {
		for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const entries = Array.from({ length: 501 }, (_, i) => entry(`file-${String(i).padStart(3, "0")}`));
			const result = formatLsEntries(entries, limit);
			expect(textOf(result).endsWith("\n\n[500 entries limit reached. Use limit=1000 for more]")).toBe(true);
			expect(result.details?.entryLimitReached).toBe(500);
		}
	});

	test("a name over DEFAULT_MAX_BYTES truncates with pi's byte-limit notice", () => {
		const result = formatLsEntries([entry("a".repeat(60_000))], undefined);

		expect(textOf(result)).toBe("\n\n[50.0KB limit reached]");
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(result.details?.truncation?.firstLineExceedsLimit).toBe(true);
		expect(result.details?.entryLimitReached).toBeUndefined();
	});

	test("does not mutate the input array", () => {
		const input: ReaddirEntry[] = [entry("dir", true), entry("beta"), entry("Alpha")];
		const snapshot = input.map((e) => ({ ...e }));

		formatLsEntries(input, 2);

		expect(input).toEqual(snapshot);
	});
});
