import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import App from "./App";
import { EnrollmentGate } from "./components/EnrollmentGate";
import type { WorkspacePayload, WorkspacePane } from "./types";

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

function mockWorkspaces(data: WorkspacePayload) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => data };
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
    expect(screen.getByText(/Chat placeholder/)).toBeInTheDocument();
  });

  test("stale identifiers show an actionable empty state and do not redirect", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w9/t/w9:t1/p/w9:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: /stale-workspace/ })).toBeInTheDocument());
    expect(window.location.pathname).toBe("/w/w9/t/w9:t1/p/w9:p1");
    expect(screen.getByRole("link", { name: /first available pane/i })).toHaveAttribute("href", "/w/w5/t/w5:t1/p/w5:p1");
  });

  test("non-Pi panes render only a minimal terminal placeholder", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p61");
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText("Terminal canvas")).toBeInTheDocument());
    expect(screen.queryByText(/Chat placeholder/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ModelCombobox|composer/i)).not.toBeInTheDocument();
  });

  test("mobile switcher opens one sheet with workspaces and tabs", async () => {
    mockWorkspaces(payload);
    window.history.pushState(null, "", "/w/w5/t/w5:t1/p/w5:p1");
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: /switch workspace or tab/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /switch workspace or tab/i }));
    expect(screen.getByRole("dialog", { name: /switch workspace or tab/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /w5:t57/ })).toBeInTheDocument();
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
});
