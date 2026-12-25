import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { NavigateProps } from "react-router-dom";
import { afterEach, describe, expect, test, vi } from "vitest";
import App from "./App";
import { WorkspaceShell } from "./components/WorkspaceShell";
import { EnrollmentGate } from "./components/EnrollmentGate";
import { paneRoute } from "./workspace";
import type { WorkspacePayload, WorkspacePane } from "./types";

const navigateGate = vi.hoisted(() => ({
  hold: false,
  props: null as { to: NavigateProps["to"]; replace?: boolean } | null,
  release: null as (() => void) | null,
  reset() {
    this.hold = false;
    this.props = null;
    this.release = null;
  },
}));

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  const React = await import("react");
  function ControllableNavigate(props: NavigateProps) {
    const [released, setReleased] = React.useState(false);
    if (navigateGate.hold && !released) {
      navigateGate.props = { to: props.to, replace: props.replace };
      navigateGate.release = () => setReleased(true);
      return React.createElement("span", { "data-testid": "held-navigate", "data-to": String(props.to) });
    }
    return React.createElement(actual.Navigate, props);
  }
  return { ...actual, Navigate: ControllableNavigate };
});

const controls = {
  prompt: { allowed: true, reason: "" },
  steer: { allowed: false, reason: "" },
  answer: { allowed: false, reason: "" },
  cancel: { allowed: false, reason: "" },
  abort: { allowed: false, reason: "" },
  model: { allowed: true, reason: "" },
  thinking: { allowed: true, reason: "" },
  start: { allowed: true, reason: "" },
  stop: { allowed: true, reason: "" },
  forceClose: { allowed: true, reason: "" },
};

function pane(overrides: Partial<WorkspacePane>): WorkspacePane {
  return {
    pane: "w5:p1",
    status: "idle",
    role: "parent",
    label: "parent",
    name: "",
    cwd: "C:\\Users\\diept\\.pi",
    sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\x.jsonl",
    pending: false,
    modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 },
    controls,
    workspaceId: "w5",
    tabId: "w5:t1",
    kind: "pi",
    ...overrides,
  };
}

const payload: WorkspacePayload = {
  panes: [
    pane({ pane: "w5:p1", tabId: "w5:t1", label: "parent" }),
    pane({ pane: "w5:p61", tabId: "w5:t1", role: "none", kind: "terminal", label: "Kanban", sessionPath: "" }),
    pane({ pane: "w5:p65", tabId: "w5:t57", role: "child", ownerPane: "w5:p1", label: "worker sub-b545" }),
    pane({ pane: "w5:p99", tabId: "w5:t57", role: "child", ownerPane: "w5:p999", label: "orphan", remote: { kind: "remote", host: "eagle.lan", state: "up", liveSessions: 1, here: false } }),
  ],
  workspaces: [{ workspaceId: "w5", number: 1, label: ".pi", focused: true, paneCount: 4, activeTabId: "w5:t57" }],
  tabs: [
    { tabId: "w5:t1", workspaceId: "w5", number: 1, label: "parent", focused: false, paneCount: 2 },
    { tabId: "w5:t57", workspaceId: "w5", number: 57, label: "worker sub-b545", focused: true, paneCount: 2 },
  ],
};

const singleTabPayload: WorkspacePayload = {
  panes: [pane({ pane: "w5:p1", tabId: "w5:t1", label: "parent" })],
  workspaces: [{ workspaceId: "w5", number: 1, label: ".pi", focused: true, paneCount: 1, activeTabId: "w5:t1" }],
  tabs: [{ tabId: "w5:t1", workspaceId: "w5", number: 1, label: "parent", focused: true, paneCount: 1 }],
};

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

class FakeEventSource {
  static CLOSED = 2;
  readyState = 1;
  listeners = new Map<string, ((event: { data: string }) => void)[]>();
  static instances: FakeEventSource[] = [];
  constructor(public url: string, public opts: { withCredentials: boolean }) { FakeEventSource.instances.push(this); }
  addEventListener(name: string, fn: (event: { data: string }) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  emit(name: string, data: unknown) {
    for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(data) });
  }
  close() { this.readyState = FakeEventSource.CLOSED; }
}

const kanbanProjection = {
  schemaVersion: 1, seq: 1, ownerPid: 1, sessionId: "sess-1", generatedAt: "2026-12-24T01:00:00.000Z", leafId: null,
  state: { schemaVersion: 1, nextId: 2, revision: 1, cards: [{ id: "k1", title: "Kanban card one", column: "backlog" }] },
};

const transcriptEntries = [
  { kind: "message", ts: "2026-12-23T00:00:00.000Z", id: "e1", role: "user", text: "transcript user entry" },
  { kind: "message", ts: "2026-12-23T00:00:01.000Z", id: "e2", role: "assistant", text: "transcript assistant entry" },
];

function isTranscriptRequest(url: string): boolean {
  return url.startsWith("/api/transcript?session=");
}

function transcriptPayloadFor(url: string) {
  let session = "";
  try {
    session = new URL(url, "http://localhost").searchParams.get("session") ?? "";
  } catch {
    session = decodeURIComponent(url.split("session=")[1] ?? "");
  }
  return { session, entries: transcriptEntries, compaction: -1, pending: false };
}

