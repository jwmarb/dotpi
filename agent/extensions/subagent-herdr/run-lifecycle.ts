/**
 * The run lifecycle: the one owner of completion evidence and of every legal
 * `RunRecord` terminal transition.
 *
 * Before this module the decision "has this run finished, and how?" was made
 * in four places — `reconcile`, `finishRun`, the liveness tick's hand-written
 * revival loop, and the `cancel` arm — each mutating `status`/`finishedAt` on
 * its own. Here it is made once:
 *
 * - **One completion predicate** ({@link RunLifecycle} internals, `completed`):
 *   the `.exit` sidecar, or a *clean* transcript answer (`answered` and no
 *   `salvagedFrom`). A salvage proves the child produced text, not that it
 *   stopped, and herdr's `done` pane state is readiness ("ready for input"),
 *   never termination.
 * - **One writer** of `status`, `finishedAt` and `failedAttempts`.
 * - **One transition table:** `running → done | failed | cancelled`, and
 *   `failed → done` (late completion) only for a run that actually launched —
 *   a launch failure (`failedAttempts` present) never revives.
 * - **Per-run serialization:** every operation on one run id queues behind the
 *   previous one, so a concurrent read and cancel produce exactly one
 *   transition.
 *
 * - **An in-flight launch is not evidence.** A record this process is still
 *   launching (registered, no pane attached yet) is observed as `launching`
 *   and never classified; only a paneless record *not* in flight — one left
 *   by a crash mid-spawn — settles as `no-pane`.
 *
 * It never polls and never waits for a run to finish: a read first
 * validates the `.exit` sidecar (no probe), and only when that proves
 * nothing does it make at most one pane probe, plus, only when the pane
 * is gone or absent, a short bounded settle (two
 * {@link SETTLE_DELAY_MS} re-reads) for the sidecar write that races herdr's
 * detection of the exit.
 *
 * Pi-free by construction (every effect is injected), so the whole state
 * machine is tested against an in-memory stub.
 *
 * @module subagent-herdr/run-lifecycle
 */
import type { AgentProbe } from "./herdr.js";
import type { RunResult } from "./lib.js";
import type { FailedAttempt, RunRecord, RunStatus } from "./rundir.js";
import { REVIVAL_WINDOW_MS } from "./rundir.js";
import type { ParentRunHoldPolicy } from "./run-hold-policy.js";

export { REVIVAL_WINDOW_MS };

/** Patience between settle re-reads of a gone/absent pane's evidence. */
export const SETTLE_DELAY_MS = 750;

/** Settle re-reads after the first extraction, when a session exists but no signal does. */
const SETTLE_RETRIES = 2;


/** At most this many records are reconciled at once by a sweep. */
const SWEEP_CONCURRENCY = 8;

