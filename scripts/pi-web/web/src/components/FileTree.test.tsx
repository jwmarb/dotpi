import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspacePane } from "../types";
import { FileTree } from "./FileTree";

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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("FileTree", () => {
  test("lists with exact pane-scoped encoded GET and reads file preview with truncation", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: any) => {
      if (url === "/api/files/list?pane=w5%3Ap1&path=") {
        return { ok: true, status: 200, json: async () => ({ root: "C:\\x", entries: [
          { name: "src", path: "src", isDirectory: true },
          { name: "a b.txt", path: "a b.txt", isDirectory: false },
        ] }) };
      }
      if (url === "/api/files/read?pane=w5%3Ap1&path=a%20b.txt") {
        return { ok: true, status: 200, json: async () => ({ path: "C:\\x\\a b.txt", text: "file-body", truncated: true }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<FileTree pane={pane()} />);
    await waitFor(() => expect(screen.getByText("src")).toBeInTheDocument());
    expect(screen.getByText("a b.txt")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/files/list?pane=w5%3Ap1&path=", expect.objectContaining({ credentials: "same-origin" }));
    await userEvent.click(screen.getByRole("button", { name: /a b\.txt/ }));
    await waitFor(() => expect(screen.getByText("file-body")).toBeInTheDocument());
    expect(screen.getByText(/truncated/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/files/read?pane=w5%3Ap1&path=a%20b.txt", expect.objectContaining({ credentials: "same-origin" }));
    // read-only: no edit/write controls, only GETs
    expect(screen.queryByRole("button", { name: /edit|write|save|delete/i })).not.toBeInTheDocument();
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url as string).toMatch(/^\/api\/files\/(list|read)\?/);
      expect((init as any)?.method ?? "GET").toBe("GET");
    }
  });

  test("directory navigation uses encoded relative path", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: any) => {
      if (url.startsWith("/api/files/list")) {
        if (url === "/api/files/list?pane=w5%3Ap1&path=") {
          return { ok: true, status: 200, json: async () => ({ root: "C:\\x", entries: [{ name: "my dir", path: "my dir", isDirectory: true }] }) };
        }
        if (url === "/api/files/list?pane=w5%3Ap1&path=my%20dir") {
          return { ok: true, status: 200, json: async () => ({ root: "C:\\x\\my dir", entries: [{ name: "inner.txt", path: "my dir/inner.txt", isDirectory: false }] }) };
        }
      }
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<FileTree pane={pane()} />);
    await waitFor(() => expect(screen.getByText("my dir")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /my dir/ }));
    await waitFor(() => expect(screen.getByText("inner.txt")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith("/api/files/list?pane=w5%3Ap1&path=my%20dir", expect.anything());
  });

  test("server refusal reason survives locally with no local fallback", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ error: "path-outside-root", reason: "path resolves outside the session cwd" }) })));
    render(<FileTree pane={pane()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/path resolves outside the session cwd/));
    expect(screen.queryByText(/local fallback/i)).not.toBeInTheDocument();
  });

  test("inactive FileTree makes no request until activated", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ root: "x", entries: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<FileTree pane={pane()} active={false} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(<FileTree pane={pane()} active />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });
  test("cwd/identity change clears state and only new root is requested; stale promises cannot repopulate", async () => {
    const resolvers: Array<() => void> = [];
    let calls = 0;
    const fetchMock = vi.fn((url: string) => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => { resolvers.push(() => resolve({ ok: true, status: 200, json: async () => ({ root: "old", entries: [{ name: "old.txt", path: "old.txt", isDirectory: false }] }) })); });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ root: "new", entries: [{ name: "new.txt", path: "new.txt", isDirectory: false }] }) });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<FileTree pane={pane()} />);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender(<FileTree pane={pane({ cwd: "C:\\Users\\diept\\other", tabId: "w5:t2" })} />);
    await waitFor(() => expect(screen.getByText("new.txt")).toBeInTheDocument());
    expect(screen.queryByText("old.txt")).not.toBeInTheDocument();
    // Resolve the stale old-root promise after the new root response.
    resolvers[0]?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("new.txt")).toBeInTheDocument();
    expect(screen.queryByText("old.txt")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map((c: any) => c[0])).toEqual(["/api/files/list?pane=w5%3Ap1&path=", "/api/files/list?pane=w5%3Ap1&path="]);
  });

  test("identity change while inactive makes no request until activation", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ root: "x", entries: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<FileTree pane={pane()} active={false} />);
    rerender(<FileTree pane={pane({ cwd: "C:\\Users\\diept\\other" })} active={false} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(<FileTree pane={pane({ cwd: "C:\\Users\\diept\\other" })} active />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  test("same identity does not reload", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ root: "x", entries: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<FileTree pane={pane()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    rerender(<FileTree pane={pane()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  test("identity change after navigating to a non-root path issues no old-path GET and only the new root after reset", async () => {
    let rootCalls = 0;
    const calls: string[] = [];
    let resolveFirst: ((v: any) => void) | undefined;
    const fetchMock = vi.fn((url: string) => {
      calls.push(url);
      if (url === "/api/files/list?pane=w5%3Ap1&path=") {
        rootCalls++;
        if (rootCalls === 1) return Promise.resolve({ ok: true, status: 200, json: async () => ({ root: "old", entries: [{ name: "sub", path: "sub", isDirectory: true }] }) });
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ root: "new", entries: [{ name: "new.txt", path: "new.txt", isDirectory: false }] }) });
      }
      if (url === "/api/files/list?pane=w5%3Ap1&path=sub") {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ root: "new", entries: [{ name: "new.txt", path: "new.txt", isDirectory: false }] }) });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<FileTree pane={pane()} />);
    await waitFor(() => expect(screen.getByText("sub")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /sub/ }));
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toContain("/api/files/list?pane=w5%3Ap1&path=sub");
    const callsBefore = calls.length;
    rerender(<FileTree pane={pane({ cwd: "C:\\Users\\diept\\other", tabId: "w5:t2" })} />);
    await new Promise((r) => setTimeout(r, 20));
    // No further old-path request after the identity change.
    expect(calls.slice(callsBefore)).not.toContain("/api/files/list?pane=w5%3Ap1&path=sub");
    await waitFor(() => expect(screen.getByText("new.txt")).toBeInTheDocument());
    resolveFirst?.({ ok: true, status: 200, json: async () => ({ root: "old", entries: [{ name: "stale.txt", path: "stale.txt", isDirectory: false }] }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("stale.txt")).not.toBeInTheDocument();
    expect(screen.getByText("new.txt")).toBeInTheDocument();
  });
});
