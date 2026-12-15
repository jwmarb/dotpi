/**
 * `renameWithRetry`'s Windows transient-failure guard, exercised through
 * `archiveForRestart`: the first rename throws EPERM once and the retry must
 * succeed with the archive complete; a non-retryable error (ENOENT) rethrows
 * at once, without a second attempt.
 *
 * `mock.module` is process-wide and retroactive (the `kanban/publish.test.ts`
 * rule), so the stub is installed BEFORE `./harness-loop.js` is imported —
 * hence the dynamic import below — and `scripts/check.sh` runs every suite
 * that mocks a `node:` builtin in its own invocation.
 *
 * Run from the repo root: `bun test agent/extensions/lib/harness-loop-rename.test.ts`
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LoopPaths } from "./harness-loop.js";

const REAL = await import("node:fs");
// Captured before the mock is installed: the mock rewrites the namespace
// object itself, so REAL.renameSync would be the stub (and recurse).
const realRenameSync = REAL.renameSync;

/** Every stubbed rename goes through here; each test arms `renameImpl`. */
let calls = 0;
let renameImpl: (from: string, to: string) => void = realRenameSync;
const stubRenameSync = (from: string, to: string): void => {
  calls += 1;
  renameImpl(from, to);
};

// Installed before `./harness-loop.js` is imported, so the core links the
// stubbed `renameSync`; every other node:fs binding stays the real one.
mock.module("node:fs", () => ({ ...REAL, renameSync: stubRenameSync }));

const { archiveForRestart, loopPaths } = await import("./harness-loop.js");

/** Scratch dirs are removed after each test; the array is the cleanup list. */
const made: string[] = [];

afterEach(() => {
  renameImpl = realRenameSync;
  calls = 0;
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A loop dir with exactly one state piece to archive (`iterations/`). */
function archivablePaths(): LoopPaths {
  const dir = mkdtempSync(join(tmpdir(), "harness-loop-rename-"));
  made.push(dir);
  const paths = loopPaths(dir);
  mkdirSync(paths.iterationsDir, { recursive: true });
  writeFileSync(join(paths.iterationsDir, "marker.txt"), "m\n");
  return paths;
}

describe("renameWithRetry through archiveForRestart", () => {
  test("an EPERM rename retries and the archive completes", () => {
    const paths = archivablePaths();
    renameImpl = (from, to) => {
      if (calls === 1) {
        const err = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`) as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      realRenameSync(from, to);
    };
    const archive = archiveForRestart(paths, new Date("2026-12-15T00:00:00.000Z"));
    expect(calls).toBe(2); // the first rename failed EPERM; the retry landed
    expect(existsSync(join(archive, "iterations", "marker.txt"))).toBe(true);
  });

  test("a non-retryable error rethrows at once, without a second attempt", () => {
    const paths = archivablePaths();
    renameImpl = (from, to) => {
      const err = new Error(`ENOENT: no such file or directory, rename '${from}' -> '${to}'`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    expect(() => archiveForRestart(paths, new Date("2026-12-15T00:00:00.000Z"))).toThrow(/ENOENT/);
    expect(calls).toBe(1); // no retry on a non-transient error
  });
});