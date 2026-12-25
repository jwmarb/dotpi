import { describe, expect, test, vi } from "vitest";
import {
  createTerminalRuntime,
  createTerminalStore,
  terminalIdentityFromPane,
  terminalKey,
  TERMINAL_KEEP_ALIVE_CAPACITY,
  TERMINAL_READ_TIMEOUT_MS,
  TERMINAL_SYNC_RESYNC_DELAY_MS,
  TERMINAL_SYNC_RESYNC_MAX_ATTEMPTS,
  type TerminalIdentity,
  type TerminalRead,
  type TerminalRuntimeDeps,
} from "./terminal-store";

describe("createTerminalStore", () => {
  test("capacity constant is exactly 4", () => {
    expect(TERMINAL_KEEP_ALIVE_CAPACITY).toBe(4);
  });

  test("LRU evict drains oldest after retaining beyond capacity 2", () => {
    const store = createTerminalStore(2);
    store.retain("A");
    store.apply({ pane: "A", text: "a1", reset: false });
    store.retain("B");
    store.apply({ pane: "B", text: "b1", reset: false });
    store.retain("C");
    expect(store.evict()).toEqual(["A"]);
    expect(store.snapshot("A")).toBe("");
    expect(store.snapshot("B")).toBe("b1");
    expect(store.snapshot("C")).toBe("");
    // Second drain is empty
    expect(store.evict()).toEqual([]);
  });

  test("production capacity retains 4 and evicts fifth", () => {
    const store = createTerminalStore(TERMINAL_KEEP_ALIVE_CAPACITY);
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      store.retain(id);
      store.apply({ pane: id, text: `:${id}`, reset: false });
    }
    expect(store.evict()).toEqual(["p1"]);
    expect(store.snapshot("p2")).toBe(":p2");
    expect(store.snapshot("p5")).toBe(":p5");
  });

  test("reset replaces, append appends, retain refreshes recency", () => {
    const store = createTerminalStore(2);
    store.retain("A");
    store.retain("B");
    store.apply({ pane: "A", text: "old", reset: true });
    store.apply({ pane: "A", text: "new", reset: true });
    expect(store.snapshot("A")).toBe("new");
    store.apply({ pane: "A", text: "+more", reset: false });
    expect(store.snapshot("A")).toBe("new+more");
    // Refresh A so B is oldest
    store.retain("A");
    store.retain("C");
    expect(store.evict()).toEqual(["B"]);
    expect(store.snapshot("A")).toBe("new+more");
  });

  test("unknown or disposed panes are ignored and do not grow unboundedly", () => {
    const store = createTerminalStore(2);
    store.apply({ pane: "ghost", text: "nope", reset: false });
    expect(store.snapshot("ghost")).toBe("");
    store.retain("A");
    store.apply({ pane: "A", text: "hi", reset: false });
    store.dispose("A");
    expect(store.snapshot("A")).toBe("");
    store.apply({ pane: "A", text: "late", reset: false });
    expect(store.snapshot("A")).toBe("");
    // dispose is idempotent
    store.dispose("A");
    store.dispose("never");
  });

  test("retain after dispose re-creates empty buffer", () => {
    const store = createTerminalStore(2);
    store.retain("A");
    store.apply({ pane: "A", text: "hi", reset: false });
    store.dispose("A");
    store.retain("A");
    expect(store.snapshot("A")).toBe("");
  });
});

function makeDeps(readImpl: (paneId: string) => Promise<TerminalRead>) {
  let handler: ((delta: any, meta?: { replay: boolean }) => void) | null = null;
  const handlers: Array<(delta: any, meta?: { replay: boolean }) => void> = [];
  const order: string[] = [];
  const deps: TerminalRuntimeDeps = {
    read: vi.fn((identity: TerminalIdentity) => { order.push("read"); return readImpl(identity.paneId); }),
    subscribe: vi.fn((h) => {
      order.push("subscribe");
      handler = h;
      handlers.push(h);
      return () => { if (handler === h) handler = null; };
    }),
    onEvict: vi.fn(),
  };
  return {
    deps,
    order,
    handlers,
    emit: (delta: any, meta?: { replay: boolean }) => { if (handler) handler(delta, meta); },
    emitHandler: (index: number, delta: any, meta?: { replay: boolean }) => { handlers[index]?.(delta, meta); },
    hasHandler: () => handler !== null,
  };
}

