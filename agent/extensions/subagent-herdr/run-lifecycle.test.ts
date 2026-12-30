/**
 * Contract tests for the run lifecycle, against an in-memory effects stub:
 * no `mock.module`, no temp directories, no real timers. Every effect is a
 * queue or a log, so each behaviour is pinned by what the lifecycle asked for.
 */
import { describe, expect, test } from "bun:test";
import type { AgentProbe } from "./herdr.js";
import type { RunResult } from "./lib.js";
import type { RunRecord } from "./rundir.js";
import {
  completionSignal,
  createRunLifecycle,
  REVIVAL_WINDOW_MS,
  SETTLE_DELAY_MS,
  type RunLifecycleEffects,
} from "./run-lifecycle.js";

const NOW = 1_000_000_000;
/** Default readable-sidecar timestamp: distinct from `effects.now()`, so a test can tell a sidecar stamp from the clock. */
const SIDECAR_AT = NOW - 1_000;

const NO_SESSION: RunResult = { found: false, answered: false, text: "" };
const NO_ANSWER: RunResult = { found: true, answered: false, text: "", sessionFile: "s.jsonl" };
const CLEAN: RunResult = { found: true, answered: true, text: "<result>ok</result>", sessionFile: "s.jsonl" };

const live = (status: "idle" | "working" | "blocked" | "done"): AgentProbe => ({ kind: "state", status, name: undefined });
const GONE: AgentProbe = { kind: "gone" };

function rec(over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: "sub-0001",
    agent: "worker",
    task: "t",
    cwd: "/w",
    paneId: "w1:p1",
    status: "running",
    startedAt: NOW - 60_000,
    ...over,
  };
}

/** One stub world. Every effect logs; probes/extractions are per-run queues (last value repeats). */
function world() {
  const log: string[] = [];
  const probes = new Map<string, AgentProbe[]>();
  const results = new Map<string, RunResult[]>();
  const sidecars = new Set<string>();
  /** Readable-sidecar timestamps by run id; an explicit entry wins over the `sidecars` default (including `undefined` for a torn/malformed sidecar). */
  const sidecarAts = new Map<string, number | undefined>();
  const stamps = new Map<string, string | undefined>();
  const saved: { runId: string; status: string; finishedAt?: number; failedAttempts?: unknown; diagnostic?: string }[] = [];
  let now = NOW;
  let closeImpl: (paneId: string) => Promise<boolean> = async () => true;
  let probeImpl: ((paneId: string) => Promise<AgentProbe>) | undefined;
  let extractImpl: ((runId: string) => Promise<RunResult>) | undefined;
  /** Run ids this process is still launching (default: none). */
  const launching = new Set<string>();
  /** Run ids with an unfinished launch of their own (default: none). */
  const pending = new Set<string>();
  /** Run ids with an active enforcement-pause marker (default: none). */
  const paused = new Set<string>();
  /** Run ids with an active hold (default: none). */
  const held = new Set<string>();

  const next = <T>(m: Map<string, T[]>, key: string, fallback: T): T => {
    const q = m.get(key);
    if (!q || q.length === 0) return fallback;
    return q.length > 1 ? q.shift()! : q[0];
  };

  const effects: RunLifecycleEffects = {
    probe: async (paneId) => {
      log.push(`probe ${paneId}`);
      return probeImpl ? probeImpl(paneId) : next(probes, paneId, GONE);
    },
    close: async (paneId) => {
      log.push(`close ${paneId}`);
      return closeImpl(paneId);
    },
    extract: async (runDir, runId) => {
      log.push(`extract ${runId}`);
      expect(runDir).toBe(`/runs/${runId}`);
      return extractImpl ? extractImpl(runId) : next(results, runId, NO_SESSION);
    },
    hasSidecar: (_dir, runId) => sidecars.has(runId),
    sidecarAt: (_dir, runId) =>
      sidecarAts.has(runId) ? sidecarAts.get(runId) : sidecars.has(runId) ? SIDECAR_AT : undefined,
    evidenceStamp: (_dir, runId) => {
      log.push(`stamp ${runId}`);
      return stamps.get(runId);
    },
    saveMeta: (r) => {
      log.push(`save ${r.runId} ${r.status}`);
      saved.push({ runId: r.runId, status: r.status, finishedAt: r.finishedAt, failedAttempts: r.failedAttempts, diagnostic: r.diagnostic });
    },
    runDirOf: (runId) => `/runs/${runId}`,
    now: () => now,
    delay: async (ms) => {
      log.push(`delay ${ms}`);
    },
    isLaunching: (runId) => launching.has(runId),
    hasPendingSpawns: (rec) => pending.has(rec.runId),
    isEnforcementPaused: (rec) => paused.has(rec.runId),
    holdPolicy: {
      isHeld: (rec) => held.has(rec.runId),
      clearOnTerminal: (rec) => {
        log.push(`clear ${rec.runId}`);
      },
    },
  };

  return {
    effects,
    lifecycle: createRunLifecycle(effects),
    log,
    probes,
    results,
    launching,
    pending,
    paused,
    held,
    sidecars,
    sidecarAts,
    stamps,
    saved,
    setNow: (n: number) => {
      now = n;
    },
    setClose: (f: typeof closeImpl) => {
      closeImpl = f;
    },
    setProbe: (f: typeof probeImpl) => {
      probeImpl = f;
    },
    setExtract: (f: typeof extractImpl) => {
      extractImpl = f;
    },
    count: (prefix: string) => log.filter((l) => l.startsWith(prefix)).length,
  };
}

describe("run lifecycle: transition table", () => {
  test("running → done on a completion signal", async () => {
    const w = world();
    w.probes.set("w1:p1", [GONE]);
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "completion-signal", at: NOW });
    expect(r.status).toBe("done");
  });

  test("running → failed when the pane is gone with no signal", async () => {
    const w = world();
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ from: "running", to: "failed", cause: "pane-gone" });
  });

  test("running → cancelled", async () => {
    const w = world();
    const r = rec();
    const o = await w.lifecycle.cancel(r);
    expect(o.transition).toMatchObject({ from: "running", to: "cancelled", cause: "cancelled" });
  });

  test("failed → done for an eligible late completion", async () => {
    const w = world();
    const r = rec({ status: "failed", finishedAt: NOW - 10_000 });
    w.results.set("sub-0001", [CLEAN]);
    const s = await w.lifecycle.sweep([r]);
    expect(s.transitions).toHaveLength(1);
    expect(s.transitions[0]).toMatchObject({ from: "failed", to: "done", cause: "late-completion" });
  });

  test("done, cancelled and launch-failed records never transition again", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    w.sidecars.add("sub-0001");
    for (const r of [
      rec({ status: "done", finishedAt: NOW - 1 }),
      rec({ status: "cancelled", finishedAt: NOW - 1 }),
      rec({ status: "failed", finishedAt: NOW - 1, failedAttempts: [{ error: "x" }] }),
    ]) {
      const before = { ...r };
      expect((await w.lifecycle.read(r)).transition).toBeUndefined();
      expect((await w.lifecycle.cancel(r)).transition).toBeUndefined();
      expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
      expect(r).toEqual(before);
    }
    expect(w.saved).toEqual([]);
    expect(w.count("probe")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("launchFailed throws on a non-running record", () => {
    const w = world();
    const r = rec({ status: "done", finishedAt: NOW - 1 });
    expect(() => w.lifecycle.launchFailed(r, { error: "boom" })).toThrow(/not running/);
    expect(w.saved).toEqual([]);
  });
});