/** Everything the lifecycle touches outside itself. */
export interface RunLifecycleEffects {
  /** One three-way pane probe (never throws in production). */
  probe(paneId: string): Promise<AgentProbe>;
  /** Close a pane; best-effort. */
  close(paneId: string): Promise<boolean>;
  /** Read the run's transcript answer. */
  extract(runDir: string, runId: string): Promise<RunResult>;
  /** Validated `.exit` sidecar proof: a readable sidecar with a finite `at`. */
  hasSidecar(runDir: string, runId: string): boolean;
  /**
   * When the run's `.exit` sidecar was written — the timestamp proof, as
   * opposed to {@link hasSidecar}'s directory-entry existence check.
   * `undefined` when there is no readable sidecar, its JSON is malformed,
   * or its `at` is not a finite number (a torn/partial write proves
   * nothing). Production binds `readExitSidecarAt`; the sidecar-first
   * `finishedAt` with it. The live and dead completion arms and the
   * `sidecarOnly` sweep pre-filter take their sidecar proof from here too:
   * only a finite value proves completion, and a malformed or throwing
   * sidecar proves nothing anywhere.
   */
  sidecarAt(runDir: string, runId: string): number | undefined;
  /**
   * A cheap fingerprint of the run's completion evidence — the session
   * file's and the prompt file's size/mtime (`undefined` when there is none
   * to fingerprint). Revival extracts only when it changed.
   */
  evidenceStamp(runDir: string, runId: string): string | undefined;
  /** Persist the record; best-effort (today's contract). */
  saveMeta(rec: RunRecord): void;
  runDirOf(runId: string): string;
  now(): number;
  delay(ms: number): Promise<void>;
  /**
   * Is this process still launching the run (registered, pane not yet
   * attached)? Process-local and never persisted, so a record recovered after
   * a crash mid-spawn is not in flight and still settles as `no-pane`.
   */
  isLaunching(runId: string): boolean;
  /**
   * Does this run have launches of its own that have not finished?
   *
   * The third input to {@link completionSignal} — the pending-spawn predicate
   * over the *whole* on-disk registry, which is why it is an effect and not
   * something this module can read: the lifecycle knows one run dir at a time,
   * and the answer needs every run dir under both of this process's bases.
   * Absent means "no", which is every behaviour this module had before the
   * predicate gained the input.
   */
  hasPendingSpawns?(rec: RunRecord): boolean;
  /**
   * Is this run paused by a broken enforcement rule (its
   * `enforcement-paused.json` marker active)? The fourth input to
   * {@link completionSignal} for live-pane reads and revival: a paused run is
   * waiting for the orchestrator to fix the rule, so a clean answer is not
   * completion yet. Absent means "no".
   */
  isEnforcementPaused?(rec: RunRecord): boolean;
  /**
   * The run-hold policy slice. `isHeld` is the fifth input to
   * {@link completionSignal} for live-pane reads and revival: a held run is
   * waiting on a plan review or a reply, so a clean answer is not completion
   * yet. The sidecar still wins over it, and the gone-pane arm pins it off
   * exactly as it pins off the third and fourth inputs. Absent means "no".
   * `clearOnTerminal` drops this run's hold marker(s) after a terminal
   * transition. Best-effort: a failure must not alter the durable transition.
   * The policy's type is `void`, but a synchronous throw or a rejected
   * Promise is swallowed by the caller.
   */
  holdPolicy?: Pick<ParentRunHoldPolicy, "isHeld" | "clearOnTerminal">;
  /**
   * Finalize run-local worker-diff artifacts before the terminal `done` record
   * is persisted. Called only on successful done transitions; best-effort.
   */
  finalizeWorkerDiff?(rec: RunRecord): void;
}

/**
 * What a read learned about the pane: `none` when there was no pane to probe or
 * no probe was needed, `launching` when the spawn has not attached one yet.
 */
export type PaneObservation = AgentProbe | { kind: "none" } | { kind: "launching" };

/** Why a transition happened. */
export type LifecycleCause =
  | "launch-failure"
  | "completion-signal"
  | "pane-gone"
  | "no-pane"
  | "cancelled"
  | "plan-approved"
  | "review-timeout"
  | "reply-timeout"
  | "reply-key-rotated"
  | "owner-shutdown"
  | "late-completion"
  | "sidecar-settle";

