/**
 * Bounded terminal store and shared runtime.
 *
 * The daemon owns the only `terminal.output` stream and the only
 * `/api/terminal/read` transport. This module is the single client-side
 * owner of terminal buffers: one shared subscription, per-generation
 * cached initial reads, barrier-guarded resync, and an LRU bound of 4
 * retained terminals. Chat panes have no such cap here — only terminals.
 * Terminal identity is `(pane, workspaceId, tabId, cwd)`; pure terminals
 * normally have an empty sessionPath, so pane-ID alone would miss remaps.
 */

const utf8 = new TextEncoder();
function byteLength(text: string): number { return utf8.encode(text).length; }

export interface TerminalOutputDelta {
  pane: string;
  text: string;
  reset: boolean;
}

export type TerminalKey = string;

export interface TerminalIdentity {
  paneId: string;
  workspaceId: string;
  tabId: string;
  cwd: string;
}

export interface TerminalRetention {
  retained: readonly TerminalKey[];
  attached: readonly TerminalKey[];
  evicted: readonly TerminalKey[];
}

export const TERMINAL_KEEP_ALIVE_CAPACITY = 4;
/** Controller ruling: 10s socket + 30s CLI fallback, not the planner's 5s. */
export const TERMINAL_READ_TIMEOUT_MS = 40_000;
export const TERMINAL_MAX_BUFFERED_DELTAS = 200;
export const TERMINAL_MAX_BUFFERED_BYTES = 786_336;
export const TERMINAL_SYNC_RESYNC_DELAY_MS = 1000;
export const TERMINAL_SYNC_RESYNC_MAX_ATTEMPTS = 2;
export function terminalIdentityFromPane(pane: { pane: string; workspaceId: string; tabId: string; cwd: string }): TerminalIdentity {
  return { paneId: pane.pane, workspaceId: pane.workspaceId, tabId: pane.tabId, cwd: pane.cwd };
}

export function terminalKey(identity: TerminalIdentity): TerminalKey {
  // Bare pane IDs (all identity fields empty) keep the legacy key so
  // string-based callers and tests keep working.
  if (!identity.workspaceId && !identity.tabId && !identity.cwd) return identity.paneId;
  return `${identity.paneId}\0${identity.workspaceId}\0${identity.tabId}\0${identity.cwd}`;
}

function identityFromString(paneId: string): TerminalIdentity {
  return { paneId, workspaceId: "", tabId: "", cwd: "" };
}

function resolveIdentity(input: string | TerminalIdentity): TerminalIdentity {
  return typeof input === "string" ? identityFromString(input) : { ...input };
}

export interface TerminalStore {
  apply(delta: TerminalOutputDelta): void;
  apply(key: TerminalKey, delta: TerminalOutputDelta): void;
  snapshot(key: TerminalKey): string;
  retain(key: TerminalKey): void;
  evict(): TerminalKey[];
  dispose(key: TerminalKey): void;
}

export interface TerminalRead {
  text: string;
  source: "visible" | "recent" | "recent_unwrapped" | "detection";
  revision?: number;
  truncated: boolean;
}

export class TerminalReadError extends Error {
  code: string;
  status?: number;
  constructor(message: string, code = "terminal-read-failed", status?: number) {
    super(message);
    this.name = "TerminalReadError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function toReadError(err: unknown): TerminalReadError {
  if (err instanceof TerminalReadError) return err;
  const rec = err as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof rec?.code === "string" && rec.code) {
    return new TerminalReadError(err instanceof Error ? err.message : String(err), rec.code, typeof rec.status === "number" ? rec.status : undefined);
  }
  return new TerminalReadError(err instanceof Error ? err.message : "Terminal read failed", "terminal-read-failed");
}

export interface TerminalRuntime {
  attach(identity: string | TerminalIdentity, writer: (delta: TerminalOutputDelta) => void, onError?: (error: TerminalReadError) => void, options?: { active?: boolean }): () => void;
  activate(identity: string | TerminalIdentity): void;
  reattach(identity: string | TerminalIdentity): void;
  retry(identity: string | TerminalIdentity): void;
  retain(identity: string | TerminalIdentity): void;
  prune(live: readonly TerminalIdentity[]): void;
  dispose(identity?: string | TerminalIdentity): void;
  retention(): TerminalRetention;
}