async function expectTranscriptPane() {
  await waitFor(() => {
    expect(screen.getByLabelText("Chat pane")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Transcript" })).toBeInTheDocument();
    expect(screen.getByText("transcript user entry")).toBeInTheDocument();
    expect(screen.getByText("transcript assistant entry")).toBeInTheDocument();
  });
}

function terminalSource(): FakeEventSource | undefined {
  return FakeEventSource.instances.filter((s) => s.listeners.has("terminal.output") && s.readyState !== FakeEventSource.CLOSED).at(-1);
}
async function emitTerminalReset(paneId: string, text: string) {
  await waitFor(() => expect(terminalSource()).toBeDefined());
  terminalSource()!.emit("ready", {});
  terminalSource()!.emit("terminal.output", { pane: paneId, text, reset: true });
}

async function emitTerminalReplay(paneId: string, text: string) {
  await waitFor(() => expect(terminalSource()).toBeDefined());
  terminalSource()!.emit("error", {});
  terminalSource()!.emit("open", {});
  terminalSource()!.emit("terminal.output", { pane: paneId, text, reset: true });
}
function mockWorkspaces(data: WorkspacePayload) {
  const fetchMock = vi.fn(async (url: string, _init?: any) => {
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => data };
      if (isTranscriptRequest(url)) return { ok: true, status: 200, json: async () => transcriptPayloadFor(url) };
      if (url.startsWith("/api/kanban?workspace=")) return { ok: true, status: 200, json: async () => kanbanProjection };
      if (url.startsWith("/api/terminal/read?pane=")) {
        const paneId = new URL(url, "http://localhost").searchParams.get("pane") ?? "";
        return { ok: true, status: 200, json: async () => ({ text: `snap-${paneId}`, source: "recent_unwrapped", truncated: false }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  navigateGate.reset();
  cleanup();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
  xtermMocks.instances.length = 0;
  delete (window as any).visualViewport;
  window.history.pushState(null, "", "/");
});

describe("App routing and shell", () => {
  test("renders workspace tabs and secondary tabs only when multiple tabs exist", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Workspaces" })).toBeInTheDocument());
    expect(screen.getByRole("navigation", { name: "Tabs" })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /worker sub-b545/ }).length).toBeGreaterThan(0);
  });

  test("secondary tab strip is absent with a single tab", async () => {
    mockWorkspaces(singleTabPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Workspaces" })).toBeInTheDocument());
    expect(screen.queryByRole("navigation", { name: "Tabs" })).not.toBeInTheDocument();
  });

  test("a child route selects its actual tab and pane", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t57/p/w5:p65");
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("heading", { name: /worker sub-b545/ }).length).toBeGreaterThan(0));
    await expectTranscriptPane();
  });

  test("stale identifiers show an actionable empty state and do not redirect", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w9/t/w9:t1/p/w9:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: /stale-workspace/ })).toBeInTheDocument());
    expect(window.location.pathname).toBe("/w/w9/t/w9:t1/p/w9:p1");
    expect(screen.getByRole("link", { name: /first available pane/i })).toHaveAttribute("href", "/w/w5/t/w5%3At1/p/w5%3Ap1");
  });

  test("non-Pi panes render only a minimal terminal placeholder", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p61");
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText("Terminal canvas")).toBeInTheDocument());
    expect(screen.queryByLabelText("Chat pane")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Transcript")).not.toBeInTheDocument();
    expect(screen.queryByText("transcript user entry")).not.toBeInTheDocument();
    expect(screen.queryByText("transcript assistant entry")).not.toBeInTheDocument();
    expect(screen.queryByText(/ModelCombobox|composer/i)).not.toBeInTheDocument();
  });

  test("mobile switcher opens one sheet with workspaces and tabs", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: /switch workspace or tab/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /switch workspace or tab/i }));
    expect(screen.getByRole("dialog", { name: /switch workspace or tab/i })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /w5:t57/ }).length).toBeGreaterThan(0);
  });

  test("attention badge hides zero and appears for pending work", async () => {
    mockWorkspaces(singleTabPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Workspaces" })).toBeInTheDocument());
    expect(screen.queryByLabelText("Attention count")).not.toBeInTheDocument();
    cleanup();
    const pendingPayload: WorkspacePayload = { ...singleTabPayload, panes: [pane({ pane: "w5:p1", pending: true })] };
    mockWorkspaces(pendingPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText("Attention count")).toHaveTextContent("1"));
  });

  test("rail shows cwd basename, status text, and remote chip only when remote", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("complementary", { name: "Workspace panes" })).toBeInTheDocument());
    expect(screen.getAllByText(".pi").length).toBeGreaterThan(0);
    expect(screen.getAllByText("idle").length).toBeGreaterThan(0);
    expect(screen.getByText(/eagle\.lan/)).toBeInTheDocument();
  });
});