describe("run lifecycle: sole writer of status/finishedAt/failedAttempts", () => {
  test("every terminal transition stamps the injected now()", async () => {
    const w = world();
    w.setNow(NOW + 5);
    const a = rec({ runId: "sub-000a" });
    const b = rec({ runId: "sub-000b" });
    const c = rec({ runId: "sub-000c" });
    await w.lifecycle.read(a);
    await w.lifecycle.cancel(b);
    w.lifecycle.launchFailed(c, { error: "e" });
    for (const r of [a, b, c]) expect(r.finishedAt).toBe(NOW + 5);
  });

  test("only launchFailed writes failedAttempts", async () => {
    const w = world();
    const a = rec({ runId: "sub-000a" });
    const b = rec({ runId: "sub-000b" });
    await w.lifecycle.read(a); // → failed (pane gone)
    await w.lifecycle.cancel(b);
    expect(a.failedAttempts).toBeUndefined();
    expect(b.failedAttempts).toBeUndefined();
    const c = rec({ runId: "sub-000c" });
    w.lifecycle.launchFailed(c, { model: "fallback/auto", error: "e" });
    expect(c.failedAttempts).toEqual([{ model: "fallback/auto", error: "e" }]);
  });
});

describe("run lifecycle: the completion predicate", () => {
  const classify = async (result: RunResult, sidecar = false): Promise<string> => {
    const w = world();
    w.results.set("sub-0001", [result]);
    if (sidecar) w.sidecars.add("sub-0001");
    const r = rec();
    await w.lifecycle.read(r);
    return r.status;
  };

  test("the sidecar alone qualifies", async () => {
    expect(await classify(NO_ANSWER, true)).toBe("done");
    expect(await classify(NO_SESSION, true)).toBe("done");
  });

  test("a clean answer qualifies", async () => {
    expect(await classify(CLEAN)).toBe("done");
  });

  test("answered:false does not qualify", async () => {
    expect(await classify(NO_ANSWER)).toBe("failed");
  });

  for (const label of ["earlier-message", "done-arguments", "truncated-answer", "non-conforming"] as const) {
    test(`salvage "${label}" does not qualify`, async () => {
      expect(await classify({ ...CLEAN, salvagedFrom: label })).toBe("failed");
    });
  }
});

describe("run lifecycle: a delegating run holds itself open", () => {
  // The waiting-turn bug: a delegating child launches its subagents, writes a
  // `<result>` saying the run is still pending, and ends its turn so their
  // notices can wake it. Its pane reports `done` (herdr's "ready for input")
  // and its answer is clean, so the two-input predicate finished it and closed
  // the pane out from under the results it was waiting for. `hasPendingSpawns`
  // is the third input that stops that; the gone-pane arm is the one place it
  // is deliberately not asked.

  test("a live done pane, a clean answer, and an unfinished spawn: no transition at all", async () => {
    const w = world();
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN]);
    w.pending.add("sub-0001");
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(w.saved).toEqual([]);
    expect(w.count("close")).toBe(0);
  });

  test("the same run finishes once its spawn is no longer pending", async () => {
    const w = world();
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN, CLEAN]);
    w.pending.add("sub-0001");
    const r = rec();
    expect((await w.lifecycle.read(r)).transition).toBeUndefined();

    // The spawn wrote its sidecar. The worker's turn is the same clean answer,
    // and now it is allowed to finish.
    w.pending.delete("sub-0001");
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "completion-signal" });
    expect(r.status).toBe("done");
  });

  test("the worker's own sidecar decides on its own, pending spawns and all", async () => {
    const w = world();
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN]);
    w.sidecars.add("sub-0001");
    w.pending.add("sub-0001");
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
  });

  test("a gone pane is settled by the evidence alone: a dead process cannot be deferred", async () => {
    const w = world();
    w.probes.set("w1:p1", [GONE]);
    w.results.set("sub-0001", [CLEAN]);
    w.pending.add("sub-0001");
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
    expect(r.status).toBe("done");
  });

  test("a pending run is not revived out of `failed` while its spawns are out", async () => {
    const w = world();
    w.stamps.set("sub-0001", "s1");
    w.results.set("sub-0001", [CLEAN]);
    w.pending.add("sub-0001");
    const r = rec({ status: "failed", finishedAt: NOW - 60_000 });
    expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
    expect(r.status).toBe("failed");
    expect(w.count("extract")).toBe(1);
    // Releasing the spawns changes the memo key, so the unchanged stamp
    // re-extracts and the clean run revives instead of staying failed.
    w.pending.delete("sub-0001");
    const revived = await w.lifecycle.sweep([r]);
    expect(revived.transitions).toHaveLength(1);
    expect(revived.transitions[0]).toMatchObject({ from: "failed", to: "done", cause: "late-completion" });
    expect(r.status).toBe("done");
    expect(w.count("extract")).toBe(2);
  });

  test("completionSignal: the third input blocks a clean answer but never a sidecar", () => {
    expect(completionSignal(false, CLEAN, true)).toBe(false);
    expect(completionSignal(false, CLEAN, false)).toBe(true);
    expect(completionSignal(true, NO_SESSION, true)).toBe(true);
    // Omitting the argument is the old two-input behaviour, which is what an
    // effects set without `hasPendingSpawns` gets.
    expect(completionSignal(false, CLEAN)).toBe(true);
    expect(completionSignal(true, NO_SESSION)).toBe(true);
  });
});