/**
 * THE completion predicate, as a pure rule over what the caller already has:
 * whether the `.exit` sidecar is on disk, and the transcript extraction.
 * Dir-free on purpose — the lifecycle applies it through its own effects
 * (whose `runDirOf` knows this process's bases), while the factory's reroute
 * evidence read (`parentRunIsFinished`) consumes the same rule with a dir it
 * resolved from {@link runDirBases}-style bases the lifecycle does not know.
 * A salvage (`answered` with a `salvagedFrom`) is deliberately not a signal:
 * it proves the child produced text, not that it stopped.
 *
 * `hasPendingSpawns` is the third input, and it is the reason a *clean* answer is
 * no longer enough on its own: a delegating child follows its own agent's
 * instruction to launch its graders, write a `<result>` saying the pass is
 * pending, and end its turn to be woken by them. That waiting turn's answer is
 * clean by every rule above, and the old two-input predicate read it as the run
 * being finished — settling the worker and closing its pane while the verdicts it
 * was waiting for were still unwritten. A run with unfinished spawns of its own
 * (`rundir.ts`'s `pendingSpawnsOf` — no sidecar, and a status that is not
 * terminal) is therefore not finished, however well its last turn ended.
 *
 * The sidecar still wins outright: a child that wrote one *did* finish, whatever
 * its spawns look like, and it is the child's own write that settles the question
 * (the anti-pattern that the sidecar *is* the done classification).
 *
 * `isEnforcementPaused` is the fourth input, and the same reasoning applies to
 * a child a broken rule has paused: it wrote the marker, ended its turn and
 * waits for the orchestrator to fix the rule, so its clean waiting-turn answer
 * is not completion either. The sidecar still wins over it, and the gone-pane
 * arm pins it off exactly as it pins off the third input.
 *
 * `isHeld` is the fifth input, and the same reasoning applies to a run held
 * for plan review or a reply: it is waiting on its owner, so its clean
 * waiting-turn answer is not completion either. The sidecar still wins over
 * it, and the gone-pane arm pins it off exactly as it pins off the others.
 * Injected by the caller rather than computed here, so this module stays pi-free
 * and disk-free about the rest of the registry: only the factory can enumerate
 * every run dir.
 */
export function completionSignal(
  hasSidecar: boolean,
  result: RunResult,
  hasPendingSpawns = false,
  isEnforcementPaused = false,
  isHeld = false,
): boolean {
  return (
    hasSidecar ||
    (result.answered &&
      result.salvagedFrom === undefined &&
      !hasPendingSpawns &&
      !isEnforcementPaused &&
      !isHeld)
  );
}

export interface LifecycleTransition {
  run: RunRecord;
  from: RunStatus;
  to: RunStatus;
  cause: LifecycleCause;
  at: number;
}

export interface RunObservation {
  run: RunRecord;
  pane: PaneObservation;
  /** Present only when this operation changed the run's status. */
  transition?: LifecycleTransition;
  /**
   * Why a guarded `approve` declined without transitioning. Present only on
   * an approve refusal; absent on every other observation.
   */
  refusal?: string;
  /**
   * The run's result, extracted at most once per observation: seeded with the
   * extraction reconciliation already did, otherwise read lazily.
   */
  result(): Promise<RunResult>;
}

export interface SweepResult {
  /** Every transition the sweep made, in input order. */
  transitions: LifecycleTransition[];
  /** The observations of runs that transitioned, in input order. */
  finished: RunObservation[];
}

