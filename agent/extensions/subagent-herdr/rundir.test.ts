/**
 * Contract tests for the shared on-disk pieces of `rundir.ts` that read the run
 * dir: the pending-spawn predicate both halves of the handshake apply, the
 * parent relation it selects on, and the completion-sidecar timestamp reader.
 *
 * These need real directories — "the sidecar is on disk" is decided by a
 * `readdirSync`, and no injected stub would pin the name rule that decides it.
 *
 * Run from the repo root: `bun test agent/extensions/subagent-herdr/rundir.test.ts`
 */
import { describe, expect, jest, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFER_MAX_MS,
  ENFORCEMENT_PAUSED_FILE,
  enforcementPausedPath,
  type EnforcementPausedEntry,
  type EnforcementPausedState,
  expiredRunHold,
  formatReplyDirective,
  makeRunHold,
  parseReplyDirective,
  readEnforcementPaused,
  readRunHold,
  recordEnforcementPause,
  removeAllRunHolds,
  removeEnforcementPauseByPath,
  removeRunHold,
  type RunHold,
  runHoldPath,
  upsertRunHold,
  writeRunHold,
  writeEnforcementPaused,
  resetEnforcementPausedTemp,
  REVIVAL_WINDOW_MS,
  asyncWaitMatchesWatches,
  liveWatchSnapshotPath,
  readLiveWatchSnapshot,
  removeLiveWatchSnapshot,
  writeLiveWatchSnapshot,
  activeRunHolds,
  findActiveReplyWait,
  formatReplyKeys,
  activeStaleReplyWait,
  isReplyWaitKeyRotated,
  isWorkerRunControlPath,
  PROCESS_REPLY_KEYPAIR_KEY,
  processReplyKeyPair,
  staleReplyWaitFor,
  generateReplyKeyPair,
  makeReplyNonce,
  parseReplyKeys,
  removeRunHoldOwned,
  signReplyDirective,
  verifyReplyDirectiveSignature,
  verifySignedReplyDirective,
  wrapReplyForHold,
  deferWithin,
  hasExitSidecar,
  isTerminalRecord,
  launchedBy,
  listRunCandidateDirs,
  listRunCandidates,
  launchingPath,
  pendingSpawnsOf,
  readExitSidecarAt,
  readRunRecordFromDisk,
  readLaunchingRecordFromDisk,
  runDirBasesOf,
  type RunRecord,
  withinLifetime,
  writeRealFileAtomic,
  writeRealFileExclusive,
  writeRunArtifact,
  appendRealFile,
} from "./rundir.js";

// symlinkSync is denied on Windows without Developer Mode: probe it once so the
// symlink test skips, instead of failing with EPERM the platform controls.
const CAN_SYMLINK = (() => {
  try {
    const d = mkdtempSync(join(tmpdir(), "sh-sym-"));
    symlinkSync(d, join(d, "l"));
    return true;
  } catch {
    return false;
  }
})();

const NOW = 1_700_000_000_000;

/** One record, with the fields the predicates actually consult defaulted. */
function record(over: Partial<RunRecord> & { runId: string }): RunRecord {
  return {
    agent: "worker",
    task: "t",
    cwd: "/w",
    status: "running",
    startedAt: NOW - 60_000,
    ...over,
  };
}

/**
 * A run dir named after its id, holding pi's session-file name for that run and
 * — when `sidecarAt` is given — its `.exit` sidecar carrying that `at`.
 */
function makeRunDir(base: string, runId: string, sidecarAt?: unknown): string {
  const dir = join(base, runId);
  mkdirSync(dir, { recursive: true });
  const session = `1700000000000_${runId}.jsonl`;
  writeFileSync(join(dir, session), "{}\n");
  if (sidecarAt !== undefined) {
    writeFileSync(join(dir, `${session}.exit`), JSON.stringify({ type: "done", at: sidecarAt }));
  }
  return dir;
}

/** A candidate in the shape `pendingSpawnsOf` takes, with its dir on disk. */
function candidate(
  base: string,
  over: Partial<RunRecord> & { runId: string },
  /** Write the candidate's `.exit` sidecar on disk (the record says nothing). */
  sidecar = false,
): { rec: RunRecord; dir: string } {
  const dir = makeRunDir(base, over.runId, sidecar ? NOW - 30_000 : undefined);
  return { rec: record(over), dir };
}

describe("pendingSpawnsOf", () => {
  test("a spawn stamped with this run and no sidecar is pending", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-bbbb", parentRunId: "sub-aaaa" });
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW).map((r) => r.runId)).toEqual(["sub-bbbb"]);
    expect(hasExitSidecar(c.dir, "sub-bbbb")).toBe(false);
  });

  test("the same spawn with its sidecar on disk is not pending", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-bbbb", parentRunId: "sub-aaaa" }, true);
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW)).toEqual([]);
    expect(hasExitSidecar(c.dir, "sub-bbbb")).toBe(true);
  });

  test("a malformed sidecar does not release the parent: only a finite `at` counts", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const dir = makeRunDir(base, "sub-bbbb");
    const session = join(dir, "1700000000000_sub-bbbb.jsonl");
    // A torn `{}` sidecar exists on disk, but proves nothing.
    writeFileSync(`${session}.exit`, "{}\n");
    const rec = record({ runId: "sub-bbbb", parentRunId: "sub-aaaa" });
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [{ rec, dir }], NOW).map((r) => r.runId)).toEqual(["sub-bbbb"]);
    expect(hasExitSidecar(dir, "sub-bbbb")).toBe(true); // existence alone is not the rule
    writeFileSync(`${session}.exit`, JSON.stringify({ type: "done", at: NOW - 30_000 }));
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [{ rec, dir }], NOW)).toEqual([]);
  });
  test("a terminal record with no sidecar releases the parent — no sidecar is ever coming", () => {
    // The rule the strict sidecar-only version got wrong: a cancelled spawn or a
    // launch that died before its process started can never write a sidecar, so
    // holding the worker for the whole DEFER_MAX over it defeated the liveness
    // tick that exists to end the wait. 4 such nested records sit on disk.
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    for (const status of ["done", "cancelled"] as const) {
      const c = candidate(base, { runId: "sub-bbbb", parentRunId: "sub-aaaa", status });
      expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW)).toEqual([]);
      expect(hasExitSidecar(c.dir, "sub-bbbb")).toBe(false);
    }
    // `failed` with a failed launch attempt: the process never started, so no
    // sidecar is ever coming either.
    const failed = candidate(base, {
      runId: "sub-bbbb",
      parentRunId: "sub-aaaa",
      status: "failed",
      failedAttempts: [{ model: "test/model", error: "launch failed" }],
    });
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [failed], NOW)).toEqual([]);
  });

  test("a bare `failed` (no failedAttempts) is pending inside the revival window, released once it has run", () => {
    // The lifecycle declares `failed → done` legal exactly while failedAttempts is
    // absent AND the revival window has not run. So a bare `failed` keeps holding
    // while it is still recoverable, and releases the waiting parent once
    // `finishedAt` is older than `REVIVAL_WINDOW_MS`.
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    // Inside the window: settled a minute ago → still recoverable → pending.
    const fresh = candidate(base, {
      runId: "sub-bbbb",
      parentRunId: "sub-aaaa",
      status: "failed",
      finishedAt: NOW - 60_000,
    });
    expect(isTerminalRecord(fresh.rec, NOW)).toBe(false);
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [fresh], NOW).map((r) => r.runId)).toEqual(["sub-bbbb"]);
    // Exactly at the edge: `now - finishedAt >= REVIVAL_WINDOW_MS` → terminal.
    const atEdge = candidate(base, {
      runId: "sub-bbbb",
      parentRunId: "sub-aaaa",
      status: "failed",
      finishedAt: NOW - REVIVAL_WINDOW_MS,
    });
    expect(isTerminalRecord(atEdge.rec, NOW)).toBe(true);
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [atEdge], NOW)).toEqual([]);
    // Past the window: released, regardless of the DEFER_MAX age.
    const past = candidate(base, {
      runId: "sub-bbbb",
      parentRunId: "sub-aaaa",
      status: "failed",
      finishedAt: NOW - REVIVAL_WINDOW_MS - 1,
    });
    expect(isTerminalRecord(past.rec, NOW)).toBe(true);
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [past], NOW)).toEqual([]);
  });

  test("a bare `failed` with a missing or non-finite `finishedAt` is still pending", () => {
    // Too broken to say when it closed: the record keeps holding rather than
    // releasing on an untrusted timestamp.
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    for (const finishedAt of [undefined, Number.NaN, Number.POSITIVE_INFINITY] as const) {
      const c = candidate(base, {
        runId: "sub-bbbb",
        parentRunId: "sub-aaaa",
        status: "failed",
        finishedAt: finishedAt as number | undefined,
      });
      expect(isTerminalRecord(c.rec, NOW)).toBe(false);
      expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW).map((r) => r.runId)).toEqual(["sub-bbbb"]);
    }
  });

  test("a missing or unrecognised status is NOT terminal — a broken record keeps holding", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    for (const status of [undefined, "bogus", 42]) {
      const c = candidate(base, {
        runId: "sub-bbbb",
        parentRunId: "sub-aaaa",
        status: status as unknown as RunRecord["status"],
      });
      expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW).map((r) => r.runId)).toEqual(["sub-bbbb"]);
    }
  });

  test("isTerminalRecord: the pending rule's record-level terminal test", () => {
    const rec = (over: Partial<RunRecord>): RunRecord =>
      ({ runId: "sub-bbbb", agent: "w", task: "t", cwd: "/w", status: "running", startedAt: NOW, ...over });
    expect(isTerminalRecord(rec({ status: "done" }), NOW)).toBe(true);
    expect(isTerminalRecord(rec({ status: "cancelled" }), NOW)).toBe(true);
    // A failed launch attempt is terminal now, regardless of the revival window.
    expect(isTerminalRecord(rec({ status: "failed", failedAttempts: [{ error: "x" }] }), NOW)).toBe(true);
    // A bare `failed` with no usable `finishedAt` is pending (too broken to release).
    expect(isTerminalRecord(rec({ status: "failed" }), NOW)).toBe(false);
    // ...and one settled past the revival window is terminal.
    expect(isTerminalRecord(rec({ status: "failed", finishedAt: NOW - REVIVAL_WINDOW_MS - 1 }), NOW)).toBe(true);
    expect(isTerminalRecord(rec({}), NOW)).toBe(false);
    for (const status of [undefined, "bogus", 42]) {
      expect(isTerminalRecord(rec({ status: status as unknown as RunRecord["status"] }), NOW)).toBe(false);
    }
  });

  test("a legacy record with no stamp matches on its owning pane", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-bbbb", ownerPane: "w1:p7" });
    expect(pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p7" }, [c], NOW).map((r) => r.runId)).toEqual([
      "sub-bbbb",
    ]);
    // The same record does not belong to a run that was not in that pane.
    expect(pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p8" }, [c], NOW)).toEqual([]);
    // Or to a process that does not know its own pane.
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW)).toEqual([]);
  });

  test("a stamped parent wins over a matching pane", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-bbbb", parentRunId: "sub-cccc", ownerPane: "w1:p7" });
    expect(pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p7" }, [c], NOW)).toEqual([]);
    expect(pendingSpawnsOf({ runId: "sub-cccc", paneId: "w1:other" }, [c], NOW).map((r) => r.runId)).toEqual([
      "sub-bbbb",
    ]);
  });

  test("a spawn past DEFER_MAX_MS is no longer pending", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, {
      runId: "sub-bbbb",
      parentRunId: "sub-aaaa",
      startedAt: NOW - DEFER_MAX_MS,
    });
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW)).toEqual([]);
    // One ms inside the bound it is pending again: the bound is the record's
    // own age, not the caller's clock.
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW - 1).map((r) => r.runId)).toEqual(["sub-bbbb"]);
  });

  test("a record that cannot say when it started is expired, not eternal", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-bbbb", parentRunId: "sub-aaaa" });
    c.rec.startedAt = undefined as unknown as number;
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW)).toEqual([]);
    c.rec.startedAt = Number.NaN;
    expect(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW)).toEqual([]);
  });

  test("a corrupted `parentRunId` falls back to the pane relation", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-bbbb", ownerPane: "w1:p7" });
    c.rec.parentRunId = 42 as unknown as string;
    expect(pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p7" }, [c], NOW).map((r) => r.runId)).toEqual([
      "sub-bbbb",
    ]);
  });

  test("a run is never its own spawn", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-aaaa", ownerPane: "w1:p7", parentRunId: "sub-aaaa" });
    expect(pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p7" }, [c], NOW)).toEqual([]);
  });

  test("unrelated records are not spawns", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    const c = candidate(base, { runId: "sub-bbbb", parentRunId: "sub-zzzz" });
    const d = candidate(base, { runId: "sub-cccc" });
    expect(pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p7" }, [c, d], NOW)).toEqual([]);
  });

  test("a planted sidecar-less record cannot hold a run open past DEFER_MAX_MS", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-pending-"));
    // Hostile shape: a valid-looking record whose pane relation matches, stamped
    // a moment ago. It holds the parent open for DEFER_MAX_MS and no longer.
    const c = candidate(base, { runId: "sub-bbbb", ownerPane: "w1:p7", startedAt: NOW });
    expect(pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p7" }, [c], NOW).map((r) => r.runId)).toEqual([
      "sub-bbbb",
    ]);
    expect(
      pendingSpawnsOf({ runId: "sub-aaaa", paneId: "w1:p7" }, [c], NOW + DEFER_MAX_MS + 1),
    ).toEqual([]);
  });
});

