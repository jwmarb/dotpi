import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspacePane } from "../types";
import { createTerminalStore } from "../terminal-store";
import { PaneStage } from "./PaneStage";

const xtermMocks = vi.hoisted(() => {
  const instances: any[] = [];
  class MockTerminal {
    writes: string[] = []; disposed = false;
    constructor(public opts: any) { instances.push(this); }
    open(el: HTMLElement) {}
    write(t: string) { this.writes.push(t); }
    reset() {}
    dispose() { this.disposed = true; }
    onData() {}
    attachCustomKeyEventHandler() {}
  }
  class MockFitAddon { fit() {} dispose() {} }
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
    pane: "w5:p61", status: "idle", role: "none", label: "Kanban", name: "", cwd: "C:\\x",
    sessionPath: "", pending: false, modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 }, controls, workspaceId: "w5", tabId: "w5:t1",
    kind: "terminal", ...overrides,
  };
}
function piPane(): WorkspacePane {
  return pane({ pane: "w5:p1", kind: "pi", role: "parent", label: "parent", sessionPath: "C:\\x\\s.jsonl" });
}

class FakeEventSource {
  static CLOSED = 2;
  readyState = 1;
  listeners = new Map<string, ((e: { data: string }) => void)[]>();
  static instances: FakeEventSource[] = [];
  constructor(public url: string, public opts: any) { FakeEventSource.instances.push(this); }
  addEventListener(name: string, fn: any) { const l = this.listeners.get(name) ?? []; l.push(fn); this.listeners.set(name, l); }
  close() { this.readyState = FakeEventSource.CLOSED; }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); xtermMocks.instances.length = 0; FakeEventSource.instances = []; });

describe("PaneStage terminal purity", () => {
  test("with real terminal configuration renders only header/canvas/touch accessory", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    const store = createTerminalStore(4);
    store.retain("w5:p61");
    const runtime = { attach: vi.fn(() => () => {}), retain: vi.fn(), dispose: vi.fn() };
    render(<PaneStage pane={pane()} terminal={{ store, runtime: runtime as any, onEscape: vi.fn() }} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    expect(screen.getByLabelText("Terminal pane")).toBeInTheDocument();
    expect(screen.getByLabelText("Terminal canvas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /leave terminal/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^enter$/i })).toBeInTheDocument();
    expect(screen.queryByLabelText("Chat pane")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^model$/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Thinking level")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Composer")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Prompt")).not.toBeInTheDocument();
  });

  test("without terminal configuration retains minimal placeholder", () => {
    render(<PaneStage pane={pane()} />);
    expect(screen.getByLabelText("Terminal canvas")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /leave terminal/i })).not.toBeInTheDocument();
  });

  test("pi pane renders ChatPane plus supplied utility node", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ session: "s", entries: [{ kind: "message", ts: "t", id: "e1", role: "user", text: "hello" }], compaction: -1, pending: false }) })));
    render(<PaneStage pane={piPane()} utility={<aside aria-label="Utility sidebar">utility-marker</aside>} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(screen.getByLabelText("Utility sidebar")).toBeInTheDocument();
  });
});
