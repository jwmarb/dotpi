import { StrictMode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspacePane } from "../types";
import { createTerminalRuntime, createTerminalStore, terminalIdentityFromPane, terminalKey } from "../terminal-store";
import { TerminalPane } from "./TerminalPane";

const xtermMocks = vi.hoisted(() => {
  const instances: any[] = [];
  class MockTerminal {
    writes: string[] = [];
    resets = 0;
    disposed = false;
    dataHandler: ((data: string) => void) | null = null;
    keyHandler: ((event: any) => boolean) | null = null;
    constructor(public opts: any) { instances.push(this); }
    open(el: HTMLElement) { el.setAttribute("data-xterm-open", "1"); }
    write(text: string) { this.writes.push(text); }
    reset() { this.resets++; }
    dispose() { this.disposed = true; }
    onData(cb: (data: string) => void) { this.dataHandler = cb; }
    attachCustomKeyEventHandler(cb: any) { this.keyHandler = cb; }
    focus() {}
  }
  const fitInstances: any[] = [];
  class MockFitAddon {
    constructor() { fitInstances.push(this); }
    disposed = false;
    fitCalls = 0;
    fit() { this.fitCalls++; }
    dispose() { this.disposed = true; }
  }
  return { instances, fitInstances, MockTerminal, MockFitAddon };
});

vi.mock("@xterm/xterm", () => ({ Terminal: xtermMocks.MockTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: xtermMocks.MockFitAddon }));

const controls = {
  prompt: { allowed: true, reason: "" }, steer: { allowed: false, reason: "" }, answer: { allowed: false, reason: "" },
  cancel: { allowed: false, reason: "" }, abort: { allowed: false, reason: "" }, model: { allowed: true, reason: "" },
  thinking: { allowed: true, reason: "" }, start: { allowed: true, reason: "" }, stop: { allowed: true, reason: "" },
  forceClose: { allowed: true, reason: "" },
};

function pane(overrides: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    pane: "w5:p61", status: "idle", role: "none", label: "Kanban", name: "", cwd: "C:\\Users\\diept\\.pi",
    sessionPath: "", pending: false, modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 }, controls, workspaceId: "w5", tabId: "w5:t1",
    kind: "terminal", ...overrides,
  };
}

function makeRuntime() {
  const writers = new Map<string, ((d: any) => void)[]>();
  let detachCalls = 0;
  const attach = vi.fn((identity: any, writer: (d: any) => void, _onError?: any) => {
    const paneId = typeof identity === "string" ? identity : identity.paneId;
    const list = writers.get(paneId) ?? [];
    list.push(writer); writers.set(paneId, list);
    return () => {
      detachCalls++;
      const l = writers.get(paneId) ?? [];
      writers.set(paneId, l.filter((w) => w !== writer));
    };
  });
  return {
    attach,
    retain: vi.fn(),
    activate: vi.fn(),
    reattach: vi.fn(),
    retry: vi.fn(),
    dispose: vi.fn(),
    retention: vi.fn(() => ({ retained: [], attached: [], evicted: [] })),
    activeWriterCount: () => [...writers.values()].reduce((n, list) => n + list.length, 0),
    detachCalls: () => detachCalls,
    emit: (delta: any) => { for (const w of writers.get(delta.pane) ?? []) w(delta); },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  xtermMocks.instances.length = 0;
  xtermMocks.fitInstances.length = 0;
});