describe("deferWithin", () => {
  test("the bound is the record's own age, and the exact boundary is excluded", () => {
    expect(deferWithin(record({ runId: "sub-bbbb", startedAt: NOW - DEFER_MAX_MS + 1 }), NOW)).toBe(true);
    expect(deferWithin(record({ runId: "sub-bbbb", startedAt: NOW - DEFER_MAX_MS }), NOW)).toBe(false);
    expect(deferWithin(record({ runId: "sub-bbbb", startedAt: NOW - DEFER_MAX_MS - 1000 }), NOW)).toBe(false);
  });

  test("a record that cannot say when it started is not within", () => {
    expect(deferWithin(record({ runId: "sub-bbbb", startedAt: Number.NaN }), NOW)).toBe(false);
    expect(
      deferWithin(record({ runId: "sub-bbbb", startedAt: undefined as unknown as number }), NOW),
    ).toBe(false);
  });

  test("pendingSpawnsOf defers on exactly this predicate", () => {
    // One expression, so the predicate and the rule cannot disagree about when
    // the wait ran out: the same five records, the same clock, one verdict.
    const base = mkdtempSync(join(tmpdir(), "rundir-defer-"));
    for (const startedAt of [
      NOW - DEFER_MAX_MS + 1,
      NOW - DEFER_MAX_MS,
      NOW - DEFER_MAX_MS - 1000,
      Number.NaN,
      undefined as unknown as number,
    ]) {
      const c = candidate(base, { runId: "sub-bbbb", parentRunId: "sub-aaaa", startedAt });
      expect(deferWithin(c.rec, NOW)).toBe(pendingSpawnsOf({ runId: "sub-aaaa" }, [c], NOW).length === 1);
    }
  });
});

describe("withinLifetime", () => {
  test("a parent that cannot say when it started imposes no window", () => {
    expect(withinLifetime(record({ runId: "sub-bbbb", startedAt: 0 }), undefined)).toBe(true);
  });

  test("the window is inclusive at the parent's own start", () => {
    expect(withinLifetime(record({ runId: "sub-bbbb", startedAt: 1000 }), 1000)).toBe(true);
    expect(withinLifetime(record({ runId: "sub-bbbb", startedAt: 999 }), 1000)).toBe(false);
  });

  test("a child that cannot say when it started is outside a defined window", () => {
    expect(withinLifetime(record({ runId: "sub-bbbb", startedAt: Number.NaN }), 1000)).toBe(false);
    expect(
      withinLifetime(record({ runId: "sub-bbbb", startedAt: undefined as unknown as number }), 1000),
    ).toBe(false);
  });

  test("a non-finite parent start is NOT the no-window case", () => {
    // Pinned as written: the caller maps a non-finite parent `startedAt` to
    // `undefined` before asking, so this arm asks "is any start >= NaN?".
    // Reading it as no-window instead would be a behavior change.
    expect(withinLifetime(record({ runId: "sub-bbbb", startedAt: 1000 }), Number.NaN)).toBe(false);
  });
});

describe("launchedBy", () => {
  test("an absent pane on the asking side matches nothing", () => {
    expect(launchedBy(record({ runId: "sub-bbbb", ownerPane: "w1:p7" }), { runId: "sub-aaaa" })).toBe(false);
    expect(launchedBy(record({ runId: "sub-bbbb" }), { runId: "sub-aaaa", paneId: undefined })).toBe(false);
  });

  test("an empty `parentRunId` is a present value, and it matches no run", () => {
    expect(
      launchedBy(record({ runId: "sub-bbbb", parentRunId: "", ownerPane: "w1:p7" }), {
        runId: "sub-aaaa",
        paneId: "w1:p7",
      }),
    ).toBe(false);
  });
});

describe("readExitSidecarAt", () => {
  test("reads the `at` of the sidecar beside the run's session file", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-sidecar-"));
    const dir = makeRunDir(base, "sub-a3f1", 123);
    expect(readExitSidecarAt(dir, "sub-a3f1")).toBe(123);
  });

  test("malformed JSON, a non-numeric `at`, and a missing sidecar are all undefined", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-sidecar-"));
    const dir = makeRunDir(base, "sub-a3f1");
    const session = join(dir, "1700000000000_sub-a3f1.jsonl");
    expect(readExitSidecarAt(dir, "sub-a3f1")).toBeUndefined();

    writeFileSync(`${session}.exit`, "{not json");
    expect(readExitSidecarAt(dir, "sub-a3f1")).toBeUndefined();

    writeFileSync(`${session}.exit`, JSON.stringify({ type: "done", at: "x" }));
    expect(readExitSidecarAt(dir, "sub-a3f1")).toBeUndefined();

    writeFileSync(`${session}.exit`, JSON.stringify({ type: "done", at: Infinity }));
    expect(readExitSidecarAt(dir, "sub-a3f1")).toBeUndefined();

    writeFileSync(`${session}.exit`, "null");
    expect(readExitSidecarAt(dir, "sub-a3f1")).toBeUndefined();
  });

  test("a missing or unreadable directory is undefined, not a throw", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-sidecar-"));
    expect(readExitSidecarAt(join(base, "sub-nope"), "sub-nope")).toBeUndefined();
    const dir = makeRunDir(base, "sub-b0b0");
    // A sidecar for a session file that is not this run's does not count.
    writeFileSync(join(dir, "1700000000000_sub-other.jsonl.exit"), JSON.stringify({ type: "done", at: 1 }));
    expect(readExitSidecarAt(dir, "sub-b0b0")).toBeUndefined();
  });

  test("the sidecar reader agrees with `hasExitSidecar`", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-sidecar-"));
    const withSidecar = makeRunDir(base, "sub-1111", 7);
    expect(hasExitSidecar(withSidecar, "sub-1111")).toBe(true);
    expect(readExitSidecarAt(withSidecar, "sub-1111")).toBe(7);
    const bare = makeRunDir(base, "sub-2222");
    expect(hasExitSidecar(bare, "sub-2222")).toBe(false);
    expect(readExitSidecarAt(bare, "sub-2222")).toBeUndefined();
  });

  test("a resumed dir with two settled transcripts answers from the newest sidecar", () => {
    // `pickSessionName`'s rule: the newest settled transcript is the run's
    // answer, so its sidecar's `at` is what gets stamped — not whichever
    // file the directory enumeration surfaced first.
    const base = mkdtempSync(join(tmpdir(), "rundir-sidecar-"));
    const dir = makeRunDir(base, "sub-c1c1", 100);
    const newer = `1700000009999_sub-c1c1.jsonl`;
    writeFileSync(join(dir, newer), "{}\n");
    writeFileSync(join(dir, `${newer}.exit`), JSON.stringify({ type: "done", at: 200 }));
    expect(readExitSidecarAt(dir, "sub-c1c1")).toBe(200);

    // A broken newest sidecar is the settled transcript's sidecar: a sidecar
    // nobody can read proves nothing, so the older one's `at` does not shadow
    // it.
    writeFileSync(join(dir, `${newer}.exit`), "{not json");
    expect(readExitSidecarAt(dir, "sub-c1c1")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The cost of the record-level terminal rule, checked against the recorded
// corpus — read-only: a scan of meta.json and sidecars, nothing written.
// ---------------------------------------------------------------------------

const REAL_RUNS = join(import.meta.dir, "..", "..", "subagent-runs");

describe.skipIf(!existsSync(REAL_RUNS))("isTerminalRecord against the recorded corpus", () => {
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

  test("the four nested records the terminal arm legitimately releases are all released", () => {
    const names = readdirSync(REAL_RUNS).filter((n) => /^sub-(?:[0-9a-f]{4}|[0-9a-f]{8})$/.test(n));
    const recs: RunRecord[] = [];
    const sidecarAt = new Map<string, number | undefined>();
    for (const name of names) {
      const dir = join(REAL_RUNS, name);
      try {
        const rec = JSON.parse(readFileSync(join(dir, "meta.json"), "utf-8")) as RunRecord;
        if (rec.runId === name) recs.push(rec);
      } catch {
        continue;
      }
      let at: number | undefined;
      try {
        for (const n of readdirSync(dir)) {
          if (n.endsWith(`_${name}.jsonl`) && readdirSync(dir).includes(`${n}.exit`)) {
            at = (JSON.parse(readFileSync(join(dir, `${n}.exit`), "utf-8")) as { at?: unknown }).at;
            if (!finite(at)) at = undefined;
          }
        }
      } catch {
        at = undefined;
      }
      sidecarAt.set(name, at);
    }

    const nested = (r: RunRecord) =>
      typeof r.parentRunId === "string" || typeof r.ownerPane === "string";

    // The 4 such nested records on disk (3 cancelled + 1 failed WITH a failed
    // launch attempt): the terminal arm releases them, and none may be lost by
    // the record-level rule.
    const cancelled = recs.filter((r) => r.status === "cancelled" && nested(r));
    const failedWithAttempt = recs.filter(
      (r) => r.status === "failed" && r.failedAttempts !== undefined && nested(r),
    );
    // Floors, not exact counts: the live dir grows with every nested run, so an
    // exact pin turns the next cancelled nested run into a red suite. What must
    // hold on ANY corpus is the loop below — every such record releases its
    // parent.
    // The exact quadruple is pinned on the frozen fixture in settle-stuck.test.ts.
    expect(cancelled.length).toBeGreaterThanOrEqual(3);
    expect(failedWithAttempt.length).toBeGreaterThanOrEqual(1);
    for (const r of [...cancelled, ...failedWithAttempt]) expect(isTerminalRecord(r, Date.now())).toBe(true);

    // The other half, on the same corpus: records that settled `failed` went on
    // to write a sidecar; those WITHOUT failedAttempts are the lifecycle's
    // recoverable state. The rule releases them only once REVIVAL_WINDOW_MS has
    // run since they settled (`finishedAt`) — every one here is far older than
    // six minutes, so at the current time the rule releases them all. (The old
    // rule held each for the whole DEFER_MAX; this is the intended change.)
    // The floor below tracks the live corpus, not its history: the runs dir was
    // pruned at some point — the 19 failed-with-sidecar records and their 12
    // recoverable became 3 and none — so a historical pin keeps the suite red
    // forever. What must hold on ANY corpus is the loop under recoverable.
    const failedThenSidecar = recs.filter(
      (r) => r.status === "failed" && sidecarAt.get(r.runId) !== undefined,
    );
    expect(failedThenSidecar.length).toBeGreaterThanOrEqual(3);
    const recoverable = failedThenSidecar.filter((r) => r.failedAttempts === undefined);
    // Released only once the revival window has run since the settle: a record
    // settled `failed` moments ago is still the lifecycle's recoverable state.
    const now = Date.now();
    for (const r of recoverable) {
      const settled = r.finishedAt;
      const pastWindow = finite(settled) && now - settled >= REVIVAL_WINDOW_MS;
      expect(isTerminalRecord(r, now)).toBe(pastWindow);
    }
  });
});

describe("RunRecord.projectDir round-trip", () => {
  /** A runs dir holding one run dir whose meta.json is `meta` verbatim. */
  const runsDirWith = (runId: string, meta: unknown): string => {
    const runsDir = mkdtempSync(join(tmpdir(), "rundir-projectdir-"));
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "meta.json"), typeof meta === "string" ? meta : JSON.stringify(meta, null, 2));
    return runsDir;
  };

  test("a record with projectDir persists it through meta.json", () => {
    const runsDir = runsDirWith("sub-cd12", record({ runId: "sub-cd12", projectDir: "/r/.pi" }));
    const loaded = readRunRecordFromDisk(runsDir, "sub-cd12");
    expect(loaded).toBeDefined();
    expect(loaded?.projectDir).toBe("/r/.pi");
  });

  test("a legacy record without projectDir loads with it undefined", () => {
    // The field is simply absent from the JSON — the pre-change shape.
    const meta = { ...record({ runId: "sub-cd13" }) };
    const runsDir = runsDirWith("sub-cd13", meta);
    const loaded = readRunRecordFromDisk(runsDir, "sub-cd13");
    expect(loaded).toBeDefined();
    expect(loaded?.projectDir).toBeUndefined();
  });

  test("a meta whose only oddity is a projectDir string is not record-fatal", () => {
    const runsDir = runsDirWith("sub-cd14", record({ runId: "sub-cd14", projectDir: "/r/.pi" }));
    expect(readRunRecordFromDisk(runsDir, "sub-cd14")?.projectDir).toBe("/r/.pi");
  });

  test("projectTrusted round-trips alongside projectDir", () => {
    for (const [runId, projectTrusted] of [
      ["sub-d1d1", true],
      ["sub-d2d2", false],
    ] as const) {
      const runsDir = runsDirWith(runId, record({ runId, projectDir: "/r/.pi", projectTrusted }));
      const loaded = readRunRecordFromDisk(runsDir, runId);
      expect(loaded?.projectDir).toBe("/r/.pi");
      expect(loaded?.projectTrusted).toBe(projectTrusted);
    }
  });

  test("a record with projectDir but no projectTrusted loads as UNtrusted", () => {
    // The legacy shape: the field is simply absent from the JSON, so the
    // reader must not invent a grant (see the RunRecord docs in rundir.ts).
    const meta = { ...record({ runId: "sub-d3d3", projectDir: "/r/.pi" }) };
    expect("projectTrusted" in meta).toBe(false);
    const runsDir = runsDirWith("sub-d3d3", meta);
    const loaded = readRunRecordFromDisk(runsDir, "sub-d3d3");
    expect(loaded?.projectDir).toBe("/r/.pi");
    expect(loaded?.projectTrusted).toBeUndefined();
  });
});

describe("RunRecord.rootSessionId round-trip", () => {
  /** A runs dir holding one run dir whose meta.json is `meta` verbatim. */
  const runsDirWith = (runId: string, meta: unknown): string => {
    const runsDir = mkdtempSync(join(tmpdir(), "rundir-rootsession-"));
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "meta.json"), typeof meta === "string" ? meta : JSON.stringify(meta, null, 2));
    return runsDir;
  };

  test("rootSessionId round-trips through meta.json", () => {
    const runsDir = runsDirWith("sub-ea11", record({ runId: "sub-ea11", rootSessionId: "root-aaa" }));
    const loaded = readRunRecordFromDisk(runsDir, "sub-ea11");
    expect(loaded).toBeDefined();
    expect(loaded?.rootSessionId).toBe("root-aaa");
  });

  test("legacy records load without rootSessionId", () => {
    // The field is simply absent from the JSON — the pre-change shape.
    const meta = { ...record({ runId: "sub-ea12" }) };
    expect("rootSessionId" in meta).toBe(false);
    const runsDir = runsDirWith("sub-ea12", meta);
    const loaded = readRunRecordFromDisk(runsDir, "sub-ea12");
    expect(loaded).toBeDefined();
    expect(loaded?.rootSessionId).toBeUndefined();
  });

  test("a non-string rootSessionId is not record-fatal", () => {
    // A planted value widens through the reader like any other field; the
    // guarded read sites (buildChildEnv) treat a non-string as absent.
    const runsDir = runsDirWith(
      "sub-ea13",
      record({ runId: "sub-ea13", rootSessionId: 42 } as unknown as Partial<RunRecord> & { runId: string }),
    );
    const loaded = readRunRecordFromDisk(runsDir, "sub-ea13");
    expect(loaded).toBeDefined();
    expect(loaded?.runId).toBe("sub-ea13");
  });
});