describe("EnrollmentGate", () => {
  test("#enroll=CODE is stripped before POST /api/enroll with {code}", async () => {
    const order: string[] = [];
    const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation((_state: unknown, _title: string, url?: string | URL | null) => {
      order.push("replaceState");
      expect(String(url ?? "")).not.toContain("#enroll=");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        order.push("fetch");
        expect(url).toBe("/api/enroll");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(init?.body as string)).toEqual({ code: "CODE" });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }),
    );
    window.history.pushState(null, "", "/#enroll=CODE");
    const onEnrolled = vi.fn();
    render(<EnrollmentGate onEnrolled={onEnrolled} />);
    await waitFor(() => expect(onEnrolled).toHaveBeenCalled());
    expect(order).toEqual(["replaceState", "fetch"]);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/");
    replaceState.mockRestore();
  });

  test("failed enrollment opens the gate with an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "enroll-failed" }) }),
    );
    window.history.pushState(null, "", "/#enroll=BAD");
    render(<EnrollmentGate onEnrolled={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/enrollment failed/i));
    expect(screen.getByLabelText(/one-time enrollment code/i)).toBeInTheDocument();
  });
  test("malformed #enroll=% strips the hash and opens the gate without throwing", async () => {
    const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "bad" }) }));
    window.history.pushState(null, "", "/#enroll=%");
    render(<EnrollmentGate onEnrolled={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText(/one-time enrollment code/i)).toBeInTheDocument());
    expect(replaceState).toHaveBeenCalled();
    replaceState.mockRestore();
  });
});

