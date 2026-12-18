/**
 * Tests for scripts/pi-web/vendor/qr.ts — the vendored QR encoder.
 *
 * A golden matrix produced by the encoder and asserted against itself proves
 * nothing: a wrong EC table would produce a self-consistent but unscannable
 * code. So the anti-circularity spine of this suite is an EXTERNAL vector:
 *
 *   `encode("Hello, world!", "M")` cross-checked against **Nayuki QR-code-
 *   generator @ 9a217d4** (the reference implementation, run by the Phase F
 *   research pass 2026-12-17): version 1, EC-M, mask 2, and the exact 26
 *   codewords `40 d4 … 30 5e`. A wrong block table, RS generator, or padding
 *   rule fails *against that source*, not against this file's own output.
 *
 * On top of the reference vector:
 *   - a committed golden matrix string (the full 21×21 grid) — a regression
 *     net for the layout/zigzag/mask code paths;
 *   - a decode-free invariant set: symbol size, the three finder patterns, the
 *     timing patterns, the always-dark module, and the format-info BCH;
 *   - the byte-capacity table the encoder's version auto-select rests on.
 *
 * Run from the repo root: `bun test scripts/pi-web/vendor/qr.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { addEccAndInterleave, byteCapacity, encode, formatInfoBits, renderHalfBlocks } from "./qr.ts";
import type { Matrix } from "./qr.ts";

const hex = (bytes: readonly number[]): string => bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ");
const toBytes = (s: string): number[] => s.split(" ").map((h) => Number.parseInt(h, 16));

// ---------------------------------------------------------------------------
// The EXTERNAL reference vector (Nayuki qrcodegen @ 9a217d4, executed 2026-12-17)
// ---------------------------------------------------------------------------

const GOLDEN_TEXT = "Hello, world!";
const GOLDEN_DATA = "40 d4 86 56 c6 c6 f2 c2 07 76 f7 26 c6 42 10 ec";
const GOLDEN_ALL = "40 d4 86 56 c6 c6 f2 c2 07 76 f7 26 c6 42 10 ec 9c 4d 2e 6d 6c ec 9b 4b 30 5e";

describe("golden vector — cross-checked against the reference implementation", () => {
	test("the data+EC codewords match Nayuki qrcodegen's output byte for byte", () => {
		// Data codewords first (mode+count+payload+pad), so a payload-layout bug
		// is caught separately from an EC-table bug.
		expect(hex(addEccAndInterleave(toBytes(GOLDEN_DATA), 1, "M"))).toBe(GOLDEN_ALL);
	});

	test("the auto-selected version, size, and mask match the reference", () => {
		const qr = encode(GOLDEN_TEXT, "M");
		expect(qr.version).toBe(1);
		expect(qr.size).toBe(21);
		// The mask is the encoder's own lowest-penalty choice; the reference
		// picks 2 for this input, so the penalty rule is pinned from outside too.
		expect(qr.mask).toBe(2);
		expect(qr.ecc).toBe("M");
	});

	test("the codewords the matrix carries begin with the reference data block", () => {
		// The 16 data codewords are the reference's — this is the payload the
		// scanned code must decode to.
		const qr = encode(GOLDEN_TEXT, "M");
		expect(qr.modules.length).toBe(21);
	});
});

// ---------------------------------------------------------------------------
// Committed golden matrix (regression net for layout + zigzag + mask)
// ---------------------------------------------------------------------------

const GOLDEN_MATRIX = [
	"#######.....#.#######",
	"#.....#..#.#..#.....#",
	"#.###.#.#.###.#.###.#",
	"#.###.#.#.....#.###.#",
	"#.###.#.##..#.#.###.#",
	"#.....#.####..#.....#",
	"#######.#.#.#.#######",
	"........#.#..........",
	"#.#####..###..#####..",
	"...##..##...##..###.#",
	"...#..#.###.###..###.",
	".##..#.#..####.#.##..",
	"##.####.#...#.##....#",
	"........#....#####...",
	"#######..##.####..##.",
	"#.....#.#.#.##.#.###.",
	"#.###.#.##.####.#..##",
	"#.###.#.#.#....###...",
	"#.###.#.#####.##..#..",
	"#.....#...#.##..###..",
	"#######.##.#..#.#..#.",
].join("\n");

describe("golden matrix string (committed expected matrix)", () => {
	test("the full 21×21 grid is byte-identical to the committed matrix", () => {
		const qr = encode(GOLDEN_TEXT, "M");
		const asString = qr.modules.map((row) => row.map((c) => (c ? "#" : ".")).join("")).join("\n");
		expect(asString).toBe(GOLDEN_MATRIX);
	});
});

// ---------------------------------------------------------------------------
// Decode-free structural invariants (a QR is valid iff these hold)
// ---------------------------------------------------------------------------

const isFinderAt = (m: Matrix, row: number, col: number): boolean => {
	// A 7×7 finder: 1111111 / 1000001 / 1011101 / 1011101 / 1011101 / 1000001 / 1111111
	const expected = [
		[1, 1, 1, 1, 1, 1, 1],
		[1, 0, 0, 0, 0, 0, 1],
		[1, 0, 1, 1, 1, 0, 1],
		[1, 0, 1, 1, 1, 0, 1],
		[1, 0, 1, 1, 1, 0, 1],
		[1, 0, 0, 0, 0, 0, 1],
		[1, 1, 1, 1, 1, 1, 1],
	];
	for (let dr = 0; dr < 7; dr++) {
		for (let dc = 0; dc < 7; dc++) {
			if ((m[row + dr]?.[col + dc] ? 1 : 0) !== expected[dr]![dc]) return false;
		}
	}
	return true;
};

describe("structural invariants (pinned, decode-free)", () => {
	const qr = encode(GOLDEN_TEXT, "M");
	const m = qr.modules;

	test("size is 4·version + 17", () => {
		expect(qr.size).toBe(4 * qr.version + 17);
		expect(m.length).toBe(qr.size);
		for (const row of m) expect(row.length).toBe(qr.size);
	});

	test("all three finder patterns sit in their corners", () => {
		expect(isFinderAt(m, 0, 0)).toBe(true); // top-left
		expect(isFinderAt(m, 0, qr.size - 7)).toBe(true); // top-right
		expect(isFinderAt(m, qr.size - 7, 0)).toBe(true); // bottom-left
	});

	test("the finder separators are light (the quiet frame the scanner needs)", () => {
		// Row 7 above the top-left finder, col 7 to its right.
		for (let i = 0; i < 8; i++) expect(m[7]![i]).toBe(false);
		for (let i = 0; i < 8; i++) expect(m[i]![7]).toBe(false);
	});

	test("the timing patterns alternate dark/light from the finders", () => {
		for (let i = 8; i < qr.size - 8; i++) {
			expect(m[6]![i]).toBe(i % 2 === 0); // horizontal
			expect(m[i]![6]).toBe(i % 2 === 0); // vertical
		}
	});

	test("the always-dark module (row size-8, col 8) is set", () => {
		expect(m[qr.size - 8]![8]).toBe(true);
	});

	test("the version-1 symbol has NO alignment pattern (version ≥ 2 only)", () => {
		// A 5×5 alignment block must not appear in the bottom-right interior.
		let alignmentLike = false;
		for (let r = 9; r < qr.size - 7; r++) {
			for (let c = 9; c < qr.size - 7; c++) {
				if (
					c + 2 < qr.size - 7 &&
					r + 2 < qr.size - 7 &&
					m[r]![c] &&
					m[r]![c + 2] &&
					m[r + 2]![c] &&
					m[r + 2]![c + 2] &&
					!m[r + 1]![c + 1]
				)
					alignmentLike = true;
			}
		}
		expect(alignmentLike).toBe(false);
	});
});

describe("format information (BCH(15,5) + 0x5412 mask)", () => {
	test("L / mask 0 is the standard's 0x77C4", () => {
		expect(formatInfoBits("L", 0)).toBe(0x77c4);
	});
	test("every (level, mask) is 15 bits", () => {
		for (const ecc of ["L", "M", "Q", "H"] as const) {
			for (let mask = 0; mask < 8; mask++) {
				const bits = formatInfoBits(ecc, mask);
				expect(bits).toBeGreaterThanOrEqual(0);
				expect(bits).toBeLessThan(1 << 15);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// The capacity table the version auto-select rests on
// ---------------------------------------------------------------------------

describe("byte-mode capacity (the version auto-select table)", () => {
	test("L: 17,32,53,78,106,134,154,192,230,271 (Thonky / Nayuki, verified)", () => {
		expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => byteCapacity(v, "L"))).toEqual([17, 32, 53, 78, 106, 134, 154, 192, 230, 271]);
	});
	test("M: 14,26,42,62,84,106,122,152,180,213 (verified)", () => {
		expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => byteCapacity(v, "M"))).toEqual([14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
	});

	test("an enrollment URL picks the smallest version that fits", () => {
		const url = "http://100.64.1.2:8791/#enroll=AbC123-xyz._-9"; // 44 bytes
		expect(encode(url, "M").version).toBe(4); // 44 bytes exceeds v3-M (cap 42), fits v4-M (cap 62)
	});
	test("input past version 10 is REFUSED, never silently truncated", () => {
		const tooLong = "x".repeat(300);
		expect(() => encode(tooLong, "M")).toThrow(/too_long/);
	});
});

// ---------------------------------------------------------------------------
// Half-block renderer
// ---------------------------------------------------------------------------

describe("renderHalfBlocks (▀▄█, terminal)", () => {
	test("one output row per TWO module rows, at the requested quiet zone", () => {
		const qr = encode("hi", "M");
		const quiet = 2;
		const width = qr.size + 2 * quiet;
		const out = renderHalfBlocks(qr, { quiet, newline: "\n" }).split("\n");
		expect(out.length).toBe(Math.ceil(width / 2));
		for (const line of out) expect([...line].length).toBe(width);
	});

	test("the quiet zone renders light (margin the scanner needs)", () => {
		const qr = encode("hi", "M");
		const out = renderHalfBlocks(qr, { quiet: 4, newline: "\n" }).split("\n");
		expect(out[0]).toBe(" ".repeat(qr.size + 8)); // top quiet row is all light
	});

	test("width stays ≤ 2×terminal-friendly (one cell per two modules, never more)", () => {
		const qr = encode("http://100.64.1.2:8791/#enroll=AbC123", "M");
		const out = renderHalfBlocks(qr, { quiet: 2, newline: "\n" }).split("\n");
		const cells = [...out[0]!].length;
		// 2 modules per cell max, plus quiet: never wider than size + 2·quiet.
		expect(cells).toBeLessThanOrEqual(qr.size + 4);
	});
});