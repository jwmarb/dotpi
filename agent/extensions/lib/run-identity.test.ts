/**
 * The run record's identity grammar — current minting and legacy compatibility.
 *
 * Run: `bun test agent/extensions/lib/run-identity.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
  CARD_ID_PATTERN,
  COMPATIBLE_RUN_ID_PATTERN,
  LEGACY_RUN_ID_PATTERN,
  RUN_ID_PATTERN,
} from "./run-identity.js";

describe("CARD_ID_PATTERN", () => {
  test("accepts the card ids the board mints", () => {
    for (const id of ["k1", "k20", "k999"]) expect(CARD_ID_PATTERN.test(id)).toBe(true);
  });

  test("rejects everything that is not a card id", () => {
    for (const id of ["k0", "K1", "k", "x1", "k1a", ""]) expect(CARD_ID_PATTERN.test(id)).toBe(false);
  });
});

describe("RUN_ID_PATTERN", () => {
  test("accepts only the current eight-hex run ids", () => {
    for (const id of ["sub-a3f1b2c3", "sub-00000000"]) expect(RUN_ID_PATTERN.test(id)).toBe(true);
    for (const id of ["sub-a3f1", "sub-0000"]) expect(RUN_ID_PATTERN.test(id)).toBe(false);
  });

  test("rejects malformed lengths, uppercase, and path-shaped values", () => {
    for (const id of [
      "sub-1",
      "sub-a3f1b",
      "sub-a3f1b2c",
      "sub-a3f1b2c3d",
      "sub-g3f1b2c3",
      "SUB-A3F1B2C3",
      "",
      "../x",
    ]) expect(RUN_ID_PATTERN.test(id)).toBe(false);
  });
});

describe("legacy and compatible run ids", () => {
  test("keeps four-hex legacy ids readable without making them current", () => {
    for (const id of ["sub-a3f1", "sub-0000"]) {
      expect(LEGACY_RUN_ID_PATTERN.test(id)).toBe(true);
      expect(COMPATIBLE_RUN_ID_PATTERN.test(id)).toBe(true);
      expect(RUN_ID_PATTERN.test(id)).toBe(false);
    }
  });

  test("accepts both generations only through the compatible predicate", () => {
    for (const id of ["sub-a3f1", "sub-a3f1b2c3"]) {
      expect(COMPATIBLE_RUN_ID_PATTERN.test(id)).toBe(true);
    }
    for (const id of ["sub-a3f1b", "sub-a3f1b2c3d", "sub-A3F1", "../x"]) {
      expect(COMPATIBLE_RUN_ID_PATTERN.test(id)).toBe(false);
    }
  });
});