describe("fix round: bootstrap, kind, sheet, bell, landmarks", () => {
  test("#enroll exchange runs before /api/workspaces even on a child route with a valid cookie", async () => {
    const order: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      order.push(url);
      if (url === "/api/enroll") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => payload };
      if (isTranscriptRequest(url)) return { ok: true, status: 200, json: async () => transcriptPayloadFor(url) };
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1#enroll=CODE");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Workspaces" })).toBeInTheDocument());
    await waitFor(() => expect(order).toEqual(["/api/enroll", "/api/workspaces", "/api/transcript?session=w5%3Ap1"]));
    expect(order.indexOf("/api/enroll")).toBeLessThan(order.indexOf("/api/workspaces"));
    await expectTranscriptPane();
    expect(window.location.hash).toBe("");
  });

  test("enrollment is attempted even when /api/workspaces then fails with 500", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      seen.push(url);
      if (url === "/api/enroll") return { ok: true, status: 200, json: async () => ({}) };
      return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
    }));
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1#enroll=CODE");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(seen).toEqual(["/api/enroll", "/api/workspaces"]);
  });

  test("kind pi with role none renders chat, kind unknown renders an explicit unknown state", async () => {
    const kindPayload: WorkspacePayload = {
      panes: [
        pane({ pane: "w5:p10", role: "none", kind: "pi", agentKind: "pi", label: "role-none pi" }),
        pane({ pane: "w5:p11", tabId: "w5:t1", role: "parent", kind: "unknown", label: "mystery" }),
      ],
      workspaces: [{ workspaceId: "w5", label: ".pi", focused: true }],
      tabs: [{ tabId: "w5:t1", workspaceId: "w5", focused: true }],
    };
    mockWorkspaces(kindPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p10");
    render(<App />);
    await expectTranscriptPane();
    cleanup();
    mockWorkspaces(kindPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p11");
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText("Unknown pane")).toBeInTheDocument());
    expect(screen.queryByLabelText("Chat pane")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Transcript")).not.toBeInTheDocument();
    expect(screen.queryByText("transcript user entry")).not.toBeInTheDocument();
    expect(screen.queryByText("transcript assistant entry")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Terminal canvas")).not.toBeInTheDocument();
  });

  test("mobile sheet lists every pane, including non-first child, orphan, and terminal panes", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: /switch workspace or tab/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /switch workspace or tab/i }));
    expect(screen.getAllByRole("link", { name: /worker sub-b545/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /orphan/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /Kanban/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /w5:p65/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /w5:p99/ }).length).toBeGreaterThan(0);
  });

  test("pending orphans show a waiting state and the bell lists menuitems with reasons", async () => {
    const pendingOrphan: WorkspacePayload = {
      ...payload,
      panes: payload.panes.map((p) => (p.pane === "w5:p99" || p.pane === "w5:p65") ? { ...p, pending: true } : p),
    };
    mockWorkspaces(pendingOrphan);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("complementary", { name: "Workspace panes" })).toBeInTheDocument());
    expect(screen.getAllByText(/waiting for your answer/i).length).toBeGreaterThan(0);
    const bell = screen.getByRole("button", { name: /session.*waiting/i });
    await userEvent.click(bell);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  test("bell aria-label reports the count, and zero is reported as none waiting", async () => {
    mockWorkspaces({ ...singleTabPayload, panes: [pane({ pane: "w5:p1", pending: true })] });
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: /1 session waiting/i })).toBeInTheDocument());
  });

  test("exactly one skip link and every main is id=main-content with tabIndex -1", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Workspaces" })).toBeInTheDocument());
    // App renders no skip link of its own: index.html owns the single one.
    expect(screen.queryAllByRole("link", { name: /skip to main content/i })).toHaveLength(0);
    const main = document.getElementById("main-content")!;
    expect(main.tagName).toBe("MAIN");
    expect(main.getAttribute("tabindex")).toBe("-1");
  });

  test("loading and stale mains also carry id=main-content", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    window.history.pushState(null, "", "/w/w9/t/w9:t1/p/w9:p1");
    render(<App />);
    expect(document.getElementById("main-content")?.tagName).toBe("MAIN");
    cleanup();
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w9/t/w9:t1/p/w9:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: /stale-workspace/ })).toBeInTheDocument());
    expect(document.getElementById("main-content")?.tagName).toBe("MAIN");
  });

  test("theme picker lists auto plus all 13 themes and persists a choice", async () => {
    mockWorkspaces(singleTabPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: /color theme/i })).toBeInTheDocument());
    const select = screen.getByRole("combobox", { name: /color theme/i }) as HTMLSelectElement;
    expect(select.options).toHaveLength(14);
    await userEvent.selectOptions(select, "pine");
    expect(localStorage.getItem("pi-web.theme")).toBe("pine");
    expect(document.documentElement.dataset.theme).toBe("pine");
  });
  test("wildcard route shows the enrollment failure gate, not Page not found", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      seen.push(url);
      if (url === "/api/enroll") return { ok: false, status: 401, json: async () => ({ error: "bad" }) };
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    }));
    window.history.pushState(null, "", "/nope#enroll=BAD");
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText(/one-time enrollment code/i)).toBeInTheDocument());
    expect(screen.queryByRole("heading", { name: /page not found/i })).not.toBeInTheDocument();
    expect(seen).toEqual(["/api/enroll"]);
  });

  test("wildcard route shows Page not found only after a successful enrollment", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/enroll") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    }));
    window.history.pushState(null, "", "/nope#enroll=CODE");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: /page not found/i })).toBeInTheDocument());
    expect(document.getElementById("main-content")?.tagName).toBe("MAIN");
  });

  test("ready / redirect renders a focusable main skip target before navigating to the first pane", async () => {
    navigateGate.hold = true;
    let resolveWorkspaces!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => { resolveWorkspaces = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/workspaces") return pending.then(() => ({ ok: true, status: 200, json: async () => payload }));
      return { ok: false, status: 404, json: async () => ({}) };
    }));
    window.history.pushState(null, "", "/");
    render(<App />);
    // Loading branch: focusable main exists, pathname is still /, and no Workspaces nav yet.
    expect(document.getElementById("main-content")?.tagName).toBe("MAIN");
    expect(document.getElementById("main-content")?.getAttribute("tabindex")).toBe("-1");
    expect(screen.getByRole("status")).toHaveTextContent(/Loading workspaces/i);
    expect(window.location.pathname).toBe("/");
    expect(screen.queryByRole("navigation", { name: "Workspaces" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("held-navigate")).not.toBeInTheDocument();

    // Ready / redirect branch: hold Navigate before it redirects and verify the skip target
    // is rendered by the ready branch itself (neither loading UI nor WorkspaceShell is mounted).
    resolveWorkspaces({});
    await waitFor(() => expect(screen.getByTestId("held-navigate")).toBeInTheDocument());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(window.location.pathname).toBe("/");
    expect(screen.queryByRole("navigation", { name: "Workspaces" })).not.toBeInTheDocument();
    expect(navigateGate.props).toEqual({ to: "/w/w5/t/w5%3At1/p/w5%3Ap1", replace: true });
    const readyMain = document.getElementById("main-content");
    expect(readyMain).not.toBeNull();
    expect(readyMain?.tagName).toBe("MAIN");
    expect(readyMain?.getAttribute("tabindex")).toBe("-1");
    expect(readyMain).toContainElement(screen.getByTestId("held-navigate"));

    // Release navigation and verify landing on the first pane with the shell rendered.
    act(() => {
      navigateGate.release?.();
    });
    await waitFor(() => expect(window.location.pathname).toBe("/w/w5/t/w5%3At1/p/w5%3Ap1"));
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Workspaces" })).toBeInTheDocument());
    expect(document.getElementById("main-content")?.tagName).toBe("MAIN");
    expect(document.getElementById("main-content")?.getAttribute("tabindex")).toBe("-1");
  });

  test("literal %2F in a raw herdr id resolves through the real App/React Router path", async () => {
    const pctPayload: WorkspacePayload = {
      panes: [pane({ pane: "w5%2Fp1", tabId: "w5%2Ft1", label: "pct pane" })],
      workspaces: [{ workspaceId: "w5", label: ".pi", focused: true }],
      tabs: [{ tabId: "w5%2Ft1", workspaceId: "w5", focused: true }],
    };
    mockWorkspaces(pctPayload);
    window.history.pushState(null, "", paneRoute({ workspaceId: "w5", tabId: "w5%2Ft1", paneId: "w5%2Fp1" }));
    render(<App />);
    await expectTranscriptPane();
    expect(screen.queryByRole("heading", { name: /stale-/ })).not.toBeInTheDocument();
  });


  test("trailing slash on a pane route renders the pane, not Incomplete route", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5%3At1/p/w5%3Ap1/");
    render(<App />);
    await expectTranscriptPane();
    expect(screen.getByRole("navigation", { name: "Workspaces" })).toBeInTheDocument();
    expect(screen.queryByText(/Incomplete route/)).not.toBeInTheDocument();
  });

  test("case-insensitive route literals render the pane through the real router", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/W/w5/T/w5%3At1/P/w5%3Ap1");
    render(<App />);
    await expectTranscriptPane();
    expect(screen.queryByText(/Incomplete route/)).not.toBeInTheDocument();
  });

  test("literal %2F ids still resolve with a trailing slash (single decode preserved)", async () => {
    const pctPayload: WorkspacePayload = {
      panes: [pane({ pane: "w5%2Fp1", tabId: "w5%2Ft1", label: "pct pane" })],
      workspaces: [{ workspaceId: "w5", label: ".pi", focused: true }],
      tabs: [{ tabId: "w5%2Ft1", workspaceId: "w5", focused: true }],
    };
    mockWorkspaces(pctPayload);
    window.history.pushState(null, "", paneRoute({ workspaceId: "w5", tabId: "w5%2Ft1", paneId: "w5%2Fp1" }) + "/");
    render(<App />);
    await expectTranscriptPane();
    expect(screen.queryByRole("heading", { name: /stale-/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Incomplete route/)).not.toBeInTheDocument();
  });
  test("mobile sheet shows pending indicators and lists each orphan exactly once", async () => {
    const pendingOrphan: WorkspacePayload = {
      ...payload,
      panes: payload.panes.map((p) => (p.pane === "w5:p99" ? { ...p, pending: true } : p)),
    };
    mockWorkspaces(pendingOrphan);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: /switch workspace or tab/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /switch workspace or tab/i }));
    const dialog = screen.getByRole("dialog", { name: /switch workspace or tab/i });
    expect(dialog).toBeInTheDocument();
    const orphanLinks = within(dialog).getAllByRole("link", { name: /w5:p99/ });
    expect(orphanLinks).toHaveLength(1);
    expect(dialog.textContent).toMatch(/waiting for your answer/i);
    expect(orphanLinks[0]?.textContent).toMatch(/waiting for your answer/i);
  });

});

