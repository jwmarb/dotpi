/**
 * root-reporter — the root process's herdr agent reporter.
 *
 * `agent/settings.json` keeps `-builtin:herdr`: Pi-Bolt's built-in reporter
 * labels the pane `pi-bolt`, so `herdr agent start --kind pi` would fail with
 * `agent_kind_mismatch`. This reporter is the root-only replacement: it
 * reports this process's own pane as agent `pi` under source `herdr:pi`, so
 * the root pane is known to herdr without enabling the built-in reporter
 * globally.
 *
 * Gating is strict and cheap: a delegated child (`PI_SUBAGENT_RUN_ID` set),
 * a non-herdr process (`HERDR_ENV !== "1"`), a process with no pane, and a
 * non-TUI mode all emit nothing. Delegated children return before any
 * handler is registered.
 *
 * Wire contract (measured against herdr 0.9.x `herdr api schema` and the
 * `herdr pane report-agent*` CLI help):
 * - `pane.report_agent_session` (session identity) is always sent before
 *   `pane.report_agent` (state) for a session start, and a state report is
 *   sent only after the session report is verified by readback.
 * - Every report carries a monotonic `seq`, allocated from the per-pane
 *   shared high-water mark: `max(highWaterSeq + 1, now() * 1000 + 1)`,
 *   stored immediately, so a same-session reload (same clock or a backward
 *   clock) re-anchors above the previous instance's high-water mark.
 *   Every attempt builds fresh params with a fresh sequence; no report
 *   omits `seq`.
 * - `lastSentState` and `lastReportAt` change only after a verified
 *   application (`agent.get` readback). A pre-delivery failure is retried
 *   on a bounded 500 ms/1500 ms retry timer per job; an uncertain outcome
 *   is verified by readback first, never blindly resent. An `ok` readback
 *   that fails strict verification is resent with a fresh sequence; a
 *   failed readback stays verify-only. Definitive
 *   `agent_kind_mismatch`/`invalid_agent` refusals stop the reporter.
 *   Transport creation failures are not latched — the next attempt retries.
 * - Reports are serialised through two slots: a pending session and a
 *   pending state. The session slot is always drained first; a state slot
 *   runs only when its session key/ref is the currently verified session.
 *   A new session supersedes the old pending session and invalidates
 *   dependent pending state, so a stale `working`/`blocked` never wins
 *   over a later session.
 * - Reporter generations are serialized through the shared per-pane slot:
 *   a new generation aborts the previous one and waits for its drain
 *   before its first send; every report/readback races the generation's
 *   abort promise. `session_shutdown` never releases agent authority:
 *   herdr's process-exit detection owns official-source cleanup. It only
 *   aborts/drains the generation and closes the transport.
 *
 * The transport is `createHerdrSocket` over `resolveHerdrEndpoint` — never a
 * direct connection to the lock-file `.sock` path. Transport, clock and
 * retry timers are injectable for tests.
 *
 * @module subagent-herdr/root-reporter
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { lockFilePath, resolveHerdrEndpoint, type HerdrEndpoint } from "./endpoint.js";
import { createHerdrSocket, PRE_DELIVERY_FAILURE_CODES, type SocketReply } from "./herdr-socket.js";

/** The agent label every root report carries — never `pi-bolt`. */
export const ROOT_HERDR_AGENT = "pi" as const;
/** The report source every root report carries. */
export const ROOT_HERDR_SOURCE = "herdr:pi" as const;

/** The root pane's reported states. */
export type RootAgentState = "idle" | "working" | "blocked";

/** The minimal herdr surface the reporter needs. */
export interface RootReporterTransport {
  call(method: string, params?: Record<string, unknown>): Promise<SocketReply>;
  close(): void;
}

/**
 * One per-pane slot shared by reporter generations in this process:
 * the monotonic sequence high-water mark and the currently active
 * generation (aborted by the next generation, which awaits its drain).
 */
export interface RootReporterPaneSlot {
  highWaterSeq: number;
  /** Prior-anchor hint for source selection only — never verified state. */
  lastSessionRef?: SessionRef;
  lastSessionId?: string;
  active?: { abort: () => void; drained: Promise<void> };
}

/** The pi context shape the reporter reads. */
export interface RootReporterContext {
  mode?: string;
  cwd?: string;
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
  };
}

export interface RootReporterDeps {
  env?: Record<string, string | undefined>;
  platform?: string;
  readLockFile?: (path: string) => string | null;
  createSocket?: (endpoint: HerdrEndpoint) => RootReporterTransport;
  now?: () => number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Test isolation for the per-pane shared slot; production uses a `globalThis` map. */
  sharedState?: Map<string, RootReporterPaneSlot>;
}

/** The pi host the reporter registers on; `on` accepts the reporter's events. */
export interface RootReporterHost {
  on(event: string, handler: (...args: never[]) => unknown): unknown;
}

export interface RootHerdrReporter {
  register(): void;
  sessionStart(event: { reason?: string }, ctx: RootReporterContext): void;
  agentStart(ctx: RootReporterContext): void;
  agentSettled(event: { aborted?: boolean }, ctx: RootReporterContext): void;
  blocked(ctx: RootReporterContext): void;
  sessionShutdown(event: { reason?: string }): Promise<void>;
  close(): void;
  status(): { enabled: boolean; closed: boolean; seq: number; lastState: RootAgentState | undefined; lastReportAt: number | undefined };
}