describe("run lifecycle: reading a running record", () => {
  test("a live done pane without a signal stays running", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.results.set("sub-0001", [NO_ANSWER]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("running");
    expect(o.pane).toEqual(live("done"));
    expect(w.count("delay")).toBe(0); // readiness is not a settle
    expect(w.saved).toEqual([]);
    expect(w.count("close")).toBe(0);
  });

  test("a live done pane with a signal finishes done", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.results.set("sub-0001", [CLEAN]);
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
  });

  test("a live working pane stays running without extraction", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toBeUndefined();
    expect(w.count("extract")).toBe(0);
  });

  test("a sidecar settles done before probing a working pane", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    w.sidecars.add("sub-0001");
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle", at: SIDECAR_AT });
    expect(o.pane).toEqual({ kind: "none" });
    expect(r.status).toBe("done");
    expect(r.finishedAt).toBe(SIDECAR_AT);
    expect(w.count("probe")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("a sidecar settles done when herdr is unreachable", async () => {
    const w = world();
    w.probes.set("w1:p1", [{ kind: "unreachable", error: "herdr exited 1" }]);
    w.sidecars.add("sub-0001");
    w.results.set("sub-0001", [CLEAN]);
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
    expect(w.count("probe")).toBe(0);
  });

  test("a sidecar settles done with no close even when the pane would be gone", async () => {
    const w = world();
    w.sidecars.add("sub-0001");
    w.results.set("sub-0001", [CLEAN]);
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
    expect(w.count("probe")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("a readable sidecar stamps finishedAt with its own at, not effects.now()", async () => {
    const w = world();
    w.setNow(NOW + 123_456);
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", NOW - 42_000);
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle", at: NOW - 42_000 });
    expect(r.finishedAt).toBe(NOW - 42_000);
    expect(w.saved).toEqual([{ runId: "sub-0001", status: "done", finishedAt: NOW - 42_000, failedAttempts: undefined, diagnostic: undefined }]);
    expect(w.count("probe")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("a directory-entry sidecar that does not read as a timestamp leaves a working run running", async () => {
    // `hasSidecar` is true (the `.exit` entry exists) but `sidecarAt` is
    // undefined: a torn/partial/failed write proves nothing. The read must
    // fall through to the pane probe instead of settling `done`.
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", undefined);
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(o.pane).toEqual(live("working"));
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(w.saved).toEqual([]);
    expect(w.count("probe")).toBe(1);
    expect(w.count("extract")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("an unreadable sidecar falls through to a live done pane's clean answer, at the clock", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", undefined);
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal", at: NOW });
    expect(r.finishedAt).toBe(NOW);
    expect(w.count("probe")).toBe(1);
  });

  test("a non-finite sidecar timestamp is not proof", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", Number.NaN);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(w.count("probe")).toBe(1);
  });

  test("a throwing sidecarAt leaves the record running and falls through to the probe", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    w.sidecars.add("sub-0001");
    w.effects.sidecarAt = () => {
      throw new Error("sidecar read exploded");
    };
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(o.pane).toEqual(live("working"));
    expect(r.status).toBe("running");
    expect(w.count("probe")).toBe(1);
  });

  test("a malformed sidecar does not settle a gone pane as done", async () => {
    const w = world();
    w.probes.set("w1:p1", [GONE]);
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", undefined);
    w.results.set("sub-0001", [NO_ANSWER]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ from: "running", to: "failed", cause: "pane-gone", at: NOW });
    expect(r.status).toBe("failed");
    expect(r.finishedAt).toBe(NOW);
    expect(w.saved).toEqual([{ runId: "sub-0001", status: "failed", finishedAt: NOW, failedAttempts: undefined, diagnostic: undefined }]);
    expect(w.count("probe")).toBe(1);
    expect(w.count("close")).toBe(0);
    // The gone settle re-reads the evidence twice; a directory-entry sidecar
    // that never reads as a timestamp must not prove completion on any read.
    expect(w.count("delay")).toBe(2);
    expect(w.count("extract")).toBe(3);
  });

  test("a throwing sidecarAt does not settle a gone pane as done", async () => {
    const w = world();
    w.probes.set("w1:p1", [GONE]);
    w.sidecars.add("sub-0001");
    w.effects.sidecarAt = () => {
      throw new Error("sidecar read exploded");
    };
    w.results.set("sub-0001", [NO_ANSWER]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "failed", cause: "pane-gone" });
    expect(r.status).toBe("failed");
    expect(w.saved.map((s) => s.status)).toEqual(["failed"]);
    expect(w.count("probe")).toBe(1);
    expect(w.count("close")).toBe(0);
  });

  test("a malformed sidecar does not settle a paneless record as done", async () => {
    const w = world();
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", undefined);
    w.results.set("sub-0001", [NO_ANSWER]);
    const r = rec({ paneId: undefined });
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ from: "running", to: "failed", cause: "no-pane", at: NOW });
    expect(r.status).toBe("failed");
    expect(w.count("probe")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("a malformed sidecar does not settle a live done pane without an answer", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", undefined);
    w.results.set("sub-0001", [NO_ANSWER]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(w.saved).toEqual([]);
    expect(w.count("probe")).toBe(1);
    expect(w.count("extract")).toBe(1);
    expect(w.count("close")).toBe(0);
  });

  test("a throwing sidecarAt does not settle a live done pane without an answer", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.sidecars.add("sub-0001");
    w.effects.sidecarAt = () => {
      throw new Error("sidecar read exploded");
    };
    w.results.set("sub-0001", [NO_ANSWER]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(w.saved).toEqual([]);
    expect(w.count("probe")).toBe(1);
    expect(w.count("close")).toBe(0);
  });

  test("a sidecarOnly sweep does not settle a record whose sidecar does not read as a timestamp, and probes nothing", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    w.sidecars.add("sub-0001");
    w.sidecarAts.set("sub-0001", undefined);
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const res = await w.lifecycle.sweep([r], { sidecarOnly: true });
    expect(res.transitions).toEqual([]);
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(w.count("probe")).toBe(0);
    expect(w.count("extract")).toBe(0);
    expect(w.saved).toEqual([]);
  });

  test("a gone pane with a signal closes nothing", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]); // no sidecar: gone arm runs, signal is the clean answer
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
    expect(w.count("close")).toBe(0);
  });

  test("a sidecar still wins over a hold", async () => {
    const w = world();
    w.held.add("sub-0001");
    w.sidecars.add("sub-0001");
    w.results.set("sub-0001", [CLEAN]);
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
  });

  test("a held run with no sidecar and a clean answer stays running", async () => {
    const w = world();
    w.held.add("sub-0001");
    w.probes.set("w1:p1", [live("done")]);
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("running");
  });

  test("unreachable stays running, writes nothing, closes nothing, and keeps its error", async () => {
    const w = world();
    const probe: AgentProbe = { kind: "unreachable", error: "herdr exited 1" };
    w.probes.set("w1:p1", [probe]);
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(o.transition).toBeUndefined();
    expect(o.pane).toEqual(probe);
    expect(w.saved).toEqual([]);
    expect(w.count("close")).toBe(0);
    expect(w.count("extract")).toBe(0);
  });

  test("gone with no signal fails, persists, and never closes the pane", async () => {
    const w = world();
    const r = rec();
    await w.lifecycle.read(r);
    expect(r.status).toBe("failed");
    expect(w.saved).toEqual([{ runId: "sub-0001", status: "failed", finishedAt: NOW, failedAttempts: undefined }]);
    expect(w.count("close")).toBe(0);
  });

  test("no recorded pane settles with cause no-pane, without a probe", async () => {
    const w = world();
    const o = await w.lifecycle.read(rec({ paneId: undefined }));
    expect(o.transition).toMatchObject({ to: "failed", cause: "no-pane" });
    expect(o.pane).toEqual({ kind: "none" });
    expect(w.count("probe")).toBe(0);
  });

  test("a positive signal found after no-pane still reports completion-signal", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    const o = await w.lifecycle.read(rec({ paneId: undefined }));
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
  });

  test("a paneless record this process is still launching is observed, never classified", async () => {
    const w = world();
    // Evidence that would otherwise finish it either way: neither may be read.
    w.results.set("sub-0001", [CLEAN]);
    w.sidecars.add("sub-0001");
    w.launching.add("sub-0001");
    const r = rec({ paneId: undefined });
    const o = await w.lifecycle.read(r);
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(o.transition).toBeUndefined();
    expect(o.pane).toEqual({ kind: "launching" });
    expect(w.log).toEqual([]); // no probe, extract, delay, save, or close
  });

  test("a launching marker does not shield a record that already has its pane", async () => {
    const w = world();
    w.launching.add("sub-0001");
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "failed", cause: "pane-gone" });
  });
});