describe("runDirBasesOf", () => {
  // One base is the production shape now that a persona switch is gone; the
  // second is kept for a future caller that adopts another process's runs dir.
  test("one argument yields that single base", () => {
    expect(runDirBasesOf("/a")).toEqual(["/a"]);
  });

  test("a distinct second argument is appended, once", () => {
    expect(runDirBasesOf("/a", "/b")).toEqual(["/a", "/b"]);
    expect(runDirBasesOf("/a", "/a")).toEqual(["/a"]);
  });
});

describe("listRunCandidates", () => {
  /** One real run dir under `base`, holding a `meta.json` that names `runId`. */
  const runDirWith = (base: string, runId: string): string => {
    const dir = join(base, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify(record({ runId }), null, 2));
    return dir;
  };

  test("a real run dir is admitted, with the record it holds", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    runDirWith(base, "sub-a111");
    expect(listRunCandidates([base]).map((c) => c.rec.runId)).toEqual(["sub-a111"]);
  });

  // Skipped where symlinkSync is denied — Windows without Developer Mode
  // refuses it with EPERM, which is the platform's doing, not the product's.
  test.skipIf(!CAN_SYMLINK)("a symlink planted at a run id is not admitted, though it points at a real run dir", () => {
    // The runs dir is writable by every pi process, so a planted entry is a
    // realistic input. `readRunRecordFromDisk` reads `meta.json` *through* a
    // link, so a scan that filters only on the id shape admits a planted
    // `sub-ffff -> <dir>` with every field attacker-chosen — and `saveMeta`
    // writes through `dirFor`'s join, i.e. through the link, as the pi user.
    // The load path used to refuse this by filtering `readdirSync` on
    // `Dirent.isDirectory()` (d_type, which does not follow links); the scan
    // that now backs it has to refuse it too, or every other reader of the
    // scan — `allRunCandidates`, the settle pass, the child's own deferral —
    // inherits the hole. A real run dir beside the link still loads: the guard
    // refuses the link, not the directory.
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const planted = mkdtempSync(join(tmpdir(), "rundir-planted-"));
    runDirWith(base, "sub-a222");
    // The attacker's own directory, holding the `meta.json` the scan reads
    // *through* the link — at its top level, which is where a run dir keeps it.
    writeFileSync(join(planted, "meta.json"), JSON.stringify(record({ runId: "sub-ffff" }), null, 2));
    symlinkSync(planted, join(base, "sub-ffff"));
    expect(listRunCandidates([base]).map((c) => c.rec.runId)).toEqual(["sub-a222"]);
  });

  test("a plain file planted at a run id is not admitted", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    writeFileSync(join(base, "sub-eeee"), "{}");
    writeFileSync(join(base, "sub-eeee"), "{}");
    expect(listRunCandidates([base])).toEqual([]);
  });

  /** One run dir holding only a `launching.json` marker, no `meta.json`. */
  const runDirWithLaunchMarker = (base: string, over: Partial<RunRecord> & { runId: string }): string => {
    const dir = join(base, over.runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(launchingPath(dir), JSON.stringify(record(over), null, 2));
    return dir;
  };

  test("a launching.json marker with no meta.json is admitted as a candidate", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    runDirWithLaunchMarker(base, { runId: "sub-b111", parentRunId: "sub-1111" });
    const candidates = listRunCandidates([base]);
    expect(candidates.map((c) => c.rec.runId)).toEqual(["sub-b111"]);
    expect(candidates[0]!.rec).toMatchObject({ status: "running", parentRunId: "sub-1111" });
    expect(existsSync(join(base, "sub-b111", "meta.json"))).toBe(false);
  });

  test("pendingSpawnsOf sees a marker-only spawn of its parent", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    runDirWithLaunchMarker(base, { runId: "sub-b111", parentRunId: "sub-1111" });
    const pending = pendingSpawnsOf(
      { runId: "sub-1111", paneId: "w9:pPlanner" },
      listRunCandidates([base]),
      NOW,
    );
    expect(pending.map((r) => r.runId)).toEqual(["sub-b111"]);
  });

  test("a readable meta.json wins over a stale launching.json marker", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const dir = runDirWithLaunchMarker(base, { runId: "sub-b111", parentRunId: "sub-1111" });
    writeFileSync(join(dir, "meta.json"), JSON.stringify(record({ runId: "sub-b111", paneId: "w9:pChild", parentRunId: "sub-1111" }), null, 2));
    const candidates = listRunCandidates([base]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.rec).toMatchObject({ paneId: "w9:pChild" });
  });

  test("a marker naming another run, or not running, is not admitted", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    runDirWithLaunchMarker(base, { runId: "sub-b222", parentRunId: "sub-1111" });
    // Rewrite the marker to name a different run than its directory.
    writeFileSync(launchingPath(join(base, "sub-b222")), JSON.stringify(record({ runId: "sub-b333" }), null, 2));
    runDirWithLaunchMarker(base, { runId: "sub-b444", status: "done" });
    mkdirSync(join(base, "sub-b555"), { recursive: true });
    writeFileSync(launchingPath(join(base, "sub-b555")), "not json");
    expect(listRunCandidates([base])).toEqual([]);
  });

  test("an unreadable first-base record does not shadow a valid second-base record", () => {
    const first = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const second = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    // First base: one id with no meta.json at all, one with corrupt
    // meta.json. Neither successful read claims the id.
    mkdirSync(join(first, "sub-a111"), { recursive: true });
    mkdirSync(join(first, "sub-b222"), { recursive: true });
    writeFileSync(join(first, "sub-b222", "meta.json"), "{not json");
    // Second base: valid records for both ids.
    runDirWith(second, "sub-a111");
    runDirWith(second, "sub-b222");
    expect(listRunCandidates([first, second]).map((c) => [c.rec.runId, c.dir] as const).sort()).toEqual([
      ["sub-a111", join(second, "sub-a111")],
      ["sub-b222", join(second, "sub-b222")],
    ]);
  });

  test("a listing error other than a missing base is contained per base, not thrown", () => {
    const fileBase = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const filePath = join(fileBase, "sub-eeee");
    writeFileSync(filePath, "{}");
    const valid = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    runDirWith(valid, "sub-a111");
    // ENOTDIR: a plain file where a runs dir should be. `listRunCandidates`
    // contains the error per base — records already gathered are kept and a
    // later valid base is still read — so a broken base cannot make the
    // module-load `loadRegistry` scan throw or hide a valid base behind it.
    expect(listRunCandidates([filePath])).toEqual([]);
    expect(listRunCandidates([valid, filePath]).map((c) => c.rec.runId)).toEqual(["sub-a111"]);
    expect(listRunCandidates([filePath, valid]).map((c) => c.rec.runId)).toEqual(["sub-a111"]);
    // The strict half stays strict: `listRunCandidateDirs` is what the
    // session-async probe enumerates, and its non-ENOENT errors must still
    // propagate so the probe can fail open instead of treating a broken
    // base as empty.
    expect(() => listRunCandidateDirs([filePath])).toThrow();
    // ENOENT: a missing base is still "nothing to enumerate".
    expect(listRunCandidates([join(fileBase, "missing")])).toEqual([]);
    expect(listRunCandidateDirs([join(fileBase, "missing")])).toEqual([]);
  });

  test("duplicate ids in both bases keep the first base's record", () => {
    const first = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const second = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    // Same id in both bases, distinguishable by the record's agent: the
    // first base wins, and a second-base-only id still comes through.
    const writeWithAgent = (base: string, runId: string, agent: string) => {
      const dir = join(base, runId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "meta.json"), JSON.stringify(record({ runId, agent }), null, 2));
    };
    writeWithAgent(first, "sub-a111", "first");
    writeWithAgent(second, "sub-a111", "second");
    writeWithAgent(second, "sub-b222", "second");
    const found = listRunCandidates([first, second]);
    expect(found.map((c) => [c.rec.runId, c.dir, c.rec.agent] as const).sort()).toEqual([
      ["sub-a111", join(first, "sub-a111"), "first"],
      ["sub-b222", join(second, "sub-b222"), "second"],
    ]);
  });
});