/** The canonical session reference herdr stores: absolute path first, then id. Immutable. */
export type SessionRef = Readonly<{ kind: "path" | "id"; value: string }>;

type SessionInfo = { sessionId?: string; sessionPath?: string };

type Job =
  | { kind: "session"; expectedRef: SessionRef; sessionId?: string; startSource: string; key: string; attempts: number; verifyOnly: boolean; timer?: unknown; superseded?: boolean; reanchor?: boolean }
  | { kind: "state"; state: RootAgentState; expectedRef: SessionRef | null; sessionKey: string | null; attempts: number; verifyOnly: boolean; timer?: unknown; superseded?: boolean };

/** Retries after the initial attempt, with the official bounded backoff. */
const RETRY_DELAYS_MS = [500, 1500] as const;
/** Refusals that prove the report cannot be applied; never retried. */
const DEFINITIVE_FAILURE_CODES: ReadonlySet<string> = new Set(["agent_kind_mismatch", "invalid_agent"]);

const SHARED_STATE_KEY = Symbol.for("dotpi.subagent-herdr.root-reporter");

function globalSharedState(): Map<string, RootReporterPaneSlot> {
  const g = globalThis as Record<symbol, Map<string, RootReporterPaneSlot> | undefined>;
  let map = g[SHARED_STATE_KEY];
  if (!map) {
    map = new Map();
    g[SHARED_STATE_KEY] = map;
  }
  return map;
}