describe("TerminalPane", () => {
  test("printable input posts exactly {pane,text} and Enter posts exactly {pane,keys:[enter]}", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    store.apply(terminalKey(terminalIdentityFromPane(pane())), { pane: "w5:p61", text: "seed", reset: true });
    const runtime = makeRuntime();
    const fetchMock = vi.fn(async (_url: string, _init?: any) => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    expect(term.writes).toContain("seed");
    term.dataHandler!("hello");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/terminal/input");
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({ pane: "w5:p61", text: "hello" });
    term.dataHandler!("\r");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string)).toEqual({ pane: "w5:p61", keys: ["enter"] });
  });

  test("touch Enter sends enter keys and Leave terminal calls onEscape", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    const fetchMock = vi.fn(async (_url: string, _init?: any) => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const onEscape = vi.fn();
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={onEscape} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: /^enter$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({ pane: "w5:p61", keys: ["enter"] });
    await userEvent.click(screen.getByRole("button", { name: /leave terminal/i }));
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("Ctrl+Shift+Esc calls onEscape without any terminal-input request", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    const fetchMock = vi.fn(async (_url: string, _init?: any) => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const onEscape = vi.fn();
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={onEscape} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    const event: any = { ctrlKey: true, shiftKey: true, key: "Escape", preventDefault: vi.fn() };
    expect(term.keyHandler!(event)).toBe(false);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("hiding via active change does not dispose; unmount disposes", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { rerender, unmount } = render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} active onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    rerender(<TerminalPane pane={pane()} store={store} runtime={runtime as any} active={false} onEscape={vi.fn()} />);
    expect(term.disposed).toBe(false);
    expect(runtime.retain).toHaveBeenCalledWith(expect.objectContaining({ paneId: "w5:p61" }));
    expect(runtime.activate).toHaveBeenCalledTimes(1);
    unmount();
    expect(term.disposed).toBe(true);
  });

  test("evicted prop disposes xterm", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { rerender } = render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    rerender(<TerminalPane pane={pane()} store={store} runtime={runtime as any} evicted onEscape={vi.fn()} />);
    await waitFor(() => expect(term.disposed).toBe(true));
  });

  test("runtime deltas write/reset and never enter an aria-live region", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    runtime.emit({ pane: "w5:p61", text: "streamed", reset: false });
    expect(term.writes).toContain("streamed");
    runtime.emit({ pane: "w5:p61", text: "fresh", reset: true });
    expect(term.resets).toBeGreaterThanOrEqual(1);
    expect(term.writes).toContain("fresh");
    expect(document.querySelector('[aria-live]')).toBeNull();
  });

  test("non-2xx input refusal reason is parsed locally and toasted", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 422, json: async () => ({ error: "lease-held", reason: "pane w5:p61 is leased" }) })));
    const onToast = vi.fn();
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} onToast={onToast} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    xtermMocks.instances[0]!.dataHandler!("x");
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("pane w5:p61 is leased"));
  });

  test("remap by workspace/tab/cwd disposes old generation and attaches new identity", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { rerender } = render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const first = xtermMocks.instances[0]!;
    rerender(<TerminalPane pane={pane({ cwd: "C:\\Users\\diept\\other" })} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(first.disposed).toBe(true));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(2));
    expect(runtime.attach).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: "C:\\Users\\diept\\other" }), expect.any(Function), expect.any(Function));
  });

  test("active false->true calls activate once; active-only change does not tear down", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { rerender } = render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} active={false} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    expect(runtime.activate).not.toHaveBeenCalled();
    rerender(<TerminalPane pane={pane()} store={store} runtime={runtime as any} active onEscape={vi.fn()} />);
    expect(runtime.activate).toHaveBeenCalledTimes(1);
    expect(term.disposed).toBe(false);
    expect(xtermMocks.instances).toHaveLength(1);
  });

  test("read refusal shows inline alert and Retry starts exactly one new read", async () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    // Simulate runtime delivering a parsed read error via onError.
    const origAttach = runtime.attach;
    runtime.attach = vi.fn((identity: any, writer: any, onError: any) => {
      onError?.({ message: "unsupported_host: host eagle.lan is not supported", code: "unsupported_host", status: 422 });
      return origAttach(identity, writer, onError);
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/host eagle\.lan is not supported/));
    await userEvent.click(screen.getByRole("button", { name: /retry terminal read/i }));
    expect(runtime.retry).toHaveBeenCalledTimes(1);
    expect(runtime.retry).toHaveBeenCalledWith(expect.objectContaining({ paneId: "w5:p61" }));
  });

  test("remap while xterm imports are pending detaches old generation immediately; late old import cannot attach or write", async () => {
    const store = createTerminalStore(4);
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { rerender } = render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    // Synchronous remap: imports have not yet resolved in microtasks.
    rerender(<TerminalPane pane={pane({ cwd: "C:\\Users\\diept\\other", tabId: "w5:t2", workspaceId: "w6" })} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    expect(runtime.detachCalls()).toBe(1);
    expect(runtime.activeWriterCount()).toBe(1);
    expect(xtermMocks.instances).toHaveLength(0);
    // Allow both pending imports to settle; the cancelled old import must
    // not attach again (concurrent dynamic imports may resolve to the real
    // xterm in jsdom, so assert the generation contract via attach/detach).
    await new Promise((r) => setTimeout(r, 30));
    expect(runtime.attach).toHaveBeenCalledTimes(2);
    expect(runtime.detachCalls()).toBe(1);
    expect(runtime.activeWriterCount()).toBe(1);
    expect(runtime.attach).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: "C:\\Users\\diept\\other", tabId: "w5:t2", workspaceId: "w6" }), expect.any(Function), expect.any(Function));
  });

  test("StrictMode mounts one logical writer and unmount cleans up", async () => {
    const store = createTerminalStore(4);
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { unmount } = render(<StrictMode><TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} /></StrictMode>);
    await waitFor(() => expect(runtime.activeWriterCount()).toBe(1));
    expect(runtime.detachCalls()).toBeGreaterThanOrEqual(1);
    unmount();
    expect(runtime.activeWriterCount()).toBe(0);
  });

  test("real runtime: HTTP read text alone does not populate xterm; ordered reset does", async () => {
    const store = createTerminalStore(4);
    let handler: ((d: any) => void) | null = null;
    const runtime = createTerminalRuntime(store, {
      read: async () => ({ text: "http-only", source: "recent_unwrapped", truncated: false }),
      subscribe: (h) => { handler = h; return () => { handler = null; }; },
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    render(<TerminalPane pane={pane()} store={store} runtime={runtime} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(xtermMocks.instances[0]!.writes).not.toContain("http-only");
    handler!({ pane: "w5:p61", text: "ordered", reset: true });
    expect(xtermMocks.instances[0]!.writes).toContain("ordered");
  });

  test("old identity callbacks cannot update the new generation after remap", async () => {
    const store = createTerminalStore(4);
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { rerender } = render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const first = xtermMocks.instances[0]!;
    rerender(<TerminalPane pane={pane({ cwd: "C:\\Users\\diept\\other" })} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(first.disposed).toBe(true));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(2));
    const second = xtermMocks.instances[1]!;
    runtime.emit({ pane: "w5:p61", text: "for-new", reset: false });
    expect(second.writes).toContain("for-new");
    expect(first.writes).not.toContain("for-new");
  });

  test("header renders the Bash/PowerShell label and enlarge toggle", () => {
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} onToggleEnlarge={vi.fn()} />);
    expect(screen.getByText("Bash / PowerShell")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^enlarge terminal$/i })).toBeInTheDocument();
  });

  test("ResizeObserver callback re-fits xterm", async () => {
    let roCallback: ((entries: unknown[]) => void) | null = null;
    vi.stubGlobal("ResizeObserver", class { constructor(cb: (entries: unknown[]) => void) { roCallback = cb; } observe() {} disconnect() {} });
    const store = createTerminalStore(4);
    store.retain(terminalKey(terminalIdentityFromPane(pane())));
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.fitInstances).toHaveLength(1));
    const fit = xtermMocks.fitInstances[0]!;
    const before = fit.fitCalls;
    expect(roCallback).not.toBeNull();
    roCallback!([{ target: document.querySelector(".terminal-canvas") }]);
    expect(fit.fitCalls).toBeGreaterThan(before);
  });

});
