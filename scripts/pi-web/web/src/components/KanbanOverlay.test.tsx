import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { KanbanOverlay } from "./KanbanOverlay";

const projection = {
  schemaVersion: 1, seq: 1, ownerPid: 1, sessionId: "sess-1", generatedAt: "2026-12-24T01:00:00.000Z", leafId: null,
  state: {
    schemaVersion: 1, nextId: 3, revision: 1,
    cards: [
      { id: "k1", title: "First card", column: "backlog" },
      { id: "k2", title: "Second card", column: "in_progress", note: "half done", runIds: ["sub-a3f1"] },
      { id: "k3", title: "Done card", column: "done" },
    ],
  },
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("KanbanOverlay", () => {
  test("renders Task 8 projection read-only with no mutation controls or write requests", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: any) => ({ ok: true, status: 200, json: async () => projection }));
    vi.stubGlobal("fetch", fetchMock);
    render(<KanbanOverlay workspaceId="w5" open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("First card")).toBeInTheDocument());
    expect(screen.getByText("Second card")).toBeInTheDocument();
    expect(screen.getByText("Done card")).toBeInTheDocument();
    expect(screen.getByText("k2")).toBeInTheDocument();
    expect(screen.getByText(/backlog/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/kanban?workspace=w5", expect.objectContaining({ credentials: "same-origin" }));
    expect(screen.queryByRole("button", { name: /add|move|edit|delete|clear/i })).not.toBeInTheDocument();
    for (const [url, init] of fetchMock.mock.calls) {
      expect((init as any)?.method ?? "GET").toBe("GET");
      expect(url as string).toBe("/api/kanban?workspace=w5");
    }
  });

  test("null projection shows actionable empty state", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => null })));
    render(<KanbanOverlay workspaceId="w5" open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/no kanban board/i)).toBeInTheDocument());
  });

  test("non-2xx refusal reason survives", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "missing workspace", reason: "missing ?workspace=" }) })));
    render(<KanbanOverlay workspaceId="w5" open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/missing \?workspace=/));
  });

  test("closed overlay makes no request and close button calls onClose", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: any) => ({ ok: true, status: 200, json: async () => projection }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<KanbanOverlay workspaceId="w5" open={false} onClose={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    const onClose = vi.fn();
    rerender(<KanbanOverlay workspaceId="w5" open onClose={onClose} />);
    await waitFor(() => expect(screen.getByText("First card")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /close kanban/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("focuses close button, traps Tab, restores previous focus, and cleans up on close", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => projection })));
    const trigger = document.createElement("button");
    trigger.textContent = "outside";
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const { rerender } = render(<KanbanOverlay workspaceId="w5" open onClose={onClose} />);
    await waitFor(() => expect(screen.getByText("First card")).toBeInTheDocument());
    const close = screen.getByRole("button", { name: /close kanban/i });
    expect(document.activeElement).toBe(close);
    expect(trigger.closest("[inert]")).not.toBeNull();
    const columns = screen.getByRole("region", { name: /kanban columns/i });
    columns.focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(close);
    rerender(<KanbanOverlay workspaceId="w5" open={false} onClose={onClose} />);
    expect(document.querySelector("[aria-label='Kanban board']")).toBeNull();
    expect(trigger.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  test("Escape calls onClose", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => projection })));
    const onClose = vi.fn();
    render(<KanbanOverlay workspaceId="w5" open onClose={onClose} />);
    await waitFor(() => expect(screen.getByText("First card")).toBeInTheDocument());
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("renders in a body portal and stabilizes onClose across parent rerenders", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => projection })));
    const onClose = vi.fn();
    const { rerender } = render(<div id="app-root"><KanbanOverlay workspaceId="w5" open onClose={onClose} /></div>);
    await waitFor(() => expect(screen.getByText("First card")).toBeInTheDocument());
    const dialog = screen.getByRole("dialog", { name: /kanban board/i });
    expect(dialog.parentElement).toBe(document.body);
    const appRoot = document.getElementById("app-root")!;
    expect(appRoot.hasAttribute("inert")).toBe(false);
    const filter = document.querySelector(".kanban-columns") as HTMLElement;
    filter.focus();
    // Re-render with a new onClose identity; focus and inert are not torn down.
    const onClose2 = vi.fn();
    rerender(<div id="app-root"><KanbanOverlay workspaceId="w5" open onClose={onClose2} /></div>);
    expect(document.activeElement).toBe(filter);
    expect(appRoot.hasAttribute("inert")).toBe(false);
  });

  test("overlapping overlays do not clobber each other's background inertness", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => projection })));
    const { Sheet } = await import("./ui/sheet");
    const { rerender } = render(
      <>
        <div id="background-piece" />
        <KanbanOverlay workspaceId="w5" open onClose={vi.fn()} />
      </>,
    );
    await waitFor(() => expect(screen.getByText("First card")).toBeInTheDocument());
    const bg = document.getElementById("background-piece")!;
    rerender(
      <>
        <div id="background-piece" />
        <KanbanOverlay workspaceId="w5" open onClose={vi.fn()} />
        <Sheet open onClose={vi.fn()} title="Switch"><button type="button">inside</button></Sheet>
      </>,
    );
    expect(bg.closest("[inert]")).not.toBeNull();
    rerender(
      <>
        <div id="background-piece" />
        <KanbanOverlay workspaceId="w5" open onClose={vi.fn()} />
        <Sheet open={false} onClose={vi.fn()} title="Switch"><button type="button">inside</button></Sheet>
      </>,
    );
    // Closing only the Sheet must not clear inertness owned by Kanban.
    expect(bg.closest("[inert]")).not.toBeNull();
  });

});