describe("Task 12 continuity", () => {
  test("Pi -> terminal -> Pi preserves ChatPane node, source, and streamed delta", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetchMock = mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await expectTranscriptPane();
    const chatNode = screen.getByLabelText("Chat pane");
    const chatSource = FakeEventSource.instances[0]!;
    const transcriptCallsBefore = fetchMock.mock.calls.filter(([u]: any) => isTranscriptRequest(u as string)).length;
    expect(transcriptCallsBefore).toBe(1);
    await userEvent.click(screen.getAllByRole("link", { name: /Kanban/ })[0]!);
    await waitFor(() => expect(window.location.pathname).toBe("/w/w5/t/w5%3At1/p/w5%3Ap61"));
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    chatSource.emit("transcript.delta", { pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e-away", role: "user", text: "delta-while-away" }], reset: false });
    await waitFor(() => expect(screen.getByText("delta-while-away")).toBeInTheDocument());
    await userEvent.click(screen.getAllByRole("link", { name: /^parent/ })[0]!);
    await waitFor(() => expect(window.location.pathname).toBe("/w/w5/t/w5%3At1/p/w5%3Ap1"));
    expect(screen.getByLabelText("Chat pane")).toBe(chatNode);
    expect(chatSource.readyState).not.toBe(FakeEventSource.CLOSED);
    expect(fetchMock.mock.calls.filter(([u]: any) => isTranscriptRequest(u as string)).length).toBe(transcriptCallsBefore);
    expect(screen.getByText("delta-while-away")).toBeInTheDocument();
  });

  test("Pi -> another Pi -> Pi keeps multiple chats mounted with unique element ids", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await expectTranscriptPane();
    await userEvent.click(screen.getAllByRole("link", { name: /worker sub-b545/ })[0]!);
    await waitFor(() => expect(window.location.pathname).toBe("/w/w5/t/w5%3At57/p/w5%3Ap65"));
    await waitFor(() => expect(screen.getAllByLabelText("Chat pane")).toHaveLength(2));
    await userEvent.click(screen.getAllByRole("link", { name: /^parent/ })[0]!);
    await waitFor(() => expect(window.location.pathname).toBe("/w/w5/t/w5%3At1/p/w5%3Ap1"));
    const ids = [...document.querySelectorAll("[id]")].map((el) => el.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    expect(screen.getAllByLabelText("Chat pane")).toHaveLength(2);
  });

  test("Kanban open/close preserves pathname and other query, chat node/source and deltas", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1?foo=bar");
    render(<App />);
    await expectTranscriptPane();
    const chatNode = screen.getByLabelText("Chat pane");
    const chatSource = FakeEventSource.instances[0]!;
    await userEvent.click(screen.getByRole("button", { name: /^kanban$/i }));
    await waitFor(() => expect(window.location.search).toContain("kanban=open"));
    expect(window.location.search).toContain("foo=bar");
    await waitFor(() => expect(screen.getByText("Kanban card one")).toBeInTheDocument());
    chatSource.emit("transcript.delta", { pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e-k", role: "user", text: "delta-in-kanban" }], reset: false });
    await waitFor(() => expect(screen.getByText("delta-in-kanban")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /close kanban/i }));
    await waitFor(() => expect(window.location.search).toBe("?foo=bar"));
    expect(window.location.pathname).toBe("/w/w5/t/w5:t1/p/w5:p1");
    expect(screen.getByLabelText("Chat pane")).toBe(chatNode);
    expect(chatSource.readyState).not.toBe(FakeEventSource.CLOSED);
    expect(screen.getByText("delta-in-kanban")).toBeInTheDocument();
  });

  test("terminal away/back keeps xterm instance and buffer", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p61");
    render(<App />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const firstTerm = xtermMocks.instances[0]!;
    await emitTerminalReset("w5:p61", "snap-w5:p61");
    await waitFor(() => expect(firstTerm.writes).toContain("snap-w5:p61"));
    await userEvent.click(screen.getAllByRole("link", { name: /^parent/ })[0]!);
    await waitFor(() => expect(window.location.pathname).toBe("/w/w5/t/w5%3At1/p/w5%3Ap1"));
    expect(firstTerm.disposed).toBe(false);
    await userEvent.click(screen.getAllByRole("link", { name: /Kanban/ })[0]!);
    await waitFor(() => expect(window.location.pathname).toBe("/w/w5/t/w5%3At1/p/w5%3Ap61"));
    expect(xtermMocks.instances).toHaveLength(1);
    expect(xtermMocks.instances[0]).toBe(firstTerm);
    expect(firstTerm.disposed).toBe(false);
  });

  test("fifth retained terminal evicts only the LRU terminal", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const terminals = ["w5:p61", "w5:p62", "w5:p63", "w5:p64", "w5:p65"].map((id, i) => pane({ pane: id, tabId: "w5:t1", role: "none", kind: "terminal", label: `term-${i + 1}`, sessionPath: "" }));
    const fivePayload: WorkspacePayload = {
      panes: [pane({ pane: "w5:p1", tabId: "w5:t1", label: "parent" }), ...terminals],
      workspaces: [{ workspaceId: "w5", label: ".pi", focused: true, paneCount: 6, activeTabId: "w5:t1" }],
      tabs: [{ tabId: "w5:t1", workspaceId: "w5", label: "parent", focused: true, paneCount: 6 }],
    };
    mockWorkspaces(fivePayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p61");
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("link", { name: /term-1/ }).length).toBeGreaterThan(0));
    for (const [index, id] of ["w5:p62", "w5:p63", "w5:p64", "w5:p65"].entries()) {
      await userEvent.click(screen.getAllByRole("link", { name: new RegExp(`term-${index + 2}`) })[0]!);
      await waitFor(() => expect(window.location.pathname).toBe(`/w/w5/t/w5%3At1/p/${encodeURIComponent(id)}`));
      await new Promise((r) => setTimeout(r, 30));
    }
    await waitFor(() => expect(xtermMocks.instances[0]!.disposed).toBe(true));
    expect(xtermMocks.instances.slice(1).every((t: any) => !t.disposed)).toBe(true);
    expect(xtermMocks.instances).toHaveLength(5);
  });

  test("visualViewport updates shell CSS variables and cleans up listeners", async () => {
    const listeners = new Map<string, ((e: any) => void)[]>();
    const fakeViewport = {
      height: 844, offsetTop: 10,
      addEventListener: vi.fn((name: string, cb: any) => { const l = listeners.get(name) ?? []; l.push(cb); listeners.set(name, l); }),
      removeEventListener: vi.fn((name: string, cb: any) => { listeners.set(name, (listeners.get(name) ?? []).filter((f) => f !== cb)); }),
    };
    (window as any).visualViewport = fakeViewport;
    mockWorkspaces(singleTabPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    const { unmount } = render(<App />);
    await waitFor(() => {
      const shell = document.querySelector(".workspace-shell") as HTMLElement;
      expect(shell.style.getPropertyValue("--app-height")).toBe("844px");
      expect(shell.style.getPropertyValue("--app-offset-top")).toBe("10px");
    });
    expect(fakeViewport.addEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(fakeViewport.addEventListener).toHaveBeenCalledWith("scroll", expect.any(Function));
    unmount();
    expect(fakeViewport.removeEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(fakeViewport.removeEventListener).toHaveBeenCalledWith("scroll", expect.any(Function));
    expect(fakeViewport.removeEventListener).toHaveBeenCalledWith("scroll", expect.any(Function));
  });

  test("per-Pi Chat | Files | Term segmented control switches view without unmounting chat", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetchMock = mockWorkspaces(singleTabPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await expectTranscriptPane();
    const chatNode = screen.getByLabelText("Chat pane");
    expect(screen.getByRole("button", { name: /^chat$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^term$/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^files$/i }));
    expect(screen.getByLabelText("Chat pane")).toBe(chatNode);
    expect(screen.getByLabelText("Files")).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]: any) => String(u).startsWith("/api/files/list?pane=w5%3Ap1"))).toBe(true));
  });

  test("terminal read refusal surfaces reason and Retry succeeds", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const base = mockWorkspaces(payload);
    let readCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: any) => {
      if (url.startsWith("/api/terminal/read?pane=")) {
        readCalls++;
        if (readCalls === 1) return { ok: false, status: 422, json: async () => ({ reason: "pane w5:p61 is not a pure terminal pane" }) };
        const paneId = new URL(url, "http://localhost").searchParams.get("pane") ?? "";
        return { ok: true, status: 200, json: async () => ({ text: `snap-${paneId}`, source: "recent_unwrapped", truncated: false }) };
      }
      return base(url, init);
    }));
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await expectTranscriptPane();
    await userEvent.click(screen.getAllByRole("link", { name: /Kanban/ })[0]!);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/not a pure terminal pane/));
    await userEvent.click(screen.getByRole("button", { name: /retry terminal read/i }));
    await emitTerminalReset("w5:p61", "snap-w5:p61");
    await waitFor(() => expect(xtermMocks.instances[0]!.writes).toContain("snap-w5:p61"));
  });

  test("malformed terminal read surfaces error and Retry succeeds", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const base = mockWorkspaces(payload);
    let readCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: any) => {
      if (url.startsWith("/api/terminal/read?pane=")) {
        readCalls++;
        if (readCalls === 1) return { ok: true, status: 200, json: async () => ({ text: 123, source: "recent_unwrapped", truncated: false }) };
        const paneId = new URL(url, "http://localhost").searchParams.get("pane") ?? "";
        return { ok: true, status: 200, json: async () => ({ text: `snap-${paneId}`, source: "recent_unwrapped", truncated: false }) };
      }
      return base(url, init);
    }));
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await expectTranscriptPane();
    await userEvent.click(screen.getAllByRole("link", { name: /Kanban/ })[0]!);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/malformed terminal read/i));
    await userEvent.click(screen.getByRole("button", { name: /retry terminal read/i }));
    await emitTerminalReset("w5:p61", "snap-w5:p61");
    await waitFor(() => expect(xtermMocks.instances[0]!.writes).toContain("snap-w5:p61"));
  });

  test("hidden stage is hidden and inert but its chat stream continues", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await expectTranscriptPane();
    const chatSource = FakeEventSource.instances[0]!;
    await userEvent.click(screen.getAllByRole("link", { name: /Kanban/ })[0]!);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const host = document.querySelector('.stage-host[data-pane="w5:p1"]');
    expect(host).not.toBeNull();
    expect(host!.hasAttribute("hidden")).toBe(true);
    expect(host!.hasAttribute("inert")).toBe(true);
    expect(host!.getAttribute("data-stage-key")).toBeTruthy();
    expect(document.querySelector('.stage-host[data-pane="w5:p61"]')!.hasAttribute("hidden")).toBe(false);
    chatSource.emit("transcript.delta", { pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e-hidden", role: "user", text: "still streaming" }], reset: false });
    await waitFor(() => expect(screen.getByText("still streaming")).toBeInTheDocument());
    await userEvent.click(screen.getAllByRole("link", { name: /^parent/ })[0]!);
    await waitFor(() => expect(document.querySelector('.stage-host[data-pane="w5:p1"]')!.hasAttribute("hidden")).toBe(false));
  });

  test("Pi remap by payload transition preserves ChatPane node, source, and transcript", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetchMock = mockWorkspaces(payload);
    const initialPane = payload.panes[0]!;
    const { rerender } = render(<MemoryRouter><WorkspaceShell payload={payload} pane={initialPane} /></MemoryRouter>);
    await expectTranscriptPane();
    const chatNode = screen.getByLabelText("Chat pane");
    const chatSource = FakeEventSource.instances.find((s) => s.listeners.has("transcript.delta"))!;
    const transcriptCallsBefore = fetchMock.mock.calls.filter(([u]: any) => isTranscriptRequest(u as string)).length;
    expect(transcriptCallsBefore).toBe(1);
    const remappedPane = { ...initialPane, workspaceId: "w6", tabId: "w6:t1", cwd: "C:\\new" };
    const remappedPayload: WorkspacePayload = { ...payload, panes: payload.panes.map((p) => p.pane === initialPane.pane ? remappedPane : p) };
    rerender(<MemoryRouter><WorkspaceShell payload={remappedPayload} pane={remappedPane} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByLabelText("Chat pane")).toBe(chatNode));
    expect(chatSource.readyState).not.toBe(FakeEventSource.CLOSED);
    expect(fetchMock.mock.calls.filter(([u]: any) => isTranscriptRequest(u as string)).length).toBe(transcriptCallsBefore);
  });

  test("pure terminal remap disposes old generation and quarantines until Retry plus ordered reset", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    const termPane = payload.panes.find((p) => p.pane === "w5:p61")!;
    const { rerender } = render(<MemoryRouter><WorkspaceShell payload={payload} pane={termPane} /></MemoryRouter>);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const firstTerm = xtermMocks.instances[0]!;
    await emitTerminalReset("w5:p61", "snap-w5:p61");
    await waitFor(() => expect(firstTerm.writes).toContain("snap-w5:p61"));
    const remappedTerm = { ...termPane, cwd: "C:\\other" };
    const remappedPayload: WorkspacePayload = { ...payload, panes: payload.panes.map((p) => p.pane === "w5:p61" ? remappedTerm : p) };
    rerender(<MemoryRouter><WorkspaceShell payload={remappedPayload} pane={remappedTerm} /></MemoryRouter>);
    await waitFor(() => expect(firstTerm.disposed).toBe(true));
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    // Quarantined: an ordered reset on the old subscription must not write.
    const writesBefore = xtermMocks.instances.length;
    terminalSource()?.emit("terminal.output", { pane: "w5:p61", text: "quarantined", reset: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(xtermMocks.instances).toHaveLength(writesBefore);
    await userEvent.click(screen.getByRole("button", { name: /retry terminal read/i }));
    await emitTerminalReset("w5:p61", "new-baseline");
    await waitFor(() => expect(xtermMocks.instances.at(-1)!.writes).toContain("new-baseline"));
  });

  test("replayed old terminal reset cannot initialize a remapped identity", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    const termPane = payload.panes.find((p) => p.pane === "w5:p61")!;
    const { rerender } = render(<MemoryRouter><WorkspaceShell payload={payload} pane={termPane} /></MemoryRouter>);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    const firstTerm = xtermMocks.instances[0]!;
    await emitTerminalReset("w5:p61", "snap-w5:p61");
    await waitFor(() => expect(firstTerm.writes).toContain("snap-w5:p61"));
    const remappedTerm = { ...termPane, cwd: "C:\\other" };
    const remappedPayload: WorkspacePayload = { ...payload, panes: payload.panes.map((p) => p.pane === "w5:p61" ? remappedTerm : p) };
    rerender(<MemoryRouter><WorkspaceShell payload={remappedPayload} pane={remappedTerm} /></MemoryRouter>);
    await waitFor(() => expect(firstTerm.disposed).toBe(true));
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /retry terminal read/i }));
    await emitTerminalReplay("w5:p61", "old");
    await new Promise((r) => setTimeout(r, 20));
    expect(xtermMocks.instances.flatMap((t: any) => t.writes)).not.toContain("old");
    await emitTerminalReset("w5:p61", "new-baseline");
    await waitFor(() => expect(xtermMocks.instances.at(-1)!.writes).toContain("new-baseline"));
  });

  test("HTTP terminal text alone does not populate xterm in the shell", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p61");
    render(<App />);
    await waitFor(() => expect(xtermMocks.instances).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(xtermMocks.instances[0]!.writes).not.toContain("snap-w5:p61");
    await emitTerminalReset("w5:p61", "snap-w5:p61");
    await waitFor(() => expect(xtermMocks.instances[0]!.writes).toContain("snap-w5:p61"));
  });

  test("evicted terminal Re-retain uses activation (new read) and ordered reset recovers", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const terminals = ["w5:p61", "w5:p62", "w5:p63", "w5:p64", "w5:p65"].map((id, i) => pane({ pane: id, tabId: "w5:t1", role: "none", kind: "terminal", label: `term-${i + 1}`, sessionPath: "" }));
    const fivePayload: WorkspacePayload = {
      panes: [pane({ pane: "w5:p1", tabId: "w5:t1", label: "parent" }), ...terminals],
      workspaces: [{ workspaceId: "w5", label: ".pi", focused: true, paneCount: 6, activeTabId: "w5:t1" }],
      tabs: [{ tabId: "w5:t1", workspaceId: "w5", label: "parent", focused: true, paneCount: 6 }],
    };
    const fetchMock = mockWorkspaces(fivePayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p61");
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole("link", { name: /term-1/ }).length).toBeGreaterThan(0));
    for (const [index, id] of ["w5:p62", "w5:p63", "w5:p64", "w5:p65"].entries()) {
      await userEvent.click(screen.getAllByRole("link", { name: new RegExp(`term-${index + 2}`) })[0]!);
      await waitFor(() => expect(window.location.pathname).toBe(`/w/w5/t/w5%3At1/p/${encodeURIComponent(id)}`));
      await new Promise((r) => setTimeout(r, 30));
    }
    await waitFor(() => expect(xtermMocks.instances[0]!.disposed).toBe(true));
    const readsBefore = fetchMock.mock.calls.filter(([u]: any) => String(u).startsWith("/api/terminal/read")).length;
    await userEvent.click(screen.getAllByRole("link", { name: /term-1/ })[0]!);
    await waitFor(() => expect(screen.getByRole("button", { name: /re-retain terminal/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /re-retain terminal/i }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]: any) => String(u).startsWith("/api/terminal/read")).length).toBeGreaterThan(readsBefore));
    await emitTerminalReset("w5:p61", "recovered");
    await waitFor(() => expect(xtermMocks.instances.at(-1)!.writes).toContain("recovered"));
  });

  test("shell under StrictMode keeps one active terminal EventSource and cleans up on unmount", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p61");
    const { StrictMode } = await import("react");
    const { unmount } = render(<StrictMode><App /></StrictMode>);
    await waitFor(() => expect(terminalSource()).toBeDefined());
    await new Promise((r) => setTimeout(r, 30));
    expect(FakeEventSource.instances.filter((s) => s.listeners.has("terminal.output") && s.readyState !== FakeEventSource.CLOSED)).toHaveLength(1);
    unmount();
    expect(FakeEventSource.instances.every((s) => s.readyState === FakeEventSource.CLOSED)).toBe(true);
  });

  test("mobile Term Leave returns to Chat with the same ChatPane node", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    mockWorkspaces(singleTabPayload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await expectTranscriptPane();
    const chatNode = screen.getByLabelText("Chat pane");
    await userEvent.click(screen.getByRole("button", { name: /^term$/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /collapse utilities/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /collapse utilities/i }));
    await waitFor(() => expect(screen.getByLabelText("Chat pane")).toBe(chatNode));
    expect(document.querySelector('.pi-chat-view')?.hasAttribute("hidden")).toBe(false);
  });
});