export interface RunLifecycle {
  /** Bring one record up to date: at most one probe, never a wait for completion. */
  read(rec: RunRecord): Promise<RunObservation>;
  /**
   * Reconcile running records and examine revival candidates, in input order,
   * {@link SWEEP_CONCURRENCY} at a time; one bad record never aborts the sweep.
   * `exclude` suppresses both. With `sidecarOnly`, a `running` record is a
   * candidate only when its `.exit` sidecar validates through `sidecarAt`:
   * a missing, malformed or non-finite sidecar — or a `sidecarAt`/`runDirOf`
   * throw, which proves no sidecar — skips only that record, never the
   * sweep, and without probing it. The filter is only a pre-filter:
   * {@link read} re-validates the sidecar through `sidecarAt` before
   * settling on it. Revival candidates are examined
   * either way.
   */
  sweep(recs: readonly RunRecord[], opts?: { exclude?: ReadonlySet<string>; sidecarOnly?: boolean }): Promise<SweepResult>;
  /** Record a launch that never started; throws on a non-running record. */
  launchFailed(
    rec: RunRecord,
    attempt: FailedAttempt,
    pane?: { paneId: string; tabId?: string },
  ): LifecycleTransition;
  /**
   * Cancel a running record: persist first, then close its pane best-effort.
   * `cause` defaults to `"cancelled"`; `diagnostic`, when provided, is
   * persisted on the record before saving.
   */
  cancel(
    rec: RunRecord,
    opts?: { cause?: "cancelled" | "review-timeout" | "reply-timeout" | "reply-key-rotated" | "owner-shutdown"; diagnostic?: string },
  ): Promise<RunObservation>;
  /**
   * Approve a `running` record directly: persist `done` with cause
   * `"plan-approved"`, close its pane, and clear its hold — without
   * extraction or a new child turn. Non-running records are observed
   * unchanged.
   *
   * With a `guard`, the approval is atomic with the serialized
   * transition: inside the queue the record's status and pane are
   * transition: inside the queue the record's status and pane are checked,
   * the guard is evaluated, the pane is probed, status and the probed pane
   * id are rechecked (independently of the guard), the guard is evaluated
   * again synchronously before `finishDone` runs — with
   * no `await` between the last guard evaluation and the transition.
   * The guard returns a refusal reason or `undefined`, and must read
   * fresh state on every call (hold expiry, reply-waits and pending
   * spawns can appear during the probe). A refusal, a non-idle/done
   * probe, or a failed probe leaves the record unchanged and reports
   * the reason on `observation.refusal`. Without a `guard`, the
   * historical behaviour stands: running-only, no probe.
   */
  approve(rec: RunRecord, guard?: (rec: RunRecord) => string | undefined): Promise<RunObservation>;
  /**
   * Settle a `running` record as `done` on the strength of its `.exit` sidecar
   * alone, stamping `finishedAt` with the sidecar's own `at`. Persists; **never
   * closes a pane** and never writes `failed`. `undefined` when the record is not
   * `running` or `at` is not a finite number.
   *
   * The settlement for records whose owner can no longer sweep them (a dead
   * parent, a pane that went with its session). It skips the probe and the
   * transcript read on purpose: the sidecar is the child's own write and the
   * done classification by itself, and the pane is left alone because a pane id
   * outlives its run — closing whatever now answers to it is not cleanup.
   */
  settleFromSidecar(rec: RunRecord, at: number): Promise<LifecycleTransition | undefined>;
}