describe("run lifecycle: write ordering", () => {
  test("done: mutation → saveMeta → close", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    w.probes.set("w1:p1", [live("done")]); // a live pane is observed, so it may be closed
    const r = rec();
    w.setClose(async () => {
      // Mutation and save both happened before the close.
      expect(r.status).toBe("done");
      expect(w.saved.map((s) => s.status)).toEqual(["done"]);
      return true;
    });
    await w.lifecycle.read(r);
    expect(w.log.filter((l) => !l.startsWith("extract"))).toEqual(["probe w1:p1", "save sub-0001 done", "close w1:p1", "clear sub-0001"]);
  });

  test("failed: saves but never closes", async () => {
    const w = world();
    await w.lifecycle.read(rec());
    expect(w.count("save")).toBe(1);
    expect(w.count("close")).toBe(0);
  });

  test("cancel: mutation → saveMeta → best-effort close; a failing close does not undo it", async () => {
    const w = world();
    const r = rec();
    w.setClose(async () => {
      expect(r.status).toBe("cancelled");
      expect(w.saved.map((s) => s.status)).toEqual(["cancelled"]);
      throw new Error("herdr hung");
    });
    const o = await w.lifecycle.cancel(r);
    expect(w.log).toEqual(["save sub-0001 cancelled", "close w1:p1", "clear sub-0001"]);
    expect(o.transition?.to).toBe("cancelled");
    expect(r.status).toBe("cancelled");
    expect(r.finishedAt).toBe(NOW);
  });

  test("launchFailed writes pane ids, [attempt], status and timestamp before saving, and never closes", () => {
    const w = world();
    const r = rec({ paneId: undefined, tabId: undefined });
    const t = w.lifecycle.launchFailed(r, { model: "fallback/auto", error: "no ready" }, { paneId: "w2:p9", tabId: "w2:t3" });
    expect(t).toMatchObject({ from: "running", to: "failed", cause: "launch-failure", at: NOW });
    expect(r).toMatchObject({ paneId: "w2:p9", tabId: "w2:t3", status: "failed", finishedAt: NOW });
    expect(w.saved).toEqual([
      { runId: "sub-0001", status: "failed", finishedAt: NOW, failedAttempts: [{ model: "fallback/auto", error: "no ready" }] },
    ]);
    expect(w.count("close")).toBe(0);
  });

  test("launchFailed without a pane leaves the pane fields alone", () => {
    const w = world();
    const r = rec({ paneId: undefined });
    w.lifecycle.launchFailed(r, { error: "spawn failed" });
    expect(r.paneId).toBeUndefined();
    expect(r.tabId).toBeUndefined();
  });
});

describe("run lifecycle: settle", () => {
  test("found session, no signal: one extraction then exactly two delay/re-extract pairs", async () => {
    const w = world();
    w.results.set("sub-0001", [NO_ANSWER]);
    await w.lifecycle.read(rec());
    expect(w.log).toEqual([
      "probe w1:p1",
      "extract sub-0001",
      `delay ${SETTLE_DELAY_MS}`,
      "extract sub-0001",
      `delay ${SETTLE_DELAY_MS}`,
      "extract sub-0001",
      "save sub-0001 failed",
      "clear sub-0001",
    ]);
    expect(SETTLE_DELAY_MS).toBe(750);
  });

  test("no session: no delay", async () => {
    const w = world();
    w.results.set("sub-0001", [NO_SESSION]);
    await w.lifecycle.read(rec());
    expect(w.count("delay")).toBe(0);
    expect(w.count("extract")).toBe(1);
  });

  test("evidence appearing mid-settle stops the retries and finishes done", async () => {
    const w = world();
    w.results.set("sub-0001", [NO_ANSWER, CLEAN]);
    const o = await w.lifecycle.read(rec());
    expect(w.count("delay")).toBe(1);
    expect(w.count("extract")).toBe(2);
    expect(o.transition?.to).toBe("done");
    expect(await o.result()).toEqual(CLEAN);
  });

  test("immediate evidence: no delay at all", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    await w.lifecycle.read(rec());
    expect(w.count("delay")).toBe(0);
  });
});

describe("run lifecycle: bounded revival", () => {
  test("launch failures are never revival candidates", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    w.sidecars.add("sub-0001");
    const r = rec({ status: "failed", finishedAt: NOW - 1000, failedAttempts: [{ error: "x" }] });
    const s = await w.lifecycle.sweep([r]);
    expect(s.transitions).toEqual([]);
    expect(w.log).toEqual([]);
  });

  test("a failed record older than six minutes is neither stamped nor extracted", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    expect(REVIVAL_WINDOW_MS).toBe(6 * 60_000);
    const r = rec({ status: "failed", finishedAt: NOW - REVIVAL_WINDOW_MS - 1 });
    expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
    expect(w.log).toEqual([]);
    expect(r.status).toBe("failed");
  });

  test("a failed record with no finishedAt is bounded by startedAt", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    const r = rec({ status: "failed", startedAt: NOW - REVIVAL_WINDOW_MS - 1 });
    expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
    expect(w.log).toEqual([]);
  });

  test("first examination counts as changed (even an undefined stamp); an unchanged stamp later costs one stamp call and no extraction", async () => {
    const w = world();
    w.results.set("sub-0001", [NO_ANSWER]);
    const r = rec({ status: "failed", finishedAt: NOW - 1000 });
    await w.lifecycle.sweep([r]);
    expect(w.log).toEqual(["stamp sub-0001", "extract sub-0001"]);
    w.log.length = 0;
    await w.lifecycle.sweep([r]);
    expect(w.log).toEqual(["stamp sub-0001"]);
    expect(r.status).toBe("failed");
    expect(w.saved).toEqual([]);
  });

  test("a changed stamp plus a signal revives to done, closes the pane, cause late-completion", async () => {
    const w = world();
    const r = rec({ status: "failed", finishedAt: NOW - 1000 });
    w.stamps.set("sub-0001", "10:1");
    w.results.set("sub-0001", [NO_ANSWER]);
    expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
    w.stamps.set("sub-0001", "42:2");
    w.results.set("sub-0001", [CLEAN]);
    w.setNow(NOW + 60_000);
    const s = await w.lifecycle.sweep([r]);
    expect(s.transitions).toHaveLength(1);
    expect(s.transitions[0]).toMatchObject({ from: "failed", to: "done", cause: "late-completion", at: NOW + 60_000 });
    expect(r).toMatchObject({ status: "done", finishedAt: NOW + 60_000 });
    expect(w.log.slice(-3)).toEqual(["save sub-0001 done", "close w1:p1", "clear sub-0001"]);
    expect(await s.finished[0].result()).toEqual(CLEAN);
  });
});

