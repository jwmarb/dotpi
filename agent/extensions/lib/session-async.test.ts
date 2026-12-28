/**
 * Contract tests for the shared session activity probe
 * (`lib/session-async.ts`): which on-disk herdr records and tagged
 * `on_halt` watches count as a root session's pending async work, and
 * how the global cache keeps that decision fresh without rereading
 * settled, foreign, or legacy records on every probe.
 *
 * Run from the repo root: `bun test agent/extensions/lib/session-async.test.ts`
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pendingWatchIdsForSession, resetWatchesForTesting, trackWatch } from "./on-halt-watches.js";
import {
  beginSessionAsyncLaunch,
  endSessionAsyncLaunch,
  invalidateSessionAsyncRun,
  probeSessionAsync,
  resetSessionAsyncForTesting,
} from "./session-async.js";
import {
  DEFER_MAX_MS,
  readExitSidecarAt,
  listRunCandidateDirs,
  readRunRecordFromDisk,
} from "../subagent-herdr/rundir.js";

const NOW = 1_700_000_000_000;
const SESSION_A = "root-a";
const SESSION_B = "root-b";

/** Validated sidecar proof, mirroring the probe default. */
const hasValidatedSidecar = (dir: string, runId: string): boolean => readExitSidecarAt(dir, runId) !== undefined;

const dirs: string[] = [];

function freshBase(): string {
  const base = mkdtempSync(join(tmpdir(), "session-async-"));
  dirs.push(base);
  return base;
}

afterEach(() => {
  resetSessionAsyncForTesting();
  resetWatchesForTesting();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  resetSessionAsyncForTesting();
  resetWatchesForTesting();
});