function defaultReadLockFile(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

function envGatePasses(env: Record<string, string | undefined>): boolean {
  return !env.PI_SUBAGENT_RUN_ID && env.HERDR_ENV === "1" && Boolean(env.HERDR_PANE_ID?.trim());
}

function captureSession(ctx: RootReporterContext): { info: SessionInfo; uncertain: boolean; noSessionManager: boolean } {
  const info: SessionInfo = {};
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    if (typeof id === "string" && id.length > 0) info.sessionId = id;
  } catch {
    // A session manager that cannot name its session still reports state.
  }
  try {
    const file = ctx.sessionManager?.getSessionFile?.();
    if (typeof file === "string" && file.length > 0) {
      info.sessionPath = isAbsolute(file) ? file : ctx.cwd ? join(ctx.cwd, file) : file;
    }
  } catch {
    // Same as above: identity degrades to the session id, never a throw.
  }
  // Uncertain: a session manager exists but produced no usable identity
  // (both getters threw or returned nothing). Callers must preserve a
  // verified/pending ref rather than emitting a no-ref report.
  const uncertain = Boolean(ctx.sessionManager) && !info.sessionId && !info.sessionPath;
  return { info, uncertain, noSessionManager: !ctx.sessionManager };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The session reference herdr stores for a Pi report: absolute path first, then id. */
function expectedSessionRef(info: SessionInfo): SessionRef | undefined {
  if (info.sessionPath && isAbsolute(info.sessionPath)) return Object.freeze({ kind: "path" as const, value: info.sessionPath });
  if (info.sessionId) return Object.freeze({ kind: "id" as const, value: info.sessionId });
  return undefined;
}

function sameRef(a: SessionRef | null | undefined, b: SessionRef | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null;
  return a.kind === b.kind && a.value === b.value;
}

/** The canonical session ref for a report, from an immutable job ref. */
function sessionRefParams(ref: SessionRef | null | undefined): Record<string, unknown> {
  if (!ref) return {};
  return ref.kind === "path" ? { agent_session_path: ref.value } : { agent_session_id: ref.value };
}

const ABORTED = Symbol("root-reporter-aborted");

export function createRootHerdrReporter(host: RootReporterHost, deps: RootReporterDeps = {}): RootHerdrReporter {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const readLockFile = deps.readLockFile ?? defaultReadLockFile;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const paneId = env.HERDR_PANE_ID ?? "";
  const enabled = envGatePasses(env);
  const sharedState = deps.sharedState ?? globalSharedState();

  let transport: RootReporterTransport | null = null;
  let closed = false;
  let stopped = false;
  let lastSentState: RootAgentState | undefined;
  let lastSentStateRef: SessionRef | null | undefined;
  let lastSentStateKey: string | null | undefined;
  let verifiedSessionKey: string | undefined;
  let lastVerifiedSessionRef: SessionRef | undefined;
  let lastVerifiedSessionId: string | undefined;
  let lastObservedStatus: RootAgentState | undefined;
  let lastObservedSeq: number | undefined;
  let lastReportAt: number | undefined;
  let pendingSession: Extract<Job, { kind: "session" }> | null = null;
  let pendingState: Extract<Job, { kind: "state" }> | null = null;
  let pumping = false;
  let pumpPromise: Promise<void> | null = null;
  let activeJob: Job | null = null;

  /** Prior-anchor hint captured at generation construction; source selection only. */
  let priorSessionRef: SessionRef | undefined;
  let priorSessionId: string | undefined;

  const pendingSessionJob = (): Extract<Job, { kind: "session" }> | null => {
    if (pendingSession && !pendingSession.superseded) return pendingSession;
    if (activeJob?.kind === "session" && !activeJob.superseded) return activeJob;
    return null;
  };
  const hasVerified = (): boolean => verifiedSessionKey !== undefined && lastVerifiedSessionRef !== undefined;

  function makeSessionKey(info: SessionInfo, startSource: string): string {
    return [info.sessionId ?? "", info.sessionPath ?? "", startSource].join("\0");
  }
  function keyForRef(ref: SessionRef, sessionId: string | undefined, startSource: string): string {
    return [sessionId ?? "", ref.kind === "path" ? ref.value : "", startSource].join("\0");
  }
  function authoritativeSource(eventReason: string | undefined): string | undefined {
    if (typeof eventReason !== "string" || eventReason.length === 0) return undefined;
    const normalized = eventReason === "reload" ? "resume" : eventReason;
    return normalized === "new" || normalized === "resume" || normalized === "fork" ? normalized : undefined;
  }
  function explicitReason(eventReason: string | undefined): string | undefined {
    if (typeof eventReason !== "string" || eventReason.length === 0) return undefined;
    return eventReason === "reload" ? "resume" : eventReason;
  }
  /** "preserve" when the fresh capture belongs to this target without upgrading it; "upgrade" for an id-only target gaining its path; else "different". */
  function matchKind(fresh: SessionRef, info: SessionInfo, ref: SessionRef, sessionId: string | undefined): "preserve" | "upgrade" | "different" {
    if (sameRef(fresh, ref)) return "preserve";
    if (info.sessionId && sessionId && info.sessionId === sessionId) {
      if (fresh.kind === "path" && ref.kind === "id") return "upgrade";
      if (fresh.kind === "id" && ref.kind === "path") return "preserve";
    }
    return "different";
  }
  function computeStartSource(eventReason: string | undefined, info: SessionInfo): string {
    const fresh = expectedSessionRef(info);
    const authoritative = authoritativeSource(eventReason);
    if (authoritative) return authoritative;
    const pending = pendingSessionJob();
    if (pending && info.sessionId && pending.sessionId && info.sessionId === pending.sessionId) return "resume";
    if (hasVerified() && info.sessionId && lastVerifiedSessionId && info.sessionId === lastVerifiedSessionId) return "resume";
    if (priorSessionRef && sameRef(fresh, priorSessionRef)) return explicitReason(eventReason) ?? "startup";
    if (priorSessionId && info.sessionId && info.sessionId === priorSessionId) return "resume";
    if (pending || hasVerified() || priorSessionRef || priorSessionId) return "new";
    return explicitReason(eventReason) ?? "startup";
  }

  type ResolvedTarget =
    | { kind: "pending"; ref: SessionRef; sessionId?: string; key: string; startSource: string }
    | { kind: "verified"; ref: SessionRef; sessionId?: string; key: string }
    | { kind: "new"; ref: SessionRef; sessionId?: string; startSource: string; key: string }
    | { kind: "unknown" }
    | { kind: "none" };

  function pendingTarget(job: Extract<Job, { kind: "session" }>, eventReason: string | undefined): ResolvedTarget {
    const authoritative = authoritativeSource(eventReason);
    if (authoritative && authoritative !== job.startSource) {
      return { kind: "new", ref: job.expectedRef, ...(job.sessionId ? { sessionId: job.sessionId } : {}), startSource: authoritative, key: keyForRef(job.expectedRef, job.sessionId, authoritative) };
    }
    return { kind: "pending", ref: job.expectedRef, ...(job.sessionId ? { sessionId: job.sessionId } : {}), key: job.key, startSource: job.startSource };
  }
  function verifiedTarget(eventReason: string | undefined): ResolvedTarget {
    const authoritative = authoritativeSource(eventReason);
    if (authoritative && lastVerifiedSessionRef && verifiedSessionKey) {
      return { kind: "new", ref: lastVerifiedSessionRef, ...(lastVerifiedSessionId ? { sessionId: lastVerifiedSessionId } : {}), startSource: authoritative, key: keyForRef(lastVerifiedSessionRef, lastVerifiedSessionId, authoritative) };
    }
    return { kind: "verified", ref: lastVerifiedSessionRef!, ...(lastVerifiedSessionId ? { sessionId: lastVerifiedSessionId } : {}), key: verifiedSessionKey! };
  }

  /**
   * One coherent target per capture: a pending/active session job, the
   * verified session, or a genuinely new session. Pending/job fields never
   * borrow verified fields (and vice versa); the slot prior anchor is only
   * consulted for source selection when there is no local baseline.
   */
  function resolveTarget(info: SessionInfo, capture: { uncertain: boolean; noSessionManager: boolean }, eventReason?: string): ResolvedTarget {
    if (capture.noSessionManager) return { kind: "none" };
    if (capture.uncertain) {
      const pending = pendingSessionJob();
      if (pending) return { kind: "pending", ref: pending.expectedRef, ...(pending.sessionId ? { sessionId: pending.sessionId } : {}), key: pending.key, startSource: pending.startSource };
      if (hasVerified()) return { kind: "verified", ref: lastVerifiedSessionRef!, ...(lastVerifiedSessionId ? { sessionId: lastVerifiedSessionId } : {}), key: verifiedSessionKey! };
      return { kind: "unknown" };
    }
    const fresh = expectedSessionRef(info);
    if (!fresh) return { kind: "unknown" };
    const pending = pendingSessionJob();
    if (pending && matchKind(fresh, info, pending.expectedRef, pending.sessionId) === "preserve") return pendingTarget(pending, eventReason);
    if (hasVerified() && matchKind(fresh, info, lastVerifiedSessionRef!, lastVerifiedSessionId) === "preserve") return verifiedTarget(eventReason);
    const startSource = computeStartSource(eventReason, info);
    return { kind: "new", ref: fresh, ...(info.sessionId ? { sessionId: info.sessionId } : {}), startSource, key: makeSessionKey(info, startSource) };
  }

  function syncPriorFromSlot(): void {
    if (slot) {
      slot.lastSessionRef = priorSessionRef;
      slot.lastSessionId = priorSessionId;
    }
  }
  function rememberPrior(ref: SessionRef, sessionId: string | undefined): void {
    priorSessionRef = ref;
    priorSessionId = sessionId;
    syncPriorFromSlot();
  }
  function clearPrior(): void {
    priorSessionRef = undefined;
    priorSessionId = undefined;
    syncPriorFromSlot();
  }
  function markSuperseded(job: Job): void {
    if (job.superseded) return;
    job.superseded = true;
    clearJobTimer(job);
  }
  /** Supersede a pending/active session job for a different target key. */
  /** Supersede a pending/active session job for a different target key. True when one was superseded. */
  function supersedeConflictingSession(key: string): boolean {
    let superseded = false;
    if (pendingSession && pendingSession.key !== key) { markSuperseded(pendingSession); pendingSession = null; superseded = true; }
    if (activeJob?.kind === "session" && activeJob.key !== key) { markSuperseded(activeJob); superseded = true; }
    return superseded;
  }
  /** Intentional no-ref: invalidate the local verified target immediately; the slot prior hint stays until a no-ref readback verifies. */
  function invalidateForNoRef(): void {
    if (lastVerifiedSessionRef !== undefined || verifiedSessionKey !== undefined) {
      lastVerifiedSessionRef = undefined;
      lastVerifiedSessionId = undefined;
      verifiedSessionKey = undefined;
      lastSentState = undefined;
      lastSentStateRef = undefined;
      lastSentStateKey = undefined;
    }
    if (pendingSession) { markSuperseded(pendingSession); pendingSession = null; }
    if (pendingState) { markSuperseded(pendingState); pendingState = null; }
    if (activeJob) markSuperseded(activeJob);
  }

  // --- shared per-pane slot + generation ----------------------------------
  let slot: RootReporterPaneSlot | undefined;
  const getSlot = (): RootReporterPaneSlot | undefined => {
    if (!enabled || !paneId) return undefined;
    if (!slot) {
      let existing = sharedState.get(paneId);
      if (!existing) {
        existing = { highWaterSeq: 0 };
        sharedState.set(paneId, existing);
      }
      slot = existing;
    }
    return slot;
  };

  let resolveAbort!: () => void;
  let resolveDrained!: () => void;
  const abortPromise = new Promise<void>((resolve) => {
    resolveAbort = resolve;
  });
  const localDrainedPromise = new Promise<void>((resolve) => {
    resolveDrained = resolve;
  });
  let exposedDrainedPromise: Promise<void> = localDrainedPromise;
  let genAborted = false;
  let genDrainedResolved = false;
  let genPumping = false;
  let previousDrained: Promise<void> | null = null;
  let previousDrainedAwaited = false;

  const finishDrain = (): void => {
    // Resolve only this generation's local drain; the exposed (transitive)
    // drain completes when every predecessor has drained, and clears the
    // slot via its own cleanup handler.
    if (!genDrainedResolved) {
      genDrainedResolved = true;
      resolveDrained();
    }
  };

  function clearJobTimer(job: Job): void {
    if (job.timer !== undefined) {
      clearTimer(job.timer);
      job.timer = undefined;
    }
  }

  function clearAllRetryTimers(): void {
    if (pendingSession) clearJobTimer(pendingSession);
    if (pendingState) clearJobTimer(pendingState);
    if (activeJob) clearJobTimer(activeJob);
  }

  const abortGeneration = (): void => {
    if (genAborted) return;
    genAborted = true;
    closed = true;
    clearAllRetryTimers();
    pendingSession = null;
    pendingState = null;
    transport?.close();
    resolveAbort();
    // Do not clear the slot while a pump is in flight: the pump's finally
    // performs the drain, and a newer generation may already have claimed
    // the slot. When not pumping, drain immediately.
    if (!genPumping) finishDrain();
  };

  // Claim the slot: abort the previous generation and wait for its drain
  // in pump() before this generation's first send.
  if (enabled && paneId) {
    const activeSlot = getSlot()!;
    // Capture the prior-anchor hint at generation construction (source selection only).
    priorSessionRef = activeSlot.lastSessionRef;
    priorSessionId = activeSlot.lastSessionId;
    if (activeSlot.active) {
      previousDrained = activeSlot.active.drained;
      activeSlot.active.abort();
    }
    exposedDrainedPromise = previousDrained ? previousDrained.then(() => localDrainedPromise) : localDrainedPromise;
    activeSlot.active = { abort: abortGeneration, drained: exposedDrainedPromise };
    exposedDrainedPromise.then(() => {
      if (slot && slot.active && slot.active.drained === exposedDrainedPromise) slot.active = undefined;
    });
  }

  const nextSeq = (): number => {
    const activeSlot = getSlot();
    const next = Math.max((activeSlot?.highWaterSeq ?? 0) + 1, now() * 1000 + 1);
    if (activeSlot) activeSlot.highWaterSeq = next;
    return next;
  };

  function getTransport(): RootReporterTransport | null {
    if (transport) return transport;
    if (!enabled || closed || stopped || genAborted) return null;
    try {
      const endpoint = resolveHerdrEndpoint({
        env,
        lockFileText: readLockFile(lockFilePath(env, platform) ?? ""),
        platform,
      });
      transport = (deps.createSocket ?? ((ep: HerdrEndpoint) => createHerdrSocket(ep)))(endpoint);
    } catch {
      // No latch: a later attempt retries endpoint/socket creation.
      return null;
    }
    return transport;
  }

  /** Schedule this job's retry. False when pending, closed/stopped, or budget spent. */
  function scheduleRetry(job: Job): boolean {
    if (closed || stopped || genAborted || job.superseded || job.timer !== undefined) return false;
    if (job.attempts >= RETRY_DELAYS_MS.length) return false;
    const delay = RETRY_DELAYS_MS[job.attempts]!;
    job.attempts += 1;
    job.timer = setTimer(() => {
      job.timer = undefined;
      kick();
    }, delay);
    return true;
  }

  function isStateRunnable(job: Extract<Job, { kind: "state" }>): boolean {
    if (job.expectedRef === null) return lastVerifiedSessionRef === undefined && verifiedSessionKey === undefined;
    return verifiedSessionKey === job.sessionKey && lastVerifiedSessionRef !== undefined && sameRef(lastVerifiedSessionRef, job.expectedRef);
  }

  /** Requeue a retrying job into its own slot; false when superseded. */
  function tryRequeue(job: Job): boolean {
    if (job.superseded) return false;
    if (job.kind === "session") {
      if (!pendingSession) {
        pendingSession = job;
        return true;
      }
      clearJobTimer(job);
      return false;
    }
    if (pendingSession || pendingState) {
      clearJobTimer(job);
      return false;
    }
    if (!isStateRunnable(job)) { clearJobTimer(job); return false; }
    pendingState = job;
    return true;
  }

  async function callTransport(
    active: RootReporterTransport,
    method: string,
    params: Record<string, unknown>,
  ): Promise<SocketReply | undefined | typeof ABORTED> {
    if (genAborted || closed) return ABORTED;
    try {
      const result = await Promise.race([active.call(method, params), abortPromise.then(() => ABORTED)]);
      if (result === ABORTED || genAborted || closed) return ABORTED;
      return result as SocketReply;
    } catch {
      return genAborted ? ABORTED : undefined;
    }
  }

  async function readback(active: RootReporterTransport): Promise<{ aborted: true } | { reply: SocketReply | undefined }> {
    const result = await callTransport(active, "agent.get", { target: paneId });
    if (result === ABORTED) return { aborted: true };
    return { reply: result };
  }

  function observeState(agent: Record<string, unknown>): { status: RootAgentState; seq: number } | undefined {
    // herdr reports `done` for its idle+unseen representation.
    const raw = agent.agent_status;
    const status: RootAgentState | undefined = raw === "done" ? "idle" : raw === "idle" || raw === "working" || raw === "blocked" ? raw : undefined;
    if (!status) return undefined;
    if (typeof agent.state_change_seq !== "number" || !Number.isFinite(agent.state_change_seq)) return undefined;
    return { status, seq: agent.state_change_seq };
  }

  /** Pure: returns the observed state/seq (if any) without committing it. `runJob` commits only for a current job. */
  function sessionVerified(reply: SocketReply | undefined, job: Extract<Job, { kind: "session" }>): { ok: true; observed?: { status: RootAgentState; seq: number } } | { ok: false } {
    if (!reply || !reply.ok) return { ok: false };
    const agent = asRecord(asRecord(reply.result)?.agent);
    if (!agent || agent.agent !== ROOT_HERDR_AGENT) return { ok: false };
    const session = asRecord(agent.agent_session);
    if (!session) return { ok: false };
    if (session.source !== ROOT_HERDR_SOURCE || session.agent !== ROOT_HERDR_AGENT) return { ok: false };
    if (session.kind !== job.expectedRef.kind || session.value !== job.expectedRef.value) return { ok: false };
    const observed = observeState(agent);
    return observed ? { ok: true, observed } : { ok: true };
  }

  /** Pure: returns the observation without committing it or applying the monotonic guard; `runJob` does both for current jobs only. */
  function stateVerified(reply: SocketReply | undefined, job: Extract<Job, { kind: "state" }>): { ok: true; observed: { status: RootAgentState; seq: number } } | { ok: false } {
    if (!reply || !reply.ok) return { ok: false };
    const agent = asRecord(asRecord(reply.result)?.agent);
    if (!agent || agent.agent !== ROOT_HERDR_AGENT) return { ok: false };
    const observed = observeState(agent);
    if (!observed || observed.status !== job.state) return { ok: false };
    // Strict ref: a non-null job requires the exact agent_session; an
    // intentional no-ref job requires its absence.
    if (job.expectedRef === null) {
      if (agent.agent_session !== undefined) return { ok: false };
    } else {
      const session = asRecord(agent.agent_session);
      if (!session || session.source !== ROOT_HERDR_SOURCE || session.agent !== ROOT_HERDR_AGENT) return { ok: false };
      if (session.kind !== job.expectedRef.kind || session.value !== job.expectedRef.value) return { ok: false };
    }
    return { ok: true, observed };
  }

  type AttemptOutcome = "done" | "retry" | "stop";
  type FailureKind = "pre-delivery" | "uncertain" | "definitive";

  function failureKind(reply: SocketReply | undefined): FailureKind {
    if (reply && !reply.ok) {
      if (DEFINITIVE_FAILURE_CODES.has(reply.code)) return "definitive";
      if (PRE_DELIVERY_FAILURE_CODES.has(reply.code)) return "pre-delivery";
    }
    return "uncertain";
  }

  /**
   * Send one job (fresh params, fresh seq on every attempt) and verify it
   * by `agent.get` readback. Returns "retry" when the job must be retried
   * (as a send for pre-delivery failures, as a readback-only attempt for
   * uncertain outcomes and failed readbacks), "stop" on a definitive
   * refusal, and "done" when verified, skipped, dropped, or aborted.
   * Identity comes from the job's immutable `expectedRef`; it is never
   * recaptured during a retry.
   */
  async function runJob(job: Job): Promise<AttemptOutcome> {
    if (genAborted || closed || stopped || job.superseded) return "done";
    if (job.kind === "state" && job.state === lastSentState && sameRef(job.expectedRef, lastSentStateRef) && job.sessionKey === lastSentStateKey) return "done";
    if (job.kind === "session" && job.key === verifiedSessionKey && !job.reanchor) return "done";
    const active = getTransport();
    if (!active) {
      job.verifyOnly = false;
      return "retry";
    }
    if (!job.verifyOnly) {
      const method = job.kind === "session" ? "pane.report_agent_session" : "pane.report_agent";
      const params: Record<string, unknown> = { pane_id: paneId, source: ROOT_HERDR_SOURCE, agent: ROOT_HERDR_AGENT, seq: nextSeq() };
      if (job.kind === "session") {
        Object.assign(params, sessionRefParams(job.expectedRef));
        if (job.startSource) params.session_start_source = job.startSource;
      } else {
        params.state = job.state;
        Object.assign(params, sessionRefParams(job.expectedRef));
      }
      const sent = await callTransport(active, method, params);
      if (sent === ABORTED) return "done";
      if (job.superseded) { if (!sent?.ok) return "done"; /* ok send: fall through to readback, then drop before commit */ }
      if (!sent?.ok) {
        const kind = failureKind(sent);
        if (kind === "definitive") {
          stopped = true;
          clearAllRetryTimers();
          pendingSession = null;
          pendingState = null;
          return "stop";
        }
        job.verifyOnly = kind === "uncertain";
        return "retry";
      }
      // An ok reply is not proof of application; fall through to readback.
    }
    const rb = await readback(active);
    if ("aborted" in rb || job.superseded) return "done";
    const verified = job.kind === "session" ? sessionVerified(rb.reply, job) : stateVerified(rb.reply, job);
    if (!verified.ok) {
      // An ok readback that disagrees is stale server state: resend with a
      // fresh sequence. A failed readback is unproven: verify only.
      job.verifyOnly = !(rb.reply && rb.reply.ok);
      return "retry";
    }
    if (genAborted || closed || job.superseded) return "done";
    // Current-job checks before any commit: a newer pending session, or a
    // state whose target is no longer the verified session, drops this job.
    if (job.kind === "session") {
      if (pendingSession && pendingSession.key !== job.key) return "done";
    } else {
      if (pendingSession) return "done";
      if (!isStateRunnable(job)) return "done";
    }
    // Monotonic observation guard for session and state jobs, against the
    // pre-job baseline: a verified readback with a stale status/seq must
    // retry instead of regressing lastObserved* before the commit below.
    if (verified.observed && lastObservedSeq !== undefined && lastObservedStatus !== undefined) {
      if (verified.observed.status !== lastObservedStatus && verified.observed.seq <= lastObservedSeq) { job.verifyOnly = !(rb.reply && rb.reply.ok); return "retry"; }
      if (verified.observed.status === lastObservedStatus && verified.observed.seq < lastObservedSeq) { job.verifyOnly = !(rb.reply && rb.reply.ok); return "retry"; }
    }
    if (verified.observed) { lastObservedStatus = verified.observed.status; lastObservedSeq = verified.observed.seq; }
    if (job.kind === "session") {
      lastReportAt = now();
      verifiedSessionKey = job.key;
      lastVerifiedSessionRef = job.expectedRef;
      lastVerifiedSessionId = job.sessionId;
      rememberPrior(job.expectedRef, job.sessionId);
      lastSentState = undefined;
      lastSentStateRef = undefined;
      lastSentStateKey = undefined;
      // State follows identity, only after verification. A newer state
      // already queued (for any session) wins over the initial idle.
      if (!pendingState) {
        enqueue({ kind: "state", state: "idle", expectedRef: job.expectedRef, sessionKey: job.key, attempts: 0, verifyOnly: false });
      }
    } else {
      if (job.expectedRef === null) clearPrior();
      lastReportAt = now();
      lastSentState = job.state;
      lastSentStateRef = job.expectedRef;
      lastSentStateKey = job.sessionKey;
    }
    return "done";
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    genPumping = true;
    try {
      if (previousDrained && !previousDrainedAwaited) {
        previousDrainedAwaited = true;
        // Await the actual previous drain even when this generation is
        // aborted: a newer generation must not leapfrog the old unwind.
        // Await the actual previous drain unconditionally, including when
        // this generation is aborted: a newer generation must not leapfrog
        // the old unwind, and the chain must drain transitively.
        await previousDrained;
        if (genAborted) return;
      }
      while (!closed && !stopped && !genAborted) {
        let job: Job | null = null;
        if (pendingSession) {
          if (pendingSession.timer !== undefined) break;
          job = pendingSession;
          pendingSession = null;
        } else if (pendingState) {
          if (pendingState.timer !== undefined) break;
          if (!isStateRunnable(pendingState)) { markSuperseded(pendingState); pendingState = null; continue; }
          job = pendingState;
          pendingState = null;
        } else {
          break;
        }
        activeJob = job;
        let outcome: AttemptOutcome;
        try {
          outcome = await runJob(job);
        } finally {
          if (activeJob === job) activeJob = null;
        }
        if (outcome === "retry") {
          if (scheduleRetry(job)) {
            if (tryRequeue(job)) break;
            continue;
          }
          if (job.timer !== undefined) {
            // A timer is already pending for this job: keep it queued.
            if (tryRequeue(job)) break;
            continue;
          }
          // Budget exhausted: drop this job. A session exhaustion also
          // drops the matching dependent state and its timer.
          if (job.kind === "session" && pendingState && (pendingState.sessionKey === job.key || sameRef(pendingState.expectedRef, job.expectedRef))) {
            clearJobTimer(pendingState);
            pendingState = null;
          }
          continue;
        }
        if (outcome === "stop") break;
      }
    } finally {
      pumping = false;
      genPumping = false;
      pumpPromise = null;
      if (genAborted) finishDrain();
    }
  }

  function kick(): void {
    if (pumping) return;
    // Inspect only the next runnable slot: a session timer must not block
    // a newer session, and a state timer must not block a pending session.
    if (pendingSession) {
      if (pendingSession.timer !== undefined) return;
    } else if (pendingState) {
      if (pendingState.timer !== undefined) return;
    } else {
      return;
    }
    const started = pump();
    // A pump that completes synchronously must not latch an already-resolved promise.
    pumpPromise = pumping ? started : null;
  }

  function enqueue(job: Job): void {
    if (closed || stopped || genAborted || !enabled || job.superseded) return;
    if (job.kind === "state") {
      if (pendingState) {
        if (pendingState.sessionKey === job.sessionKey && sameRef(pendingState.expectedRef, job.expectedRef)) {
          // Latest desired state wins within the same session key/ref.
          clearJobTimer(pendingState);
          pendingState = job;
          kick();
        } else {
          // A later event is authoritative: replace the stale pending state.
          markSuperseded(pendingState);
          pendingState = job;
          kick();
        }
        return;
      }
      if (activeJob?.kind === "state" && (activeJob.sessionKey !== job.sessionKey || !sameRef(activeJob.expectedRef, job.expectedRef))) markSuperseded(activeJob);
      pendingState = job;
      kick();
      return;
    }
    if (pendingSession) {
      if (pendingSession.key === job.key) return; // duplicate in queue
      // A new session supersedes the old pending one and invalidates dependent pending state.
      markSuperseded(pendingSession);
      pendingSession = null;
      if (pendingState) { markSuperseded(pendingState); pendingState = null; }
    }
    if (activeJob?.kind === "session" && activeJob.key !== job.key) markSuperseded(activeJob);
    if (job.key === verifiedSessionKey && !job.reanchor) return;
    if (activeJob?.kind === "session" && activeJob.key === job.key) return;
    if (pendingState && pendingState.sessionKey !== job.key) { markSuperseded(pendingState); pendingState = null; }
    pendingSession = job;
    kick();
  }

  function enqueueState(state: RootAgentState, ctx: RootReporterContext): void {
    const capture = captureSession(ctx);
    const target = resolveTarget(capture.info, capture);
    if (target.kind === "unknown") return;
    if (target.kind === "none") {
      invalidateForNoRef();
      enqueue({ kind: "state", state, expectedRef: null, sessionKey: null, attempts: 0, verifyOnly: false });
      return;
    }
    if (target.kind === "pending" || target.kind === "verified") {
      // Event authority: a later capture for this target supersedes a conflicting pending/active session.
      const superseded = supersedeConflictingSession(target.key);
      let stateKey = target.key;
      if (superseded) {
        // The superseded send may already have applied server-side, so re-anchor this target before its state.
        const source = target.sessionId ? "resume" : "new";
        stateKey = keyForRef(target.ref, target.sessionId, source);
        enqueue({ kind: "session", expectedRef: target.ref, ...(target.sessionId ? { sessionId: target.sessionId } : {}), startSource: source, key: stateKey, attempts: 0, verifyOnly: false, reanchor: true });
      }
      enqueue({ kind: "state", state, expectedRef: target.ref, sessionKey: stateKey, attempts: 0, verifyOnly: false });
      return;
    }
    enqueue({ kind: "session", expectedRef: target.ref, ...(target.sessionId ? { sessionId: target.sessionId } : {}), startSource: target.startSource, key: target.key, attempts: 0, verifyOnly: false });
    enqueue({ kind: "state", state, expectedRef: target.ref, sessionKey: target.key, attempts: 0, verifyOnly: false });
  }

  function isTui(ctx: RootReporterContext): boolean {
    return enabled && !closed && !genAborted && ctx.mode === "tui";
  }

  return {
    register(): void {
      if (!enabled) return;
      host.on("session_start", (event: never, ctx: never) => {
        this.sessionStart(event as { reason?: string }, ctx as RootReporterContext);
      });
      host.on("agent_start", (_event: never, ctx: never) => {
        this.agentStart(ctx as RootReporterContext);
      });
      host.on("agent_settled", (event: never, ctx: never) => {
        this.agentSettled(event as { aborted?: boolean }, ctx as RootReporterContext);
      });
      host.on("session_shutdown", (event: never) => {
        return this.sessionShutdown(event as { reason?: string });
      });
    },
    sessionStart(event, ctx) {
      if (!isTui(ctx)) return;
      const capture = captureSession(ctx);
      const target = resolveTarget(capture.info, capture, event.reason);
      if (target.kind === "unknown") return;
      if (target.kind === "none") {
        invalidateForNoRef();
        enqueue({ kind: "state", state: "idle", expectedRef: null, sessionKey: null, attempts: 0, verifyOnly: false });
        return;
      }
      if (capture.uncertain && (target.kind === "pending" || target.kind === "verified")) {
        // Preserve the baseline: report idle bound to it, no new session job.
        enqueue({ kind: "state", state: "idle", expectedRef: target.ref, sessionKey: target.key, attempts: 0, verifyOnly: false });
        return;
      }
      if (target.kind === "pending") {
        enqueue({ kind: "session", expectedRef: target.ref, ...(target.sessionId ? { sessionId: target.sessionId } : {}), startSource: target.startSource, key: target.key, attempts: 0, verifyOnly: false });
        return;
      }
      // New and verified targets: a conflicting pending/active session may
      // already have applied server-side, so superseding it requires a
      // re-anchor under a replacement-authorized source — never "startup"
      // for a different live authority. With no conflict, preserve the
      // resolved target (and normal dedupe against the verified key).
      const superseded = supersedeConflictingSession(target.key);
      if (!superseded) {
        if (target.kind === "new") {
          enqueue({ kind: "session", expectedRef: target.ref, ...(target.sessionId ? { sessionId: target.sessionId } : {}), startSource: target.startSource, key: target.key, attempts: 0, verifyOnly: false });
        } else {
          enqueue({ kind: "session", expectedRef: target.ref, ...(target.sessionId ? { sessionId: target.sessionId } : {}), startSource: "startup", key: target.key, attempts: 0, verifyOnly: false });
        }
        return;
      }
      const authorized = target.kind === "new" && (target.startSource === "new" || target.startSource === "resume" || target.startSource === "fork")
        ? target.startSource
        : target.sessionId && (target.sessionId === lastVerifiedSessionId || target.sessionId === priorSessionId) ? "resume" : "new";
      const reanchorKey = target.kind === "new" && authorized === target.startSource ? target.key : keyForRef(target.ref, target.sessionId, authorized);
      enqueue({ kind: "session", expectedRef: target.ref, ...(target.sessionId ? { sessionId: target.sessionId } : {}), startSource: authorized, key: reanchorKey, attempts: 0, verifyOnly: false, reanchor: true });
    },
    agentStart(ctx) {
      if (!isTui(ctx)) return;
      enqueueState("working", ctx);
    },
    agentSettled(_event, ctx) {
      if (!isTui(ctx)) return;
      enqueueState("idle", ctx);
    },
    blocked(ctx) {
      if (!isTui(ctx)) return;
      enqueueState("blocked", ctx);
    },
    async sessionShutdown(_event) {
      // Quit and reload alike: never release agent authority. Herdr's
      // process-exit detection owns official-source cleanup; abort and
      // drain the generation and close the transport instead.
      abortGeneration();
      await exposedDrainedPromise;
    },
    close() {
      abortGeneration();
    },
    status() {
      return { enabled, closed, seq: slot?.highWaterSeq ?? 0, lastState: lastSentState, lastReportAt };
    },
  };
}