export interface TerminalRuntimeDeps {
  read(identity: TerminalIdentity, signal: AbortSignal): Promise<TerminalRead>;
  subscribe(handler: (delta: TerminalOutputDelta, meta?: { replay: boolean }) => void): () => void;
  onEvict?: (keys: TerminalKey[]) => void;
  onRetentionChange?(value: TerminalRetention): void;
}

export function createTerminalStore(capacity: number): TerminalStore {
  const buffers = new Map<string, string>();
  const cap = Math.max(1, Math.floor(capacity));
  const applyWithKey = (key: string, delta: TerminalOutputDelta) => {
    const current = buffers.get(key);
    if (current === undefined) return;
    buffers.set(key, delta.reset ? delta.text : current + delta.text);
  };
  return {
    apply(...args: [TerminalOutputDelta] | [TerminalKey, TerminalOutputDelta]) {
      if (typeof args[0] === "string") applyWithKey(args[0], args[1]!);
      else applyWithKey(args[0].pane, args[0]);
    },
    snapshot(key) {
      return buffers.get(key) ?? "";
    },
    retain(key) {
      const existing = buffers.get(key);
      if (existing !== undefined) buffers.delete(key);
      buffers.set(key, existing ?? "");
    },
    evict() {
      const evicted: string[] = [];
      while (buffers.size > cap) {
        const oldest = buffers.keys().next().value;
        if (oldest === undefined) break;
        buffers.delete(oldest);
        evicted.push(oldest);
      }
      return evicted;
    },
    dispose(key) {
      buffers.delete(key);
    },
  };
}

interface WriterEntry {
  writer: (delta: TerminalOutputDelta) => void;
  onError?: (error: TerminalReadError) => void;
}

interface BufferedEntry {
  delta: TerminalOutputDelta;
  seq: number;
}

interface RecordState {
  key: TerminalKey;
  identity: TerminalIdentity;
  writers: WriterEntry[];
  syncPromise: Promise<void> | null;
  syncToken: number;
  subscriptionGeneration: number;
  baseline: string | null;
  unverifiedSnapshot: TerminalRead | null;
  pending: BufferedEntry[];
  pendingBytes: number;
  overflow: boolean;
  seq: number;
  ready: boolean;
  error: TerminalReadError | null;
  abort: AbortController | null;
  pendingDetach: boolean;
  hasBuffer: boolean;
  quarantined: boolean;
  resyncTimer: ReturnType<typeof setTimeout> | null;
  resyncAttempts: number;
}