const ident = (paneId = "p1", workspaceId = "w5", tabId = "w5:t1", cwd = "C:\\x"): TerminalIdentity => ({ paneId, workspaceId, tabId, cwd });
async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

describe("createTerminalRuntime", () => {
  test("two writers share one read and one listener; HTTP alone is unverified, ordered reset establishes baseline", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "initial", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const w1 = vi.fn();
    const w2 = vi.fn();
    const detach1 = runtime.attach("p1", w1);
    const detach2 = runtime.attach("p1", w2);
    await flush();
    // HTTP snapshot alone must not commit.
    expect(store.snapshot("p1")).toBe("");
    expect(w1).not.toHaveBeenCalled();
    expect(w2).not.toHaveBeenCalled();
    emit({ pane: "p1", text: "initial", reset: true });
    expect(store.snapshot("p1")).toBe("initial");
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(deps.subscribe).toHaveBeenCalledTimes(1);
    expect(w1).toHaveBeenCalledWith({ pane: "p1", text: "initial", reset: true });
    expect(w2).toHaveBeenCalledWith({ pane: "p1", text: "initial", reset: true });
    emit({ pane: "p1", text: "more", reset: false });
    expect(store.snapshot("p1")).toBe("initialmore");
    expect(w1).toHaveBeenCalledWith({ pane: "p1", text: "more", reset: false });
    expect(w2).toHaveBeenCalledWith({ pane: "p1", text: "more", reset: false });
    expect(w1.mock.calls.filter((c: any) => c[0].text === "more")).toHaveLength(1);
    expect(w2.mock.calls.filter((c: any) => c[0].text === "more")).toHaveLength(1);
    emit({ pane: "p1", text: "fresh", reset: true });
    expect(store.snapshot("p1")).toBe("fresh");
    detach1();
    detach2();
  });

  test("pre-barrier append is retained until an ordered reset proves inclusion", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    const onError = vi.fn();
    runtime.attach("p1", writer, onError);
    emit({ pane: "p1", text: "a", reset: false });
    expect(store.snapshot("p1")).toBe("");
    resolvers[0]?.({ text: "aa", source: "recent_unwrapped", truncated: false });
    await flush();
    // No guessed write from HTTP "aa" + pending "a".
    expect(store.snapshot("p1")).toBe("");
    expect(writer).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
    expect(onError.mock.calls[0]?.[0].code).toBe("terminal-sync-ambiguous");
    expect(onError.mock.calls[0]?.[0].message).toContain("Retry terminal read");
    expect(deps.read).toHaveBeenCalledTimes(1);
    emit({ pane: "p1", text: "aa", reset: true });
    expect(store.snapshot("p1")).toBe("aa");
    expect(writer).toHaveBeenCalledWith({ pane: "p1", text: "aa", reset: true });
    expect(deps.read).toHaveBeenCalledTimes(1);
  });

  test("stale read generation cannot overwrite newer reset after dispose/reattach", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    const detach = runtime.attach("p1", writer);
    detach();
    runtime.dispose("p1");
    runtime.attach("p1", writer);
    resolvers[0]?.({ text: "stale", source: "recent_unwrapped", truncated: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.snapshot("p1")).not.toBe("stale");
    resolvers[1]?.({ text: "fresh", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "fresh", reset: true });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("fresh"));
  });

  test("last writer detach disposes; late delta cannot resurrect until retain/attach", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "x", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    const detach = runtime.attach("p1", writer);
    await flush();
    emit({ pane: "p1", text: "x", reset: true });
    expect(store.snapshot("p1")).toBe("x");
    detach();
    await flush();
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "late", reset: false });
    expect(store.snapshot("p1")).toBe("");
  });

  test("eviction disposes evicted pane and notifies registry, preserving others", async () => {
    const store = createTerminalStore(2);
    const { deps, emit } = makeDeps(async (id) => ({ text: `snap-${id}`, source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const w = vi.fn();
    runtime.attach("A", w);
    runtime.attach("B", w);
    await flush();
    emit({ pane: "A", text: "snap-A", reset: true });
    emit({ pane: "B", text: "snap-B", reset: true });
    expect(store.snapshot("A")).toBe("snap-A");
    expect(store.snapshot("B")).toBe("snap-B");
    runtime.attach("C", w);
    await flush();
    emit({ pane: "C", text: "snap-C", reset: true });
    expect(store.snapshot("C")).toBe("snap-C");
    expect(deps.onEvict).toHaveBeenCalledWith(["A"]);
    expect(store.snapshot("A")).toBe("");
    expect(store.snapshot("B")).toBe("snap-B");
  });

  test("dispose() with no argument closes subscription and disposes all", async () => {
    const store = createTerminalStore(4);
    const { deps, hasHandler } = makeDeps(async () => ({ text: "x", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    await vi.waitFor(() => expect(hasHandler()).toBe(true));
    runtime.dispose();
    expect(store.snapshot("p1")).toBe("");
    expect(hasHandler()).toBe(false);
  });

  test("retain refreshes recency without a read", async () => {
    const store = createTerminalStore(2);
    const { deps } = makeDeps(async (id) => ({ text: `s-${id}`, source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("A", vi.fn());
    runtime.attach("B", vi.fn());
    await flush();
    runtime.retain("A");
    runtime.attach("C", vi.fn());
    expect(deps.onEvict).toHaveBeenCalledWith(["B"]);
    runtime.dispose();
  });
});

describe("identity, caching, activation and bounds (rework)", () => {
  test("terminalKey is kind-aware and terminalIdentityFromPane maps pane fields", () => {
    const a = ident("p1", "w5", "w5:t1", "C:\\x");
    const b = ident("p1", "w5", "w5:t1", "C:\\y");
    const c = ident("p1", "w6", "w5:t1", "C:\\x");
    expect(terminalKey(a)).not.toBe(terminalKey(b));
    expect(terminalKey(a)).not.toBe(terminalKey(c));
    expect(terminalIdentityFromPane({ pane: "p1", workspaceId: "w5", tabId: "w5:t1", cwd: "C:\\x" } as any)).toEqual(a);
  });

  test("sequential writer after completed reset gets cached snapshot with no new read", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "initial", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach(ident(), vi.fn());
    await flush();
    emit({ pane: "p1", text: "initial", reset: true });
    expect(store.snapshot(terminalKey(ident()))).toBe("initial");
    const w2 = vi.fn();
    runtime.attach(ident(), w2);
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(w2).toHaveBeenCalledWith({ pane: "p1", text: "initial", reset: true });
  });

  test("cached refusal is shared without a new read; only retry starts one", async () => {
    const store = createTerminalStore(4);
    let calls = 0;
    const { deps, emit } = makeDeps(async () => {
      calls++;
      if (calls === 1) { const e: any = new Error("unsupported_host: host eagle.lan"); e.code = "unsupported_host"; e.status = 422; throw e; }
      return { text: "ok", source: "recent_unwrapped", truncated: false };
    });
    const runtime = createTerminalRuntime(store, deps);
    const err1 = vi.fn(); const err2 = vi.fn();
    runtime.attach(ident(), vi.fn(), err1);
    await vi.waitFor(() => expect(err1).toHaveBeenCalled());
    expect(err1.mock.calls[0]?.[0].code).toBe("unsupported_host");
    runtime.attach(ident(), vi.fn(), err2);
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(err2).toHaveBeenCalled();
    expect(err2.mock.calls[0]?.[0].code).toBe("unsupported_host");
    runtime.retry(ident());
    await flush();
    // Retry HTTP alone is still unverified.
    expect(store.snapshot(terminalKey(ident()))).toBe("");
    expect(deps.read).toHaveBeenCalledTimes(2);
    emit({ pane: "p1", text: "ok", reset: true });
    expect(store.snapshot(terminalKey(ident()))).toBe("ok");
  });

  test("pre-barrier append then ordered reset, then live append applies once", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    runtime.attach("p1", writer);
    emit({ pane: "p1", text: "early", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "baseearly", reset: true });
    expect(store.snapshot("p1")).toBe("baseearly");
    emit({ pane: "p1", text: "post", reset: false });
    expect(store.snapshot("p1")).toBe("baseearlypost");
    expect(deps.read).toHaveBeenCalledTimes(1);
  });

  test("pre-barrier reset wins in SSE order", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "ignored", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    emit({ pane: "p1", text: "old", reset: false });
    emit({ pane: "p1", text: "R", reset: true });
    emit({ pane: "p1", text: "n", reset: false });
    expect(store.snapshot("p1")).toBe("Rn");
    emit({ pane: "p1", text: "", reset: true });
    expect(store.snapshot("p1")).toBe("");
  });

  test("ambiguous suffix without ordered reset fails closed; retry plus reset recovers", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit, order } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const onError = vi.fn();
    runtime.attach("p1", vi.fn(), onError);
    emit({ pane: "p1", text: "a", reset: false });
    resolvers[0]?.({ text: "aa", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(onError).toHaveBeenCalled();
    expect(onError.mock.calls[0]?.[0].code).toBe("terminal-sync-ambiguous");
    expect(store.snapshot("p1")).toBe("");
    expect(deps.read).toHaveBeenCalledTimes(1);
    // Subscription precedes every read; retry starts exactly one new read.
    expect(order[0]).toBe("subscribe");
    for (const [i, entry] of order.entries()) if (entry === "read") expect(order.slice(0, i)).toContain("subscribe");
    runtime.retry("p1");
    expect(deps.read).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ text: "aa", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "aa", reset: true });
    expect(store.snapshot("p1")).toBe("aa");
  });

  test("activate does an intentional read, coalesces, and HTTP does not clear a ready baseline", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    resolvers[0]?.({ text: "initial", source: "recent_unwrapped", truncated: false });
    await flush();
    emit({ pane: "p1", text: "initial", reset: true });
    expect(store.snapshot("p1")).toBe("initial");
    runtime.activate("p1");
    runtime.activate("p1");
    expect(deps.read).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ text: "activated", source: "recent_unwrapped", truncated: false });
    await flush();
    // Unverified HTTP must not clear the proven baseline.
    expect(store.snapshot("p1")).toBe("initial");
    emit({ pane: "p1", text: "activated", reset: true });
    expect(store.snapshot("p1")).toBe("activated");
  });

  test("reattach reads without changing browser retention order", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async (id) => ({ text: `s-${id}`, source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach(ident("A"), vi.fn());
    runtime.attach(ident("B"), vi.fn());
    await flush();
    emit({ pane: "A", text: "s-A", reset: true });
    emit({ pane: "B", text: "s-B", reset: true });
    expect(store.snapshot(terminalKey(ident("B")))).toBe("s-B");
    const before = runtime.retention().retained;
    runtime.reattach(ident("A"));
    await flush();
    expect(runtime.retention().retained).toEqual(before);
    expect(deps.read).toHaveBeenCalledTimes(3);
    // HTTP from reattach alone does not clear the ready baseline.
    expect(store.snapshot(terminalKey(ident("A")))).toBe("s-A");
  });

  test("reattach does not auto-retry a sync-error record with a proven baseline", async () => {
    const store = createTerminalStore(4);
    let calls = 0;
    const { deps, emit } = makeDeps(async () => {
      calls++;
      if (calls === 1) return { text: "initial", source: "recent_unwrapped", truncated: false };
      throw new Error("read failed");
    });
    const runtime = createTerminalRuntime(store, deps);
    const onError = vi.fn();
    runtime.attach("p1", vi.fn(), onError);
    await flush();
    emit({ pane: "p1", text: "initial", reset: true });
    expect(store.snapshot("p1")).toBe("initial");
    expect(deps.read).toHaveBeenCalledTimes(1);

    // A failed explicit sync preserves the baseline but leaves an error.
    runtime.activate("p1");
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(store.snapshot("p1")).toBe("initial");
    expect(deps.read).toHaveBeenCalledTimes(2);

    // Eviction-driven reattach must not retry the sync-error record.
    runtime.reattach("p1");
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(2);
    expect(store.snapshot("p1")).toBe("initial");
  });

  test("reattach does not read for a quarantined record", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "old", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const old = ident("p1", "w5", "w5:t1", "C:\\old");
    const nw = ident("p1", "w5", "w5:t1", "C:\\new");
    runtime.attach(old, vi.fn());
    await flush();
    emit({ pane: "p1", text: "old", reset: true });
    expect(store.snapshot(terminalKey(old))).toBe("old");
    expect(deps.read).toHaveBeenCalledTimes(1);

    const newErr = vi.fn();
    runtime.attach(nw, vi.fn(), newErr);
    await flush();
    expect(newErr).toHaveBeenCalled();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(store.snapshot(terminalKey(nw))).toBe("");

    runtime.reattach(nw);
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(store.snapshot(terminalKey(nw))).toBe("");
  });

  test("40,000 ms timeout reports, ignores late data, and retry works", async () => {
    vi.useFakeTimers();
    try {
      const store = createTerminalStore(4);
      let resolveFirst!: (v: TerminalRead) => void;
      let calls = 0;
      const { deps, emit } = makeDeps(() => {
        calls++;
        if (calls === 1) return new Promise<TerminalRead>((r) => { resolveFirst = r; });
        return Promise.resolve({ text: "after-retry", source: "recent_unwrapped", truncated: false });
      });
      const runtime = createTerminalRuntime(store, deps);
      const onError = vi.fn();
      runtime.attach("p1", vi.fn(), onError);
      expect(TERMINAL_READ_TIMEOUT_MS).toBe(40000);
      vi.advanceTimersByTime(40000);
      await flush();
      expect(onError).toHaveBeenCalled();
      expect(onError.mock.calls[0]?.[0].message).toContain("40000");
      expect(onError.mock.calls[0]?.[0].message).toContain("Retry terminal read");
      resolveFirst({ text: "late", source: "recent_unwrapped", truncated: false });
      await flush();
      expect(store.snapshot("p1")).toBe("");
      runtime.retry("p1");
      await flush();
      expect(store.snapshot("p1")).toBe("");
      emit({ pane: "p1", text: "after-retry", reset: true });
      expect(store.snapshot("p1")).toBe("after-retry");
    } finally { vi.useRealTimers(); }
  });

  test("more than 200 buffered deltas produces bounded sync-error, no extra read, reset recovers", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const onError = vi.fn();
    runtime.attach("p1", vi.fn(), onError);
    for (let i = 0; i < 201; i++) emit({ pane: "p1", text: "x", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(onError).toHaveBeenCalled();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "resync", reset: true });
    expect(store.snapshot("p1")).toBe("resync");
    expect(deps.read).toHaveBeenCalledTimes(1);
    runtime.dispose("p1");
  });

  test("786,336 byte buffered bound produces bounded sync-error, no extra read, reset recovers", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const onError = vi.fn();
    runtime.attach("p1", vi.fn(), onError);
    emit({ pane: "p1", text: "x".repeat(786337), reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(onError).toHaveBeenCalled();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "resync", reset: true });
    expect(store.snapshot("p1")).toBe("resync");
    expect(deps.read).toHaveBeenCalledTimes(1);
    runtime.dispose("p1");
  });

  test("overflow after an ambiguous sync errors without a second read", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const onError = vi.fn();
    runtime.attach("p1", vi.fn(), onError);
    emit({ pane: "p1", text: "early", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 201; i++) emit({ pane: "p1", text: "x", reset: false });
    await flush();
    expect(onError).toHaveBeenCalled();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(store.snapshot("p1")).toBe("");
    runtime.dispose("p1");
  });

  test("attach/detach/attach in one microtask is one logical sync", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "once", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const detach = runtime.attach("p1", vi.fn());
    detach();
    const w2 = vi.fn();
    runtime.attach("p1", w2);
    await flush();
    expect(store.snapshot("p1")).toBe("");
    expect(deps.read).toHaveBeenCalledTimes(1);
    emit({ pane: "p1", text: "once", reset: true });
    expect(store.snapshot("p1")).toBe("once");
    expect(w2).toHaveBeenCalledWith({ pane: "p1", text: "once", reset: true });
  });

  test("prune disposes non-live records and retention stays bounded", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async (id) => ({ text: `s-${id}`, source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach(ident("A"), vi.fn());
    runtime.attach(ident("B"), vi.fn());
    await flush();
    emit({ pane: "A", text: "s-A", reset: true });
    emit({ pane: "B", text: "s-B", reset: true });
    expect(store.snapshot(terminalKey(ident("B")))).toBe("s-B");
    runtime.prune([ident("A")]);
    await flush();
    expect(store.snapshot(terminalKey(ident("B")))).toBe("");
    expect(runtime.retention().attached).toEqual([terminalKey(ident("A"))]);
    expect(runtime.retention().retained.length).toBeLessThanOrEqual(4);
    expect(runtime.retention().evicted.length).toBeLessThanOrEqual(4);
  });

  test("store.apply(key, delta) keys the buffer by key, not delta.pane", () => {
    const store = createTerminalStore(4);
    const key = terminalKey(ident());
    store.retain(key);
    store.apply(key, { pane: "p1", text: "hi", reset: true });
    expect(store.snapshot(key)).toBe("hi");
    expect(store.snapshot("p1")).toBe("");
  });

  test("HTTP snapshot alone remains unverified and times out with actionable Retry", async () => {
    vi.useFakeTimers();
    try {
      const store = createTerminalStore(4);
      let resolveFirst!: (v: TerminalRead) => void;
      const { deps } = makeDeps(() => new Promise<TerminalRead>((r) => { resolveFirst = r; }));
      const runtime = createTerminalRuntime(store, deps);
      const writer = vi.fn();
      const onError = vi.fn();
      runtime.attach("p1", writer, onError);
      vi.advanceTimersByTime(40000);
      await flush();
      expect(onError).toHaveBeenCalled();
      expect(onError.mock.calls[0]?.[0].message).toContain("Retry terminal read");
      expect(store.snapshot("p1")).toBe("");
      expect(writer).not.toHaveBeenCalled();
      resolveFirst({ text: "late", source: "recent_unwrapped", truncated: false });
      await flush();
      expect(store.snapshot("p1")).toBe("");
      expect(writer).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  test("HTTP snapshot alone without a reset stays unverified and writes nothing", async () => {
    const store = createTerminalStore(4);
    const { deps } = makeDeps(async () => ({ text: "http-only", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    runtime.attach("p1", writer);
    await flush();
    expect(store.snapshot("p1")).toBe("");
    expect(writer).not.toHaveBeenCalled();
    expect(deps.read).toHaveBeenCalledTimes(1);
    runtime.dispose("p1");
  });

  test("empty ordered reset clears buffer and pending", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "ignored", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    runtime.attach("p1", writer);
    emit({ pane: "p1", text: "base", reset: true });
    emit({ pane: "p1", text: "more", reset: false });
    expect(store.snapshot("p1")).toBe("basemore");
    emit({ pane: "p1", text: "", reset: true });
    expect(store.snapshot("p1")).toBe("");
    expect(writer).toHaveBeenCalledWith({ pane: "p1", text: "", reset: true });
    runtime.dispose("p1");
    runtime.attach("p1", writer);
    emit({ pane: "p1", text: "pending", reset: false });
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "", reset: true });
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "n", reset: false });
    expect(store.snapshot("p1")).toBe("n");
  });

  test("identity overlap quarantines raw-pane events until retry plus ordered reset", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit, emitHandler } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const old = ident("p1", "w5", "w5:t1", "C:\\old");
    const nw = ident("p1", "w5", "w5:t1", "C:\\new");
    const oldWriter = vi.fn();
    runtime.attach(old, oldWriter);
    resolvers[0]?.({ text: "old", source: "recent_unwrapped", truncated: false });
    await flush();
    emit({ pane: "p1", text: "old", reset: true });
    expect(store.snapshot(terminalKey(old))).toBe("old");
    const newWriter = vi.fn();
    const newErr = vi.fn();
    runtime.attach(nw, newWriter, newErr);
    expect(store.snapshot(terminalKey(old))).toBe("");
    expect(newErr).toHaveBeenCalled();
    expect(newErr.mock.calls[0]?.[0].message).toContain("Retry terminal read");
    emit({ pane: "p1", text: "quarantined", reset: true });
    expect(store.snapshot(terminalKey(nw))).toBe("");
    expect(newWriter).not.toHaveBeenCalledWith({ pane: "p1", text: "quarantined", reset: true });
    runtime.dispose(old);
    const readsBefore = (deps.read as any).mock.calls.length;
    runtime.retry(nw);
    expect(deps.subscribe).toHaveBeenCalledTimes(2);
    expect(deps.read).toHaveBeenCalledTimes(readsBefore + 1);
    emitHandler(0, { pane: "p1", text: "stale-gen", reset: true });
    expect(store.snapshot(terminalKey(nw))).toBe("");
    resolvers[resolvers.length - 1]?.({ text: "new-http", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(store.snapshot(terminalKey(nw))).toBe("");
    emit({ pane: "p1", text: "new-baseline", reset: true });
    expect(store.snapshot(terminalKey(nw))).toBe("new-baseline");
    expect(newWriter).toHaveBeenCalledWith({ pane: "p1", text: "new-baseline", reset: true });
  });

  test("activate/reattach/retry subscribe before read and repeated activation coalesces", async () => {
    const store = createTerminalStore(4);
    const { deps, emit, order } = makeDeps(async () => ({ text: "http", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    await flush();
    emit({ pane: "p1", text: "ready", reset: true });
    runtime.activate("p1");
    runtime.activate("p1");
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(2);
    runtime.reattach("p1");
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(3);
    expect(store.snapshot("p1")).toBe("ready");
    runtime.retry("p1");
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(4);
    expect(order[0]).toBe("subscribe");
    for (const [i, entry] of order.entries()) if (entry === "read") expect(order.slice(0, i)).toContain("subscribe");
  });

  test("replayed reset cannot establish readiness or reset the bounded resync budget", async () => {
    vi.useFakeTimers();
    try {
      expect(TERMINAL_SYNC_RESYNC_DELAY_MS).toBe(1000);
      expect(TERMINAL_SYNC_RESYNC_MAX_ATTEMPTS).toBe(2);
      const store = createTerminalStore(4);
      const { deps, emit } = makeDeps(async () => ({ text: "http", source: "recent_unwrapped", truncated: false }));
      const runtime = createTerminalRuntime(store, deps);
      const writer = vi.fn();
      runtime.attach("p1", writer);
      await flush();
      expect(deps.read).toHaveBeenCalledTimes(1);
      expect(store.snapshot("p1")).toBe("");
      emit({ pane: "p1", text: "replay", reset: true }, { replay: true });
      expect(store.snapshot("p1")).toBe("");
      expect(writer).not.toHaveBeenCalled();
      emit({ pane: "p1", text: "replay-again", reset: true }, { replay: true });
      emit({ pane: "p1", text: "replay-append", reset: false }, { replay: true });
      expect(deps.read).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      await flush();
      expect(deps.read).toHaveBeenCalledTimes(2);
      emit({ pane: "p1", text: "replay-burst", reset: true }, { replay: true });
      expect(deps.read).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1000);
      await flush();
      expect(deps.read).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(1000);
      await flush();
      expect(deps.read).toHaveBeenCalledTimes(3);
      emit({ pane: "p1", text: "live", reset: true });
      expect(store.snapshot("p1")).toBe("live");
      expect(writer).toHaveBeenCalledWith({ pane: "p1", text: "live", reset: true });
      vi.advanceTimersByTime(1000);
      await flush();
      expect(deps.read).toHaveBeenCalledTimes(3);
      runtime.dispose("p1");
    } finally { vi.useRealTimers(); }
  });

  test("replay invalidates an established baseline without applying stale data", async () => {
    vi.useFakeTimers();
    try {
      const store = createTerminalStore(4);
      const { deps, emit } = makeDeps(async () => ({ text: "http", source: "recent_unwrapped", truncated: false }));
      const runtime = createTerminalRuntime(store, deps);
      const writer = vi.fn();
      runtime.attach("p1", writer);
      await flush();
      emit({ pane: "p1", text: "base", reset: true });
      expect(store.snapshot("p1")).toBe("base");
      emit({ pane: "p1", text: "stale", reset: false }, { replay: true });
      expect(store.snapshot("p1")).toBe("base");
      expect(writer).not.toHaveBeenCalledWith({ pane: "p1", text: "stale", reset: false });
      emit({ pane: "p1", text: "stale-reset", reset: true }, { replay: true });
      expect(store.snapshot("p1")).toBe("base");
      expect(deps.read).toHaveBeenCalledTimes(1);
      emit({ pane: "p1", text: "more", reset: false });
      expect(store.snapshot("p1")).toBe("base");
      expect(writer).not.toHaveBeenCalledWith({ pane: "p1", text: "more", reset: false });
      vi.advanceTimersByTime(1000);
      await flush();
      expect(deps.read).toHaveBeenCalledTimes(2);
      expect(store.snapshot("p1")).toBe("base");
      emit({ pane: "p1", text: "fresh", reset: true });
      expect(store.snapshot("p1")).toBe("fresh");
      expect(writer).toHaveBeenCalledWith({ pane: "p1", text: "fresh", reset: true });
      vi.advanceTimersByTime(1000);
      await flush();
      expect(deps.read).toHaveBeenCalledTimes(2);
      runtime.dispose("p1");
    } finally { vi.useRealTimers(); }
  });

  test("replayed old reset cannot initialize a remapped identity", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "http", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const old = ident("p1", "w5", "w5:t1", "C:\\old");
    const nw = ident("p1", "w5", "w5:t1", "C:\\new");
    runtime.attach(old, vi.fn());
    await flush();
    emit({ pane: "p1", text: "old", reset: true });
    expect(store.snapshot(terminalKey(old))).toBe("old");
    const newWriter = vi.fn();
    runtime.attach(nw, newWriter, vi.fn());
    expect(store.snapshot(terminalKey(nw))).toBe("");
    emit({ pane: "p1", text: "old", reset: true }, { replay: true });
    expect(store.snapshot(terminalKey(nw))).toBe("");
    expect(newWriter).not.toHaveBeenCalledWith({ pane: "p1", text: "old", reset: true });
    runtime.retry(nw);
    await flush();
    emit({ pane: "p1", text: "new-baseline", reset: true });
    expect(store.snapshot(terminalKey(nw))).toBe("new-baseline");
    expect(newWriter).toHaveBeenCalledWith({ pane: "p1", text: "new-baseline", reset: true });
    runtime.dispose(nw);
  });
});