describe("run lifecycle: serialization and results", () => {
  test("concurrent read() and cancel() on one run produce exactly one transition and one save", async () => {
    const w = world();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    w.setProbe(async () => {
      await gate;
      return GONE;
    });
    w.results.set("sub-0001", [CLEAN]);
    const r = rec();
    const reading = w.lifecycle.read(r);
    const cancelling = w.lifecycle.cancel(r);
    const reading2 = w.lifecycle.read(r);
    release();
    const [a, b, c] = await Promise.all([reading, cancelling, reading2]);
    const transitions = [a, b, c].filter((o) => o.transition);
    expect(transitions).toHaveLength(1);
    expect(a.transition?.to).toBe("done"); // the read was queued first
    expect(w.count("save")).toBe(1);
    expect(w.count("probe")).toBe(1);
  });

  test("result() reuses the reconciliation extraction and returns the same promise", async () => {
    const w = world();
    w.results.set("sub-0001", [CLEAN]);
    const o = await w.lifecycle.read(rec());
    const extracts = w.count("extract");
    const p1 = o.result();
    const p2 = o.result();
    expect(p1).toBe(p2);
    expect(await p1).toEqual(CLEAN);
    expect(w.count("extract")).toBe(extracts);
  });

  test("result() on a still-running read extracts at most once", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    w.results.set("sub-0001", [CLEAN]);
    const o = await w.lifecycle.read(rec());
    expect(w.count("extract")).toBe(0);
    const p1 = o.result();
    const p2 = o.result();
    expect(p1).toBe(p2);
    await p1;
    expect(w.count("extract")).toBe(1);
  });

  test("result() on a live-done read reuses its evidence extraction", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.results.set("sub-0001", [NO_ANSWER]);
    const o = await w.lifecycle.read(rec());
    await o.result();
    await o.result();
    expect(w.count("extract")).toBe(1);
  });
});

describe("run lifecycle: sweep", () => {
  test("preserves input order, isolates a throwing record, and never exceeds eight concurrent operations", async () => {
    const w = world();
    let inFlight = 0;
    let peak = 0;
    const recs = Array.from({ length: 20 }, (_, i) => rec({ runId: `sub-${String(i).padStart(4, "0")}`, paneId: `w1:p${i}` }));
    // Finish in reverse order so completion order differs from input order.
    w.setProbe(async (paneId) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const i = Number(paneId.slice(4));
      for (let k = 0; k < 20 - i; k++) await Promise.resolve();
      inFlight--;
      if (i === 5) throw new Error("bad record");
      return i % 3 === 0 ? live("working") : GONE;
    });
    const s = await w.lifecycle.sweep(recs);
    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBe(8);
    const expected = recs.filter((_, i) => i !== 5 && i % 3 !== 0).map((r) => r.runId);
    expect(s.finished.map((o) => o.run.runId)).toEqual(expected);
    expect(s.transitions.map((t) => t.run.runId)).toEqual(expected);
    expect(recs[5].status).toBe("running");
  });

  test("exclude suppresses both running reconciliation and failed revival", async () => {
    const w = world();
    w.results.set("sub-000a", [CLEAN]);
    w.results.set("sub-000b", [CLEAN]);
    const a = rec({ runId: "sub-000a" });
    const b = rec({ runId: "sub-000b", status: "failed", finishedAt: NOW - 1000 });
    const s = await w.lifecycle.sweep([a, b], { exclude: new Set(["sub-000a", "sub-000b"]) });
    expect(s.transitions).toEqual([]);
    expect(w.log).toEqual([]);
  });

  test("still-running observations are not reported as finished", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    const s = await w.lifecycle.sweep([rec()]);
    expect(s.finished).toEqual([]);
  });

  test("a sweep leaves an in-flight launch alone and still fails a crashed paneless record", async () => {
    const w = world();
    w.launching.add("sub-000a");
    const launchingRec = rec({ runId: "sub-000a", paneId: undefined });
    const crashed = rec({ runId: "sub-000b", paneId: undefined });
    const s = await w.lifecycle.sweep([launchingRec, crashed]);
    expect(launchingRec.status).toBe("running");
    expect(launchingRec.finishedAt).toBeUndefined();
    expect(s.finished.map((o) => o.run.runId)).toEqual(["sub-000b"]);
    expect(s.transitions).toMatchObject([{ run: { runId: "sub-000b" }, to: "failed", cause: "no-pane" }]);
    expect(w.log.filter((l) => l.includes("sub-000a"))).toEqual([]);
    expect(w.saved.map((x) => x.runId)).toEqual(["sub-000b"]);
  });
  test("a sidecarOnly sweep skips running records without a sidecar and probes nothing", async () => {
    const w = world();
    const a = rec({ runId: "sub-0d01" }); // running, no sidecar
    const b = rec({ runId: "sub-0d02" }); // running, sidecar on disk
    w.sidecars.add("sub-0d02");
    w.results.set("sub-0d02", [CLEAN]);
    const res = await w.lifecycle.sweep([a, b], { sidecarOnly: true });
    expect(res.finished.map((o) => o.run.runId)).toEqual(["sub-0d02"]);
    expect(res.finished[0].transition).toMatchObject({ to: "done", cause: "sidecar-settle", at: SIDECAR_AT });
    expect(a.status).toBe("running");
    expect(w.count("probe")).toBe(0);
  });

  test("a sidecarOnly sweep still examines revivable failed records", async () => {
    const w = world();
    const f = rec({ runId: "sub-0d03", status: "failed", finishedAt: NOW - 1_000 });
    w.results.set("sub-0d03", [CLEAN]);
    const res = await w.lifecycle.sweep([f], { sidecarOnly: true });
    expect(res.finished.map((o) => o.run.runId)).toEqual(["sub-0d03"]);
  });

  test("a throwing sidecarAt in a sidecarOnly sweep skips only that candidate and still settles the others", async () => {
    const w = world();
    const bad = rec({ runId: "sub-0d10", paneId: "w1:p10" }); // running; sidecarAt throws for it
    const good = rec({ runId: "sub-0d11", paneId: "w1:p11" }); // running, sidecar on disk
    const failed = rec({ runId: "sub-0d12", paneId: "w1:p12", status: "failed", finishedAt: NOW - 1_000 });
    w.sidecars.add("sub-0d11");
    w.results.set("sub-0d11", [CLEAN]);
    w.results.set("sub-0d12", [CLEAN]);
    // The bad record comes first, so an unguarded filter check would abort
    // the whole sweep before either sibling is even considered.
    w.effects.sidecarAt = (_dir, runId) => {
      if (runId === "sub-0d10") throw new Error("sidecar probe exploded");
      return w.sidecarAts.has(runId) ? w.sidecarAts.get(runId) : w.sidecars.has(runId) ? SIDECAR_AT : undefined;
    };
    const res = await w.lifecycle.sweep([bad, good, failed], { sidecarOnly: true });
    expect(res.finished.map((o) => o.run.runId)).toEqual(["sub-0d11", "sub-0d12"]);
    expect(res.transitions).toMatchObject([
      { run: { runId: "sub-0d11" }, to: "done", cause: "sidecar-settle" },
      { run: { runId: "sub-0d12" }, to: "done", cause: "late-completion" },
    ]);
    expect(bad.status).toBe("running");
    expect(bad.finishedAt).toBeUndefined();
    expect(good.status).toBe("done");
    expect(failed.status).toBe("done");
    // The throwing candidate was never read at all: no probe, extract, stamp,
    // save, close or hold-clear mentions it.
    expect(w.log.filter((l) => l.includes("sub-0d10"))).toEqual([]);
    // Sidecar settlement probes and closes nothing; only the revival closes.
    expect(w.count("probe")).toBe(0);
    expect(w.log.filter((l) => l.startsWith("close"))).toEqual(["close w1:p12"]);
    expect(w.saved.map((s) => `${s.runId}:${s.status}`)).toEqual(["sub-0d11:done", "sub-0d12:done"]);
  });

});

