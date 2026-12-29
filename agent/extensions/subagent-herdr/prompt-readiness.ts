/**
 * Event-driven prompt readiness for herdr-backed subagents.
 *
 * Measured contract (herdr 0.9.x):
 * - On Windows, `agent start` can report `agent_status: "idle"` and
 *   `interactive_ready: true` before pi's startup submit handler is ready;
 *   `pane.agent_status_changed` with `idle` is also premature.
 * - Windows readiness requires `screen_detection_skipped === true` and a
 *   non-empty `agent_session.value`, observed through `pane.updated`.
 * - The full `screen_detection_skipped` + non-empty `agent_session` cue is sufficient
 *   on every platform, including Linux, even for `done` without `interactive_ready`.
 * - Linux herdr 0.9.0 additionally accepts `idle`/`done` + `interactive_ready: true`
 *   regardless of optional Windows-only fields and emits `pane.agent_status_changed`.
 *   The controller subscribes to that pane-scoped event and probes `agent.get`.
 *
 * Reuses local `endpoint.ts` and `herdr-socket.ts` — no
 * second NDJSON/event parser and no silent fallback to CLI-only or fixed sleep.
 *
 * @module subagent-herdr/prompt-readiness
 */
import { readFileSync } from "node:fs";

import { lockFilePath, resolveHerdrEndpoint, type HerdrEndpoint } from "./endpoint.js";
import { createHerdrSocket, type HerdrEvent, type HerdrSocket, type SocketReply } from "./herdr-socket.js";

/** Deadline for waiting on a launched pi pane to become ready for its first prompt. */
export const PROMPT_READINESS_TIMEOUT_MS = 180_000;

/** Deadline for establishing the herdr readiness subscription before `startAgent`. */
export const PROMPT_READINESS_ATTACH_TIMEOUT_MS = 10_000;

const DEFAULT_ATTACH_POLL_MS = 10;
const DEFAULT_CLOSE_DRAIN_TIMEOUT_MS = 250;

export type AttachResult =
  | { ok: true }
  | { ok: false; code: string; error: string };

export type ReadinessWaitResult =
  | { status: "ready" }
  | { status: "timeout" }
  | { status: "aborted" };

export interface PromptReadiness {
  /**
   * Resolves the herdr pipe endpoint, subscribes to the platform's readiness
   * events (`pane.updated`, plus pane-scoped `pane.agent_status_changed` on
   * Linux), and awaits subscription startup before `startAgent` runs. Cleans up
   * partial setup on failure.
   */
  attach(signal?: AbortSignal): Promise<AttachResult>;
  /**
   * Triggers one initial `agent.get` probe and races the readiness deferred
   * against `signal` and the readiness deadline.
   */
  wait(signal?: AbortSignal): Promise<ReadinessWaitResult>;
  /**
   * Idempotent async cleanup: unsubscribes the event handler, closes the
   * subscription socket, and waits up to a bounded window for any in-flight
   * `agent.get` probe to settle without hanging on a non-settling socket.
   */
  close(): Promise<void>;
}

export type PromptReadinessFactory = (paneId: string) => PromptReadiness;