export function createRunLifecycle(effects: RunLifecycleEffects): RunLifecycle {
  /** Tail of each run id's operation queue. */
  const queues = new Map<string, Promise<void>>();
  /** Last revival memo key examined per run id (evidence stamp + hold state). */
  const examinedStamps = new Map<string, string>();
  /**
   * Run ids examined at least once, kept apart from the stamps so a first
   * examination counts as changed even when its stamp is `undefined`.
   */
  const examined = new Set<string>();

  const serialize = <T>(runId: string, op: () => Promise<T>): Promise<T> => {
    const previous = queues.get(runId) ?? Promise.resolve();
    const result = previous.then(op);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    queues.set(runId, tail);
    void tail.then(() => {
      if (queues.get(runId) === tail) queues.delete(runId);
    });
    return result;
  };

  /**
   * The sidecar as completion proof: only a readable, finite `at` counts. A
   * directory entry alone ({@link RunLifecycleEffects.hasSidecar}) can be a
   * torn/partial write, so the live and dead arms must not settle on it,
   * and a throwing read proves nothing either.
   */
  const hasValidatedSidecar = (rec: RunRecord): boolean => {
    try {
      const at = effects.sidecarAt(effects.runDirOf(rec.runId), rec.runId);
      return at !== undefined && Number.isFinite(at);
    } catch {
      return false; // an unreadable sidecar proves nothing
    }
  };

  /** THE completion predicate: {@link completionSignal} through this lifecycle's effects. */
  const completed = (rec: RunRecord, result: RunResult, held?: boolean, pending?: boolean, paused?: boolean): boolean =>
    completionSignal(
      hasValidatedSidecar(rec),
      result,
      pending ?? (effects.hasPendingSpawns?.(rec) ?? false),
      paused ?? (effects.isEnforcementPaused?.(rec) ?? false),
      held ?? (effects.holdPolicy?.isHeld(rec) ?? false),
    );

  /**
   * The same rule for a run whose pane is **gone** (or was never recorded): the
   * The pending, pause and hold inputs pinned off, which is the one place
   * the third, fourth and fifth inputs are not consulted.
   *
   * A deferral is a promise that the run will be looked at again, and only a live
   * pane can keep that promise. The process behind a gone pane cannot be woken by
   * its children's notices, so refusing it `done` buys nothing and costs
   * something specific: a run that produced a clean answer and whose pane has
   * since been destroyed would be written `failed`, which is the label that tells
   * the orchestrator to re-delegate rather than read the answer. Dead-pane
   * settlement is deliberately unchanged.
   */
  const completedDead = (rec: RunRecord, result: RunResult): boolean =>
    completionSignal(hasValidatedSidecar(rec), result);

  const extract = (rec: RunRecord): Promise<RunResult> =>
    effects.extract(effects.runDirOf(rec.runId), rec.runId);

  const observe = (
    rec: RunRecord,
    pane: PaneObservation,
    transition?: LifecycleTransition,
    extracted?: RunResult,
    refusal?: string,
  ): RunObservation => {
    let memo: Promise<RunResult> | undefined = extracted ? Promise.resolve(extracted) : undefined;
    return {
      run: rec,
      pane,
      ...(transition ? { transition } : {}),
      ...(refusal !== undefined ? { refusal } : {}),
      result: () => (memo ??= extract(rec)),
    };
  };

  /**
   * The one mutation of status/finishedAt; undefined for an illegal transition.
   * `at` defaults to the injected clock; the sidecar settle passes the time the
   * child actually finished.
   */
  const transition = (
    rec: RunRecord,
    to: RunStatus,
    cause: LifecycleCause,
    at: number = effects.now(),
  ): LifecycleTransition | undefined => {
    const from = rec.status;
    const legal =
      (from === "running" && to !== "running") ||
      (from === "failed" && to === "done" && rec.failedAttempts === undefined);
    if (!legal) return undefined;
    rec.status = to;
    rec.finishedAt = at;
    return { run: rec, from, to, cause, at };
  };

  const closeQuietly = async (paneId: string | undefined): Promise<void> => {
    if (!paneId) return;
    try {
      await effects.close(paneId);
    } catch {
      // Best-effort cleanup: the transition is already durable.
    }
  };

  /** Drop a terminal run's hold marker; a cleanup failure never alters the transition. */
  const clearHoldQuietly = (rec: RunRecord): void => {
    try {
      const result = effects.holdPolicy?.clearOnTerminal(rec);
      if (result !== undefined) {
        // Attach the handler synchronously: a rejected Promise must never
        // surface as an unhandled rejection after the transition is durable.
        void Promise.resolve(result).catch(() => {
          // Best-effort cleanup: the transition is already durable.
        });
      }
    } catch {
      // Best-effort cleanup: the transition is already durable.
    }
  };

  /**
   * done: persist, then close — the run no longer owns its pane, and the
   * evidence (sidecar or clean answer) is already on disk. `at` defaults
   * to the injected clock; the sidecar-first arm passes the sidecar's
   * own timestamp.
   */
  const finishDone = async (
    rec: RunRecord,
    cause: LifecycleCause,
    close = true,
    at?: number,
  ): Promise<LifecycleTransition | undefined> => {
    const t = transition(rec, "done", cause, at);
    if (!t) return undefined;
    try {
      effects.finalizeWorkerDiff?.(rec);
    } catch {
      // Recovery is best-effort; it never blocks the durable transition.
    }

    effects.saveMeta(rec);
    if (close) await closeQuietly(rec.paneId);
    clearHoldQuietly(rec);
    return t;
  };

  /**
   * failed: persist, and never close — herdr destroys scrollback with the
   * pane, and a failure nobody can read is a diagnosis nobody can do.
   */
  const finishFailed = (rec: RunRecord, cause: LifecycleCause): LifecycleTransition | undefined => {
    const t = transition(rec, "failed", cause);
    if (t) {
      effects.saveMeta(rec);
      clearHoldQuietly(rec);
    }
    return t;
  };

  /**
   * Classify a run whose pane is gone (or was never recorded) from its
   * evidence, re-reading twice when a session exists but no signal does yet:
   * the child's sidecar write races herdr's detection of its exit.
   */
  const settle = async (
    rec: RunRecord,
    pane: PaneObservation,
    fallback: "pane-gone" | "no-pane",
  ): Promise<RunObservation> => {
    let result = await extract(rec);
    let signal = completedDead(rec, result);
    for (let i = 0; i < SETTLE_RETRIES && !signal && result.found; i++) {
      await effects.delay(SETTLE_DELAY_MS);
      result = await extract(rec);
      signal = completedDead(rec, result);
    }
    const t = signal ? await finishDone(rec, "completion-signal", pane.kind !== "gone") : finishFailed(rec, fallback);
    return observe(rec, pane, t, result);
  };

  const readNow = async (rec: RunRecord): Promise<RunObservation> => {
    if (rec.status !== "running") return observe(rec, { kind: "none" });
    // Still launching in this process: no pane yet is the spawn's own gap, not
    // evidence of anything — classifying it here is what failed live runs and
    // health-checked them before their first turn.
    if (!rec.paneId && effects.isLaunching(rec.runId)) return observe(rec, { kind: "launching" });
    // Sidecar-first: the child's own completion write is evidence only
    // once it parses with a finite `at` — a directory entry alone can be
    // a torn/partial write from a child that is still running. A readable
    // sidecar outranks whatever the pane reports, stamps `finishedAt`
    // with the sidecar's own time, and needs no probe and no close: the
    // pane was not observed, and a pane id outlives its run. Anything
    // else falls through to the ordinary pane/evidence classification.
    let sidecarAtValue: number | undefined;
    try {
      sidecarAtValue = effects.sidecarAt(effects.runDirOf(rec.runId), rec.runId);
    } catch {
      sidecarAtValue = undefined; // an unreadable sidecar proves nothing
    }
    if (sidecarAtValue !== undefined && Number.isFinite(sidecarAtValue)) {
      const result = await extract(rec);
      const t = await finishDone(rec, "sidecar-settle", false, sidecarAtValue);
      return observe(rec, { kind: "none" }, t, result);
    }
    // No pane was ever recorded: nothing will ever report, so classify from disk.
    if (!rec.paneId) return settle(rec, { kind: "none" }, "no-pane");
    const pane = await effects.probe(rec.paneId);
    if (pane.kind === "gone") return settle(rec, pane, "pane-gone");
    // Unreachable says nothing about the child; a live non-done pane is working.
    if (pane.kind === "unreachable" || pane.status !== "done") return observe(rec, pane);
    // A live `done` pane is readiness, not termination: look at the evidence,
    // and finish only on a real signal.
    const result = await extract(rec);
    if (completed(rec, result)) return observe(rec, pane, await finishDone(rec, "completion-signal"), result);
    return observe(rec, pane, undefined, result);
  };

  const revivable = (rec: RunRecord, now: number): boolean =>
    rec.status === "failed" &&
    rec.failedAttempts === undefined &&
    // A record with no usable timestamp fails closed (NaN comparison).
    now - (rec.finishedAt ?? rec.startedAt) <= REVIVAL_WINDOW_MS;

  /** Examine one failed run for a late completion; undefined when nothing changed. */
  const reviveNow = async (rec: RunRecord): Promise<RunObservation | undefined> => {
    if (!revivable(rec, effects.now())) return undefined;
    const stamp = effects.evidenceStamp(effects.runDirOf(rec.runId), rec.runId);
    // Hold, pending-spawn and pause state are part of the key: an examination
    // records the key of the state it decided under, so releasing any of
    // them re-extracts even when the evidence stamp is unchanged, instead
    // of skipping a clean run inside the revival window.
    const key = JSON.stringify([
      stamp ?? null,
      effects.holdPolicy?.isHeld(rec) ?? false,
      effects.hasPendingSpawns?.(rec) ?? false,
      effects.isEnforcementPaused?.(rec) ?? false,
    ]);
    const changed = !examined.has(rec.runId) || examinedStamps.get(rec.runId) !== key;
    if (!changed) return undefined;
    const result = await extract(rec);
    // One post-extraction snapshot of every blocking input, shared by the
    // decision and the memo: re-reading any of them for the memo could see
    // a release between the two reads and store an unblocked key, which the
    // next sweep would match and skip a clean run.
    const held = effects.holdPolicy?.isHeld(rec) ?? false;
    const pending = effects.hasPendingSpawns?.(rec) ?? false;
    const paused = effects.isEnforcementPaused?.(rec) ?? false;
    if (!completed(rec, result, held, pending, paused)) {
      // Record the examination only now, on that snapshot: a hold, pending
      // spawn or pause that appeared during extraction and is released
      // before the next sweep leaves the blocked key behind, so that sweep
      // re-extracts instead of skipping the clean run on the pre-extraction
      // (unblocked) key.
      examined.add(rec.runId);
      examinedStamps.set(rec.runId, JSON.stringify([stamp ?? null, held, pending, paused]));
      return undefined;
    }
    const t = await finishDone(rec, "late-completion");
    return t ? observe(rec, { kind: "none" }, t, result) : undefined;
  };

  const read = (rec: RunRecord): Promise<RunObservation> => serialize(rec.runId, () => readNow(rec));

  const sweep = async (
    recs: readonly RunRecord[],
    opts?: { exclude?: ReadonlySet<string>; sidecarOnly?: boolean },
  ): Promise<SweepResult> => {
    const exclude = opts?.exclude ?? new Set<string>();
    const now = effects.now();
    const candidates = recs.filter((rec) => {
      if (exclude.has(rec.runId)) return false;
      if (rec.status === "running") {
        if (opts?.sidecarOnly) {
          if (!hasValidatedSidecar(rec)) return false;
        }
        return true;
      }
      return revivable(rec, now);
    });
    const finished: RunObservation[] = [];
    for (let i = 0; i < candidates.length; i += SWEEP_CONCURRENCY) {
      const slice = candidates.slice(i, i + SWEEP_CONCURRENCY);
      const observed = await Promise.all(
        slice.map(async (rec): Promise<RunObservation | undefined> => {
          try {
            if (rec.status === "running") {
              const o = await read(rec);
              return o.transition ? o : undefined;
            }
            return await serialize(rec.runId, () => reviveNow(rec));
          } catch {
            return undefined; // one bad record must not abort the sweep
          }
        }),
      );
      for (const o of observed) if (o) finished.push(o);
    }
    return { transitions: finished.map((o) => o.transition!), finished };
  };

  const launchFailed = (
    rec: RunRecord,
    attempt: FailedAttempt,
    pane?: { paneId: string; tabId?: string },
  ): LifecycleTransition => {
    if (rec.status !== "running") {
      throw new Error(`launchFailed: run ${rec.runId} is ${rec.status}, not running`);
    }
    // Link the record to the kept pane so its scrollback can be found; the
    // pane is never closed — it is the failure's evidence.
    if (pane) {
      rec.paneId = pane.paneId;
      if (pane.tabId !== undefined) rec.tabId = pane.tabId;
    }
    rec.failedAttempts = [attempt];
    const t = transition(rec, "failed", "launch-failure")!;
    effects.saveMeta(rec);
    clearHoldQuietly(rec);
    return t;
  };

  const cancel = (
    rec: RunRecord,
    opts?: { cause?: "cancelled" | "review-timeout" | "reply-timeout" | "reply-key-rotated" | "owner-shutdown"; diagnostic?: string },
  ): Promise<RunObservation> =>
    serialize(rec.runId, async () => {
      const t = transition(rec, "cancelled", opts?.cause ?? "cancelled");
      if (!t) return observe(rec, { kind: "none" });
      if (opts?.diagnostic !== undefined) rec.diagnostic = opts.diagnostic;
      // Persist BEFORE the close, deliberately: closing is destructive and can
      // hang or fail, and a cancellation must stay durable either way. (The
      // old order — close, then save — lost the cancel on a hung close.)
      effects.saveMeta(rec);
      await closeQuietly(rec.paneId);
      clearHoldQuietly(rec);
      return observe(rec, { kind: "none" }, t);
    });

  const approve = (rec: RunRecord, guard?: (rec: RunRecord) => string | undefined): Promise<RunObservation> =>
    serialize(rec.runId, async () => {
      // Running only, checked inside the serialized callback: the generic
      // `finishDone` table also allows bare `failed -> done`, which an
      // approval must never perform. Non-running records stay unchanged.
      // A concurrent cancel queues behind (or ahead of) this callback, so
      // by the time it runs the record already shows whichever transition
      // won first.
      if (rec.status !== "running") return observe(rec, { kind: "none" }, undefined, undefined, `run is ${rec.status}, not running`);
      if (!guard) return observe(rec, { kind: "none" }, await finishDone(rec, "plan-approved"));
      if (!rec.paneId) return observe(rec, { kind: "none" }, undefined, undefined, "no pane recorded");
      // Fast path: refuse without probing when the guard already refuses.
      // This is advisory only — the post-probe evaluation below is the
      // authoritative one.
      let before: string | undefined;
      try {
        before = guard(rec);
      } catch {
        before = "approve guard failed";
      }
      if (before !== undefined) return observe(rec, { kind: "none" }, undefined, undefined, before);
      let pane: AgentProbe;
      const probedPaneId = rec.paneId;
      try {
        pane = await effects.probe(rec.paneId);
      } catch {
        // Fail closed: a probe that cannot answer proves nothing idle.
        return observe(rec, { kind: "none" }, undefined, undefined, "pane probe failed");
      }
      if (pane.kind !== "state" || (pane.status !== "idle" && pane.status !== "done")) {
        return observe(rec, pane, undefined, undefined, pane.kind === "state" ? `pane is ${pane.status}` : `pane is ${pane.kind}`);
      }
      // Lifecycle-owned rechecks, independent of the guard: a settle or a
      // pane change during the probe must not be approved just because the
      // caller's guard happens not to look at status/paneId. The probe
      // answered for `probedPaneId`; approving a different pane would close
      // a pane that was never probed.
      if (rec.status !== "running") return observe(rec, pane, undefined, undefined, `run is ${rec.status}, not running`);
      if (!rec.paneId) return observe(rec, pane, undefined, undefined, "no pane recorded");
      if (rec.paneId !== probedPaneId) return observe(rec, pane, undefined, undefined, "pane changed during probe");
      // Authoritative re-evaluation: a hold can expire, a reply-wait or a
      // pending spawn can appear, and the record can be cancelled while
      // the probe is in flight. No `await` between here and `finishDone`.
      let after: string | undefined;
      try {
        after = guard(rec);
      } catch {
        after = "approve guard failed";
      }
      if (after !== undefined) return observe(rec, pane, undefined, undefined, after);
      return observe(rec, pane, await finishDone(rec, "plan-approved"));
    });

  const settleFromSidecar = (rec: RunRecord, at: number): Promise<LifecycleTransition | undefined> =>
    serialize(rec.runId, async () => {
      // Narrower than `transition`'s table on purpose: only `running` qualifies.
      // A `failed` record is revived through the sweep, which re-reads its
      // evidence; this path reads none, so it must not overrule a verdict.
      if (rec.status !== "running" || !Number.isFinite(at)) return undefined;
      const t = transition(rec, "done", "sidecar-settle", at);
      if (t) {
        try {
          effects.finalizeWorkerDiff?.(rec);
        } catch {
          // Recovery is best-effort; it never blocks the durable transition.
        }

        effects.saveMeta(rec);
        clearHoldQuietly(rec);
      }
      return t;
    });

  return { read, sweep, launchFailed, cancel, approve, settleFromSidecar };
}