describe("listRunCandidateDirs", () => {
  test("real directories are admitted without reading metadata", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    mkdirSync(join(base, "sub-a111"), { recursive: true }); // no meta.json
    mkdirSync(join(base, "sub-a222"), { recursive: true });
    expect(listRunCandidateDirs([base]).map((c) => c.runId).sort()).toEqual(["sub-a111", "sub-a222"]);
    expect(new Map(listRunCandidateDirs([base]).map((c) => [c.runId, c.dir]))).toEqual(new Map([
      ["sub-a111", join(base, "sub-a111")],
      ["sub-a222", join(base, "sub-a222")],
    ]));
  });

  test("plain files and non-run-id names are rejected", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    writeFileSync(join(base, "sub-eeee"), "{}");
    mkdirSync(join(base, "not-a-run"), { recursive: true });
    expect(listRunCandidateDirs([base])).toEqual([]);
  });

  test.skipIf(!CAN_SYMLINK)("symlinked run entries are rejected", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const planted = mkdtempSync(join(tmpdir(), "rundir-planted-"));
    mkdirSync(join(planted, "sub-ffff"), { recursive: true });
    symlinkSync(join(planted, "sub-ffff"), join(base, "sub-ffff"));
    mkdirSync(join(base, "sub-a222"), { recursive: true });
    expect(listRunCandidateDirs([base])).toEqual([
      { runId: "sub-a222", dir: join(base, "sub-a222") },
    ]);
  });

  test("duplicate ids retain first-base behavior", () => {
    const first = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const second = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    mkdirSync(join(first, "sub-a111"), { recursive: true });
    mkdirSync(join(second, "sub-a111"), { recursive: true });
    mkdirSync(join(second, "sub-b222"), { recursive: true });
    expect(listRunCandidateDirs([first, second]).map((c) => c.runId).sort()).toEqual(["sub-a111", "sub-b222"]);
    expect(new Map(listRunCandidateDirs([first, second]).map((c) => [c.runId, c.dir]))).toEqual(new Map([
      ["sub-a111", join(first, "sub-a111")],
      ["sub-b222", join(second, "sub-b222")],
    ]));
  });

  test("a missing base enumerates as empty and a non-ENOENT listing error throws", () => {
    expect(listRunCandidateDirs([join(tmpdir(), "rundir-missing-base")])).toEqual([]);
    const fileBase = mkdtempSync(join(tmpdir(), "rundir-scan-"));
    const filePath = join(fileBase, "sub-eeee");
    writeFileSync(filePath, "{}");
    expect(() => listRunCandidateDirs([filePath])).toThrow();
  });
});

// ---------------------------------------------------------------------------
// The broken-rule pause marker: shared between enforcements.ts, child-done.ts,
// and the parent's resume hook
// ---------------------------------------------------------------------------

describe("enforcement pause marker", () => {
  const entry = (
    over: Partial<EnforcementPausedEntry> = {},
  ): EnforcementPausedEntry => ({
    ruleId: "rule-a",
    scope: "global",
    rulePath: "/rules/a.ts",
    error: "boom",
    toolName: "bash",
    pausedAt: 1_700_000_000_000,
    ...over,
  });

  test("enforcementPausedPath lives inside the run dir under the fixed name", () => {
    expect(ENFORCEMENT_PAUSED_FILE).toBe("enforcement-paused.json");
    expect(enforcementPausedPath("/runs/sub-a3f1")).toBe(
      join("/runs/sub-a3f1", "enforcement-paused.json"),
    );
  });

  test("recordEnforcementPause writes the entry atomically and dedupes identical (rulePath, error)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    const first = recordEnforcementPause(dir, entry());
    expect(first.added).toBe(true);
    expect(first.state.paused).toHaveLength(1);
    expect(existsSync(enforcementPausedPath(dir))).toBe(true);
    expect(readEnforcementPaused(dir)).toEqual({ paused: [entry()] });
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);

    const second = recordEnforcementPause(dir, entry());
    expect(second.added).toBe(false);
    expect(second.state.paused).toHaveLength(1);
  });

  test("a changed error on the same rulePath updates the entry in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    recordEnforcementPause(dir, entry());
    const updated = recordEnforcementPause(dir, entry({ error: "boom-2" }));
    expect(updated.added).toBe(true);
    expect(updated.state.paused).toHaveLength(1);
    expect(updated.state.paused[0].error).toBe("boom-2");
    expect(readEnforcementPaused(dir).paused[0].error).toBe("boom-2");
  });

  test("distinct rulePaths accumulate in the paused array", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    recordEnforcementPause(dir, entry());
    const second = recordEnforcementPause(
      dir,
      entry({ ruleId: "rule-b", rulePath: "/rules/b.ts", error: "other" }),
    );
    expect(second.added).toBe(true);
    expect(second.state.paused.map((e) => e.rulePath)).toEqual(["/rules/a.ts", "/rules/b.ts"]);
    expect(readEnforcementPaused(dir).paused.map((e) => e.ruleId)).toEqual(["rule-a", "rule-b"]);
  });

  test("readEnforcementPaused returns empty on missing, corrupt, or malformed state", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    expect(readEnforcementPaused(dir)).toEqual({ paused: [] });

    writeFileSync(enforcementPausedPath(dir), "{not json");
    expect(readEnforcementPaused(dir)).toEqual({ paused: [] });

    writeFileSync(enforcementPausedPath(dir), JSON.stringify({ paused: "nope" }));
    expect(readEnforcementPaused(dir)).toEqual({ paused: [] });

    writeFileSync(enforcementPausedPath(dir), JSON.stringify(null));
    expect(readEnforcementPaused(dir)).toEqual({ paused: [] });
  });

  test("readEnforcementPaused filters malformed items rather than failing the whole file", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    const good = entry();
    writeFileSync(
      enforcementPausedPath(dir),
      JSON.stringify({
        paused: [
          null,
          {},
          { ...good, ruleId: "" },
          { ...good, rulePath: "" },
          { ...good, error: "" },
          { ...good, toolName: "" },
          { ...good, scope: "bogus" },
          { ...good, pausedAt: "yesterday" },
          { ...good, pausedAt: Number.NaN },
          good,
        ],
      }),
    );
    expect(readEnforcementPaused(dir)).toEqual({ paused: [good] });
  });

  test("writeEnforcementPaused deletes the marker when the paused list is empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    writeEnforcementPaused(dir, { paused: [entry()] });
    expect(existsSync(enforcementPausedPath(dir))).toBe(true);
    const empty: EnforcementPausedState = { paused: [] };
    writeEnforcementPaused(dir, empty);
    expect(existsSync(enforcementPausedPath(dir))).toBe(false);
  });

  test("writeEnforcementPaused throws on an fs write error", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    expect(() =>
      writeEnforcementPaused(join(dir, "missing-dir"), { paused: [entry()] }),
    ).toThrow();
  });


  test("the reset seam pins the temp name: a blocked first temp fails the write and the next sequence lands", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    resetEnforcementPausedTemp("collision-test");
    // The first temp name the reset sequence takes, blocked as a directory so
    // the write fails.
    const blockedName = `${ENFORCEMENT_PAUSED_FILE}.collision-test.1.tmp`;
    const blocked = join(dir, blockedName);
    mkdirSync(blocked, { recursive: true });
    expect(() => writeEnforcementPaused(dir, { paused: [entry()] })).toThrow();
    // The failed write cleaned up best-effort (a directory cannot be removed
    // with force alone, so the blocked name is the test's own), and the second
    // write takes the NEXT sequence number and lands.
    writeEnforcementPaused(dir, { paused: [entry({ ruleId: "rule-b", rulePath: "/rules/b.ts" })] });
    expect(readEnforcementPaused(dir).paused.map((e) => e.ruleId)).toEqual(["rule-b"]);
    const temps = readdirSync(dir).filter((n) => n.endsWith(".tmp"));
    expect(temps).toEqual([blockedName]);
    rmSync(blocked, { recursive: true, force: true });
  });
  test("removeEnforcementPauseByPath trims one of two entries and keeps the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    recordEnforcementPause(dir, entry());
    recordEnforcementPause(dir, entry({ ruleId: "rule-b", rulePath: "/rules/b.ts", error: "other" }));
    const result = removeEnforcementPauseByPath(dir, "/rules/a.ts");
    expect(result.matched).toBe(true);
    expect(result.cleared).toBe(false);
    expect(result.remaining.map((e) => e.rulePath)).toEqual(["/rules/b.ts"]);
    expect(existsSync(enforcementPausedPath(dir))).toBe(true);
    expect(readEnforcementPaused(dir).paused.map((e) => e.rulePath)).toEqual(["/rules/b.ts"]);
  });

  test("removeEnforcementPauseByPath deletes the marker when the last entry goes", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    recordEnforcementPause(dir, entry({ ruleId: "rule-b", rulePath: "/rules/b.ts" }));
    const result = removeEnforcementPauseByPath(dir, "/rules/b.ts");
    expect(result).toEqual({ matched: true, remaining: [], cleared: true });
    expect(existsSync(enforcementPausedPath(dir))).toBe(false);
  });

  test("removeEnforcementPauseByPath leaves the file untouched on a non-match", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-paused-"));
    recordEnforcementPause(dir, entry());
    const before = readFileSync(enforcementPausedPath(dir), "utf-8");
    const result = removeEnforcementPauseByPath(dir, "/rules/other.ts");
    expect(result.matched).toBe(false);
    expect(result.cleared).toBe(false);
    expect(result.remaining).toHaveLength(1);
    expect(readFileSync(enforcementPausedPath(dir), "utf-8")).toBe(before);
  });
});