export interface PromptReadinessDeps {
  env?: Record<string, string | undefined>;
  platform?: string;
  readLockFile?: (path: string) => string | null;
  createSocket?: (endpoint: HerdrEndpoint) => HerdrSocket;
  attachTimeoutMs?: number;
  attachPollMs?: number;
  readinessTimeoutMs?: number;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function defaultReadLockFile(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Pure readiness predicate over an `agent.get` reply.
 *
 * The full `screen_detection_skipped === true` + non-empty `agent_session.value`
 * cue is sufficient on every platform, including Linux. Windows has no other
 * ready cue. Linux additionally accepts the measured `idle`/`done` +
 * `interactive_ready: true` pair independently of optional session/screen
 * metadata. Status-only, malformed, and transport/herdr errors are not ready.
 */
export function isAgentPromptReady(reply: SocketReply, platform: string = process.platform): boolean {
  const outer = asRecord(reply);
  if (!outer || outer.ok !== true) return false;
  const result = asRecord(outer.result);
  if (!result) return false;
  const agent = asRecord(result.agent);
  if (!agent) return false;
  if (agent.screen_detection_skipped === true) {
    const session = asRecord(agent.agent_session);
    if (session !== undefined && typeof session.value === "string" && session.value.trim().length > 0) {
      return true;
    }
  }
  if (platform !== "linux") return false;

  // Linux herdr 0.9.0 exposes managed-launch readiness independently of
  // optional session/screen metadata. `done` is herdr's unseen-idle state.
  return (agent.agent_status === "idle" || agent.agent_status === "done") &&
    agent.interactive_ready === true;
}

function paneIdFromEvent(event: HerdrEvent): string | undefined {
  if (event.name === "pane.agent_status_changed") {
    return typeof event.data.pane_id === "string" ? event.data.pane_id : undefined;
  }
  if (event.name !== "pane.updated") return undefined;
  const pane = asRecord(event.data.pane);
  return typeof pane?.pane_id === "string" ? pane.pane_id : undefined;
}

/**
 * Creates a per-attempt prompt readiness controller for `paneId`.
 */
export function createPromptReadiness(paneId: string, deps: PromptReadinessDeps = {}): PromptReadiness {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const readLockFile = deps.readLockFile ?? defaultReadLockFile;
  const createSocket = deps.createSocket ?? ((endpoint: HerdrEndpoint) => createHerdrSocket(endpoint));
  const attachTimeoutMs = deps.attachTimeoutMs ?? PROMPT_READINESS_ATTACH_TIMEOUT_MS;
  const attachPollMs = deps.attachPollMs ?? DEFAULT_ATTACH_POLL_MS;
  const readinessTimeoutMs = deps.readinessTimeoutMs ?? PROMPT_READINESS_TIMEOUT_MS;

  let socket: HerdrSocket | null = null;
  let unsubscribe: (() => void) | null = null;
  let closed = false;
  let closePromise: Promise<void> | null = null;

  let ready = false;
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const closeWaiters = new Set<() => void>();

  let probeInFlight: Promise<void> | null = null;
  let probePending = false;

  const markReady = (): void => {
    if (ready) return;
    ready = true;
    resolveReady();
  };

  const triggerProbe = (): void => {
    if (closed || ready || !socket) return;
    if (probeInFlight) {
      probePending = true;
      return;
    }
    const runLoop = async (): Promise<void> => {
      try {
        while (!closed && !ready) {
          probePending = false;
          const activeSocket = socket;
          if (!activeSocket) break;
          let reply: SocketReply;
          try {
            reply = await activeSocket.call("agent.get", { target: paneId });
          } catch {
            reply = { ok: false, code: "probe_error" };
          }
          if (closed || ready) break;
          if (isAgentPromptReady(reply, platform)) {
            markReady();
            break;
          }
          if (!probePending) break;
        }
      } catch {
        // Treat unexpected probe-loop failures as not-ready; never leave an unhandled rejection.
      } finally {
        probeInFlight = null;
      }
    };
    // Install the latch before starting the loop so a synchronous throw cannot
    // finish and clear it before the assignment. Settle the deferred marker
    // only when this loop finishes, so close() can still drain it.
    let settleProbe!: () => void;
    const probeDone = new Promise<void>((resolve) => {
      settleProbe = resolve;
    });
    probeInFlight = probeDone;
    const loop = runLoop();
    void loop.then(settleProbe, settleProbe);
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    probePending = false;
    for (const wake of [...closeWaiters]) wake();
    closeWaiters.clear();
    closePromise = (async () => {
      const unsub = unsubscribe;
      unsubscribe = null;
      if (unsub) {
        try {
          unsub();
        } catch {
          // Best-effort cleanup.
        }
      }
      const activeSocket = socket;
      socket = null;
      if (activeSocket) {
        try {
          activeSocket.close();
        } catch {
          // Best-effort cleanup.
        }
      }
      const inFlight = probeInFlight;
      if (inFlight) {
        let drainTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            inFlight.catch(() => {
              // Probe errors are never fatal during cleanup.
            }),
            new Promise<void>((resolve) => {
              drainTimer = setTimeout(resolve, DEFAULT_CLOSE_DRAIN_TIMEOUT_MS);
              if (typeof drainTimer.unref === "function") drainTimer.unref();
            }),
          ]);
        } finally {
          if (drainTimer !== null) clearTimeout(drainTimer);
        }
      }
    })();
    return closePromise;
  };

  const awaitSubscribed = (activeSocket: HerdrSocket, signal?: AbortSignal): Promise<AttachResult> => {
    if (closed || signal?.aborted) {
      return Promise.resolve({ ok: false, code: "aborted", error: "prompt readiness attach aborted" });
    }
    if (activeSocket.status().subscribed) {
      return Promise.resolve({ ok: true });
    }
    return new Promise<AttachResult>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (result: AttachResult): void => {
        if (settled) return;
        settled = true;
        if (pollTimer !== null) clearTimeout(pollTimer);
        if (deadlineTimer !== null) clearTimeout(deadlineTimer);
        signal?.removeEventListener("abort", onAbort);
        closeWaiters.delete(onClose);
        resolve(result);
      };

      const onAbort = (): void => {
        finish({ ok: false, code: "aborted", error: "prompt readiness attach aborted" });
      };

      const onClose = (): void => {
        finish({ ok: false, code: "aborted", error: "prompt readiness attach aborted" });
      };

      const poll = (): void => {
        if (settled) return;
        if (closed || signal?.aborted) {
          finish({ ok: false, code: "aborted", error: "prompt readiness attach aborted" });
          return;
        }
        if (activeSocket.status().subscribed) {
          finish({ ok: true });
          return;
        }
        pollTimer = setTimeout(poll, attachPollMs);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      closeWaiters.add(onClose);
      if (closed || signal?.aborted) {
        finish({ ok: false, code: "aborted", error: "prompt readiness attach aborted" });
        return;
      }
      if (activeSocket.status().subscribed) {
        finish({ ok: true });
        return;
      }
      deadlineTimer = setTimeout(() => {
        finish({
          ok: false,
          code: "attach_timeout",
          error: `herdr event subscription did not start within ${attachTimeoutMs}ms`,
        });
      }, attachTimeoutMs);
      pollTimer = setTimeout(poll, attachPollMs);
    });
  };

  const attach = async (signal?: AbortSignal): Promise<AttachResult> => {
    if (closed || signal?.aborted) {
      return { ok: false, code: "aborted", error: "prompt readiness attach aborted" };
    }

    try {
      const lockPath = lockFilePath(env, platform);
      const lockFileText = lockPath ? readLockFile(lockPath) : null;
      const endpoint = resolveHerdrEndpoint({ env, lockFileText, platform });
      if (endpoint.kind !== "pipe") {
        return {
          ok: false,
          code: "endpoint_unavailable",
          error: "herdr pipe endpoint unavailable (CLI-only endpoint is unsupported for prompt readiness)",
        };
      }
      const activeSocket = createSocket(endpoint);
      socket = activeSocket;
      const subscriptions = platform === "linux"
        ? [{ type: "pane.updated" }, { type: "pane.agent_status_changed", pane_id: paneId }]
        : [{ type: "pane.updated" }];
      const sub = activeSocket.subscribe(subscriptions);
      if (sub.rejected.length > 0 || sub.accepted === 0) {
        const reason = sub.rejected[0]?.reason ?? "subscription not accepted";
        await close();
        return {
          ok: false,
          code: "subscribe_rejected",
          error: `herdr prompt-readiness subscription rejected: ${reason}`,
        };
      }
      unsubscribe = activeSocket.onEvent((event) => {
        try {
          if (paneIdFromEvent(event) === paneId) {
            triggerProbe();
          }
        } catch {
          // Never throw out of the event handler.
        }
      });
      activeSocket.start();
      const started = await awaitSubscribed(activeSocket, signal);
      if (!started.ok) {
        await close();
        return started;
      }
      return { ok: true };
    } catch (err) {
      await close();
      return {
        ok: false,
        code: "attach_failed",
        error: `failed to attach herdr prompt readiness: ${String((err as Error)?.message ?? err)}`,
      };
    }
  };

  const wait = async (signal?: AbortSignal): Promise<ReadinessWaitResult> => {
    if (signal?.aborted) return { status: "aborted" };
    if (ready) return { status: "ready" };
    if (closed) return { status: "aborted" };

    // Trigger one initial probe so a pane that reached readiness before wait()
    // started is not missed.
    triggerProbe();

    return new Promise<ReadinessWaitResult>((resolve) => {
      let settled = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (result: ReadinessWaitResult): void => {
        if (settled) return;
        settled = true;
        if (deadlineTimer !== null) clearTimeout(deadlineTimer);
        signal?.removeEventListener("abort", onAbort);
        closeWaiters.delete(onClose);
        resolve(result);
      };

      const onAbort = (): void => {
        finish({ status: "aborted" });
      };

      const onClose = (): void => {
        finish({ status: "aborted" });
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      closeWaiters.add(onClose);
      if (signal?.aborted || closed) {
        finish({ status: "aborted" });
        return;
      }
      if (ready) {
        finish({ status: "ready" });
        return;
      }
      deadlineTimer = setTimeout(() => {
        finish({ status: "timeout" });
      }, readinessTimeoutMs);

      void readyPromise.then(() => finish({ status: "ready" }));
    });
  };

  return { attach, wait, close };
}
