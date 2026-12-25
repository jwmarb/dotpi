import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspacePane, WorkspacePayload } from "../types";
import { createTerminalStore } from "../terminal-store";
import { UtilitySidebar } from "./UtilitySidebar";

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
    pane: "w5:p1", status: "idle", role: "parent", label: "parent", name: "", cwd: "C:\\Users\\diept\\.pi",
    sessionPath: "C:\\x\\s.jsonl", pending: false, modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 }, controls, workspaceId: "w5", tabId: "w5:t1",
    kind: "pi", ...overrides,
  };
}
const payload: WorkspacePayload = {
  panes: [pane(), pane({ pane: "w5:p61", tabId: "w5:t1", role: "none", kind: "terminal", label: "Kanban", sessionPath: "" })],
  workspaces: [{ workspaceId: "w5", label: ".pi", focused: true }],
  tabs: [{ tabId: "w5:t1", workspaceId: "w5", focused: true }],
};
function makeRuntime() {
  return { attach: vi.fn(() => () => {}), retain: vi.fn(), dispose: vi.fn() };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); xtermMocks.instances.length = 0; });

describe("UtilitySidebar", () => {
  test("collapsed by default causes no file/terminal request", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Utility sidebar")).toBeInTheDocument();
  });

  test("explicit Terminal selection creates with workspace/cwd/label and host, then refreshes and renders returned pane", async () => {
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      if (url === "/api/terminal/create") {
        return { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn(async () => payload);
    render(<UtilitySidebar pane={pane({ remote: { kind: "remote", host: "eagle.lan", state: "up", liveSessions: 1, here: false } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={onRefresh} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /^terminal$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/terminal/create", expect.objectContaining({ method: "POST" })));
    const call = fetchMock.mock.calls.find((c: any) => c[0] === "/api/terminal/create")!;
    expect(JSON.parse(call[1].body)).toEqual({ workspaceId: "w5", cwd: "C:\\Users\\diept\\.pi", label: "Terminal", host: "eagle.lan" });
    expect(onRefresh).toHaveBeenCalled();
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
  });

  test("local host is explicit when remote kind is local", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: any) => url === "/api/terminal/create"
      ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) }
      : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane({ remote: { kind: "local" } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /^terminal$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/terminal/create", expect.anything()));
    const call = fetchMock.mock.calls.find((c: any) => c[0] === "/api/terminal/create")!;
    expect(JSON.parse(call[1].body)).toEqual({ workspaceId: "w5", cwd: "C:\\Users\\diept\\.pi", label: "Terminal", host: "local" });
  });

  test("unknown remote status fails without creating a local shell", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane({ remote: { kind: "unknown", reason: "host-not-live" } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /^terminal$/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/unknown/i));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("create refusal reason survives locally", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 422, json: async () => ({ error: "unsupported_host", reason: "host eagle.lan is not supported" }) })));
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /^terminal$/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/host eagle\.lan is not supported/));
  });

  test("Files and Terminal remain mounted when switching tabs and collapsing/resizing does not unmount them", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: any) => {
      if (url.startsWith("/api/files/list")) return { ok: true, status: 200, json: async () => ({ root: "x", entries: [{ name: "file.txt", path: "file.txt", isDirectory: false }] }) };
      if (url === "/api/terminal/create") return { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /^files$/i }));
    await waitFor(() => expect(screen.getByText("file.txt")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const termCount = xtermMocks.instances.length;
    // Back to Files: terminal panel remains mounted (xterm not disposed, still 1 instance)
    await userEvent.click(screen.getByRole("button", { name: /^files$/i }));
    expect(xtermMocks.instances).toHaveLength(termCount);
    expect(xtermMocks.instances[0]!.disposed).toBe(false);
    expect(screen.getByText("file.txt")).toBeInTheDocument();
    // Collapse and resize do not unmount
    await userEvent.click(screen.getByRole("button", { name: /collapse utilities/i }));
    expect(xtermMocks.instances[0]!.disposed).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: /expand utilities/i }));
    await userEvent.click(screen.getByRole("button", { name: /resize utilities/i }));
    expect(xtermMocks.instances[0]!.disposed).toBe(false);
  });

  test("evicted terminal can be explicitly re-retained", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: any) => url === "/api/terminal/create"
      ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) }
      : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    const onRetain = vi.fn();
    const { rerender } = render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} onRetain={onRetain} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    rerender(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} onRetain={onRetain} evictedIds={["w5:p61"]} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /re-retain terminal/i })).toBeInTheDocument());
    expect(screen.getByText(/evicted/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /re-retain terminal/i }));
    expect(onRetain).toHaveBeenCalledWith("w5:p61");
  });
});