/** One run directory under `base`, holding a `meta.json` that names `runId`. */
function writeRun(base: string, runId: string, over: Record<string, unknown> = {}): string {
  const dir = join(base, runId);
  mkdirSync(dir, { recursive: true });
  const meta: Record<string, unknown> = {
    runId,
    agent: "worker",
    task: "t",
    cwd: "/w",
    status: "running",
    startedAt: NOW - 60_000,
    ...over,
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  return dir;
}

/** Write the session file and its completion sidecar for `runId` in `dir`. */
function writeSidecar(dir: string, runId: string): void {
  const session = join(dir, `1750000000000_${runId}.jsonl`);
  writeFileSync(session, "{}\n");
  writeFileSync(`${session}.exit`, JSON.stringify({ at: NOW }));
}

/**
 * Counting wrappers over the real disk readers, so a test asserts how
 * many times the probe actually read a record, not merely what it
 * decided. `listCalls` counts directory enumerations.
 */
function counting(base: string) {
  const reads = new Map<string, number>();
  let readTotal = 0;
  let listCalls = 0;
  const readRecord = (runsDir: string, runId: string) => {
    readTotal++;
    reads.set(runId, (reads.get(runId) ?? 0) + 1);
    return readRunRecordFromDisk(runsDir, runId);
  };
  const listDirs = (bases: readonly string[]) => {
    listCalls++;
    return listRunCandidateDirs(bases);
  };
  const probe = (sessionId: string, now: number = NOW) =>
    probeSessionAsync(sessionId, {
      runsDir: base,
      now,
      listDirs,
      readRecord,
      hasSidecar: hasValidatedSidecar,
    });
  return {
    probe,
    get readTotal() {
      return readTotal;
    },
    get listCalls() {
      return listCalls;
    },
    readsFor: (runId: string) => reads.get(runId) ?? 0,
  };
}

const CAN_SYMLINK = (() => {
  try {
    const d = mkdtempSync(join(tmpdir(), "session-async-sym-"));
    symlinkSync(d, join(d, "l"));
    rmSync(d, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
})();

describe("probeSessionAsync", () => {
  test("matching running records and tagged watches produce one session activity decision", () => {
    const base = freshBase();
    writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    trackWatch("halt-1", SESSION_A);
    trackWatch("halt-2", SESSION_B);
    trackWatch("halt-3");

    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 2 });
    expect(c.probe(SESSION_B)).toEqual({ pending: true, count: 1 });
    expect(pendingWatchIdsForSession(SESSION_A)).toEqual(["halt-1"]);
  });

  test("direct and nested descendants stay pending after the parent finishes", () => {
    const base = freshBase();
    writeRun(base, "sub-1111", { rootSessionId: SESSION_A, status: "done" });
    writeRun(base, "sub-2222", { rootSessionId: SESSION_A, parentRunId: "sub-1111" });
    writeRun(base, "sub-3333", { rootSessionId: SESSION_A, parentRunId: "sub-2222" });

    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 2 });
  });

  test("health-check records are included only with the same root id", () => {
    const base = freshBase();
    writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    writeRun(base, "sub-4444", { rootSessionId: SESSION_A, healthCheckOf: "sub-a111" });
    writeRun(base, "sub-5555", { rootSessionId: SESSION_B, healthCheckOf: "sub-a111" });
    writeRun(base, "sub-6666", { healthCheckOf: "sub-a111" });

    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 2 });
  });

  test("foreign, legacy, malformed, terminal, and expired records are ignored", () => {
    const base = freshBase();
    writeRun(base, "sub-7777", { rootSessionId: SESSION_B });
    writeRun(base, "sub-8888", {});
    writeRun(base, "sub-9999", { rootSessionId: 42 });
    writeRun(base, "sub-aaaa", { rootSessionId: "bad id!" });
    writeRun(base, "sub-bbbb", { rootSessionId: SESSION_A, status: "done" });
    writeRun(base, "sub-cccc", { rootSessionId: SESSION_A, startedAt: NOW - DEFER_MAX_MS - 1 });

    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
    expect(c.readTotal).toBe(6);
  });

  test("corrupt and unreadable metadata fails open and a later valid record is revalidated", () => {
    const base = freshBase();
    const corrupt = join(base, "sub-a111");
    mkdirSync(corrupt, { recursive: true });
    writeFileSync(join(corrupt, "meta.json"), "{not json");
    mkdirSync(join(base, "sub-a222"), { recursive: true }); // no meta.json at all
    trackWatch("halt-1", SESSION_A);

    const c = counting(base);
    // Fails open to the live watch activity rather than throwing.
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(2);
    // Within the discovery interval an invalid record is not reread.
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(2);

    writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    writeRun(base, "sub-a222", { rootSessionId: SESSION_A });
    expect(c.probe(SESSION_A, NOW + 251)).toEqual({ pending: true, count: 3 });
    expect(c.readTotal).toBe(4);
  });

  test.skipIf(!CAN_SYMLINK)("symlinked run entries are ignored", () => {
    const base = freshBase();
    writeRun(base, "sub-a222", { rootSessionId: SESSION_A });
    const planted = freshBase();
    writeRun(planted, "sub-ffff", { rootSessionId: SESSION_A });
    symlinkSync(join(planted, "sub-ffff"), join(base, "sub-ffff"));

    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(1);
  });

  test("sidecar ends disk activity even before the briefing is delivered", () => {
    const base = freshBase();
    const dir = writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(1);

    writeSidecar(dir, "sub-a111");
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
    expect(c.readTotal).toBe(2);
  });

  test("a malformed sidecar does not end disk activity until a finite `at` lands", () => {
    const base = freshBase();
    const dir = writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });

    // A torn `{}` (or unparseable) sidecar proves nothing: the probe must
    // keep reporting pending, exactly as the lifecycle refuses to settle.
    const session = join(dir, "1750000000000_sub-a111.jsonl");
    writeFileSync(session, "{}\n");
    writeFileSync(`${session}.exit`, "{}\n");
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    writeFileSync(`${session}.exit`, "{not json");
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });

    // A readable sidecar with a finite `at` ends activity.
    writeFileSync(`${session}.exit`, JSON.stringify({ at: NOW }));
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
  });

  test("in-flight overlay covers missing metadata and is removed on launch failure", () => {
    const base = freshBase();
    const dir = join(base, "sub-a111");
    const token = beginSessionAsyncLaunch({
      runId: "sub-a111",
      rootSessionId: SESSION_A,
      dir,
      startedAt: NOW,
    });

    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(0);
    // A foreign overlay does not count for this session.
    const foreign = beginSessionAsyncLaunch({
      runId: "sub-a222",
      rootSessionId: SESSION_B,
      dir: join(base, "sub-a222"),
      startedAt: NOW,
    });
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    endSessionAsyncLaunch(foreign);

    // A second launch of the same run keeps the overlay alive when the
    // first (stale) token ends; ending the live token removes it.
    const newer = beginSessionAsyncLaunch({
      runId: "sub-a111",
      rootSessionId: SESSION_A,
      dir,
      startedAt: NOW,
    });
    endSessionAsyncLaunch(token);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    endSessionAsyncLaunch(newer);
    endSessionAsyncLaunch(newer); // a stale end is a no-op
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });

    // Expired and sidecarred launches do not count.
    const expired = beginSessionAsyncLaunch({
      runId: "sub-3333",
      rootSessionId: SESSION_A,
      dir: join(base, "sub-3333"),
      startedAt: NOW - DEFER_MAX_MS - 1,
    });
    const sidecarred = join(base, "sub-4444");
    mkdirSync(sidecarred, { recursive: true });
    writeSidecar(sidecarred, "sub-4444");
    const withSidecar = beginSessionAsyncLaunch({
      runId: "sub-4444",
      rootSessionId: SESSION_A,
      dir: sidecarred,
      startedAt: NOW,
    });
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
    endSessionAsyncLaunch(expired);
    endSessionAsyncLaunch(withSidecar);
  });

  test("watch and run ids with the same text count as distinct activity kinds", () => {
    const base = freshBase();
    writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    trackWatch("sub-a111", SESSION_A);
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 2 });

    const token = beginSessionAsyncLaunch({
      runId: "sub-a111",
      rootSessionId: SESSION_A,
      dir: join(base, "sub-a111"),
      startedAt: NOW,
    });
    // The overlay copy of the same run deduplicates with its disk record.
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 2 });
    endSessionAsyncLaunch(token);
  });

  test("cache revalidates active and new candidates without rereading settled foreign or legacy records", () => {
    const base = freshBase();
    writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    writeRun(base, "sub-bbbb", { rootSessionId: SESSION_A, status: "done" });
    writeRun(base, "sub-7777", { rootSessionId: SESSION_B });
    writeRun(base, "sub-8888", {});

    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(4);
    expect(c.listCalls).toBe(1);

    // An immediate second probe rereads only the active candidate.
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(5);
    expect(c.listCalls).toBe(1);
    expect(c.readsFor("sub-bbbb")).toBe(1);
    expect(c.readsFor("sub-7777")).toBe(1);
    expect(c.readsFor("sub-8888")).toBe(1);

    writeRun(base, "sub-dddd", { rootSessionId: SESSION_A });
    expect(c.probe(SESSION_A, NOW + 251)).toEqual({ pending: true, count: 2 });
    expect(c.readTotal).toBe(7);
    expect(c.listCalls).toBe(2);
    expect(c.readsFor("sub-a111")).toBe(3);
    expect(c.readsFor("sub-bbbb")).toBe(1);
    expect(c.readsFor("sub-7777")).toBe(1);
    expect(c.readsFor("sub-8888")).toBe(1);
    expect(c.readsFor("sub-dddd")).toBe(1);

    // An active status change is visible on the next probe.
    writeRun(base, "sub-a111", { rootSessionId: SESSION_A, status: "done" });
    expect(c.probe(SESSION_A, NOW + 300)).toEqual({ pending: true, count: 1 });
    expect(c.readsFor("sub-a111")).toBe(4);
  });

  test("cache is keyed by session and runs dir and cold restart rediscovers durable records", () => {
    const baseA = freshBase();
    const baseB = freshBase();
    writeRun(baseA, "sub-a111", { rootSessionId: SESSION_A });
    writeRun(baseB, "sub-2222", { rootSessionId: SESSION_B });

    const ca = counting(baseA);
    expect(ca.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(ca.readTotal).toBe(1);
    // Same runs dir, different session: a separate cache, so the run is
    // read again and classified foreign for the other session.
    expect(ca.probe(SESSION_B)).toEqual({ pending: false, count: 0 });
    expect(ca.readTotal).toBe(2);
    // The first session's cache is untouched by the second session's probe.
    expect(ca.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(ca.readTotal).toBe(3);

    const cb = counting(baseB);
    expect(cb.probe(SESSION_B)).toEqual({ pending: true, count: 1 });
    expect(cb.readTotal).toBe(1);

    // A cold restart (fresh global state) rediscovers the durable record.
    resetSessionAsyncForTesting();
    expect(ca.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(ca.readTotal).toBe(4);
  });

  test("invalidation forces rediscovery inside the discovery window even with no cached entry", () => {
    const base = freshBase();
    const c = counting(base);
    // Prime the cache with an empty enumeration.
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
    expect(c.listCalls).toBe(1);

    // A new running record written inside the 250 ms window is not
    // seen by a plain probe...
    writeRun(base, "sub-c001", { rootSessionId: SESSION_A });
    expect(c.probe(SESSION_A, NOW + 10)).toEqual({ pending: false, count: 0 });
    expect(c.listCalls).toBe(1);

    // ...but invalidation forces rediscovery even though no cache
    // entry existed for this run id.
    invalidateSessionAsyncRun("sub-c001");
    expect(c.probe(SESSION_A, NOW + 20)).toEqual({ pending: true, count: 1 });
    expect(c.listCalls).toBe(2);
    expect(c.readsFor("sub-c001")).toBe(1);
  });

  test("overlay retirement rediscovers a record written during the launch", () => {
    const base = freshBase();
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });

    const token = beginSessionAsyncLaunch({
      runId: "sub-a111",
      rootSessionId: SESSION_A,
      dir: join(base, "sub-a111"),
      startedAt: NOW,
    });
    expect(c.probe(SESSION_A, NOW + 10)).toEqual({ pending: true, count: 1 });

    // The launch writes its running record, then retires the overlay.
    // The immediate probe must rediscover the record from disk, not
    // skip discovery because no cache entry existed for the run.
    writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    endSessionAsyncLaunch(token);
    expect(c.probe(SESSION_A, NOW + 20)).toEqual({ pending: true, count: 1 });
    expect(c.readsFor("sub-a111")).toBe(1);
  });

  test("a failed forced scan retains invalidation for the next probe", () => {
    const base = freshBase();
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
    writeRun(base, "sub-c001", { rootSessionId: SESSION_A });
    invalidateSessionAsyncRun("sub-c001");

    let failEnumeration = true;
    const probe = (now: number) =>
      probeSessionAsync(SESSION_A, {
        runsDir: base,
        now,
        listDirs: (bases) => {
          if (failEnumeration) throw new Error("enumeration boom");
          return listRunCandidateDirs(bases);
        },
        readRecord: readRunRecordFromDisk,
        hasSidecar: hasValidatedSidecar,
      });
    // The failed forced scan fails open; the invalidation survives it.
    expect(probe(NOW + 10)).toEqual({ pending: false, count: 0 });
    failEnumeration = false;
    expect(probe(NOW + 20)).toEqual({ pending: true, count: 1 });
  });

  test("an empty forced scan retains invalidation for the next probe", () => {
    const base = freshBase();
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
    invalidateSessionAsyncRun("sub-c001");

    let returnEmpty = true;
    const probe = (now: number) =>
      probeSessionAsync(SESSION_A, {
        runsDir: base,
        now,
        listDirs: (bases) => (returnEmpty ? [] : listRunCandidateDirs(bases)),
        readRecord: readRunRecordFromDisk,
        hasSidecar: hasValidatedSidecar,
      });
    expect(probe(NOW + 10)).toEqual({ pending: false, count: 0 });
    // The record appears after the empty forced scan, still inside
    // the window: the retained force must rediscover it.
    writeRun(base, "sub-c001", { rootSessionId: SESSION_A });
    returnEmpty = false;
    expect(probe(NOW + 20)).toEqual({ pending: true, count: 1 });
  });

  test("enumeration failure fails open to live watches and overlay only, not cached active records", () => {
    const base = freshBase();
    writeRun(base, "sub-a111", { rootSessionId: SESSION_A });
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: true, count: 1 });
    expect(c.readTotal).toBe(1);

    trackWatch("halt-1", SESSION_A);
    const token = beginSessionAsyncLaunch({
      runId: "sub-b222",
      rootSessionId: SESSION_A,
      dir: join(base, "sub-b222"),
      startedAt: NOW,
    });

    let failEnumeration = true;
    const probe = (now: number) =>
      probeSessionAsync(SESSION_A, {
        runsDir: base,
        now,
        listDirs: (bases) => {
          if (failEnumeration) throw new Error("enumeration boom");
          return listRunCandidateDirs(bases);
        },
        readRecord: readRunRecordFromDisk,
        hasSidecar: hasValidatedSidecar,
      });
    // Past the discovery interval with a failing enumeration: the
    // cached active record is not trusted, only the live watch and
    // the in-flight overlay answer.
    expect(probe(NOW + 251)).toEqual({ pending: true, count: 2 });
    failEnumeration = false;
    expect(probe(NOW + 260)).toEqual({ pending: true, count: 3 });
    endSessionAsyncLaunch(token);
  });

  test("malformed root ids are legacy and are not reread at discovery intervals", () => {
    const base = freshBase();
    writeRun(base, "sub-9999", { rootSessionId: 42 });
    writeRun(base, "sub-aaaa", { rootSessionId: "bad id!" });
    const c = counting(base);
    expect(c.probe(SESSION_A)).toEqual({ pending: false, count: 0 });
    expect(c.readTotal).toBe(2);
    // Repeated probes past each discovery interval re-enumerate but
    // must not reread malformed-root records.
    expect(c.probe(SESSION_A, NOW + 251)).toEqual({ pending: false, count: 0 });
    expect(c.probe(SESSION_A, NOW + 501)).toEqual({ pending: false, count: 0 });
    expect(c.probe(SESSION_A, NOW + 751)).toEqual({ pending: false, count: 0 });
    expect(c.readsFor("sub-9999")).toBe(1);
    expect(c.readsFor("sub-aaaa")).toBe(1);
    expect(c.listCalls).toBe(4);
  });
});
