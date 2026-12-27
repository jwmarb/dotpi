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
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFER_MAX_MS,
  ENFORCEMENT_PAUSED_FILE,
  enforcementPausedPath,
  type EnforcementPausedEntry,
  type EnforcementPausedState,
  readEnforcementPaused,
  recordEnforcementPause,
  removeEnforcementPauseByPath,
  writeEnforcementPaused,
  resetEnforcementPausedTemp,
  REVIVAL_WINDOW_MS,
  deferWithin,
  hasExitSidecar,
  isTerminalRecord,
  launchedBy,
  listRunCandidateDirs,
  listRunCandidates,
  pendingSpawnsOf,
  readExitSidecarAt,
  readRunRecordFromDisk,
  runDirBasesOf,
  type RunRecord,
  withinLifetime,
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
    const names = readdirSync(REAL_RUNS).filter((n) => /^sub-[0-9a-f]{4}$/.test(n));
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
