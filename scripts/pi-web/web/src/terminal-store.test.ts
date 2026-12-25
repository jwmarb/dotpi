import { describe, expect, test, vi } from "vitest";
import {
  createTerminalRuntime,
  createTerminalStore,
  terminalIdentityFromPane,
  terminalKey,
  TERMINAL_KEEP_ALIVE_CAPACITY,
  TERMINAL_READ_TIMEOUT_MS,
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
  let handler: ((delta: any) => void) | null = null;
  const deps: TerminalRuntimeDeps = {
    read: vi.fn((identity: TerminalIdentity) => readImpl(identity.paneId)),
    subscribe: vi.fn((h) => {
      handler = h;
      return () => { handler = null; };
    }),
    onEvict: vi.fn(),
  };
  return {
    deps,
    emit: (delta: any) => { if (handler) handler(delta); },
    hasHandler: () => handler !== null,
  };
}

const ident = (paneId = "p1", workspaceId = "w5", tabId = "w5:t1", cwd = "C:\\x"): TerminalIdentity => ({ paneId, workspaceId, tabId, cwd });
async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

describe("createTerminalRuntime", () => {
  test("two writers share one read and one listener; append delivered once each, reset replaces", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "initial", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const w1 = vi.fn();
    const w2 = vi.fn();
    const detach1 = runtime.attach("p1", w1);
    const detach2 = runtime.attach("p1", w2);
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("initial"));
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(deps.subscribe).toHaveBeenCalledTimes(1);
    // initial reset delivered to both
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

  test("early deltas trigger one resync and the resync snapshot is duplicate-free", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    runtime.attach("p1", writer);
    emit({ pane: "p1", text: "early", reset: false });
    emit({ pane: "p1", text: "+2", reset: false });
    expect(store.snapshot("p1")).toBe("");
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ text: "baseearly+2", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("baseearly+2"));
    expect(writer.mock.calls.map((c: any) => c[0])).toEqual([
      { pane: "p1", text: "baseearly+2", reset: true },
    ]);
  });

  test("stale read generation cannot overwrite newer reset after dispose/reattach", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    const detach = runtime.attach("p1", writer);
    detach();
    runtime.dispose("p1");
    runtime.attach("p1", writer);
    // first (stale) read resolves, second resolves
    resolvers[0]?.({ text: "stale", source: "recent_unwrapped", truncated: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.snapshot("p1")).not.toBe("stale");
    resolvers[1]?.({ text: "fresh", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("fresh"));
  });

  test("last writer detach disposes; late delta cannot resurrect until retain/attach", async () => {
    const store = createTerminalStore(4);
    const { deps, emit } = makeDeps(async () => ({ text: "x", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    const detach = runtime.attach("p1", writer);
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("x"));
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("x"));
    detach();
    await flush();
    expect(store.snapshot("p1")).toBe("");
    emit({ pane: "p1", text: "late", reset: false });
    expect(store.snapshot("p1")).toBe("");
  });

  test("eviction disposes evicted pane and notifies registry, preserving others", async () => {
    const store = createTerminalStore(2);
    const { deps } = makeDeps(async (id) => ({ text: `snap-${id}`, source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const w = vi.fn();
    runtime.attach("A", w);
    runtime.attach("B", w);
    await vi.waitFor(() => expect(store.snapshot("A")).toBe("snap-A"));
    await vi.waitFor(() => expect(store.snapshot("B")).toBe("snap-B"));
    runtime.attach("C", w);
    await vi.waitFor(() => expect(store.snapshot("C")).toBe("snap-C"));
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
    await vi.waitFor(() => expect(store.snapshot("B")).toBe("s-B"));
    runtime.retain("A");
    runtime.attach("C", vi.fn());
    expect(deps.onEvict).toHaveBeenCalledWith(["B"]);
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

  test("sequential writer after completed read gets cached snapshot with no new read", async () => {
    const store = createTerminalStore(4);
    const { deps } = makeDeps(async () => ({ text: "initial", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach(ident(), vi.fn());
    await vi.waitFor(() => expect(store.snapshot(terminalKey(ident()))).toBe("initial"));
    const w2 = vi.fn();
    runtime.attach(ident(), w2);
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(w2).toHaveBeenCalledWith({ pane: "p1", text: "initial", reset: true });
  });

  test("cached refusal is shared without a new read; only retry starts one", async () => {
    const store = createTerminalStore(4);
    let calls = 0;
    const { deps } = makeDeps(async () => {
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
    await vi.waitFor(() => expect(store.snapshot(terminalKey(ident()))).toBe("ok"));
    expect(deps.read).toHaveBeenCalledTimes(2);
  });

  test("post-barrier append not in resync snapshot replays once; reset wins", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    runtime.attach("p1", writer);
    emit({ pane: "p1", text: "early", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    emit({ pane: "p1", text: "post", reset: false });
    resolvers[1]?.({ text: "baseearly", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("baseearlypost"));
    expect(deps.read).toHaveBeenCalledTimes(2);
  });

  test("post-barrier reset replaces resync snapshot", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    emit({ pane: "p1", text: "early", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    emit({ pane: "p1", text: "fresh", reset: true });
    resolvers[1]?.({ text: "baseearly", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("fresh"));
  });

  test("ambiguous suffix replay is refused, not guessed", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const onError = vi.fn();
    runtime.attach("p1", vi.fn(), onError);
    emit({ pane: "p1", text: "x", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    emit({ pane: "p1", text: "a", reset: false });
    resolvers[1]?.({ text: "aa", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(store.snapshot("p1")).toBe("aa");
    expect(deps.read).toHaveBeenCalledTimes(2);
  });

  test("activate does an intentional read and coalesces repeated activation", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    resolvers[0]?.({ text: "initial", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("initial"));
    runtime.activate("p1");
    runtime.activate("p1");
    expect(deps.read).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ text: "activated", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("activated"));
  });

  test("reattach reads without changing browser retention order", async () => {
    const store = createTerminalStore(4);
    const { deps } = makeDeps(async (id) => ({ text: `s-${id}`, source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach(ident("A"), vi.fn());
    runtime.attach(ident("B"), vi.fn());
    await vi.waitFor(() => expect(store.snapshot(terminalKey(ident("B")))).toBe("s-B"));
    const before = runtime.retention().retained;
    runtime.reattach(ident("A"));
    await flush();
    expect(runtime.retention().retained).toEqual(before);
    expect(deps.read).toHaveBeenCalledTimes(3);
  });

  test("40,000 ms timeout reports, ignores late data, and retry works", async () => {
    vi.useFakeTimers();
    try {
      const store = createTerminalStore(4);
      let resolveFirst!: (v: TerminalRead) => void;
      let calls = 0;
      const { deps } = makeDeps(() => {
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
      resolveFirst({ text: "late", source: "recent_unwrapped", truncated: false });
      await flush();
      expect(store.snapshot("p1")).toBe("");
      runtime.retry("p1");
      await flush();
      expect(store.snapshot("p1")).toBe("after-retry");
    } finally { vi.useRealTimers(); }
  });

  test("more than 200 buffered deltas triggers exactly one resync", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    for (let i = 0; i < 201; i++) emit({ pane: "p1", text: "x", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ text: "resync", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("resync"));
    expect(deps.read).toHaveBeenCalledTimes(2);
  });

  test("786,336 byte buffered bound triggers exactly one resync", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach("p1", vi.fn());
    emit({ pane: "p1", text: "x".repeat(786337), reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    expect(deps.read).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ text: "resync", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("resync"));
  });

  test("overflow during resync errors without a third read", async () => {
    const store = createTerminalStore(4);
    const resolvers: Array<(v: TerminalRead) => void> = [];
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolvers.push(r); }));
    const runtime = createTerminalRuntime(store, deps);
    const onError = vi.fn();
    runtime.attach("p1", vi.fn(), onError);
    emit({ pane: "p1", text: "early", reset: false });
    resolvers[0]?.({ text: "base", source: "recent_unwrapped", truncated: false });
    await flush();
    for (let i = 0; i < 201; i++) emit({ pane: "p1", text: "x", reset: false });
    resolvers[1]?.({ text: "resync", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(deps.read).toHaveBeenCalledTimes(2);
  });

  test("attach/detach/attach in one microtask is one logical sync", async () => {
    const store = createTerminalStore(4);
    const { deps } = makeDeps(async () => ({ text: "once", source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    const detach = runtime.attach("p1", vi.fn());
    detach();
    const w2 = vi.fn();
    runtime.attach("p1", w2);
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("once"));
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(w2).toHaveBeenCalledWith({ pane: "p1", text: "once", reset: true });
  });

  test("prune disposes non-live records and retention stays bounded", async () => {
    const store = createTerminalStore(4);
    const { deps } = makeDeps(async (id) => ({ text: `s-${id}`, source: "recent_unwrapped", truncated: false }));
    const runtime = createTerminalRuntime(store, deps);
    runtime.attach(ident("A"), vi.fn());
    runtime.attach(ident("B"), vi.fn());
    await vi.waitFor(() => expect(store.snapshot(terminalKey(ident("B")))).toBe("s-B"));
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
});