describe("run lifecycle: no polling", () => {
  test("each read() performs at most one probe, and a working run never delays", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("working")]);
    const r = rec();
    for (let i = 0; i < 3; i++) await w.lifecycle.read(r);
    expect(w.count("probe")).toBe(3);
    expect(w.count("delay")).toBe(0);
  });

  test("a gone settle probes once and delays a bounded twice, never more", async () => {
    const w = world();
    w.results.set("sub-0001", [NO_ANSWER]);
    await w.lifecycle.read(rec());
    expect(w.count("probe")).toBe(1);
    expect(w.count("delay")).toBe(2);
  });

  test("cancel and launchFailed never probe or delay", async () => {
    const w = world();
    await w.lifecycle.cancel(rec({ runId: "sub-000a" }));
    w.lifecycle.launchFailed(rec({ runId: "sub-000b" }), { error: "e" });
    expect(w.count("probe")).toBe(0);
    expect(w.count("delay")).toBe(0);
  });
});

describe("run lifecycle: an enforcement-paused run holds itself open", () => {
  // The pause-marker bug: a child that hit a broken rule writes
  // `<runDir>/enforcement-paused.json` and ends its turn waiting for the
  // orchestrator to fix it. Its pane reports `done` and its answer is clean,
  // so the three-input predicate finished it and closed the pane out from
  // under the wait. `isEnforcementPaused` is the fourth input that stops
  // that; the gone-pane arm is the one place it is deliberately not asked,
  // exactly like pending spawns.

  test("a live done pane, a clean answer, and an active marker: no transition at all", async () => {
    const w = world();
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN]);
    w.paused.add("sub-0001");
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("running");
    expect(r.finishedAt).toBeUndefined();
    expect(w.saved).toEqual([]);
    expect(w.count("close")).toBe(0);
  });

  test("the same run finishes once the marker is cleared", async () => {
    const w = world();
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN, CLEAN]);
    w.paused.add("sub-0001");
    const r = rec();
    expect((await w.lifecycle.read(r)).transition).toBeUndefined();

    // The orchestrator fixed the rule and the resume hook cleared the marker.
    w.paused.delete("sub-0001");
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "completion-signal" });
    expect(r.status).toBe("done");
  });

  test("the worker's own sidecar decides on its own, the marker and all", async () => {
    const w = world();
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN]);
    w.sidecars.add("sub-0001");
    w.paused.add("sub-0001");
    const o = await w.lifecycle.read(rec());
    expect(o.transition).toMatchObject({ to: "done", cause: "sidecar-settle" });
  });

  test("a gone pane is settled by the evidence alone: a paused process is not deferred", async () => {
    const w = world();
    w.probes.set("w1:p1", [GONE]);
    w.results.set("sub-0001", [CLEAN]);
    w.paused.add("sub-0001");
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
    expect(r.status).toBe("done");
  });

  test("a paused run is not revived out of `failed` while its marker is active", async () => {
    const w = world();
    w.stamps.set("sub-0001", "s1");
    w.results.set("sub-0001", [CLEAN]);
    w.paused.add("sub-0001");
    const r = rec({ status: "failed", finishedAt: NOW - 60_000 });
    expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
    expect(r.status).toBe("failed");
    expect(w.count("extract")).toBe(1);
    // Releasing the pause changes the memo key, so the unchanged stamp
    // re-extracts and the clean run revives instead of staying failed.
    w.paused.delete("sub-0001");
    const revived = await w.lifecycle.sweep([r]);
    expect(revived.transitions).toHaveLength(1);
    expect(revived.transitions[0]).toMatchObject({ from: "failed", to: "done", cause: "late-completion" });
    expect(r.status).toBe("done");
    expect(w.count("extract")).toBe(2);
  });

  test("completionSignal: the fourth input blocks a clean answer but never a sidecar", () => {
    expect(completionSignal(false, CLEAN, false, true)).toBe(false);
    expect(completionSignal(false, CLEAN, false, false)).toBe(true);
    expect(completionSignal(true, NO_SESSION, false, true)).toBe(true);
    expect(completionSignal(false, CLEAN, true, true)).toBe(false);
    // Omitting the argument is the old three-input behaviour, which is what an
    // effects set without `isEnforcementPaused` gets.
    expect(completionSignal(false, CLEAN, false)).toBe(true);
    expect(completionSignal(true, NO_SESSION, true)).toBe(true);
  });

  test("effects without isEnforcementPaused keep the three-input behaviour", async () => {
    const w = world();
    const effects: RunLifecycleEffects = { ...w.effects };
    delete effects.isEnforcementPaused;
    const lifecycle = createRunLifecycle(effects);
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN]);
    w.paused.add("sub-0001"); // the effect is gone; the marker must not matter
    const r = rec();
    const o = await lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
    expect(r.status).toBe("done");
  });
});

