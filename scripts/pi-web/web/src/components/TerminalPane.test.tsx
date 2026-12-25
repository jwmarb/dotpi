import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspacePane } from "../types";
import { createTerminalStore } from "../terminal-store";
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
  class MockFitAddon {
    disposed = false;
    fit() {}
    dispose() { this.disposed = true; }
  }
  return { instances, MockTerminal, MockFitAddon };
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
  const attach = vi.fn((paneId: string, writer: (d: any) => void) => {
    const list = writers.get(paneId) ?? [];
    list.push(writer); writers.set(paneId, list);
    return () => {
      const l = writers.get(paneId) ?? [];
      writers.set(paneId, l.filter((w) => w !== writer));
    };
  });
  return {
    attach,
    retain: vi.fn(),
    dispose: vi.fn(),
    emit: (delta: any) => { for (const w of writers.get(delta.pane) ?? []) w(delta); },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  xtermMocks.instances.length = 0;
});

describe("TerminalPane", () => {
  test("printable input posts exactly {pane,text} and Enter posts exactly {pane,keys:[enter]}", async () => {
    const store = createTerminalStore(4);
    store.retain("w5:p61");
    store.apply({ pane: "w5:p61", text: "seed", reset: true });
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
    store.retain("w5:p61");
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
    store.retain("w5:p61");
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
    store.retain("w5:p61");
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const { rerender, unmount } = render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} active onEscape={vi.fn()} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    rerender(<TerminalPane pane={pane()} store={store} runtime={runtime as any} active={false} onEscape={vi.fn()} />);
    expect(term.disposed).toBe(false);
    expect(runtime.retain).toHaveBeenCalledWith("w5:p61");
    unmount();
    expect(term.disposed).toBe(true);
  });

  test("evicted prop disposes xterm", async () => {
    const store = createTerminalStore(4);
    store.retain("w5:p61");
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
    store.retain("w5:p61");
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
    store.retain("w5:p61");
    const runtime = makeRuntime();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 422, json: async () => ({ error: "lease-held", reason: "pane w5:p61 is leased" }) })));
    const onToast = vi.fn();
    render(<TerminalPane pane={pane()} store={store} runtime={runtime as any} onEscape={vi.fn()} onToast={onToast} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    xtermMocks.instances[0]!.dataHandler!("x");
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("pane w5:p61 is leased"));
  });
});