/**
 * Subprocess-isolated probe for `writeRunHold`'s Windows rename behaviour,
 * mirroring `rundir-win-rename.test.ts` for the enforcement-pause marker:
 * a `mock.module("node:fs")` rename that throws EPERM/EACCES when the
 * destination exists, then checks that EPERM retries once and EACCES is
 * not retried (old marker preserved, temp cleaned). No template literals
 * inside, so the parent test can hold it as one template literal.
 */
const WRITE_RUN_HOLD_PROBE_SOURCE = `
import { mock } from "bun:test";
import * as realFs from "node:fs";

const [runDir, rundirPath] = process.argv.slice(2);

// Capture the real functions BEFORE mocking: the namespace object is live,
// so after mock.module its bindings point back at the mock.
const real = {
	existsSync: realFs.existsSync,
	readFileSync: realFs.readFileSync,
	readdirSync: realFs.readdirSync,
	renameSync: realFs.renameSync,
	rmSync: realFs.rmSync,
	writeFileSync: realFs.writeFileSync,
};

let failMode = "EPERM";

const renameSync = (from, to) => {
	if (real.existsSync(to)) {
		throw Object.assign(
			new Error(failMode + ": operation not permitted, rename '" + from + "' -> '" + to + "'"),
			{ code: failMode },
		);
	}
	real.renameSync(from, to);
};

mock.module("node:fs", () => ({ ...real, renameSync }));

const rundir = await import(rundirPath);

const hold = (kind, createdAt) => ({
	kind,
	createdAt,
	timeoutAt: createdAt + rundir.DEFER_MAX_MS,
	ownerPane: "w1:pP",
	target: "orchestrator",
	targetPane: "w1:pR",
	...(kind === "reply-wait" ? { nonce: "0123456789abcdef0123456789abcdef" } : {}),
});
const readHolds = () => rundir.readRunHold(runDir).holds;
const temps = () => real.readdirSync(runDir).filter((n) => n.endsWith(".tmp"));

// 1. The first write lands (the destination does not exist yet).
rundir.writeRunHold(runDir, { holds: [hold("plan-review", 1700000000000)] });
const first = readHolds();
if (first.length !== 1 || first[0].kind !== "plan-review" || first[0].createdAt !== 1700000000000) {
	throw new Error("first hold write did not land: " + JSON.stringify(first));
}

// 2. A second write over the existing marker succeeds after the EPERM retry.
rundir.writeRunHold(runDir, { holds: [hold("plan-review", 1700000060000), hold("reply-wait", 1700000060000)] });
const second = readHolds();
if (second.length !== 2 || second[0].kind !== "plan-review" || second[0].createdAt !== 1700000060000 || second[1].kind !== "reply-wait") {
	throw new Error("second write over an existing marker did not replace it: " + JSON.stringify(second));
}
if (temps().length !== 0) throw new Error("temp files left behind: " + temps().join(","));

// 3. An EACCES rename failure is not retried: the old marker is preserved
// and the temp file is cleaned.
failMode = "EACCES";
let threw = false;
try {
	rundir.writeRunHold(runDir, { holds: [hold("reply-wait", 1700000120000)] });
} catch {
	threw = true;
}
if (!threw) throw new Error("EACCES rename failure was swallowed");
const kept = readHolds();
if (kept.length !== 2 || kept[0].createdAt !== 1700000060000) {
	throw new Error("old marker not preserved after EACCES: " + JSON.stringify(kept));
}
if (temps().length !== 0) throw new Error("temp file not cleaned after EACCES: " + temps().join(","));

console.log("PROBE-OK");
`;