describe("run lifecycle: a held run holds itself open", () => {
  test("completionSignal: a held clean answer is blocked but a sidecar still wins", () => {
    expect(completionSignal(false, CLEAN, false, false, true)).toBe(false);
    expect(completionSignal(false, CLEAN, false, false, false)).toBe(true);
    expect(completionSignal(true, NO_SESSION, false, false, true)).toBe(true);
  });

  test("a held live done pane stays running until the hold clears or the sidecar arrives", async () => {
    const w = world();
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN]);
    w.held.add("sub-0001");
    const r = rec();
    expect((await w.lifecycle.read(r)).transition).toBeUndefined();
    expect(r.status).toBe("running");
    expect(w.count("save")).toBe(0);
    w.held.delete("sub-0001");
    expect((await w.lifecycle.read(r)).transition?.to).toBe("done");
  });

  test("a gone pane settles from a clean answer despite a hold", async () => {
    const w = world();
    w.probes.set("w1:p1", [GONE]);
    w.results.set("sub-0001", [CLEAN]);
    w.held.add("sub-0001");
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
    expect(r.status).toBe("done");
  });

  test("a held failed run is not revived while held", async () => {
    const w = world();
    w.stamps.set("sub-0001", "s1");
    w.results.set("sub-0001", [CLEAN]);
    w.held.add("sub-0001");
    const r = rec({ status: "failed", finishedAt: NOW - 60_000 });
    expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
    expect(r.status).toBe("failed");
    expect(w.count("extract")).toBe(1);
    // Releasing the hold changes the memo key, so the unchanged stamp
    // re-extracts and the clean run revives instead of staying failed.
    w.held.delete("sub-0001");
    const revived = await w.lifecycle.sweep([r]);
    expect(revived.transitions).toHaveLength(1);
    expect(revived.transitions[0]).toMatchObject({ from: "failed", to: "done", cause: "late-completion" });
    expect(r.status).toBe("done");
    expect(w.count("extract")).toBe(2);
  });

  test("a hold appearing during revival extraction and released before the next sweep still revives", async () => {
    const w = world();
    w.stamps.set("sub-0001", "s1");
    const r = rec({ status: "failed", finishedAt: NOW - 60_000 });
    let release!: () => void;
    let enter!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let first = true;
    w.setExtract(async () => {
      if (first) {
        first = false;
        enter();
        await gate;
      }
      return CLEAN;
    });
    const sweeping = w.lifecycle.sweep([r]);
    await entered; // extraction is in flight, keyed as unheld
    w.held.add("sub-0001"); // hold appears during extraction
    release();
    expect((await sweeping).transitions).toEqual([]);
    expect(r.status).toBe("failed");
    expect(w.count("extract")).toBe(1);
    // Hold released before the next sweep, stamp unchanged: the final
    // (held) state must not let the unheld pre-extraction key skip it.
    w.held.delete("sub-0001");
    const revived = await w.lifecycle.sweep([r]);
    expect(revived.transitions).toHaveLength(1);
    expect(revived.transitions[0]).toMatchObject({ from: "failed", to: "done", cause: "late-completion" });
    expect(r.status).toBe("done");
    expect(w.count("extract")).toBe(2);
  });

  test("a hold released between the decision and the old memo read does not leave an unheld memo key", async () => {
    const w = world();
    w.stamps.set("sub-0001", "s1");
    w.results.set("sub-0001", [CLEAN]);
    // Sequence of holdPolicy.isHeld reads: unheld for the pre-extraction key, held
    // for the post-extraction decision, then unheld for the old second
    // memo read. The single-snapshot fix consumes only the first two;
    // the third value exists solely to poison the old memo. The fourth
    // unheld read serves the next sweep's pre-extraction key.
    const sequence: boolean[] = [false, true, false, false];
    w.effects.holdPolicy!.isHeld = () => sequence.shift() ?? false;
    const r = rec({ status: "failed", finishedAt: NOW - 60_000 });

    expect((await w.lifecycle.sweep([r])).transitions).toEqual([]);
    expect(r.status).toBe("failed");
    expect(w.count("extract")).toBe(1);

    // Stamp unchanged and hold now unheld: the memo must hold the
    // decision-time (held) key, so this sweep re-extracts and revives
    // instead of matching a stale unheld key and skipping.
    const revived = await w.lifecycle.sweep([r]);
    expect(revived.transitions).toHaveLength(1);
    expect(revived.transitions[0]).toMatchObject({ from: "failed", to: "done", cause: "late-completion" });
    expect(r.status).toBe("done");
    expect(w.count("extract")).toBe(2);
  });

  test("approve mutates, saves, closes, and never extracts or probes", async () => {
    const w = world();
    const r = rec();
    const o = await w.lifecycle.approve(r);
    expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "plan-approved" });
    expect(w.log).toEqual(["save sub-0001 done", "close w1:p1", "clear sub-0001"]);
    expect(w.count("extract")).toBe(0);
    expect(w.count("probe")).toBe(0);
  });

  test("approve does nothing for a non-running record", async () => {
    const w = world();
    const r = rec({ status: "done", finishedAt: NOW - 1 });
    expect((await w.lifecycle.approve(r)).transition).toBeUndefined();
    expect(w.log).toEqual([]);
  });

  test("approve leaves a bare failed record unchanged", async () => {
    const w = world();
    const r = rec({ status: "failed", finishedAt: NOW - 60_000 });
    const o = await w.lifecycle.approve(r);
    expect(o.transition).toBeUndefined();
    expect(r.status).toBe("failed");
    expect(r.finishedAt).toBe(NOW - 60_000);
    expect(w.log).toEqual([]);
  });

  test("a failing clearOnTerminal cannot alter a durable approval", async () => {
    const w = world();
    w.effects.holdPolicy!.clearOnTerminal = () => {
      throw new Error("hold cleanup failed");
    };
    const r = rec();
    const o = await w.lifecycle.approve(r);
    expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "plan-approved" });
    expect(r.status).toBe("done");
    expect(w.saved.map((s) => s.status)).toEqual(["done"]);
    expect(w.count("close")).toBe(1);
  });

  test("a rejecting async clearOnTerminal cannot alter a durable approval", async () => {
    const w = world();
    w.effects.holdPolicy!.clearOnTerminal = () => Promise.reject(new Error("hold cleanup failed"));
    const r = rec();
    const o = await w.lifecycle.approve(r);
    expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "plan-approved" });
    expect(r.status).toBe("done");
    expect(w.saved.map((s) => s.status)).toEqual(["done"]);
    expect(w.count("close")).toBe(1);
    // Let the rejected promise settle: an unhandled rejection would surface here.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  test("timeout cancellation stores its diagnostic and default cancel keeps cause cancelled", async () => {
    const w = world();
    const r = rec();
    const timeout = await w.lifecycle.cancel(r, { cause: "review-timeout", diagnostic: "plan review timed out" });
    expect(timeout.transition).toMatchObject({ from: "running", to: "cancelled", cause: "review-timeout" });
    expect(r.status).toBe("cancelled");
    expect(r.diagnostic).toBe("plan review timed out");
    expect(w.saved[0]).toMatchObject({ status: "cancelled", diagnostic: "plan review timed out" });
    const plain = world();
    const plainRec = rec();
    const o = await plain.lifecycle.cancel(plainRec);
    expect(o.transition).toMatchObject({ cause: "cancelled" });
    expect(plainRec.diagnostic).toBeUndefined();
  });

  test("effects without holdPolicy keep the unheld behaviour", async () => {
    const w = world();
    const effects: RunLifecycleEffects = { ...w.effects };
    delete effects.holdPolicy;
    const lifecycle = createRunLifecycle(effects);
    w.setProbe(() => live("done"));
    w.results.set("sub-0001", [CLEAN]);
    w.held.add("sub-0001"); // the effect is gone; the hold must not matter
    const r = rec();
    const o = await lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done", cause: "completion-signal" });
    expect(r.status).toBe("done");
  });
  test("guarded approve probes inside the serialized transition and approves", async () => {
    const w = world();
    w.setProbe(() => Promise.resolve(live("idle")));
    const r = rec();
    const o = await w.lifecycle.approve(r, () => undefined);
    expect(o.transition).toMatchObject({ from: "running", to: "done", cause: "plan-approved" });
    expect(o.refusal).toBeUndefined();
    expect(w.log).toEqual(["probe w1:p1", "save sub-0001 done", "close w1:p1", "clear sub-0001"]);
    expect(w.count("extract")).toBe(0);
  });

  test("guarded approve refuses before probing when the guard already refuses", async () => {
    const w = world();
    w.setProbe(() => Promise.resolve(live("idle")));
    const r = rec();
    const o = await w.lifecycle.approve(r, () => "no active plan-review hold");
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toBe("no active plan-review hold");
    expect(r.status).toBe("running");
    expect(w.count("probe")).toBe(0);
    expect(w.log).toEqual([]);
  });

  test("guarded approve re-evaluates the guard after the probe: a hold expiring during the probe refuses", async () => {
    const w = world();
    let expired = false;
    w.setProbe(async () => {
      expired = true; // the deadline passes while the probe is in flight
      return live("idle");
    });
    const r = rec();
    const o = await w.lifecycle.approve(r, () => (expired ? "no active plan-review hold" : undefined));
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toBe("no active plan-review hold");
    expect(r.status).toBe("running");
    expect(w.count("save")).toBe(0);
    expect(w.count("close")).toBe(0);
    expect(w.count("clear")).toBe(0);
  });

  test("guarded approve re-evaluates the guard after the probe: a reply-wait appearing during the probe refuses", async () => {
    const w = world();
    const replyWait = new Set<string>();
    w.setProbe(async () => {
      replyWait.add("sub-0001");
      return live("idle");
    });
    const r = rec();
    const o = await w.lifecycle.approve(r, () => (replyWait.has(r.runId) ? "an active reply-wait is still waiting" : undefined));
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toBe("an active reply-wait is still waiting");
    expect(r.status).toBe("running");
    expect(w.count("save")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("guarded approve re-evaluates the guard after the probe: a pending spawn appearing during the probe refuses", async () => {
    const w = world();
    w.setProbe(async () => {
      w.pending.add("sub-0001");
      return live("idle");
    });
    const r = rec();
    const o = await w.lifecycle.approve(r, () => (w.pending.has(r.runId) ? "pending spawns exist" : undefined));
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toBe("pending spawns exist");
    expect(r.status).toBe("running");
    expect(w.count("save")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("guarded approve refuses when the pane is working", async () => {
    const w = world();
    w.setProbe(() => Promise.resolve(live("working")));
    const r = rec();
    const o = await w.lifecycle.approve(r, () => undefined);
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toBe("pane is working");
    expect(r.status).toBe("running");
    expect(w.count("save")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("guarded approve refuses when the probe throws", async () => {
    const w = world();
    w.setProbe(() => Promise.reject(new Error("herdr unreachable")));
    const r = rec();
    const o = await w.lifecycle.approve(r, () => undefined);
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toBe("pane probe failed");
    expect(r.status).toBe("running");
    expect(w.count("save")).toBe(0);
  });

  test("guarded approve refuses a record a concurrent cancel already settled", async () => {
    const w = world();
    let openClose!: (v: boolean) => void;
    const closeGate = new Promise<boolean>((res) => {
      openClose = res;
    });
    w.setClose(() => closeGate);
    const r = rec();
    const cancelP = w.lifecycle.cancel(r);
    // Let the cancel's serialized operation run its transition (and block on
    // the pane close) before the approve is queued behind it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const approveP = w.lifecycle.approve(r, () => undefined);
    openClose(true);
    const [cancelObs, approveObs] = await Promise.all([cancelP, approveP]);
    expect(cancelObs.transition).toMatchObject({ from: "running", to: "cancelled" });
    expect(approveObs.transition).toBeUndefined();
    expect(approveObs.refusal).toContain("cancelled");
    expect(r.status).toBe("cancelled");
    expect(w.count("save")).toBe(1);
    expect(w.count("close")).toBe(1);
  });

  test("guarded approve refuses after a completed cancel without probing", async () => {
    const w = world();
    w.setProbe(() => Promise.resolve(live("idle")));
    const r = rec();
    await w.lifecycle.cancel(r);
    const before = w.log.length;
    const o = await w.lifecycle.approve(r, () => undefined);
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toContain("cancelled");
    expect(w.log.length).toBe(before);
  });

  test("guarded approve rechecks status after the probe, independently of the guard", async () => {
    const w = world();
    const r = rec();
    w.setProbe(async () => {
      r.status = "cancelled"; // settled while the probe was in flight
      return live("idle");
    });
    const o = await w.lifecycle.approve(r, () => undefined);
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toContain("cancelled");
    expect(w.count("save")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

  test("guarded approve rechecks paneId after the probe, independently of the guard", async () => {
    const w = world();
    const r = rec();
    w.setProbe(async () => {
      r.paneId = "w1:pOther"; // the probed pane is no longer the recorded one
      return live("idle");
    });
    const o = await w.lifecycle.approve(r, () => undefined);
    expect(o.transition).toBeUndefined();
    expect(o.refusal).toBe("pane changed during probe");
    expect(w.count("save")).toBe(0);
    expect(w.count("close")).toBe(0);
  });

});

describe("worker diff finalization", () => {
  test("worker diff: finishDone finalizes before saveMeta and preserves save then close", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.results.set("sub-0001", [CLEAN]);
    w.effects.finalizeWorkerDiff = (r) => w.log.push(`finalize ${r.runId}`);
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(o.transition).toMatchObject({ to: "done" });
    const finalize = w.log.indexOf("finalize sub-0001");
    const save = w.log.indexOf("save sub-0001 done");
    const close = w.log.indexOf("close w1:p1");
    expect(finalize).toBeGreaterThanOrEqual(0);
    expect(finalize).toBeLessThan(save);
    expect(save).toBeLessThan(close);
  });

  test("worker diff: a throwing finalizer never blocks persistence or pane close", async () => {
    const w = world();
    w.probes.set("w1:p1", [live("done")]);
    w.results.set("sub-0001", [CLEAN]);
    let called = 0;
    w.effects.finalizeWorkerDiff = () => {
      called++;
      throw new Error("capture unavailable");
    };
    const r = rec();
    const o = await w.lifecycle.read(r);
    expect(called).toBe(1);
    expect(o.transition).toMatchObject({ to: "done" });
    expect(w.count("save")).toBe(1);
    expect(w.count("close")).toBe(1);
  });

  test("worker diff: settleFromSidecar finalizes before saveMeta and never closes the pane", async () => {
    const w = world();
    w.effects.finalizeWorkerDiff = (r) => w.log.push(`finalize ${r.runId}`);
    const r = rec();
    const t = await w.lifecycle.settleFromSidecar(r, SIDECAR_AT);
    expect(t).toMatchObject({ to: "done", cause: "sidecar-settle" });
    const finalize = w.log.indexOf("finalize sub-0001");
    const save = w.log.indexOf("save sub-0001 done");
    expect(finalize).toBeGreaterThanOrEqual(0);
    expect(finalize).toBeLessThan(save);
    expect(w.count("close")).toBe(0);
  });

  test("worker diff: failed and cancelled transitions never invoke finalization", async () => {
    const w = world();
    let called = 0;
    w.effects.finalizeWorkerDiff = () => called++;
    const failed = rec({ runId: "sub-0001" });
    await w.lifecycle.read(failed);
    expect(failed.status).toBe("failed");
    const cancelled = rec({ runId: "sub-0002" });
    await w.lifecycle.cancel(cancelled);
    expect(cancelled.status).toBe("cancelled");
    expect(called).toBe(0);
  });
});
