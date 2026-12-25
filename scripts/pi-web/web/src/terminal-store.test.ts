import { describe, expect, test, vi } from "vitest";
import {
  createTerminalRuntime,
  createTerminalStore,
  TERMINAL_KEEP_ALIVE_CAPACITY,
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
    read: vi.fn(readImpl),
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

  test("output before initial read is buffered and replayed after reset snapshot in order", async () => {
    const store = createTerminalStore(4);
    let resolveRead!: (v: TerminalRead) => void;
    const { deps, emit } = makeDeps(() => new Promise<TerminalRead>((r) => { resolveRead = r; }));
    const runtime = createTerminalRuntime(store, deps);
    const writer = vi.fn();
    runtime.attach("p1", writer);
    emit({ pane: "p1", text: "early", reset: false });
    emit({ pane: "p1", text: "+2", reset: false });
    // Not applied before snapshot
    expect(store.snapshot("p1")).toBe("");
    resolveRead({ text: "base", source: "recent_unwrapped", truncated: false });
    await vi.waitFor(() => expect(store.snapshot("p1")).toBe("baseearly+2"));
    expect(writer.mock.calls.map((c: any) => c[0])).toEqual([
      { pane: "p1", text: "base", reset: true },
      { pane: "p1", text: "early", reset: false },
      { pane: "p1", text: "+2", reset: false },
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
    detach();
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
