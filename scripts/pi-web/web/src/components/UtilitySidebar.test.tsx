import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspacePane, WorkspacePayload } from "../types";
import { createTerminalStore, terminalIdentityFromPane, terminalKey } from "../terminal-store";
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
  return { attach: vi.fn(() => () => {}), retain: vi.fn(), activate: vi.fn(), reattach: vi.fn(), retry: vi.fn(), dispose: vi.fn(), retention: vi.fn(() => ({ retained: [], attached: [], evicted: [] })) };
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

  test("remote owner with no exact host-evidence candidate refuses unsupported_host without a request", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane({ remote: { kind: "remote", host: "eagle.lan", state: "up", liveSessions: 1, here: false } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/unsupported_host/));
    expect(fetchMock.mock.calls.filter((c: any) => c[0] === "/api/terminal/create")).toHaveLength(0);
  });

  test("local host is explicit when remote kind is local", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: any) => url === "/api/terminal/create"
      ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) }
      : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane({ remote: { kind: "local" } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/terminal/create", expect.anything()));
    const call = fetchMock.mock.calls.find((c: any) => c[0] === "/api/terminal/create")!;
    expect(JSON.parse(call[1].body)).toEqual({ workspaceId: "w5", cwd: "C:\\Users\\diept\\.pi", label: "Terminal", host: "local" });
  });

  test("unknown remote status fails without creating a local shell", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane({ remote: { kind: "unknown", reason: "host-not-live" } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/unknown/i));
    expect(fetchMock.mock.calls.filter((c: any) => c[0] === "/api/terminal/create")).toHaveLength(0);
  });

  test("create refusal reason survives locally", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 422, json: async () => ({ error: "unsupported_host", reason: "host eagle.lan is not supported" }) })));
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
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
    await userEvent.click(screen.getByRole("tab", { name: /^files$/i }));
    await waitFor(() => expect(screen.getByText("file.txt")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const termCount = xtermMocks.instances.length;
    // Back to Files: terminal panel remains mounted (xterm not disposed, still 1 instance)
    await userEvent.click(screen.getByRole("tab", { name: /^files$/i }));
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
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const termPane = payload.panes.find((p) => p.pane === "w5:p61")!;
    const key = terminalKey(terminalIdentityFromPane(termPane));
    rerender(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} onRetain={onRetain} retention={{ retained: [], attached: [key], evicted: [key] }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /re-retain terminal/i })).toBeInTheDocument());
    expect(screen.getByText(/evicted/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /re-retain terminal/i }));
    expect(onRetain).toHaveBeenCalledWith(expect.objectContaining({ paneId: "w5:p61" }));
  });
  test("exact pure remote terminal in payload is reused with zero create requests", async () => {
    const remotePayload: WorkspacePayload = {
      panes: [
        pane({ remote: { kind: "remote", host: "eagle.lan", state: "up", liveSessions: 1, here: false } }),
        pane({ pane: "w5:p61", tabId: "w5:t1", role: "none", kind: "terminal", label: "Kanban", sessionPath: "", remote: { kind: "remote", host: "eagle.lan", state: "up", liveSessions: 1, here: false } }),
      ],
      workspaces: [{ workspaceId: "w5", label: ".pi", focused: true }],
      tabs: [{ tabId: "w5:t1", workspaceId: "w5", focused: true }],
    };
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={remotePayload.panes[0]!} payload={remotePayload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => remotePayload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    expect(fetchMock.mock.calls.filter((c: any) => c[0] === "/api/terminal/create")).toHaveLength(0);
  });

  test("payload update with same terminal identity updates without disposal; removal disposes and clears", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: any) => url === "/api/terminal/create"
      ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) }
      : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    const runtime = makeRuntime();
    const { rerender } = render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={runtime as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const term = xtermMocks.instances[0]!;
    const updated: WorkspacePayload = { ...payload, panes: payload.panes.map((p) => p.pane === "w5:p61" ? { ...p, label: "Kanban renamed" } : p) };
    rerender(<UtilitySidebar pane={pane()} payload={updated} store={createTerminalStore(4)} runtime={runtime as any} onRefresh={async () => updated} />);
    expect(term.disposed).toBe(false);
    expect(xtermMocks.instances).toHaveLength(1);
    rerender(<UtilitySidebar pane={pane()} payload={{ ...payload, panes: payload.panes.filter((p) => p.pane !== "w5:p61") }} store={createTerminalStore(4)} runtime={runtime as any} onRefresh={async () => payload} />);
    await waitFor(() => expect(runtime.dispose).toHaveBeenCalledWith(expect.objectContaining({ paneId: "w5:p61" })));
  });

  test("mobile Term entering expands; Collapse collapses and notifies parent", async () => {
    const onLeave = vi.fn();
    const { rerender } = render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} mobileView="term" onLeave={onLeave} />);
    await waitFor(() => expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/expanded/));
    await userEvent.click(screen.getByRole("button", { name: /collapse utilities/i }));
    expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/collapsed/);
    expect(onLeave).toHaveBeenCalled();
    rerender(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} mobileView="chat" onLeave={onLeave} />);
    expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/collapsed/);
  });

  test("wide viewport split shows both panels without hidden/inert", async () => {
    vi.stubGlobal("matchMedia", vi.fn((q: string) => ({ matches: q === "(min-width: 1600px)", media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() })));
    const fetchMock = vi.fn(async (url: string, _init?: any) => {
      if (url.startsWith("/api/files/list")) return { ok: true, status: 200, json: async () => ({ root: "x", entries: [{ name: "file.txt", path: "file.txt", isDirectory: false }] }) };
      if (url === "/api/terminal/create") return { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /resize utilities/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^files$/i }));
    await waitFor(() => expect(screen.getByText("file.txt")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const panels = document.querySelectorAll(".utility-panel");
    expect(panels).toHaveLength(2);
    for (const panel of panels) {
      expect(panel.hasAttribute("hidden")).toBe(false);
      expect(panel.hasAttribute("inert")).toBe(false);
    }
    expect(document.querySelector(".utility-sidebar")?.className).toContain("split");
  });
  test("deferred create is invalidated by owner change and old finally cannot clear a newer create", async () => {
    let secondResolve: ((v: any) => void) | undefined;
    let firstResolve: ((v: any) => void) | undefined;
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/terminal/create") {
        if (!firstResolve) return new Promise((resolve) => { firstResolve = resolve; });
        if (!secondResolve) return new Promise((resolve) => { secondResolve = resolve; });
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/Creating terminal/));
    rerender(<UtilitySidebar pane={pane({ cwd: "C:\\other", tabId: "w5:t2" })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(fetchMock.mock.calls.filter((c: any) => c[0] === "/api/terminal/create")).toHaveLength(2));
    firstResolve?.({ ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("status")).toHaveTextContent(/Creating terminal/);
    expect(xtermMocks.instances).toHaveLength(0);
  });

  test("full-key retention evicted entry shows Re-retain without legacy evictedIds", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/terminal/create"
      ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) }
      : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    const onRetain = vi.fn();
    const { rerender } = render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} onRetain={onRetain} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const termPane = payload.panes.find((p) => p.pane === "w5:p61")!;
    const key = terminalKey(terminalIdentityFromPane(termPane));
    rerender(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} onRetain={onRetain} retention={{ retained: [], attached: [key], evicted: [key] }} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /re-retain terminal/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /re-retain terminal/i }));
    expect(onRetain).toHaveBeenCalledWith(expect.objectContaining({ paneId: "w5:p61" }));
    rerender(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} onRetain={onRetain} retention={{ retained: [], attached: [], evicted: ["unknown\0key"] }} />);
    expect(screen.queryByRole("button", { name: /re-retain terminal/i })).not.toBeInTheDocument();
  });
  test("reports split through onSplitChange when wide split engages and disengages", async () => {
    vi.stubGlobal("matchMedia", vi.fn((q: string) => ({ matches: q === "(min-width: 1600px)", media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn() })));
    const fetchMock = vi.fn(async (url: string) => url === "/api/terminal/create" ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) } : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    const onSplitChange = vi.fn();
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} onSplitChange={onSplitChange} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("button", { name: /resize utilities/i }));
    await waitFor(() => expect(onSplitChange).toHaveBeenCalledWith(true));
    await userEvent.click(screen.getByRole("button", { name: /collapse utilities/i }));
    await waitFor(() => expect(onSplitChange).toHaveBeenLastCalledWith(false));
  });
  test("Enlarge terminal sets aria-pressed and utility-enlarged without a second create; Restore removes it", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/terminal/create" ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) } : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const creates = () => fetchMock.mock.calls.filter((c: any) => c[0] === "/api/terminal/create").length;
    expect(creates()).toBe(1);
    await userEvent.click(screen.getAllByRole("button", { name: /^enlarge terminal$/i })[0]!);
    expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/utility-enlarged/);
    expect(screen.getAllByRole("button", { name: /^restore terminal size$/i }).every((b) => b.getAttribute("aria-pressed") === "true")).toBe(true);
    expect(creates()).toBe(1);
    await userEvent.click(screen.getAllByRole("button", { name: /^restore terminal size$/i })[0]!);
    expect(screen.getByLabelText("Utility sidebar")).not.toHaveClass(/utility-enlarged/);
    expect(creates()).toBe(1);
  });

  test("Collapse utilities resets enlarge", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/terminal/create" ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) } : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} />);
    await userEvent.click(screen.getByRole("button", { name: /^expand utilities$/i }));
    await userEvent.click(screen.getByRole("tab", { name: /^terminal$/i }));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    await userEvent.click(screen.getAllByRole("button", { name: /^enlarge terminal$/i })[0]!);
    expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/utility-enlarged/);
    await userEvent.click(screen.getByRole("button", { name: /collapse utilities/i }));
    expect(screen.getByLabelText("Utility sidebar")).not.toHaveClass(/utility-enlarged/);
    expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/collapsed/);
  });

  test("shellRequest triggers exactly one create and enlarges", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/terminal/create" ? { ok: true, status: 200, json: async () => ({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p61" }) } : { ok: false, status: 404, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} shellRequest={0} />);
    rerender(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} shellRequest={1} />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    expect(fetchMock.mock.calls.filter((c: any) => c[0] === "/api/terminal/create")).toHaveLength(1);
    expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/utility-enlarged/);
  });

  test("shellRequest on unknown host still refuses with no fetch", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<UtilitySidebar pane={pane({ remote: { kind: "unknown", reason: "host-not-live" } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} shellRequest={0} />);
    rerender(<UtilitySidebar pane={pane({ remote: { kind: "unknown", reason: "host-not-live" } })} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} shellRequest={1} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/unknown/i));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("shellRequest on a freshly mounted stage does not replay stale requests", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UtilitySidebar pane={pane()} payload={payload} store={createTerminalStore(4)} runtime={makeRuntime() as any} onRefresh={async () => payload} shellRequest={1} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByLabelText("Utility sidebar")).toHaveClass(/collapsed/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(xtermMocks.instances).toHaveLength(0);
  });
});
