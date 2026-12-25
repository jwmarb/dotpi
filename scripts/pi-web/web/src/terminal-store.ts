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
  subscribe(handler: (delta: TerminalOutputDelta) => void): () => void;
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
  phase: "initial" | "resync" | null;
  buffered: BufferedEntry[];
  bufferedBytes: number;
  overflow: boolean;
  resyncOverflow: boolean;
  seq: number;
  ready: boolean;
  error: TerminalReadError | null;
  abort: AbortController | null;
  pendingDetach: boolean;
  hasBuffer: boolean;
}

export function createTerminalRuntime(store: TerminalStore, deps: TerminalRuntimeDeps): TerminalRuntime {
  const records = new Map<TerminalKey, RecordState>();
  const paneIndex = new Map<string, TerminalKey>();
  const retainedOrder: TerminalKey[] = [];
  const evictedNotices: TerminalKey[] = [];
  let unsubscribe: (() => void) | null = null;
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

  function evictRecord(key: TerminalKey) {
    const rec = records.get(key);
    if (!rec) return;
    rec.abort?.abort();
    records.delete(key);
    if (paneIndex.get(rec.identity.paneId) === key) paneIndex.delete(rec.identity.paneId);
    store.dispose(key);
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
    records.delete(key);
    if (paneIndex.get(rec.identity.paneId) === key) paneIndex.delete(rec.identity.paneId);
    store.dispose(key);
    const ri = retainedOrder.indexOf(key);
    if (ri >= 0) retainedOrder.splice(ri, 1);
    const ei = evictedNotices.indexOf(key);
    if (ei >= 0) evictedNotices.splice(ei, 1);
  }

  function ensureSubscription() {
    if (unsubscribe) return;
    unsubscribe = deps.subscribe((raw) => {
      if (!raw || typeof raw !== "object") return;
      const delta = raw as TerminalOutputDelta;
      if (typeof delta.pane !== "string" || typeof delta.text !== "string" || typeof delta.reset !== "boolean") return;
      const key = paneIndex.get(delta.pane);
      if (!key) return;
      const rec = records.get(key);
      if (!rec) return;
      if (rec.syncPromise) {
        const seq = ++rec.seq;
        rec.buffered.push({ delta, seq });
        rec.bufferedBytes += byteLength(delta.text);
        if (rec.buffered.length > TERMINAL_MAX_BUFFERED_DELTAS || rec.bufferedBytes > TERMINAL_MAX_BUFFERED_BYTES) {
          rec.buffered = [];
          rec.bufferedBytes = 0;
          if (rec.phase === "resync") rec.resyncOverflow = true;
          else rec.overflow = true;
        }
        return;
      }
      if (rec.error) return;
      store.apply(key, delta);
      for (const entry of [...rec.writers]) entry.writer(delta);
    });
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
        reject(new TerminalReadError(`Terminal read timed out after ${TERMINAL_READ_TIMEOUT_MS} ms`, "timeout"));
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

  function startSync(rec: RecordState): Promise<void> {
    if (rec.syncPromise) return rec.syncPromise;
    const token = ++rec.syncToken;
    rec.error = null;
    rec.buffered = [];
    rec.bufferedBytes = 0;
    rec.overflow = false;
    rec.resyncOverflow = false;
    rec.phase = "initial";
    const controller = new AbortController();
    rec.abort = controller;
    const promise = (async () => {
      const isCurrent = () => records.get(rec.key) === rec && rec.syncToken === token;
      try {
        const first = await readWithTimeout(rec.identity, controller.signal);
        if (!isCurrent()) return;
        if (rec.buffered.length === 0 && !rec.overflow) {
          rec.phase = null;
          rec.ready = true;
          rec.syncPromise = null;
          rec.abort = null;
          if (!rec.hasBuffer) { store.retain(rec.key); rec.hasBuffer = true; }
          store.apply(rec.key, { pane: rec.identity.paneId, text: first.text, reset: true });
          for (const entry of [...rec.writers]) entry.writer({ pane: rec.identity.paneId, text: first.text, reset: true });
          return;
        }
        // Barrier resync: exactly one more read.
        const barrierSeq = rec.seq;
        rec.buffered = [];
        rec.bufferedBytes = 0;
        rec.overflow = false;
        rec.phase = "resync";
        const second = await readWithTimeout(rec.identity, controller.signal);
        if (!isCurrent()) return;
        rec.phase = null;
        rec.syncPromise = null;
        rec.abort = null;
        if (rec.resyncOverflow) {
          rec.buffered = [];
          rec.bufferedBytes = 0;
          rec.ready = false;
          deliverError(rec, new TerminalReadError("Terminal output exceeded buffered bounds during resync", "terminal-buffer-overflow"));
          return;
        }
        rec.ready = true;
        if (!rec.hasBuffer) { store.retain(rec.key); rec.hasBuffer = true; }
        store.apply(rec.key, { pane: rec.identity.paneId, text: second.text, reset: true });
        for (const entry of [...rec.writers]) entry.writer({ pane: rec.identity.paneId, text: second.text, reset: true });
        const replay = rec.buffered.filter((e) => e.seq > barrierSeq);
        rec.buffered = [];
        rec.bufferedBytes = 0;
        let comparison = second.text;
        for (const { delta } of replay) {
          if (!isCurrent()) return;
          if (delta.text === "") continue;
          if (delta.reset) {
            if (delta.text === comparison) continue;
            comparison = delta.text;
            store.apply(rec.key, delta);
            for (const entry of [...rec.writers]) entry.writer(delta);
            continue;
          }
          if (comparison.endsWith(delta.text)) {
            const before = comparison.slice(0, comparison.length - delta.text.length);
            if (before.endsWith(delta.text)) {
              // Ambiguous: snapshot may or may not include this append.
              rec.ready = false;
              deliverError(rec, new TerminalReadError("Ambiguous terminal replay; retry the terminal read", "ambiguous-terminal-replay"));
              return;
            }
            continue; // already represented by the snapshot
          }
          comparison += delta.text;
          store.apply(rec.key, delta);
          for (const entry of [...rec.writers]) entry.writer(delta);
        }
      } catch (err) {
        if (!isCurrent()) return;
        rec.phase = null;
        rec.syncPromise = null;
        rec.abort = null;
        rec.buffered = [];
        rec.bufferedBytes = 0;
        rec.ready = false;
        deliverError(rec, toReadError(err));
      }
    })();
    rec.syncPromise = promise;
    return promise;
  }

  function getOrCreate(identity: TerminalIdentity): RecordState {
    const key = terminalKey(identity);
    let rec = records.get(key);
    if (!rec) {
      rec = {
        key, identity, writers: [], syncPromise: null, syncToken: 0, phase: null,
        buffered: [], bufferedBytes: 0, overflow: false, resyncOverflow: false,
        seq: 0, ready: false, error: null, abort: null, pendingDetach: false, hasBuffer: false,
      };
      records.set(key, rec);
      paneIndex.set(identity.paneId, key);
    }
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
      notifyRetention();
      if (!rec.syncPromise) void startSync(rec);
    },
    reattach(input) {
      const identity = resolveIdentity(input);
      const rec = getOrCreate(identity);
      // Deliberately no browser retention change.
      if (!rec.syncPromise) void startSync(rec);
    },
    retry(input) {
      const identity = resolveIdentity(input);
      const rec = getOrCreate(identity);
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
        return;
      }
      disposeRecord(terminalKey(resolveIdentity(input)));
      notifyRetention();
    },
    retention,
  };
}
