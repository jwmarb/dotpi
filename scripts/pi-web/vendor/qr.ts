/**
 * vendor/qr.ts — a pure, dependency-free QR Code encoder (byte mode) + terminal
 * half-block renderer, for `pi-web enroll` (design D2).
 *
 * ## Provenance (MIT)
 *
 * This is a from-scratch TypeScript port of the algorithm in **Project Nayuki's
 * QR-Code-generator**, used under the MIT License:
 *
 *     MIT License
 *     Copyright (c) 2022 Project Nayuki
 *
 *     Permission is hereby granted, free of charge, to any person obtaining a copy
 *     of this software and associated documentation files (the "Software"), to deal
 *     in the Software without restriction, including without limitation the rights
 *     to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *     copies of the Software, and to permit persons to whom the Software is
 *     furnished to do so, subject to the following conditions:
 *
 *     The above copyright notice and this permission notice shall be included in all
 *     copies or substantial portions of the Software.
 *
 *     THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *     IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *     FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *     AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *     LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *     OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *     SOFTWARE.
 *
 * The ISO/IEC 18004 algorithms it implements (Reed–Solomon over GF(256), the
 * BCH(15,5) format information, the mask-penalty rule) are the public standard;
 * the MIT attribution covers Nayuki's specific, well-tested expression of them.
 *
 * ## Why vendored, and why this scope
 *
 * The daemon is dependency-free at runtime (no npm under `scripts/pi-web/`), so
 * the enrollment QR ships as source. Scope is narrowed to what an enrollment
 * URL needs, and every narrowing is a refusal, never a silent truncation:
 *
 *   - **byte mode** only (the URL is UTF-8; alphanumeric/kanji are not needed);
 *   - **versions 1–10** (version 10 at EC-M holds 213 bytes — far past any
 *     enrollment URL). Longer input throws `too_long` rather than encoding a
 *     partial URL, which a phone would scan into a dead link;
 *   - **EC level M** by default (the golden vector is M).
 *
 * ## The constants are pinned by an EXTERNAL vector, not by this file
 *
 * The ECC block tables, the RS generator, and the format-info BCH were verified
 * against Nayuki qrcodegen @ `9a217d4`, kazuhikoarase qrcode-generator @
 * `83b7e8f`, and Thonky's ISO-18004 tables (Phase F research pass, 2026-12-17).
 * `qr.test.ts` cross-checks the codewords AND the auto-selected mask for the
 * reference string `"Hello, world!"` (EC-M → version 1, mask 2, codewords
 * `40 d4 86 …`) against the reference implementation's output, so a wrong table
 * fails the test against an outside source rather than against this file's own
 * output — the anti-circularity guard a self-produced golden matrix cannot give.
 *
 * @module scripts/pi-web/vendor/qr
 */

/** A QR module grid: `modules[row][col]`, true = dark. */
export type Matrix = boolean[][];

/** EC levels, in the standard L/M/Q/H order (array index = "ordinal"). */
export type Ecc = "L" | "M" | "Q" | "H";
const ECC_ORDINAL: Record<Ecc, number> = { L: 0, M: 1, Q: 2, H: 3 };
/** The 2-bit format-info value per EC level (L=01, M=00, Q=11, H=10) — NOT the ordinal. */
const ECC_FORMAT_BITS: Record<Ecc, number> = { L: 1, M: 0, Q: 3, H: 2 };

const MIN_VERSION = 1;
const MAX_VERSION = 10;

/**
 * Reed–Solomon EC codewords per block, indexed `[eccOrdinal][version]`
 * (version index 0 is a padding slot). Verified: Nayuki `ECC_CODEWORDS_PER_BLOCK`,
 * kazuhikoarase, Thonky.
 */
