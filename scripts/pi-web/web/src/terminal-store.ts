/**
 * Bounded terminal store and shared runtime.
 *
 * The daemon owns the only `terminal.output` stream and the only
 * `/api/terminal/read` transport. This module is the single client-side
 * owner of terminal buffers: one shared subscription, deduplicated
 * initial reads, generation-guarded snapshots, and an LRU bound of 4
 * retained panes. Chat panes have no such cap here — only terminals.
 */

export interface TerminalOutputDelta {
  pane: string;
  text: string;
  reset: boolean;
}

export interface TerminalStore {
  apply(delta: TerminalOutputDelta): void;
  snapshot(paneId: string): string;
  retain(paneId: string): void;
  evict(): string[];
  dispose(paneId: string): void;
}

export const TERMINAL_KEEP_ALIVE_CAPACITY = 4;

/** Mirror of the backend `TerminalRead` shape (scripts/pi-web/terminal.ts). */
export interface TerminalRead {
  text: string;
  source: "visible" | "recent" | "recent_unwrapped" | "detection";
  revision?: number;
  truncated: boolean;
}

export interface TerminalRuntime {
  attach(paneId: string, writer: (delta: TerminalOutputDelta) => void): () => void;
  retain(paneId: string): void;
  dispose(paneId?: string): void;
}

export interface TerminalRuntimeDeps {
  read(paneId: string): Promise<TerminalRead>;
  subscribe(handler: (delta: TerminalOutputDelta) => void): () => void;
  onEvict?: (paneIds: string[]) => void;
}

export function createTerminalStore(capacity: number): TerminalStore {
  const buffers = new Map<string, string>();
  const cap = Math.max(1, Math.floor(capacity));
  return {
    apply(delta) {
      const current = buffers.get(delta.pane);
      if (current === undefined) return;
      buffers.set(delta.pane, delta.reset ? delta.text : current + delta.text);
    },
    snapshot(paneId) {
      return buffers.get(paneId) ?? "";
    },
    retain(paneId) {
      const existing = buffers.get(paneId);
      if (existing !== undefined) buffers.delete(paneId);
      buffers.set(paneId, existing ?? "");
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
    dispose(paneId) {
      buffers.delete(paneId);
    },
  };
}

export function createTerminalRuntime(store: TerminalStore, deps: TerminalRuntimeDeps): TerminalRuntime {
  const writers = new Map<string, Set<(delta: TerminalOutputDelta) => void>>();
  const generations = new Map<string, number>();
  const inFlight = new Set<string>();
  const buffered = new Map<string, TerminalOutputDelta[]>();
  const retained = new Set<string>();
  let unsubscribe: (() => void) | null = null;
  let closed = false;

  function ensureSubscription() {
    if (unsubscribe) return;
    unsubscribe = deps.subscribe((raw) => {
      if (!raw || typeof raw !== "object") return;
      const delta = raw as TerminalOutputDelta;
      if (typeof delta.pane !== "string" || typeof delta.text !== "string" || typeof delta.reset !== "boolean") return;
      if (!retained.has(delta.pane)) return;
      if (inFlight.has(delta.pane)) {
        const list = buffered.get(delta.pane) ?? [];
        list.push(delta);
        buffered.set(delta.pane, list);
        return;
      }
      store.apply(delta);
      for (const writer of [...(writers.get(delta.pane) ?? [])]) writer(delta);
    });
  }

  function drainEvictions() {
    const evicted = store.evict();
    if (evicted.length === 0) return;
    for (const paneId of evicted) {
      retained.delete(paneId);
      generations.set(paneId, (generations.get(paneId) ?? 0) + 1);
      inFlight.delete(paneId);
      buffered.delete(paneId);
      writers.delete(paneId);
      store.dispose(paneId);
    }
    deps.onEvict?.(evicted);
  }

  function startRead(paneId: string) {
    if (inFlight.has(paneId)) return;
    inFlight.add(paneId);
    const generation = (generations.get(paneId) ?? 0) + 1;
    generations.set(paneId, generation);
    void deps.read(paneId).then((read) => {
      if (generations.get(paneId) !== generation) return;
      if (!retained.has(paneId)) return;
      inFlight.delete(paneId);
      const snapshotDelta: TerminalOutputDelta = { pane: paneId, text: read.text, reset: true };
      store.apply(snapshotDelta);
      for (const writer of [...(writers.get(paneId) ?? [])]) writer(snapshotDelta);
      const replay = buffered.get(paneId) ?? [];
      buffered.delete(paneId);
      for (const delta of replay) {
        if (generations.get(paneId) !== generation) return;
        store.apply(delta);
        for (const writer of [...(writers.get(paneId) ?? [])]) writer(delta);
      }
    }).catch(() => {
      if (generations.get(paneId) === generation) inFlight.delete(paneId);
    });
  }

  function disposePane(paneId: string) {
    generations.set(paneId, (generations.get(paneId) ?? 0) + 1);
    inFlight.delete(paneId);
    buffered.delete(paneId);
    writers.delete(paneId);
    retained.delete(paneId);
    store.dispose(paneId);
  }

  return {
    attach(paneId, writer) {
      if (closed) {
        // Allow re-attach after a full dispose by reopening lazily.
        closed = false;
      }
      retained.add(paneId);
      store.retain(paneId);
      drainEvictions();
      if (!retained.has(paneId)) return () => {};
      ensureSubscription();
      const set = writers.get(paneId) ?? new Set();
      set.add(writer);
      writers.set(paneId, set);
      startRead(paneId);
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        const current = writers.get(paneId);
        if (current) {
          current.delete(writer);
          if (current.size === 0) writers.delete(paneId);
        }
        if ((writers.get(paneId)?.size ?? 0) === 0) disposePane(paneId);
      };
    },
    retain(paneId) {
      retained.add(paneId);
      store.retain(paneId);
      drainEvictions();
    },
    dispose(paneId) {
      if (paneId === undefined) {
        closed = true;
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        for (const id of [...retained]) disposePane(id);
        writers.clear();
        buffered.clear();
        inFlight.clear();
        return;
      }
      disposePane(paneId);
    },
  };
}