export function createTerminalRuntime(store: TerminalStore, deps: TerminalRuntimeDeps): TerminalRuntime {
  const records = new Map<TerminalKey, RecordState>();
  const paneIndex = new Map<string, TerminalKey>();
  const retainedOrder: TerminalKey[] = [];
  const evictedNotices: TerminalKey[] = [];
  let unsubscribe: (() => void) | null = null;
  let subscriptionGeneration = 0;
  const quarantine = new Map<TerminalKey, { pending: BufferedEntry[]; pendingBytes: number; unverifiedSnapshot: TerminalRead | null; baseline: string | null }>();
  let closed = false;

  function retention(): TerminalRetention {
    return {
      retained: [...retainedOrder],
      attached: [...records.keys()].filter((k) => (records.get(k)?.writers.length ?? 0) > 0),
      evicted: [...evictedNotices],
    };
  }
  function notifyRetention() {
    deps.onRetentionChange?.(retention());
  }
  function touchRetained(key: TerminalKey): TerminalKey[] {
    const idx = retainedOrder.indexOf(key);
    if (idx >= 0) retainedOrder.splice(idx, 1);
    retainedOrder.push(key);
    store.retain(key);
    const rec = records.get(key);
    if (rec) rec.hasBuffer = true;
    const evicted: TerminalKey[] = [];
    while (retainedOrder.length > TERMINAL_KEEP_ALIVE_CAPACITY) {
      const oldest = retainedOrder.shift()!;
      if (oldest === key) { retainedOrder.push(oldest); break; }
      if (!evicted.includes(oldest)) evicted.push(oldest);
    }
    // Respect a smaller store capacity (tests use capacity 2).
    for (const k of store.evict()) {
      if (k !== key && !evicted.includes(k)) evicted.push(k);
      const ri = retainedOrder.indexOf(k);
      if (ri >= 0 && k !== key) retainedOrder.splice(ri, 1);
    }
    return evicted;
  }

  function clearResyncTimer(rec: RecordState): void {
    if (rec.resyncTimer !== null) {
      clearTimeout(rec.resyncTimer);
      rec.resyncTimer = null;
    }
  }

  function scheduleResync(rec: RecordState): void {
    if (rec.ready || rec.quarantined || rec.resyncTimer !== null || rec.resyncAttempts >= TERMINAL_SYNC_RESYNC_MAX_ATTEMPTS) return;
    rec.resyncTimer = setTimeout(() => {
      rec.resyncTimer = null;
      if (records.get(rec.key) !== rec || rec.ready || rec.quarantined) return;
      rec.resyncAttempts++;
      void startSync(rec, true);
    }, TERMINAL_SYNC_RESYNC_DELAY_MS);
  }


  function evictRecord(key: TerminalKey) {
    const rec = records.get(key);
    if (!rec) return;
    rec.abort?.abort();
    clearResyncTimer(rec);
    records.delete(key);
    if (paneIndex.get(rec.identity.paneId) === key) paneIndex.delete(rec.identity.paneId);
    store.dispose(key);
    quarantine.delete(key);
    const ri = retainedOrder.indexOf(key);
    if (ri >= 0) retainedOrder.splice(ri, 1);
    if (!evictedNotices.includes(key)) {
      evictedNotices.push(key);
      while (evictedNotices.length > TERMINAL_KEEP_ALIVE_CAPACITY) evictedNotices.shift();
    }
  }

  function disposeRecord(key: TerminalKey) {
    const rec = records.get(key);
    if (!rec) return;
    rec.abort?.abort();
    clearResyncTimer(rec);
    records.delete(key);
    if (paneIndex.get(rec.identity.paneId) === key) paneIndex.delete(rec.identity.paneId);
    store.dispose(key);
    quarantine.delete(key);
    const ri = retainedOrder.indexOf(key);
    if (ri >= 0) retainedOrder.splice(ri, 1);
    const ei = evictedNotices.indexOf(key);
    if (ei >= 0) evictedNotices.splice(ei, 1);
  }

  function bufferPending(rec: RecordState, delta: TerminalOutputDelta) {
    rec.pending.push({ delta, seq: ++rec.seq });
    rec.pendingBytes += byteLength(delta.text);
    if (rec.pending.length > TERMINAL_MAX_BUFFERED_DELTAS || rec.pendingBytes > TERMINAL_MAX_BUFFERED_BYTES) {
      rec.pending = [];
      rec.pendingBytes = 0;
      rec.overflow = true;
      if (!rec.syncPromise && !rec.quarantined) {
        deliverError(rec, new TerminalReadError("Terminal output exceeded buffered bounds; Retry terminal read", "terminal-buffer-overflow"));
      }
    }
  }

  function applyDelta(rec: RecordState, delta: TerminalOutputDelta) {
    if (!rec.hasBuffer) { store.retain(rec.key); rec.hasBuffer = true; }
    store.apply(rec.key, delta);
    for (const entry of [...rec.writers]) entry.writer(delta);
  }

  function ensureSubscription() {
    if (unsubscribe) return;
    const generation = ++subscriptionGeneration;
    unsubscribe = deps.subscribe((raw, meta) => {
      if (generation !== subscriptionGeneration) return;
      if (!raw || typeof raw !== "object") return;
      const delta = raw as TerminalOutputDelta;
      if (typeof delta.pane !== "string" || typeof delta.text !== "string" || typeof delta.reset !== "boolean") return;
      const key = paneIndex.get(delta.pane);
      if (!key) return;
      const rec = records.get(key);
      if (!rec || rec.subscriptionGeneration !== generation) return;
      if (meta?.replay) {
        if (rec.ready && !rec.quarantined) {
          rec.ready = false;
          rec.baseline = null;
          rec.syncToken++;
          rec.abort?.abort();
          rec.abort = null;
          rec.syncPromise = null;
          scheduleResync(rec);
        }
        return;
      }
      // Reset first: an ordered reset supersedes all earlier pending deltas,
      // even when its text is empty.
      if (delta.reset) {
        if (rec.quarantined) { bufferPending(rec, delta); return; }
        clearResyncTimer(rec);
        rec.resyncAttempts = 0;
        rec.pending = [];
        rec.pendingBytes = 0;
        rec.overflow = false;
        rec.unverifiedSnapshot = null;
        rec.baseline = delta.text;
        rec.ready = true;
        rec.error = null;
        applyDelta(rec, delta);
        return;
      }
      if (rec.quarantined) { bufferPending(rec, delta); return; }
      if (rec.ready && rec.baseline !== null) { applyDelta(rec, delta); return; }
      bufferPending(rec, delta);
    });
    for (const rec of records.values()) rec.subscriptionGeneration = generation;
  }

  function renewSubscription() {
    if (unsubscribe) { const old = unsubscribe; unsubscribe = null; old(); }
    ensureSubscription();
    const all = [...records.values()];
    for (const rec of all) {
      rec.abort?.abort();
      clearResyncTimer(rec);
      rec.resyncAttempts = 0;
      rec.abort = null;
      rec.syncPromise = null;
      rec.syncToken++;
      rec.subscriptionGeneration = subscriptionGeneration;
      rec.ready = false;
      rec.baseline = null;
      rec.error = null;
      rec.quarantined = false;
      // Pending / unverified state is retained, not guessed away.
    }
    for (const rec of all) if (rec.writers.length > 0) void startSync(rec);
  }

  function deliverError(rec: RecordState, error: TerminalReadError) {
    rec.error = error;
    for (const entry of [...rec.writers]) entry.onError?.(error);
  }

  function readWithTimeout(identity: TerminalIdentity, signal: AbortSignal): Promise<TerminalRead> {
    return new Promise<TerminalRead>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { signal.reason; } catch { /* noop */ }
        reject(new TerminalReadError(`Terminal read timed out after ${TERMINAL_READ_TIMEOUT_MS} ms; Retry terminal read`, "timeout"));
      }, TERMINAL_READ_TIMEOUT_MS);
      void deps.read(identity, signal).then(
        (read) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (typeof read?.text !== "string" || read.source !== "recent_unwrapped" || typeof read.truncated !== "boolean") {
            reject(new TerminalReadError("Malformed terminal read response", "malformed-terminal-read"));
            return;
          }
          if (byteLength(read.text) > TERMINAL_MAX_BUFFERED_BYTES) {
            reject(new TerminalReadError("Terminal read exceeded 786336 bytes", "terminal-read-overflow"));
            return;
          }
          resolve(read);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(toReadError(err));
        },
      );
    });
  }

  function startSync(rec: RecordState, fromResync = false): Promise<void> {
    if (rec.syncPromise) return rec.syncPromise;
    clearResyncTimer(rec);
    if (!fromResync) rec.resyncAttempts = 0;
    const token = ++rec.syncToken;
    const hadBaseline = rec.baseline !== null && rec.ready;
    rec.subscriptionGeneration = subscriptionGeneration;
    ensureSubscription();
    rec.subscriptionGeneration = subscriptionGeneration;
    rec.error = null;
    // Pending and unverified state are retained across a sync attempt.
    const controller = new AbortController();
    rec.abort = controller;
    const promise = (async () => {
      const isCurrent = () => records.get(rec.key) === rec && rec.syncToken === token;
      try {
        const read = await readWithTimeout(rec.identity, controller.signal);
        if (!isCurrent()) return;
        rec.syncPromise = null;
        rec.abort = null;
        // An ordered reset arriving during the read already proved a baseline
        // and applied live deltas in order; HTTP must not overwrite it.
        if (rec.ready && rec.baseline !== null) return;
        if (rec.overflow) {
          rec.ready = false;
          if (!rec.unverifiedSnapshot) rec.unverifiedSnapshot = read;
          deliverError(rec, new TerminalReadError("Terminal output exceeded buffered bounds; Retry terminal read", "terminal-buffer-overflow"));
          return;
        }
        if (!rec.unverifiedSnapshot) rec.unverifiedSnapshot = read;
        if (rec.pending.length > 0) {
          rec.ready = false;
          deliverError(rec, new TerminalReadError("Terminal output is ambiguous without an ordered reset; Retry terminal read", "terminal-sync-ambiguous"));
          scheduleResync(rec);
          return;
        }
        // No pending deltas: remain unverified until an ordered reset.
        rec.ready = false;
        scheduleResync(rec);
        void hadBaseline;
      } catch (err) {
        if (!isCurrent()) return;
        rec.syncPromise = null;
        rec.abort = null;
        if (hadBaseline && rec.baseline !== null) {
          // Preserve the proven baseline and any pending live deltas.
          rec.ready = true;
          clearResyncTimer(rec);
          rec.resyncAttempts = 0;
          const pending = rec.pending;
          rec.pending = [];
          rec.pendingBytes = 0;
          for (const { delta } of pending) {
            if (delta.reset) {
              rec.baseline = delta.text;
              rec.unverifiedSnapshot = null;
              applyDelta(rec, delta);
            } else applyDelta(rec, delta);
          }
        } else {
          rec.ready = false;
        }
        deliverError(rec, toReadError(err));
      }
    })();
    rec.syncPromise = promise;
    return promise;
  }

  function getOrCreate(identity: TerminalIdentity): RecordState {
    const key = terminalKey(identity);
    let rec = records.get(key);
    if (rec) return rec;
    const overlappingKey = paneIndex.get(identity.paneId);
    let quarantined = false;
    if (overlappingKey && overlappingKey !== key) {
      const old = records.get(overlappingKey);
      if (old) {
        const saved = { pending: [...old.pending], pendingBytes: old.pendingBytes, unverifiedSnapshot: old.unverifiedSnapshot, baseline: old.baseline };
        disposeRecord(overlappingKey);
        quarantine.set(overlappingKey, saved);
        while (quarantine.size > TERMINAL_KEEP_ALIVE_CAPACITY) {
          const oldest = quarantine.keys().next().value;
          if (oldest === undefined) break;
          quarantine.delete(oldest);
        }
        quarantined = true;
      }
    }
    rec = {
      key, identity, writers: [], syncPromise: null, syncToken: 0, subscriptionGeneration,
      baseline: null, unverifiedSnapshot: null, pending: [], pendingBytes: 0, overflow: false,
      seq: 0, ready: false, error: quarantined ? new TerminalReadError("Terminal identity overlap requires an ordered reset; Retry terminal read", "terminal-sync-ambiguous") : null, abort: null, pendingDetach: false, hasBuffer: false, quarantined, resyncTimer: null, resyncAttempts: 0,
    };
    records.set(key, rec);
    paneIndex.set(identity.paneId, key);
    return rec;
  }

  return {
    attach(input, writer, onError, _options) {
      const identity = resolveIdentity(input);
      if (closed) closed = false;
      const rec = getOrCreate(identity);
      const evicted = touchRetained(rec.key);
      for (const k of evicted) {
        if (k !== rec.key) evictRecord(k);
      }
      if (evicted.length) deps.onEvict?.(evicted);
      // Re-attached before a scheduled microtask disposal: cancel it.
      rec.pendingDetach = false;
      ensureSubscription();
      const entry: WriterEntry = { writer, onError };
      rec.writers.push(entry);
      const ei = evictedNotices.indexOf(rec.key);
      if (ei >= 0) evictedNotices.splice(ei, 1);
      notifyRetention();
      if (rec.error && !rec.syncPromise) {
        onError?.(rec.error);
        return () => { removeEntry(rec, entry); };
      }
      if (!rec.syncPromise && !rec.ready) {
        void startSync(rec);
      } else if (rec.ready && !rec.syncPromise) {
        clearResyncTimer(rec);
        rec.resyncAttempts = 0;
        const snap = store.snapshot(rec.key);
        writer({ pane: identity.paneId, text: snap, reset: true });
      }
      return () => {
        if (!rec.writers.includes(entry)) return;
        rec.writers = rec.writers.filter((e) => e !== entry);
        if (rec.writers.length > 0) { notifyRetention(); return; }
        if (rec.pendingDetach) return;
        rec.pendingDetach = true;
        queueMicrotask(() => {
          if (records.get(rec.key) !== rec) return;
          if (rec.writers.length > 0) { rec.pendingDetach = false; return; }
          rec.pendingDetach = false;
          disposeRecord(rec.key);
          notifyRetention();
        });
      };
      function removeEntry(r: RecordState, e: WriterEntry) {
        r.writers = r.writers.filter((x) => x !== e);
        if (r.writers.length === 0 && !r.pendingDetach) {
          r.pendingDetach = true;
          queueMicrotask(() => {
            if (records.get(r.key) !== r || r.writers.length > 0) { r.pendingDetach = false; return; }
            r.pendingDetach = false;
            disposeRecord(r.key);
            notifyRetention();
          });
        }
      }
    },
    activate(input) {
      const identity = resolveIdentity(input);
      const rec = getOrCreate(identity);
      const evicted = touchRetained(rec.key);
      for (const k of evicted) if (k !== rec.key) evictRecord(k);
      if (evicted.length) deps.onEvict?.(evicted);
      const ei = evictedNotices.indexOf(rec.key);
      if (ei >= 0) evictedNotices.splice(ei, 1);
      notifyRetention();
      if (rec.quarantined) return;
      if (!rec.syncPromise) void startSync(rec);
    },
    reattach(input) {
      const identity = resolveIdentity(input);
      const rec = getOrCreate(identity);
      // Deliberately no browser retention change.
      // Eviction-driven reattach is not an explicit retry: only a ready
      // record with a proven baseline and no error/quarantine may sync.
      if (rec.quarantined || rec.error || !rec.ready || rec.baseline === null || rec.syncPromise) return;
      void startSync(rec);
    },
    retry(input) {
      const identity = resolveIdentity(input);
      const rec = getOrCreate(identity);
      if (rec.quarantined) { renewSubscription(); return; }
      ensureSubscription();
      if (!rec.syncPromise) void startSync(rec);
    },
    retain(input) {
      const identity = resolveIdentity(input);
      const key = terminalKey(identity);
      const evicted = touchRetained(key);
      for (const k of evicted) if (k !== key) evictRecord(k);
      if (evicted.length) deps.onEvict?.(evicted);
      store.retain(key);
      notifyRetention();
    },
    prune(live) {
      const liveKeys = new Set(live.map(terminalKey));
      for (const key of [...records.keys()]) {
        if (!liveKeys.has(key)) disposeRecord(key);
      }
      for (const key of [...quarantine.keys()]) if (!liveKeys.has(key)) quarantine.delete(key);
      for (let i = retainedOrder.length - 1; i >= 0; i--) if (!liveKeys.has(retainedOrder[i]!)) retainedOrder.splice(i, 1);
      for (let i = evictedNotices.length - 1; i >= 0; i--) if (!liveKeys.has(evictedNotices[i]!)) evictedNotices.splice(i, 1);
      notifyRetention();
    },
    dispose(input) {
      if (input === undefined) {
        closed = true;
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }
        for (const key of [...records.keys()]) disposeRecord(key);
        retainedOrder.length = 0;
        evictedNotices.length = 0;
        quarantine.clear();
        return;
      }
      disposeRecord(terminalKey(resolveIdentity(input)));
      notifyRetention();
    },
    retention,
  };
}