describe("run holds and reply directives", () => {
  test("run-hold round-trips both kinds and preserves other kinds on upsert", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-"));
    const base = { createdAt: NOW, ownerPane: "w1:pParent", target: "orchestrator" as const, targetPane: "w1:pRoot" };
    upsertRunHold(dir, makeRunHold({ ...base, kind: "plan-review" }));
    upsertRunHold(dir, makeRunHold({ ...base, kind: "reply-wait", nonce: makeReplyNonce() }));
    expect(readRunHold(dir).holds.map((h) => h.kind).sort()).toEqual(["plan-review", "reply-wait"]);
    expect(removeRunHold(dir, "reply-wait", "orchestrator")).toBe(true);
    expect(readRunHold(dir).holds.map((h) => h.kind)).toEqual(["plan-review"]);
    removeAllRunHolds(dir);
    expect(existsSync(runHoldPath(dir))).toBe(false);
  });
  test("async-wait round-trips with watchIds and preserves other kinds on upsert", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-async-"));
    const base = { createdAt: NOW, ownerPane: "w1:pParent", ownerRunId: "sub-9331", target: "parent" as const, targetPane: "w1:pParent", targetRunId: "sub-9331" };
    upsertRunHold(dir, makeRunHold({ ...base, kind: "plan-review" }));
    upsertRunHold(dir, makeRunHold({ ...base, kind: "async-wait", watchIds: ["halt-1", "halt-2"] }));
    const holds = readRunHold(dir).holds;
    expect(holds.map((h) => h.kind).sort()).toEqual(["async-wait", "plan-review"]);
    expect(holds.find((h) => h.kind === "async-wait")?.watchIds).toEqual(["halt-1", "halt-2"]);
    // A same-kind async-wait replacement leaves the plan-review entry intact
    // and replaces the owned entry exactly: new watchIds and createdAt.
    upsertRunHold(dir, makeRunHold({ ...base, kind: "async-wait", watchIds: ["halt-3"], createdAt: NOW + 1_000 }));
    const replaced = readRunHold(dir).holds;
    expect(replaced.map((h) => h.kind).sort()).toEqual(["async-wait", "plan-review"]);
    const replacedAsync = replaced.find((h) => h.kind === "async-wait");
    expect(replacedAsync?.watchIds).toEqual(["halt-3"]);
    expect(replacedAsync?.createdAt).toBe(NOW + 1_000);
    expect(replacedAsync?.ownerPane).toBe("w1:pParent");
    expect(replacedAsync?.ownerRunId).toBe("sub-9331");
    expect(replacedAsync?.target).toBe("parent");
    expect(replacedAsync?.targetPane).toBe("w1:pParent");
    expect(replacedAsync?.targetRunId).toBe("sub-9331");
    // A foreign same-kind hold survives an owned replacement.
    const foreign = { ...base, ownerPane: "w1:other", ownerRunId: "sub-2222", targetPane: "w1:other", targetRunId: "sub-2222" };
    upsertRunHold(dir, makeRunHold({ ...foreign, kind: "async-wait", watchIds: ["foreign-1"], createdAt: NOW + 2_000 }));
    upsertRunHold(dir, makeRunHold({ ...base, kind: "async-wait", watchIds: ["halt-4"], createdAt: NOW + 3_000 }));
    const afterForeign = readRunHold(dir).holds;
    expect(afterForeign.filter((h) => h.kind === "async-wait").map((h) => [h.ownerPane, h.watchIds]).sort()).toEqual([
      ["w1:other", ["foreign-1"]],
      ["w1:pParent", ["halt-4"]],
    ]);
    expect(afterForeign.find((h) => h.kind === "plan-review")?.createdAt).toBe(NOW);
    expect(afterForeign.find((h) => h.ownerPane === "w1:pParent" && h.kind === "async-wait")?.createdAt).toBe(NOW + 3_000);
  });

  test("async-wait normalisation clamps timeoutAt and rejects missing or malformed watchIds", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-async-bad-"));
    const base = { createdAt: NOW, ownerPane: "w1:pParent", target: "parent" as const, targetPane: "w1:pParent" };
    const clamped: RunHold = { kind: "async-wait", createdAt: NOW, timeoutAt: NOW + DEFER_MAX_MS * 10, ownerPane: "w1:pP", target: "parent", targetPane: "w1:pP", watchIds: ["halt-1"] };
    writeRunHold(dir, { holds: [clamped] });
    expect(readRunHold(dir).holds[0].timeoutAt).toBe(NOW + DEFER_MAX_MS);
    expect(() => upsertRunHold(dir, { ...clamped, watchIds: undefined })).toThrow();
    expect(() => upsertRunHold(dir, { ...clamped, watchIds: [] })).toThrow();
    expect(() => upsertRunHold(dir, { ...clamped, watchIds: [""] })).toThrow();
    expect(() => upsertRunHold(dir, { ...clamped, kind: "bogus" as RunHold["kind"] })).toThrow();
  });

  test("owner-only async-wait removal preserves plan-review and reply-wait holds", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-async-owner-"));
    const base = { createdAt: NOW, ownerPane: "w1:pParent", ownerRunId: "sub-9331", target: "parent" as const, targetPane: "w1:pParent", targetRunId: "sub-9331" };
    upsertRunHold(dir, makeRunHold({ ...base, kind: "plan-review" }));
    upsertRunHold(dir, makeRunHold({ ...base, kind: "reply-wait", nonce: makeReplyNonce() }));
    upsertRunHold(dir, makeRunHold({ ...base, kind: "async-wait", watchIds: ["halt-1"] }));
    expect(removeRunHoldOwned(dir, "async-wait", "parent", { ownerPane: "w1:other", ownerRunId: "sub-9331" })).toBe(false);
    expect(readRunHold(dir).holds).toHaveLength(3);
    expect(removeRunHoldOwned(dir, "async-wait", "parent", { ownerPane: "w1:pParent", ownerRunId: "sub-9331" })).toBe(true);
    expect(readRunHold(dir).holds.map((h) => h.kind).sort()).toEqual(["plan-review", "reply-wait"]);
  });

  test("asyncWaitMatchesWatches requires exact live watchIds", () => {
    const base = { createdAt: NOW, ownerPane: "w1:pParent", ownerRunId: "sub-9331", target: "parent" as const, targetPane: "w1:pParent", targetRunId: "sub-9331" };
    const hold = makeRunHold({ ...base, kind: "async-wait", watchIds: ["halt-1", "halt-2"] });
    expect(asyncWaitMatchesWatches(hold, ["halt-1", "halt-2"])).toBe(true);
    expect(asyncWaitMatchesWatches(hold, ["halt-1", "halt-3"])).toBe(false);
    expect(asyncWaitMatchesWatches(hold, ["halt-2", "halt-1"])).toBe(false);
    expect(asyncWaitMatchesWatches(hold, ["halt-1"])).toBe(false);
    expect(asyncWaitMatchesWatches({ ...hold, watchIds: undefined }, ["halt-1", "halt-2"])).toBe(false);
    expect(asyncWaitMatchesWatches(hold, [])).toBe(false);
    expect(asyncWaitMatchesWatches(hold, undefined)).toBe(false);
    expect(asyncWaitMatchesWatches(makeRunHold({ ...base, kind: "plan-review" }), ["halt-1", "halt-2"])).toBe(false);
  });

  test("live watch snapshot round-trips and validates malformed state", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-live-watch-"));
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    expect(liveWatchSnapshotPath(dir)).toBe(join(dir, "live-watches.json"));
    expect(writeLiveWatchSnapshot(dir, "sub-9331", ["halt-1"])).toBe(true);
    expect(JSON.parse(readFileSync(liveWatchSnapshotPath(dir), "utf-8"))).toEqual({ version: 1, runId: "sub-9331", watchIds: ["halt-1"] });
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toEqual(["halt-1"]);
    expect(readLiveWatchSnapshot(dir, "sub-2222")).toBeUndefined();
    expect(writeLiveWatchSnapshot(dir, "sub-9331", [])).toBe(true);
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toEqual([]);
    // Malformed documents are unavailable, never empty.
    writeFileSync(liveWatchSnapshotPath(dir), "not json");
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    writeFileSync(liveWatchSnapshotPath(dir), JSON.stringify({ version: 2, runId: "sub-9331", watchIds: ["halt-1"] }));
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    writeFileSync(liveWatchSnapshotPath(dir), JSON.stringify({ version: 1, runId: "sub-2222", watchIds: ["halt-1"] }));
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    writeFileSync(liveWatchSnapshotPath(dir), JSON.stringify({ version: 1, runId: "sub-9331", watchIds: "halt-1" }));
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    writeFileSync(liveWatchSnapshotPath(dir), JSON.stringify({ version: 1, runId: "sub-9331", watchIds: [""] }));
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    writeFileSync(liveWatchSnapshotPath(dir), JSON.stringify({ version: 1, runId: "sub-9331", watchIds: ["halt-1", "halt-1"] }));
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    writeFileSync(liveWatchSnapshotPath(dir), JSON.stringify({ version: 1, runId: "sub-9331", watchIds: ["halt-1", 2] }));
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toBeUndefined();
    // Writes validate the same schema and fail without clobbering a valid state.
    expect(writeLiveWatchSnapshot(dir, "sub-9331", ["halt-1", "halt-1"])).toBe(false);
    expect(writeLiveWatchSnapshot(dir, "sub-9331", [""])).toBe(false);
    expect(writeLiveWatchSnapshot(dir, "not-a-run-id", ["halt-1"])).toBe(false);
    expect(writeLiveWatchSnapshot(dir, "sub-9331", ["halt-1"])).toBe(true);
    expect(readLiveWatchSnapshot(dir, "sub-9331")).toEqual(["halt-1"]);
    // A write into a missing directory fails and leaves no snapshot.
    const missing = join(dir, "no-such-run");
    expect(writeLiveWatchSnapshot(missing, "sub-9331", ["halt-1"])).toBe(false);
    expect(existsSync(liveWatchSnapshotPath(missing))).toBe(false);
    removeLiveWatchSnapshot(dir);
    expect(existsSync(liveWatchSnapshotPath(dir))).toBe(false);
    // Terminal cleanup removes both artifacts.
    const cleanup = mkdtempSync(join(tmpdir(), "rundir-live-watch-cleanup-"));
    upsertRunHold(cleanup, makeRunHold({ createdAt: NOW, ownerPane: "w1:pParent", ownerRunId: "sub-9331", target: "parent", targetPane: "w1:pParent", targetRunId: "sub-9331", kind: "async-wait", watchIds: ["halt-1"] }));
    expect(writeLiveWatchSnapshot(cleanup, "sub-9331", ["halt-1"])).toBe(true);
    removeAllRunHolds(cleanup);
    expect(existsSync(runHoldPath(cleanup))).toBe(false);
    expect(existsSync(liveWatchSnapshotPath(cleanup))).toBe(false);
  });


  test("processReplyKeyPair is stable within a process and rotates only when the cache is cleared", () => {
    const cache = globalThis as unknown as Record<symbol, unknown>;
    const previous = cache[PROCESS_REPLY_KEYPAIR_KEY];
    try {
      delete cache[PROCESS_REPLY_KEYPAIR_KEY];
      const first = processReplyKeyPair();
      // Repeated calls — a reloaded module instance in the same process —
      // return the identical keypair.
      expect(processReplyKeyPair()).toBe(first);
      // Clearing the slot simulates a fresh OS process: a new key is minted.
      delete cache[PROCESS_REPLY_KEYPAIR_KEY];
      const restarted = processReplyKeyPair();
      expect(restarted).not.toBe(first);
      expect(restarted.publicKey).not.toBe(first.publicKey);
    } finally {
      if (previous === undefined) delete cache[PROCESS_REPLY_KEYPAIR_KEY];
      else cache[PROCESS_REPLY_KEYPAIR_KEY] = previous;
    }
  });

  test("processReplyKeyPair rejects a cached entry whose privateKey is not a real private KeyObject", () => {
    const cache = globalThis as unknown as Record<symbol, unknown>;
    const previous = cache[PROCESS_REPLY_KEYPAIR_KEY];
    const planted = generateReplyKeyPair();
    try {
      cache[PROCESS_REPLY_KEYPAIR_KEY] = { privateKey: "not-a-key", publicKey: planted.publicKey };
      const fresh = processReplyKeyPair();
      expect(fresh.privateKey.type).toBe("private");
      expect(fresh.publicKey).not.toBe(planted.publicKey);
      expect(processReplyKeyPair()).toBe(fresh);
    } finally {
      if (previous === undefined) delete cache[PROCESS_REPLY_KEYPAIR_KEY];
      else cache[PROCESS_REPLY_KEYPAIR_KEY] = previous;
    }
  });

  test("targetPublicKey round-trips on reply-wait holds, legacy holds without it load, and a malformed stamp drops the hold", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-target-key-"));
    const kp = generateReplyKeyPair();
    const stamped = makeRunHold({ kind: "reply-wait", createdAt: NOW, ownerPane: "pane-1", ownerRunId: "sub-9331", target: "orchestrator", targetPane: "w1:p1", targetRunId: "", nonce: makeReplyNonce(), targetPublicKey: kp.publicKey });
    upsertRunHold(dir, stamped);
    expect(readRunHold(dir).holds).toEqual([stamped]);
    // Legacy: no stamp at all still loads.
    const legacy = makeRunHold({ kind: "reply-wait", createdAt: NOW, ownerPane: "pane-1", ownerRunId: "sub-9331", target: "orchestrator", targetPane: "w1:p1", targetRunId: "", nonce: makeReplyNonce() });
    writeFileSync(runHoldPath(dir), JSON.stringify({ holds: [{ ...legacy, timeoutAt: legacy.timeoutAt }] }));
    expect(readRunHold(dir).holds).toEqual([legacy]);
    // A malformed stamp is not trusted: the entry is dropped, not repaired.
    writeFileSync(runHoldPath(dir), JSON.stringify({ holds: [{ ...stamped, targetPublicKey: "ZZZ" }, legacy] }));
    expect(readRunHold(dir).holds).toEqual([legacy]);
  });

  test("stale reply-wait detection: only active stamped holds whose key differs count", () => {
    const current = generateReplyKeyPair();
    const old = generateReplyKeyPair();
    const staleHold = makeRunHold({ kind: "reply-wait", createdAt: NOW, ownerPane: "pane-1", ownerRunId: "sub-9331", target: "orchestrator", targetPane: "w1:p1", targetRunId: "", nonce: makeReplyNonce(), targetPublicKey: old.publicKey });
    const freshHold = { ...staleHold, nonce: makeReplyNonce(), targetPublicKey: current.publicKey };
    const legacyHold = { ...staleHold, nonce: makeReplyNonce() };
    delete (legacyHold as { targetPublicKey?: string }).targetPublicKey;
    const expiredStale = { ...staleHold, nonce: makeReplyNonce(), createdAt: NOW - DEFER_MAX_MS - 1, timeoutAt: NOW - 1 };
    const state = { holds: [staleHold, freshHold, legacyHold] };
    expect(isReplyWaitKeyRotated(staleHold, current.publicKey)).toBe(true);
    expect(isReplyWaitKeyRotated(freshHold, current.publicKey)).toBe(false);
    expect(isReplyWaitKeyRotated(legacyHold, current.publicKey)).toBe(false);
    expect(activeStaleReplyWait(state, current.publicKey, NOW)).toEqual(staleHold);
    expect(activeStaleReplyWait({ holds: [expiredStale] }, current.publicKey, NOW)).toBeUndefined();
    expect(staleReplyWaitFor(state, { target: "orchestrator", targetRunId: "sub-9331", fromPane: "w1:p1", fromRunId: "", now: NOW }, current.publicKey)).toEqual(staleHold);
    expect(staleReplyWaitFor(state, { target: "parent", targetRunId: "sub-9331", fromPane: "w1:p1", fromRunId: "", now: NOW }, current.publicKey)).toBeUndefined();
    expect(staleReplyWaitFor(state, { target: "orchestrator", targetRunId: "sub-9999", fromPane: "w1:p1", fromRunId: "", now: NOW }, current.publicKey)).toBeUndefined();
  });
  test("malformed holds are ignored and timeoutAt is clamped to DEFER_MAX_MS", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-bad-"));
    writeFileSync(runHoldPath(dir), JSON.stringify({ holds: [
      { kind: "bogus" },
      { kind: "plan-review", createdAt: NOW, timeoutAt: NOW + DEFER_MAX_MS * 10, ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" },
    ] }));
    const state = readRunHold(dir);
    expect(state.holds).toHaveLength(1);
    expect(state.holds[0].timeoutAt).toBe(NOW + DEFER_MAX_MS);
    expect(expiredRunHold(state, NOW + DEFER_MAX_MS)).toEqual(state.holds[0]);
    expect(expiredRunHold(state, NOW + DEFER_MAX_MS - 1)).toBeUndefined();
  });

  test("reply directives round-trip multiline text and reject unrelated input", () => {
    const kp = generateReplyKeyPair();
    const d = signReplyDirective(kp.privateKey, { targetRunId: "sub-9331", fromRunId: "", fromPane: "w1:p1", text: "line one\nline two", nonce: makeReplyNonce() });
    expect(parseReplyDirective(formatReplyDirective(d))).toEqual(d);
    expect(verifyReplyDirectiveSignature(d, kp.publicKey)).toBe(true);
    expect(verifyReplyDirectiveSignature({ ...d, text: "tampered" }, kp.publicKey)).toBe(false);
    expect(verifyReplyDirectiveSignature(d, generateReplyKeyPair().publicKey)).toBe(false);
    expect(parseReplyDirective("ordinary human input")).toBeUndefined();
    expect(parseReplyDirective("[subagent-reply] {not-json")).toBeUndefined();
    // Unsigned (4-field) directives are ordinary input, never a release.
    expect(parseReplyDirective('[subagent-reply] {"targetRunId":"sub-9331","fromRunId":"","fromPane":"w1:p1","text":"x"}')).toBeUndefined();
    expect(verifySignedReplyDirective(d, [{ pane: "w1:p1", runId: "", agent: "", publicKey: kp.publicKey }])).toBe(true);
    expect(verifySignedReplyDirective(d, [])).toBe(false);
  });

  test("reply-wait holds and directives reject malformed or legacy nonces", () => {
    const kp = generateReplyKeyPair();
    const envelope = (fields: Record<string, unknown>) => `[subagent-reply] ${JSON.stringify(fields)}`;
    // Six-field directives whose nonce is not 32 lowercase hex chars.
    for (const nonce of ["not-a-nonce", "0123456789ABCDEF0123456789ABCDEF", "0123", "", 123]) {
      expect(parseReplyDirective(envelope({ targetRunId: "sub-9331", fromRunId: "", fromPane: "w1:p1", text: "x", nonce, signature: "0".repeat(128) }))).toBeUndefined();
    }
    // Legacy envelopes: five fields with a signature but no nonce, and the
    // unsigned four-field shape, are ordinary input, never a release.
    expect(parseReplyDirective(envelope({ targetRunId: "sub-9331", fromRunId: "", fromPane: "w1:p1", text: "x", signature: "0".repeat(128) }))).toBeUndefined();
    expect(parseReplyDirective(envelope({ targetRunId: "sub-9331", fromRunId: "", fromPane: "w1:p1", text: "x" }))).toBeUndefined();
    // Signing and signature verification refuse malformed nonces too.
    expect(() => signReplyDirective(kp.privateKey, { targetRunId: "sub-9331", fromRunId: "", fromPane: "w1:p1", text: "x", nonce: "not-a-nonce" })).toThrow();
    const good = signReplyDirective(kp.privateKey, { targetRunId: "sub-9331", fromRunId: "", fromPane: "w1:p1", text: "x", nonce: makeReplyNonce() });
    expect(verifyReplyDirectiveSignature({ ...good, nonce: "not-a-nonce" }, kp.publicKey)).toBe(false);
    expect(wrapReplyForHold(kp.privateKey, { ...makeRunHold({ kind: "reply-wait", createdAt: NOW, ownerPane: "pane-1", ownerRunId: "sub-9331", target: "orchestrator", targetPane: "w1:p1", targetRunId: "", nonce: "bad" }), }, "sub-9331", "approved", { pane: "w1:p1", runId: "" })).toBeUndefined();
    // A reply-wait hold with a missing or malformed nonce never loads, while
    // a well-formed sibling survives; upserting a bad one throws.
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-bad-nonce-"));
    const valid = makeRunHold({ kind: "reply-wait", createdAt: NOW, ownerPane: "pane-1", ownerRunId: "sub-9331", target: "orchestrator", targetPane: "w1:p1", targetRunId: "", nonce: "0123456789abcdef0123456789abcdef" });
    writeFileSync(runHoldPath(dir), JSON.stringify({ holds: [
      { ...valid, nonce: undefined },
      { ...valid, nonce: "not-a-nonce" },
      { ...valid, nonce: "0123456789ABCDEF0123456789ABCDEF" },
      valid,
    ] }));
    expect(readRunHold(dir).holds).toEqual([valid]);
    expect(() => upsertRunHold(dir, { ...valid, nonce: "bad" })).toThrow();
    expect(readRunHold(dir).holds).toEqual([valid]);
  });

  test("reply keys round-trip and wrapReplyForHold signs only target-matching holds", () => {
    const kp = generateReplyKeyPair();
    const entries = [{ pane: "w1:p1", runId: "", agent: "", publicKey: kp.publicKey }];
    expect(parseReplyKeys(formatReplyKeys(entries))).toEqual(entries);
    expect(parseReplyKeys("w1:p1|||not-a-key;bad pane||" + kp.publicKey)).toEqual([]);
    const hold = makeRunHold({ kind: "reply-wait", createdAt: NOW, ownerPane: "pane-1", ownerRunId: "sub-9331", target: "orchestrator", targetPane: "w1:p1", targetRunId: "", nonce: "0123456789abcdef0123456789abcdef" });
    const wrapped = wrapReplyForHold(kp.privateKey, hold, "sub-9331", "approved", { pane: "w1:p1", runId: "" });
    expect(wrapped).toBeDefined();
    expect(parseReplyDirective(wrapped!)).toMatchObject({ targetRunId: "sub-9331", fromPane: "w1:p1", nonce: hold.nonce });
    expect(wrapReplyForHold(kp.privateKey, hold, "sub-9331", "approved", { pane: "w5:p3", runId: "sub-96ba" })).toBeUndefined();
    expect(wrapReplyForHold(kp.privateKey, { ...hold, nonce: undefined }, "sub-9331", "approved", { pane: "w1:p1", runId: "" })).toBeUndefined();
  });

  test("owner-only removal and active reply-wait lookup enforce owner, target, nonce and TTL", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-owner-"));
    const nonce = makeReplyNonce();
    const hold = makeRunHold({ kind: "reply-wait", createdAt: NOW, ownerPane: "pane-1", ownerRunId: "sub-9331", target: "orchestrator", targetPane: "w1:p1", targetRunId: "", nonce });
    upsertRunHold(dir, hold);
    expect(removeRunHold(dir, "reply-wait", "orchestrator", { ownerPane: "pane-2", ownerRunId: "sub-9331" })).toBe(false);
    expect(readRunHold(dir).holds).toEqual([hold]);
    expect(removeRunHoldOwned(dir, "reply-wait", "orchestrator", { ownerPane: "pane-1" })).toBe(false);
    const state = readRunHold(dir);
    expect(findActiveReplyWait(state, { target: "orchestrator", targetRunId: "sub-9331", fromPane: "w1:p1", fromRunId: "", now: NOW })).toEqual(hold);
    expect(findActiveReplyWait(state, { target: "parent", targetRunId: "sub-9331", fromPane: "w1:p1", fromRunId: "", now: NOW })).toBeUndefined();
    expect(findActiveReplyWait(state, { target: "orchestrator", targetRunId: "sub-9331", fromPane: "w1:p1", fromRunId: "", now: NOW + DEFER_MAX_MS })).toBeUndefined();
    expect(activeRunHolds(state, NOW + DEFER_MAX_MS - 1)).toEqual([hold]);
    expect(activeRunHolds(state, NOW + DEFER_MAX_MS)).toEqual([]);
    expect(removeRunHoldOwned(dir, "reply-wait", "orchestrator", { ownerPane: "pane-1", ownerRunId: "sub-9331" })).toBe(true);
    expect(readRunHold(dir).holds).toEqual([]);
  });

  test("a malformed same-kind upsert throws and preserves the old valid hold", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-upsert-"));
    const base = { createdAt: NOW, ownerPane: "w1:pParent", target: "orchestrator" as const, targetPane: "w1:pRoot" };
    const original = makeRunHold({ ...base, kind: "plan-review" });
    upsertRunHold(dir, original);
    const before = readFileSync(runHoldPath(dir), "utf-8");
    const malformed: RunHold[] = [
      { ...original, ownerPane: "" },
      { ...original, createdAt: Number.NaN, timeoutAt: Number.NaN },
      { ...original, timeoutAt: NOW },
      { ...original, kind: "bogus" as RunHold["kind"] },
      { ...original, ownerRunId: "not-a-run-id" },
      { ...original, target: "someone-else" as RunHold["target"] },
    ];
    for (const bad of malformed) {
      expect(() => upsertRunHold(dir, bad)).toThrow();
      expect(readRunHold(dir).holds).toEqual([original]);
      expect(readFileSync(runHoldPath(dir), "utf-8")).toBe(before);
    }
    // A valid same-kind replacement still lands after the rejected attempts.
    const replacement = makeRunHold({ ...base, kind: "plan-review", createdAt: NOW + 1_000 });
    expect(upsertRunHold(dir, replacement).holds).toEqual([replacement]);
  });

  test("expiredRunHold rejects NaN but preserves infinity boundary semantics", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-expired-"));
    const base = { createdAt: NOW, ownerPane: "w1:pParent", target: "orchestrator" as const, targetPane: "w1:pRoot" };
    upsertRunHold(dir, makeRunHold({ ...base, kind: "plan-review" }));
    const state = readRunHold(dir);
    expect(state.holds).toHaveLength(1);
    expect(expiredRunHold(state, Number.NaN)).toBeUndefined();
    expect(expiredRunHold(state, Number.POSITIVE_INFINITY)).toEqual(state.holds[0]);
    expect(expiredRunHold(state, Number.NEGATIVE_INFINITY)).toBeUndefined();
    // The finite boundary is unchanged.
    expect(expiredRunHold(state, NOW + DEFER_MAX_MS)).toEqual(state.holds[0]);
  });

  test("writeRunHold normalises before writing: clamps timeoutAt, drops malformed entries, keeps run ids", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-write-"));
    const clamped: RunHold = {
      kind: "plan-review", createdAt: NOW, timeoutAt: NOW + DEFER_MAX_MS * 10,
      ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR",
    };
    const withIds: RunHold = {
      kind: "reply-wait", createdAt: NOW + 1_000, timeoutAt: NOW + 1_000 + DEFER_MAX_MS,
      ownerPane: "w1:pP", ownerRunId: "sub-9331", target: "parent", targetPane: "w1:pR", targetRunId: "", nonce: "0123456789abcdef0123456789abcdef",
    };
    const malformed: RunHold[] = [
      { kind: "bogus", createdAt: NOW, timeoutAt: NOW + 1, ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" } as unknown as RunHold,
      { kind: "plan-review", createdAt: NOW, timeoutAt: NOW + 1, ownerPane: "", target: "orchestrator", targetPane: "w1:pR" },
      { kind: "plan-review", createdAt: NOW, timeoutAt: NOW, ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" },
      { kind: "plan-review", createdAt: Number.NaN, timeoutAt: Number.NaN, ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" },
      { kind: "plan-review", createdAt: NOW, timeoutAt: NOW + 1, ownerPane: "w1:pP", ownerRunId: "not-a-run-id", target: "orchestrator", targetPane: "w1:pR" },
    ];
    writeRunHold(dir, { holds: [clamped, ...malformed, withIds] });
    const expected: RunHold[] = [{ ...clamped, timeoutAt: NOW + DEFER_MAX_MS }, withIds];
    expect(readRunHold(dir)).toEqual({ holds: expected });
    expect(JSON.parse(readFileSync(runHoldPath(dir), "utf-8"))).toEqual({ holds: expected });
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  test("writeRunHold deletes the marker when the normalised list is empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-empty-"));
    const hold = makeRunHold({ createdAt: NOW, kind: "plan-review", ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" });
    writeRunHold(dir, { holds: [hold] });
    expect(existsSync(runHoldPath(dir))).toBe(true);
    writeRunHold(dir, { holds: [] });
    expect(existsSync(runHoldPath(dir))).toBe(false);
    // A list that normalises to empty (every entry malformed) deletes too.
    writeRunHold(dir, { holds: [hold] });
    writeRunHold(dir, { holds: [{ ...hold, ownerPane: "" }] });
    expect(existsSync(runHoldPath(dir))).toBe(false);
  });

  test("writeRunHold throws on an fs write error and cleans up its temp file", () => {
    const missing = mkdtempSync(join(tmpdir(), "rundir-hold-missing-"));
    const hold = makeRunHold({ createdAt: NOW, kind: "plan-review", ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" });
    expect(() => writeRunHold(join(missing, "no-such-dir"), { holds: [hold] })).toThrow();
    // A destination that is a directory makes the rename fail after the temp
    // file was written; the temp must be removed and the failure must throw.
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-rename-"));
    mkdirSync(runHoldPath(dir));
    expect(() => writeRunHold(dir, { holds: [hold] })).toThrow();
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(runHoldPath(dir))).toBe(true);
  });

  test("writeRunHold: EPERM over an existing marker retries once; EACCES is not retried", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-win-rename-"));
    const probe = join(dir, "probe.ts");
    const runDir = join(dir, "run");
    mkdirSync(runDir);
    writeFileSync(probe, WRITE_RUN_HOLD_PROBE_SOURCE, "utf-8");
    try {
      const res = spawnSync(process.execPath, [probe, runDir, join(dirname(fileURLToPath(import.meta.url)), "rundir.ts")], { encoding: "utf-8" });
      expect(res.stdout + res.stderr).toContain("PROBE-OK");
      expect(res.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("removeRunHold with a targetIdentity removes only the exact target, including undefined vs empty run id", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-target-"));
    const owner = { ownerPane: "w1:pParent", ownerRunId: "sub-9331" };
    const mk = (targetPane: string, targetRunId?: string) =>
      makeRunHold({
        kind: "async-wait",
        createdAt: NOW,
        ownerPane: owner.ownerPane,
        ownerRunId: owner.ownerRunId,
        target: "parent",
        targetPane,
        ...(targetRunId !== undefined ? { targetRunId } : {}),
        watchIds: ["halt-1"],
      });
    upsertRunHold(dir, mk("w1:one"));
    upsertRunHold(dir, mk("w1:two", ""));
    upsertRunHold(dir, mk("w1:two", ""));
    upsertRunHold(dir, mk("w1:two"));
    upsertRunHold(dir, mk("w1:two", "sub-2222"));
    expect(readRunHold(dir).holds).toHaveLength(4);
    // Target identity without a run id removes only the undefined-run-id hold.
    expect(removeRunHoldOwned(dir, "async-wait", "parent", owner, { targetPane: "w1:two" })).toBe(true);
    expect(readRunHold(dir).holds.map((h) => [h.targetPane, h.targetRunId ?? null])).toEqual([
      ["w1:one", null],
      ["w1:two", ""],
      ["w1:two", "sub-2222"],
    ]);
    // The empty-string run id is a distinct identity from undefined.
    expect(removeRunHold(dir, "async-wait", "parent", owner, { targetPane: "w1:one", targetRunId: "" })).toBe(false);
    expect(removeRunHold(dir, "async-wait", "parent", owner, { targetPane: "w1:one" })).toBe(true);
    expect(readRunHold(dir).holds.map((h) => [h.targetPane, h.targetRunId ?? null])).toEqual([["w1:two", ""], ["w1:two", "sub-2222"]]);
    expect(existsSync(join(dir, "run-hold.json.lock"))).toBe(false);
  });

  test("a stale run-hold lock is evicted and the mutation lands; a fresh empty lock blocks", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-stale-lock-"));
    const lock = join(dir, "run-hold.json.lock");
    writeFileSync(lock, JSON.stringify({ token: "dead-owner", pid: 999999, createdAt: NOW - 60_000 }));
    const old = new Date(NOW - 60_000);
    utimesSync(lock, old, old);
    upsertRunHold(dir, makeRunHold({ kind: "plan-review", createdAt: NOW, ownerPane: "w1:pP", target: "orchestrator", targetPane: "w1:pR" }));
    expect(readRunHold(dir).holds).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
    // A fresh empty lock is live, not stale: the bounded wait times out and throws.
    writeFileSync(lock, "");
    expect(() => writeRunHold(dir, { holds: [] })).toThrow(/lock/i);
    expect(existsSync(lock)).toBe(true);
    rmSync(lock, { force: true });
  });

  const CONCURRENT_HOLD_SOURCE = `
import { readdirSync, writeFileSync } from "node:fs";
const [runDir, rundirPath, index] = process.argv.slice(2);
const worker = Number(index);
const rundir = await import(rundirPath);
const holdFor = (tag) => rundir.makeRunHold({
  kind: "async-wait", createdAt: 1700000000000 + worker * 100 + tag,
  ownerPane: "w1:owner-" + worker, ownerRunId: "sub-9331", target: "parent",
  targetPane: "w1:target-" + worker, targetRunId: "sub-9331", watchIds: ["halt-" + worker + "-" + tag],
});
// Barrier: every worker signals, then all wait for the whole pack.
writeFileSync(runDir + "/ready-" + worker, "");
const wait = new Int32Array(new SharedArrayBuffer(4));
const deadline = Date.now() + 10000;
while (readdirSync(runDir).filter((n) => n.startsWith("ready-")).length < 6 && Date.now() < deadline) Atomics.wait(wait, 0, 0, 5);
// Concurrent bare writes and target-specific removals of throwaway holds.
// Concurrent bare writes and target-specific removals of throwaway holds.
// A peer's bare write may clobber this worker's throwaway hold between its
// upsert and removal, so retry the upsert/remove pair until it lands.
rundir.writeRunHold(runDir, { holds: [holdFor(0)] });
let removed = false;
for (let attempt = 0; attempt < 50 && !removed; attempt++) {
  rundir.upsertRunHold(runDir, holdFor(1));
  removed = rundir.removeRunHoldOwned(runDir, "async-wait", "parent", { ownerPane: "w1:owner-" + worker, ownerRunId: "sub-9331" }, { targetPane: "w1:target-" + worker, targetRunId: "sub-9331" });
}
if (!removed) throw new Error("temp removal missed after retries");
writeFileSync(runDir + "/done-" + worker, "");
const wait2 = new Int32Array(new SharedArrayBuffer(4));
while (readdirSync(runDir).filter((n) => n.startsWith("done-")).length < 6 && Date.now() < deadline + 10000) Atomics.wait(wait2, 0, 0, 5);
for (let i = 2; i < 8; i++) rundir.upsertRunHold(runDir, holdFor(i));
console.log("WORKER-OK " + worker);
`;

  test("concurrent processes upserting distinct async-wait holds all survive, with no lock or temp left", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-hold-concurrent-"));
    const runDir = join(dir, "run");
    mkdirSync(runDir);
    const probe = join(dir, "worker.ts");
    writeFileSync(probe, CONCURRENT_HOLD_SOURCE, "utf-8");
    const rundirPath = join(dirname(fileURLToPath(import.meta.url)), "rundir.ts");
    // Bun.spawn, not node:child_process: child-done.test.ts's mock.module for
    // node:child_process leaks into a combined invocation and would fake these.
    const runWorker = async (index: number): Promise<void> => {
      const child = Bun.spawn([process.execPath, probe, runDir, rundirPath, String(index)], { stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(`worker ${index} exited ${code}: ${out}${err}`);
    };
    try {
      await Promise.all([0, 1, 2, 3, 4, 5].map(runWorker));
      const holds = readRunHold(runDir).holds;
      expect(holds).toHaveLength(6);
      expect(holds.map((h) => h.ownerPane).sort()).toEqual([0, 1, 2, 3, 4, 5].map((i) => `w1:owner-${i}`));
      expect(holds.every((h) => h.watchIds?.[0] === `halt-${h.ownerPane.slice("w1:owner-".length)}-7`)).toBe(true);
      expect(JSON.parse(readFileSync(runHoldPath(runDir), "utf-8"))).toHaveProperty("holds");
      expect(readdirSync(runDir).filter((n) => n.includes("run-hold.json") && (n.endsWith(".lock") || n.endsWith(".tmp") || n.includes(".lock.")))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});


describe("worker diff artifacts", () => {
  test("path helpers use exact validated joins", async () => {
    const api = await import("./rundir.js") as any;
    const dir = "/tmp/run";
    const writer = "a".repeat(32);
    const snapshot = "snap-1";
    const sha = "b".repeat(64);
    expect(api.workerDiffManifestPath(dir)).toBe(join(dir, "worker-diff/manifest.json"));
    expect(api.workerDiffBundlePath(dir)).toBe(join(dir, "worker-diff/bundle.diff"));
    expect(api.workerDiffJournalDir(dir)).toBe(join(dir, "worker-diff/journal"));
    expect(api.workerDiffJournalSegmentPath(dir, writer)).toBe(join(dir, "worker-diff/journal", `${writer}.jsonl`));
    expect(api.workerDiffSnapshotsDir(dir)).toBe(join(dir, "worker-diff/snapshots"));
    expect(api.workerDiffSnapshotDir(dir, snapshot)).toBe(join(dir, "worker-diff/snapshots", snapshot));
    expect(api.workerDiffSnapshotIndexPath(dir, snapshot)).toBe(join(dir, "worker-diff/snapshots", snapshot, "index.json"));
    expect(api.workerDiffSnapshotObjectPath(dir, snapshot, sha)).toBe(join(dir, "worker-diff/snapshots", snapshot, "objects", sha));
    expect(api.workerDiffFinalizerLockPath(dir)).toBe(join(dir, "worker-diff/finalizer.lock"));
    expect(api.reviewerTaskPath(dir)).toBe(join(dir, "reviewer-task.md"));
  });

  test("path helpers reject relative roots and invalid components", async () => {
    const api = await import("./rundir.js") as any;
    const dir = "/tmp/run";
    expect(() => api.workerDiffManifestPath("relative/run")).toThrow(TypeError);
    expect(() => api.workerDiffJournalSegmentPath(dir, "bad")).toThrow(TypeError);
    expect(() => api.workerDiffSnapshotDir(dir, "../bad")).toThrow(TypeError);
    expect(() => api.workerDiffSnapshotObjectPath(dir, "snap-1", "xyz")).toThrow(TypeError);
  });

  test("retries a temporary-name collision without deleting the sentinel", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-temp-collision-"));
    const target = join(dir, "artifact.json");
    const collision = join(dir, `.artifact-${"00".repeat(15)}01.tmp`);
    writeFileSync(collision, "keep");
    const random = jest.spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("00000000-0000-0000-0000-000000000001")
      .mockReturnValueOnce("00000000-0000-0000-0000-000000000002");
    try {
      writeRealFileAtomic(dir, target, "published");
      expect(readFileSync(target, "utf8")).toBe("published");
      expect(readFileSync(collision, "utf8")).toBe("keep");
    } finally {
      random.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not mask a cleanup error after exclusive publication", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-temp-cleanup-"));
    const target = join(dir, "artifact.json");
    const cleanup = jest.spyOn(fs, "rmSync").mockImplementation(() => {
      throw new Error("cleanup failed");
    });
    try {
      writeRealFileExclusive(dir, target, "published");
      expect(readFileSync(target, "utf8")).toBe("published");
    } finally {
      cleanup.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("run record readers reject symlinked run directories and metadata files", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-symlink-record-"));
    const real = join(base, "real");
    const external = join(base, "external.json");
    mkdirSync(real);
    const rec = record({ runId: "sub-ab12" });
    writeFileSync(join(real, "meta.json"), JSON.stringify(rec));
    writeFileSync(external, JSON.stringify(rec));
    const link = join(base, "sub-ab12");
    symlinkSync(real, link);
    expect(readRunRecordFromDisk(base, "sub-ab12")).toBeUndefined();
    rmSync(link);
    mkdirSync(link);
    symlinkSync(external, join(link, "meta.json"));
    expect(readRunRecordFromDisk(base, "sub-ab12")).toBeUndefined();
    expect(readFileSync(external, "utf8")).toBe(JSON.stringify(rec));
    rmSync(link, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  });

  test("launch marker reader rejects a symlinked marker without changing its target", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-symlink-launch-"));
    const runDir = join(base, "sub-ab12");
    const external = join(base, "external.json");
    mkdirSync(runDir);
    const rec = record({ runId: "sub-ab12" });
    writeFileSync(external, JSON.stringify(rec));
    symlinkSync(external, launchingPath(runDir));
    expect(readLaunchingRecordFromDisk(base, "sub-ab12")).toBeUndefined();
    expect(readFileSync(external, "utf8")).toBe(JSON.stringify(rec));
    rmSync(base, { recursive: true, force: true });
  });

  test("artifact replacement and append do not overwrite a symlink target", () => {
    const dir = mkdtempSync(join(tmpdir(), "rundir-symlink-write-"));
    const target = join(dir, "target");
    const link = join(dir, "link");
    writeFileSync(target, "safe");
    symlinkSync(target, link);
    expect(() => appendRealFile(dir, link, " appended")).toThrow();
    expect(readFileSync(target, "utf8")).toBe("safe");
    writeRunArtifact(dir, link, "replacement");
    expect(lstatSync(link).isSymbolicLink()).toBe(false);
    expect(readFileSync(link, "utf8")).toBe("replacement");
    expect(readFileSync(target, "utf8")).toBe("safe");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("worker run-control path scope", () => {
  test("excludes custom control files but not workspace files or markerless look-alikes", () => {
    const base = mkdtempSync(join(tmpdir(), "rundir-control-scope-"));
    const custom = join(base, "custom-run");
    mkdirSync(custom);
    expect(isWorkerRunControlPath(custom, join(custom, "meta.json"))).toBe(true);
    expect(isWorkerRunControlPath(custom, join(custom, "changed.txt"))).toBe(false);
    const runsBase = join(base, "subagent-runs");
    const lookalike = join(runsBase, "sub-dead");
    mkdirSync(lookalike, { recursive: true });
    expect(isWorkerRunControlPath(join(runsBase, "sub-ab12"), join(lookalike, "project.txt"))).toBe(false);
    writeFileSync(join(lookalike, "meta.json"), "{}");
    expect(isWorkerRunControlPath(join(runsBase, "sub-ab12"), join(lookalike, "project.txt"))).toBe(true);
    rmSync(base, { recursive: true, force: true });
  });
});
