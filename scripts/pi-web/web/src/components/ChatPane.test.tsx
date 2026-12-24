import { readFileSync } from "node:fs";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChatPane } from "./ChatPane";
import { PaneStage } from "./PaneStage";
import type { WorkspacePane } from "../types";

const controls = {
  prompt: { allowed: true, reason: "" }, steer: { allowed: false, reason: "" }, answer: { allowed: false, reason: "" },
  cancel: { allowed: false, reason: "" }, abort: { allowed: false, reason: "" }, model: { allowed: true, reason: "" },
  thinking: { allowed: true, reason: "" }, start: { allowed: true, reason: "" }, stop: { allowed: true, reason: "" },
  forceClose: { allowed: true, reason: "" },
};

function pane(overrides: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    pane: "w5:p1", status: "idle", role: "parent", label: "parent", name: "", cwd: "C:\\Users\\diept\\.pi",
    sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\x.jsonl", pending: false, modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 }, controls, workspaceId: "w5", tabId: "w5:t1",
    kind: "pi", ...overrides,
  };
}

const transcriptPayload = {
  session: "C:\\Users\\diept\\.pi\\agent\\sessions\\x.jsonl",
  entries: [
    { kind: "message", ts: "2026-12-23T00:00:00.000Z", id: "e1", role: "user", text: "hello" },
    { kind: "message", ts: "2026-12-23T00:00:01.000Z", id: "e2", role: "assistant", text: "hi there" },
  ],
  compaction: -1,
  pending: false,
};

class FakeEventSource {
  static CLOSED = 2;
  readyState = 1;
  listeners = new Map<string, ((event: { data: string }) => void)[]>();
  static instances: FakeEventSource[] = [];
  constructor(public url: string, public opts: { withCredentials: boolean }) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, fn: (event: { data: string }) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  emit(name: string, data: unknown) {
    for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(data) });
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe("ChatPane", () => {
  test("fetches /api/transcript?session=<pane> and renders server entries only", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/transcript?session=w5%3Ap1") return { ok: true, status: 200, json: async () => transcriptPayload };
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(screen.getByText("hi there")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/transcript?session=w5%3Ap1", expect.objectContaining({ credentials: "same-origin" }));
    expect(FakeEventSource.instances[0]?.url).toBe("/api/events");
  });

  test("applies transcript.delta appends and ignores other panes", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => transcriptPayload })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());

    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p2", kind: "append", entries: [{ kind: "message", ts: "t", id: "x1", role: "user", text: "other pane" }], reset: false,
    });
    expect(screen.queryByText("other pane")).not.toBeInTheDocument();

    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e3", role: "user", text: "streamed" }], reset: false,
    });
    await waitFor(() => expect(screen.getByText("streamed")).toBeInTheDocument());
  });

  test("reset:true refetches the snapshot", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      return { ok: true, status: 200, json: async () => transcriptPayload };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(calls).toBe(1);

    FakeEventSource.instances[0]!.emit("transcript.delta", { pane: "w5:p1", kind: "rewrite", entries: [], reset: true });
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
  });

  test("renders the snapshot when EventSource is unavailable", async () => {
    // No EventSource stub: jsdom has none. The snapshot must still render.
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => transcriptPayload })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
  });

  test("fetch failure renders an error state, not a blank pane", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  });

  test("contains no transcript parser or unsafe HTML sink", () => {
    const src = readFileSync("src/components/ChatPane.tsx", "utf8");
    expect(src).not.toMatch(/parseTranscript|JSONL|dangerouslySetInnerHTML|innerHTML/);
    expect(src).toContain("/api/transcript?session=");
    expect(src).toContain("transcript.delta");
  });
});

describe("PaneStage kind authority", () => {
  test("kind pi renders ChatPane even when role is none; terminal keeps its placeholder; unknown keeps its state", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => transcriptPayload })));

    render(<PaneStage pane={pane({ role: "none" })} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(screen.queryByText(/Chat placeholder/)).not.toBeInTheDocument();

    cleanup();
    render(<PaneStage pane={pane({ kind: "terminal", role: "parent", label: "shell", sessionPath: "" })} />);
    expect(screen.getByLabelText("Terminal canvas")).toBeInTheDocument();
    expect(screen.queryByLabelText("Chat pane")).not.toBeInTheDocument();
    cleanup();

    render(<PaneStage pane={pane({ kind: "unknown", role: "parent", label: "mystery" })} />);
    expect(screen.getByLabelText("Unknown pane")).toBeInTheDocument();
  });
});