const ECC_CODEWORDS_PER_BLOCK: readonly [number[], number[], number[], number[]] = [
	/* L */ [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
	/* M */ [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
	/* Q */ [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
	/* H */ [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
];

/** Number of RS blocks, indexed `[eccOrdinal][version]`. Verified: same sources. */
const NUM_ERROR_CORRECTION_BLOCKS: readonly [number[], number[], number[], number[]] = [
	/* L */ [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
	/* M */ [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
	/* Q */ [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
	/* H */ [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
];

/** Total raw (data + EC) codewords per version 1..10, derived from the module count. */
function rawDataModules(ver: number): number {
	if (ver < MIN_VERSION || ver > MAX_VERSION) throw new Error(`version ${ver} outside ${MIN_VERSION}..${MAX_VERSION}`);
	let result = (16 * ver + 128) * ver + 64;
	if (ver >= 2) {
		const numAlign = Math.floor(ver / 7) + 2;
		result -= (25 * numAlign - 10) * numAlign - 55;
		if (ver >= 7) result -= 36;
	}
	return result;
}

/** Data codewords available at (version, ecc): raw/8 minus EC. */
function dataCodewords(ver: number, ecc: Ecc): number {
	return Math.floor(rawDataModules(ver) / 8) - ECC_CODEWORDS_PER_BLOCK[ECC_ORDINAL[ecc]][ver]! * NUM_ERROR_CORRECTION_BLOCKS[ECC_ORDINAL[ecc]][ver]!;
}

/** Byte-mode character-count field width in bits: 8 for v1–9, 16 for v10+. */
const charCountBits = (ver: number): number => (ver <= 9 ? 8 : 16);

/** Max bytes encodable in byte mode at (version, ecc) — the encoder's fit test. */
export function byteCapacity(ver: number, ecc: Ecc): number {
	return Math.floor((dataCodewords(ver, ecc) * 8 - 4 - charCountBits(ver)) / 8);
}

/**
 * Alignment-pattern centre coordinates for a version (Nayuki
 * `getAlignmentPatternPositions`). Empty for version 1.
 */
function alignmentPositions(ver: number): number[] {
	if (ver === 1) return [];
	const numAlign = Math.floor(ver / 7) + 2;
	const step = ver === 32 ? 26 : Math.floor((ver * 4 + numAlign * 2 + 1) / (numAlign * 2 - 2)) * 2;
	const result = new Array<number>(numAlign).fill(0);
	result[0] = 6;
	const size = ver * 4 + 17;
	for (let i = result.length - 1, pos = size - 7; i >= 1; i--, pos -= step) result[i] = pos;
	return result;
}

const getBit = (x: number, i: number): boolean => ((x >>> i) & 1) !== 0;

// ---------------------------------------------------------------------------
// Reed–Solomon over GF(256), generator polynomial 0x11D
// ---------------------------------------------------------------------------

/** Carry-less multiply in GF(256) with reduction polynomial x^8+x^4+x^3+x^2+1 (0x11D). */
function rsMultiply(x: number, y: number): number {
	let z = 0;
	for (let i = 7; i >= 0; i--) {
		z = (z << 1) ^ ((z >>> 7) * 0x11d);
		z ^= ((y >>> i) & 1) * x;
	}
	return z & 0xff;
}

/** The degree-`degree` RS generator polynomial (Nayuki `reedSolomonComputeDivisor`). */
function rsDivisor(degree: number): Uint8Array {
	const result = new Uint8Array(degree);
	result[degree - 1] = 1;
	let root = 1;
	for (let i = 0; i < degree; i++) {
		for (let j = 0; j < result.length; j++) {
			result[j] = rsMultiply(result[j]!, root);
			if (j + 1 < result.length) result[j] ^= result[j + 1]!;
		}
		root = rsMultiply(root, 0x02);
	}
	return result;
}

/** The RS EC remainder for a data block (Nayuki `reedSolomonComputeRemainder`). */
function rsRemainder(data: readonly number[], divisor: Uint8Array): number[] {
	// The running remainder starts at ZERO. Nayuki's Java seeds it with
	// `divisor.clone()`, which works only because his array is the degree-length
	// divisor with the leading 1 implicit — porting that clone into this layout
	// seeds the division with the generator polynomial and yields EC bytes that
	// no decoder accepts (caught against the reference vector in `qr.test.ts`).
	const result: number[] = new Array<number>(divisor.length).fill(0);
	for (const b of data) {
		const factor = (b ^ result[0]!) & 0xff;
		result.shift();
		result.push(0);
		for (let i = 0; i < result.length; i++) result[i] ^= rsMultiply(divisor[i]!, factor);
	}
	return result;
}

/**
 * Split the data into RS blocks, compute each block's EC, and interleave the
 * result into the final codeword sequence (Nayuki `addEccAndInterleave`).
 * Exported for the golden test, which pins these exact bytes.
 */
export function addEccAndInterleave(data: readonly number[], ver: number, ecc: Ecc): number[] {
	const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ECC_ORDINAL[ecc]][ver]!;
	const blockEccLen = ECC_CODEWORDS_PER_BLOCK[ECC_ORDINAL[ecc]][ver]!;
	const rawCodewords = Math.floor(rawDataModules(ver) / 8);
	const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
	const shortBlockLen = Math.floor(rawCodewords / numBlocks);

	const blocks: number[][] = [];
	const div = rsDivisor(blockEccLen);
	for (let i = 0, k = 0; i < numBlocks; i++) {
		const len = shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1);
		const dat = data.slice(k, k + len);
		k += len;
		const eccBlock = rsRemainder(dat, div);
		// Short blocks carry a zero pad in the data column so the interleave is
		// rectangular; it is skipped on output below.
		if (i < numShortBlocks) dat.push(0);
		blocks.push([...dat, ...eccBlock]);
	}

	const result: number[] = [];
	for (let i = 0; i < blocks[0]!.length; i++) {
		for (let j = 0; j < blocks.length; j++) {
			// Skip the padding byte that only short blocks carry.
			if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(blocks[j]![i]!);
		}
	}
	return result;
}

// ---------------------------------------------------------------------------
// The matrix
// ---------------------------------------------------------------------------

/** The 15-bit format information (BCH(15,5) over EC+mask, XOR-masked 0x5412). */
export function formatInfoBits(ecc: Ecc, mask: number): number {
	const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
	let rem = data;
	for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
	return ((data << 10) | rem) ^ 0x5412;
}

/** Encode a payload. `version` is auto-selected (smallest that fits). */
export interface QrCode {
	readonly version: number;
	readonly size: number;
	readonly ecc: Ecc;
	readonly mask: number;
	readonly modules: Matrix;
}

/** Bit buffer for the data segments (Nayuki's `BitBuffer`). */
class BitBuffer {
	readonly bits: number[] = [];
	append(value: number, len: number): void {
		for (let i = len - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
	}
}

/**
 * Encode `text` (byte mode) into a {@link QrCode}. Auto-selects the smallest
 * version that fits at `ecc`; throws `too_long` when even version 10 cannot.
 */
export function encode(text: string, ecc: Ecc = "M"): QrCode {
	const bytes = Array.from(new TextEncoder().encode(text));
	let ver = MIN_VERSION;
	while (ver <= MAX_VERSION && bytes.length > byteCapacity(ver, ecc)) ver++;
	if (ver > MAX_VERSION) {
		throw new Error(`too_long: ${bytes.length} bytes exceeds version ${MAX_VERSION} ${ecc} capacity (${byteCapacity(MAX_VERSION, ecc)})`);
	}

	// Build the bit sequence: mode(0100) + count + payload, then terminator + pad.
	const bb = new BitBuffer();
	bb.append(0b0100, 4);
	bb.append(bytes.length, charCountBits(ver));
	for (const b of bytes) bb.append(b, 8);

	const capacityBits = dataCodewords(ver, ecc) * 8;
	bb.append(0, Math.min(4, capacityBits - bb.bits.length)); // terminator
	bb.append(0, (8 - (bb.bits.length % 8)) % 8); // byte-align
	for (let pad = 0xec; bb.bits.length < capacityBits; pad ^= 0xec ^ 0x11) bb.append(pad, 8); // 0xEC/0x11 alternating

	const dataBytes: number[] = [];
	for (let i = 0; i < bb.bits.length; i += 8) {
		let byte = 0;
		for (let j = 0; j < 8; j++) byte = (byte << 1) | bb.bits[i + j]!;
		dataBytes.push(byte);
	}

	const allCodewords = addEccAndInterleave(dataBytes, ver, ecc);
	const size = ver * 4 + 17;
	const modules: Matrix = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
	const isFunction: Matrix = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

	const setFunction = (x: number, y: number, dark: boolean): void => {
		modules[y]![x] = dark;
		isFunction[y]![x] = true;
	};

	// Timing patterns.
	for (let i = 0; i < size; i++) {
		setFunction(6, i, i % 2 === 0);
		setFunction(i, 6, i % 2 === 0);
	}
	// Finder patterns (with separators), drawn around their centres.
	const finder = (cx: number, cy: number): void => {
		for (let dy = -4; dy <= 4; dy++) {
			for (let dx = -4; dx <= 4; dx++) {
				const dist = Math.max(Math.abs(dx), Math.abs(dy));
				const xx = cx + dx;
				const yy = cy + dy;
				if (xx >= 0 && xx < size && yy >= 0 && yy < size) setFunction(xx, yy, dist !== 2 && dist !== 4);
			}
		}
	};
	finder(3, 3);
	finder(size - 4, 3);
	finder(3, size - 4);
	// Alignment patterns, skipping the three finder corners.
	const align = alignmentPositions(ver);
	for (let i = 0; i < align.length; i++) {
		for (let j = 0; j < align.length; j++) {
			const isFinderCorner = (i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0);
			if (isFinderCorner) continue;
			const cx = align[i]!;
			const cy = align[j]!;
			for (let dy = -2; dy <= 2; dy++) {
				for (let dx = -2; dx <= 2; dx++) setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
			}
		}
	}

	// Reserve format + version areas (drawn for real once the mask is chosen).
	const drawFormat = (mask: number): void => {
		const bits = formatInfoBits(ecc, mask);
		for (let i = 0; i <= 5; i++) setFunction(8, i, getBit(bits, i));
		setFunction(8, 7, getBit(bits, 6));
		setFunction(8, 8, getBit(bits, 7));
		setFunction(7, 8, getBit(bits, 8));
		for (let i = 9; i < 15; i++) setFunction(14 - i, 8, getBit(bits, i));
		for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, getBit(bits, i));
		for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, getBit(bits, i));
		setFunction(8, size - 8, true); // the always-dark module
	};
	drawFormat(0);
	if (ver >= 7) {
		let rem = ver;
		for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
		const bits = (ver << 12) | rem;
		for (let i = 0; i < 18; i++) {
			const bit = getBit(bits, i);
			const a = size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			setFunction(a, b, bit);
			setFunction(b, a, bit);
		}
	}

	// Data, in the two-column upward/downward zigzag, skipping function modules.
	const drawCodewords = (codewords: readonly number[]): void => {
		let i = 0;
		for (let right = size - 1; right >= 1; right -= 2) {
			if (right === 6) right = 5; // skip the vertical timing column
			for (let vert = 0; vert < size; vert++) {
				for (let j = 0; j < 2; j++) {
					const x = right - j;
					const upward = ((right + 1) & 2) === 0;
					const y = upward ? size - 1 - vert : vert;
					if (!isFunction[y]![x] && i < codewords.length * 8) {
						modules[y]![x] = getBit(codewords[i >>> 3]!, 7 - (i & 7));
						i++;
					}
				}
			}
		}
	};

	const applyMask = (mask: number): void => {
		for (let y = 0; y < size; y++) {
			for (let x = 0; x < size; x++) {
				if (isFunction[y]![x]) continue;
				let invert: boolean;
				switch (mask) {
					case 0: invert = (x + y) % 2 === 0; break;
					case 1: invert = y % 2 === 0; break;
					case 2: invert = x % 3 === 0; break;
					case 3: invert = (x + y) % 3 === 0; break;
					case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
					case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
					case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
					default: invert = ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0; break;
				}
				if (invert) modules[y]![x] = !modules[y]![x];
			}
		}
	};

	// Data is drawn BEFORE mask selection (Nayuki's order): the penalty score is
	// only meaningful on a grid that carries the real codewords, so selecting the
	// mask over a blank grid would pick the lowest-penalty *empty* pattern and
	// produce a code whose mask does not match its own data.
	drawCodewords(allCodewords);

	// Choose the lowest-penalty mask (Nayuki `chooseBestMask`).
	let bestMask = 0;
	let minPenalty = Number.POSITIVE_INFINITY;
	for (let mask = 0; mask < 8; mask++) {
		applyMask(mask);
		drawFormat(mask);
		const penalty = getPenaltyScore(modules, size);
		if (penalty < minPenalty) {
			bestMask = mask;
			minPenalty = penalty;
		}
		applyMask(mask); // XOR is an involution: undo to return to the unmasked grid
		drawFormat(0); // leave the reserve area blank between candidates
	}

	applyMask(bestMask);
	drawFormat(bestMask);

	return { version: ver, size, ecc, mask: bestMask, modules };
}

/** The standard mask-selection penalty (Nayuki `getPenaltyScore`). */
function getPenaltyScore(modules: Matrix, size: number): number {
	let result = 0;

	// Adjacent modules in row/column running in the same colour.
	for (let y = 0; y < size; y++) {
		let runColor = false;
		let runX = 0;
		const runHistory = [0, 0, 0, 0, 0, 0, 0];
		for (let x = 0; x < size; x++) {
			if (modules[y]![x] === runColor) {
				runX++;
				if (runX === 5) result += 3;
				else if (runX > 5) result += 1;
			} else {
				finderPenaltyAddHistory(runX, runHistory, size);
				runColor = modules[y]![x]!;
				runX = 1;
			}
		}
		result += finderPenaltyTerminateAndCount(runColor, runX, runHistory, size) * 40;
	}
	for (let x = 0; x < size; x++) {
		let runColor = false;
		let runY = 0;
		const runHistory = [0, 0, 0, 0, 0, 0, 0];
		for (let y = 0; y < size; y++) {
			if (modules[y]![x] === runColor) {
				runY++;
				if (runY === 5) result += 3;
				else if (runY > 5) result += 1;
			} else {
				finderPenaltyAddHistory(runY, runHistory, size);
				if (!runColor) result += finderPenaltyCountPatterns(runHistory) * 40;
				runColor = modules[y]![x]!;
				runY = 1;
			}
		}
		result += finderPenaltyTerminateAndCount(runColor, runY, runHistory, size) * 40;
	}

	// 2×2 blocks of the same colour.
	for (let y = 0; y < size - 1; y++) {
		for (let x = 0; x < size - 1; x++) {
			const color = modules[y]![x]!;
			if (color === modules[y]![x + 1]! && color === modules[y + 1]![x]! && color === modules[y + 1]![x + 1]!) result += 3;
		}
	}

	// Balance of dark and light modules.
	let dark = 0;
	for (const row of modules) for (const c of row) if (c) dark++;
	const total = size * size;
	const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
	result += k * 10;
	return result;
}

function finderPenaltyCountPatterns(runHistory: number[]): number {
	const n = runHistory[1]!;
	const core = n > 0 && runHistory[2] === n && runHistory[3] === n * 3 && runHistory[4] === n && runHistory[5] === n;
	return (core && runHistory[0]! >= n * 4 && runHistory[6]! >= n ? 1 : 0) + (core && runHistory[6]! >= n * 4 && runHistory[0]! >= n ? 1 : 0);
}
/**
 * Terminate a run at the row/column edge and count finder-like patterns. The
 * added `size` is the **light quiet-zone border** Nayuki assumes beyond the
 * symbol (penalty rule 3's pattern may straddle the edge) — it is the symbol
 * size, not the N3 weight.
 */
function finderPenaltyTerminateAndCount(currentRunColor: boolean, currentRunLength: number, runHistory: number[], size: number): number {
	if (currentRunColor) {
		finderPenaltyAddHistory(currentRunLength, runHistory, size);
		currentRunLength = 0;
	}
	currentRunLength += size; // light border to the final run
	finderPenaltyAddHistory(currentRunLength, runHistory, size);
	return finderPenaltyCountPatterns(runHistory);
}
function finderPenaltyAddHistory(currentRunLength: number, runHistory: number[], size: number): void {
	if (runHistory[0] === 0) currentRunLength += size; // light border to the initial run
	runHistory.pop();
	runHistory.unshift(currentRunLength);
}

// ---------------------------------------------------------------------------
// Terminal half-block renderer (▀▄█), no npm
// ---------------------------------------------------------------------------

/**
 * Render a QR as terminal text with Unicode half blocks, so one line carries two
 * module rows: `█` dark-over-dark, `▀` dark-over-light, `▄` light-over-dark,
 * ` ` light-over-light.
 *
 * @param quiet - quiet-zone modules on each side (the spec's minimum is 4; a
 *        scanner needs margin, a terminal needs room to breathe).
 * @returns one string per output row, joined by `newline`. Width is
 *          `ceil((size + 2*quiet) / 2)` cells — ≤ 2 modules per cell, so a
 *          29-module QR at quiet 2 is 17 cells, comfortably inside any terminal.
 */
export function renderHalfBlocks(qr: QrCode, opts: { quiet?: number; newline?: string; dark?: string; light?: string } = {}): string {
	const quiet = opts.quiet ?? 2;
	const newline = opts.newline ?? "\n";
	const DARK = opts.dark ?? "█";
	const LIGHT = opts.light ?? " ";
	const s = qr.size;
	const at = (row: number, col: number): boolean => {
		const r = row - quiet;
		const c = col - quiet;
		if (r < 0 || r >= s || c < 0 || c >= s) return false; // the quiet zone reads light
		return qr.modules[r]![c]!;
	};
	const width = s + 2 * quiet;
	const rows: string[] = [];
	for (let y = 0; y < width; y += 2) {
		let line = "";
		for (let x = 0; x < width; x++) {
			const top = at(y, x);
			const bottom = at(y + 1, x);
			line += top ? (bottom ? DARK : "▀") : bottom ? "▄" : LIGHT;
		}
		rows.push(line);
	}
	return rows.join(newline);
}