/**
 * The run record's identity grammar — the contract the single mint in
 * `run-identity.ts` owes its consumers.
 *
 * These tables moved here from `subagent-herdr/lib.test.ts`, where they pinned
 * two copies of the grammar against each other. With one declaration there is
 * nothing to drift, so each table is the contract itself — what the spawn seam,
 * the runs-dir reader and the board rely on — asserted against the one mint.
 *
 * Run: `bun test agent/extensions/lib/run-identity.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { CARD_ID_PATTERN, RUN_ID_PATTERN } from "./run-identity.js";

describe("CARD_ID_PATTERN", () => {
  test("accepts the card ids the board mints", () => {
    for (const id of ["k1", "k20", "k999"]) expect(CARD_ID_PATTERN.test(id)).toBe(true);
  });

  test("rejects everything that is not a card id", () => {
    for (const id of ["k0", "K1", "k", "x1", "k1a", ""]) expect(CARD_ID_PATTERN.test(id)).toBe(false);
  });
});

describe("RUN_ID_PATTERN", () => {
  test("accepts the run ids herdr mints", () => {
    for (const id of ["sub-a3f1", "sub-0000"]) expect(RUN_ID_PATTERN.test(id)).toBe(true);
  });

  // The last two rejects are the path-guard clause: the id is joined into a
  // path before any read, so a traversal-shaped or over-long id must fail.
  test("rejects everything that is not a run id, including the path-guard cases", () => {
    for (const id of ["sub-1", "sub-g3f1", "SUB-A3F1", "sub-a3f11", "", "../x"]) expect(RUN_ID_PATTERN.test(id)).toBe(false);
  });
});