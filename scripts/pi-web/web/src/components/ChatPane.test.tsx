import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  static order: string[] = [];
  constructor(public url: string, public opts: { withCredentials: boolean }) {
    FakeEventSource.order.push("source");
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
  FakeEventSource.order = [];
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function payloadWith(entries: unknown[], pending = false, compaction = -1) {
  return { session: "C:\\Users\\diept\\.pi\\agent\\sessions\\x.jsonl", entries, compaction, pending };
}

function setScroll(el: HTMLElement, scrollTop: number, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(el, "scrollTop", { value: scrollTop, configurable: true, writable: true });
  Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
}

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

  test("opens the event stream before requesting the initial snapshot", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => {
      FakeEventSource.order.push("fetch");
      return { ok: true, status: 200, json: async () => transcriptPayload };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(FakeEventSource.order).toEqual(["source", "fetch"]);
  });

  test("HTTP 200 error payload shows an alert and Retry, never iterating undefined entries", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ error: "not-found", session: "w5:p1" }) })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    expect(screen.queryByText("hello")).not.toBeInTheDocument();
  });

  test("malformed entry payloads show an alert and Retry instead of rendering bad entries", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => payloadWith([{ kind: "message", ts: "t", id: "bad" }]) })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  test("non-finite numeric durationMs renders instead of invalidating the snapshot", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => payloadWith([
      { kind: "message", ts: "t", id: "e1", role: "user", text: "non-finite-message", durationMs: Infinity },
      { kind: "tool_result", ts: "t", id: "r1", toolCallId: "c1", toolName: "bash", content: "non-finite-result", durationMs: NaN },
    ]) })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("non-finite-message")).toBeInTheDocument());
    expect(screen.getByText(/non-finite-result/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("deferred initial snapshot with an early append renders both once, in order", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const initial = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    vi.stubGlobal("fetch", vi.fn(() => initial.promise));
    render(<ChatPane pane={pane()} />);
    expect(FakeEventSource.instances).toHaveLength(1);
    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e3", role: "user", text: "streamed-early" }], reset: false,
    });
    initial.resolve({ ok: true, status: 200, json: async () => transcriptPayload });
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("streamed-early")).toBeInTheDocument());
    expect(screen.getAllByText("streamed-early")).toHaveLength(1);
    expect(document.body.innerHTML.indexOf("hello")).toBeLessThan(document.body.innerHTML.indexOf("streamed-early"));
  });

  test("reset followed by failed refetch and another append keeps Retry and does not apply the append", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, json: async () => transcriptPayload };
      return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    FakeEventSource.instances[0]!.emit("transcript.delta", { pane: "w5:p1", kind: "rewrite", entries: [], reset: true });
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(calls).toBe(2);
    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e9", role: "user", text: "should-buffer" }], reset: false,
    });
    expect(screen.queryByText("should-buffer")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  test("fetch failure then Retry success clears the alert and renders valid entries", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
      return { ok: true, status: 200, json: async () => transcriptPayload };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("SSE error followed by valid deltas clears the error and deltas survive", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => transcriptPayload })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    const source = FakeEventSource.instances[0]!;
    source.readyState = FakeEventSource.CLOSED;
    source.emit("error", {});
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    source.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e3", role: "user", text: "after-error" }], reset: false,
    });
    await waitFor(() => expect(screen.getByText("after-error")).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("same-pane reset and Retry with follow:false keeps Jump to latest visible", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      return { ok: true, status: 200, json: async () => transcriptPayload };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    const scroller = screen.getByLabelText("Transcript") as HTMLElement;
    setScroll(scroller, 0, 1000, 200);
    fireEvent.scroll(scroller);
    await waitFor(() => expect(screen.getByRole("button", { name: /jump to latest/i })).toBeInTheDocument());
    FakeEventSource.instances[0]!.emit("transcript.delta", { pane: "w5:p1", kind: "rewrite", entries: [], reset: true });
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /jump to latest/i })).toBeInTheDocument();
    // Now exercise an actual Retry, still with follow:false: an SSE close
    // makes Retry available, and the Retry refetch must also preserve follow.
    const source = FakeEventSource.instances[0]!;
    source.readyState = FakeEventSource.CLOSED;
    source.emit("error", {});
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /jump to latest/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(calls).toBe(3));
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /jump to latest/i })).toBeInTheDocument();
  });

  test("same pane id with a new sessionPath discards late old fetches and events", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const oldFetch = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let calls = 0;
    const newPayload = payloadWith([{ kind: "message", ts: "t", id: "n1", role: "user", text: "new-session" }]);
    vi.stubGlobal("fetch", vi.fn(() => {
      calls++;
      if (calls === 1) return oldFetch.promise;
      return Promise.resolve({ ok: true, status: 200, json: async () => newPayload });
    }));
    const { rerender } = render(<ChatPane pane={pane({ sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\x.jsonl" })} />);
    rerender(<ChatPane pane={pane({ sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\y.jsonl" })} />);
    await waitFor(() => expect(screen.getByText("new-session")).toBeInTheDocument());
    expect(FakeEventSource.instances).toHaveLength(2);
    oldFetch.resolve({ ok: true, status: 200, json: async () => transcriptPayload });
    await waitFor(() => expect(screen.getByText("new-session")).toBeInTheDocument());
    expect(screen.queryByText("hello")).not.toBeInTheDocument();
    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "stale", role: "user", text: "stale-old" }], reset: false,
    });
    expect(screen.queryByText("stale-old")).not.toBeInTheDocument();
    FakeEventSource.instances[1]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "ng1", role: "user", text: "new-gen" }], reset: false,
    });
    await waitFor(() => expect(screen.getByText("new-gen")).toBeInTheDocument());
  });

  test("legacy append without a delta causes exactly one additional snapshot and renders its entries", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, json: async () => transcriptPayload };
      return { ok: true, status: 200, json: async () => payloadWith([
        { kind: "message", ts: "t", id: "e1", role: "user", text: "hello" },
        { kind: "message", ts: "t", id: "e4", role: "user", text: "appended-entry" },
      ]) };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    FakeEventSource.instances[0]!.emit("append", { pane: "w5:p1", kind: "append" });
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(screen.getByText("appended-entry")).toBeInTheDocument());
    expect(calls).toBe(2);
  });

  test("a valid delta followed by its legacy append does not double-fetch", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      return { ok: true, status: 200, json: async () => transcriptPayload };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e3", role: "user", text: "delta-entry" }], reset: false,
    });
    await waitFor(() => expect(screen.getByText("delta-entry")).toBeInTheDocument());
    FakeEventSource.instances[0]!.emit("append", { pane: "w5:p1", kind: "append" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
  });

  test("a duplicate (already-present) delta followed by its legacy append does not fetch", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      return { ok: true, status: 200, json: async () => transcriptPayload };
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    // e1 is already present in the snapshot, so applyTranscriptDelta is a
    // no-op for this replayed duplicate. The paired legacy append must still
    // be credited, not treated as uncredited growth.
    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e1", role: "user", text: "hello" }], reset: false,
    });
    FakeEventSource.instances[0]!.emit("append", { pane: "w5:p1", kind: "append" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    expect(screen.getAllByText("hello")).toHaveLength(1);
  });

  test("reset plus append while refetch is deferred causes no parallel or duplicate follow-up", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const refetch = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      calls++;
      if (calls === 1) return Promise.resolve({ ok: true, status: 200, json: async () => transcriptPayload });
      return refetch.promise;
    }));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    FakeEventSource.instances[0]!.emit("transcript.delta", { pane: "w5:p1", kind: "rewrite", entries: [], reset: true });
    await waitFor(() => expect(calls).toBe(2));
    FakeEventSource.instances[0]!.emit("append", { pane: "w5:p1", kind: "append" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(2);
    refetch.resolve({ ok: true, status: 200, json: async () => transcriptPayload });
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    expect(calls).toBe(2);
  });

  test("questionnaire tool_result refreshes pending from the server and completes the tool card", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const questionnaireCall = { kind: "message", ts: "t", id: "m1", role: "assistant", toolCalls: [{ id: "c1", name: "questionnaire", arguments: { questions: [{ label: "Direction" }] } }] };
    const resultEntry = { kind: "tool_result", ts: "t", id: "r1", toolCallId: "c1", content: "answered", durationMs: 12 };
    const refresh = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      calls++;
      if (calls === 1) return Promise.resolve({ ok: true, status: 200, json: async () => payloadWith([questionnaireCall], true) });
      return refresh.promise;
    }));
    render(<ChatPane pane={pane({ pending: true })} />);
    await waitFor(() => expect(screen.getByText(/waiting for your answer/i)).toBeInTheDocument());
    expect(document.querySelector('[data-state="pending"]')).not.toBeNull();
    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [resultEntry], reset: false,
    });
    await waitFor(() => expect(calls).toBe(2));
    refresh.resolve({ ok: true, status: 200, json: async () => payloadWith([questionnaireCall, resultEntry], false) });
    await waitFor(() => expect(document.querySelector('[data-state="done"]')).not.toBeNull());
    expect(screen.queryByText(/waiting for your answer/i)).not.toBeInTheDocument();
  });

  test("pending:false questionnaire tool_result refreshes via the questionnaire-ID predicate", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    // pending is false throughout, so mayChangePending cannot return early
    // on currentlyPending: only matching the result's toolCallId against a
    // questionnaire call in the current snapshot can trigger the refresh.
    const questionnaireCall = { kind: "message", ts: "t", id: "m1", role: "assistant", toolCalls: [{ id: "c1", name: "questionnaire", arguments: { questions: [{ label: "Direction" }] } }] };
    const resultEntry = { kind: "tool_result", ts: "t", id: "r1", toolCallId: "c1", content: "answered", durationMs: 12 };
    const refresh = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      calls++;
      if (calls === 1) return Promise.resolve({ ok: true, status: 200, json: async () => payloadWith([questionnaireCall], false) });
      return refresh.promise;
    }));
    render(<ChatPane pane={pane({ pending: false })} />);
    await waitFor(() => expect(document.querySelector('[data-state="pending"]')).not.toBeNull());
    expect(screen.queryByText(/waiting for your answer/i)).not.toBeInTheDocument();
    FakeEventSource.instances[0]!.emit("transcript.delta", {
      pane: "w5:p1", kind: "append", entries: [resultEntry], reset: false,
    });
    await waitFor(() => expect(calls).toBe(2));
    refresh.resolve({ ok: true, status: 200, json: async () => payloadWith([questionnaireCall, resultEntry], false) });
    await waitFor(() => expect(document.querySelector('[data-state="done"]')).not.toBeNull());
    expect(screen.queryByText(/waiting for your answer/i)).not.toBeInTheDocument();
    expect(calls).toBe(2);
  });

  test("capped snapshot without a marker reaches Transcript as a before-window compaction", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => payloadWith([
      { kind: "message", ts: "t", id: "e1", role: "user", text: "before" },
      { kind: "message", ts: "t", id: "e2", role: "user", text: "after" },
    ], false, 5) })));
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("before")).toBeInTheDocument());
    expect(screen.getByRole("separator", { name: /compaction boundary/i })).toBeInTheDocument();
    expect(screen.getByText("after")).toBeInTheDocument();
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

const workingControlsForChat = {
  ...controls,
  prompt: { allowed: false, reason: "the composer is busy mid-run — steer a follow-up instead, or abort the turn" },
  abort: { allowed: true, reason: "interrupt the current turn (Esc = app.interrupt)" },
  model: { allowed: false, reason: "model switch is disabled mid-run — the composer is busy" },
  thinking: { allowed: false, reason: "thinking switch is disabled mid-run" },
};
function workingRow(overrides: Partial<WorkspacePane> = {}): WorkspacePane {
  return pane({ status: "working", controls: workingControlsForChat, ...overrides });
}

describe("ChatPane + Composer integration", () => {
  test("refused control shows exact 409 reason, local workspace refresh updates only composer controls, transcript unchanged", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let transcriptCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/transcript")) { transcriptCalls++; return { ok: true, status: 200, json: async () => transcriptPayload }; }
      if (url === "/api/prompt") return { ok: false, status: 409, json: async () => ({ error: "control-not-allowed", control: "prompt", reason: "the composer is busy mid-run — steer a follow-up instead, or abort the turn" }) };
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => ({ panes: [workingRow()] }) };
      return { ok: false, status: 404, json: async () => ({ error: "not-found" }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText("Prompt"), "hello");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(screen.getAllByText("the composer is busy mid-run — steer a follow-up instead, or abort the turn").length).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(screen.getByRole("button", { name: /^abort$/i })).not.toBeDisabled());
    expect(screen.getAllByText("hello").length).toBeGreaterThanOrEqual(1);
    // The only alert is the composer's local control error; the transcript error stays null.
    expect(transcriptCalls).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  test("success stale-control refresh uses exact identity only, no extra EventSource or transcript fetch", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let transcriptCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/transcript")) { transcriptCalls++; return { ok: true, status: 200, json: async () => transcriptPayload }; }
      if (url === "/api/prompt") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => ({ panes: [
        pane({ pane: "w5:p2", sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\other.jsonl" }),
        workingRow({ sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\different.jsonl" }),
        workingRow(),
      ] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText("Prompt"), "hi");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^abort$/i })).not.toBeDisabled());
    expect(screen.getByRole("button", { name: /^send$/i })).toBeDisabled();
    expect(transcriptCalls).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  test("no-match workspace refresh preserves composer controls and transcript", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/transcript")) return { ok: true, status: 200, json: async () => transcriptPayload };
      if (url === "/api/prompt") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => ({ panes: [pane({ pane: "w5:p2", sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\other.jsonl" })] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText("Prompt"), "hi");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/workspaces", expect.anything()));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("button", { name: /^abort$/i })).toBeDisabled();
    expect(screen.queryByText("the composer is busy mid-run — steer a follow-up instead, or abort the turn")).not.toBeInTheDocument();
    expect(screen.getByText("hello")).toBeInTheDocument();
  });

  test("deferred old-identity workspace response after sessionPath change is discarded", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const workspaceDeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let transcriptCalls = 0;
    const newPayload = payloadWith([{ kind: "message", ts: "t", id: "n1", role: "user", text: "new-session" }]);
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.startsWith("/api/transcript")) {
        transcriptCalls++;
        return Promise.resolve({ ok: true, status: 200, json: async () => transcriptCalls === 1 ? transcriptPayload : newPayload });
      }
      if (url === "/api/prompt") return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
      if (url === "/api/workspaces") return workspaceDeferred.promise;
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    }));
    const { rerender } = render(<ChatPane pane={pane()} />);
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText("Prompt"), "hi");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await new Promise((r) => setTimeout(r, 20));
    rerender(<ChatPane pane={pane({ sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\y.jsonl" })} />);
    await waitFor(() => expect(screen.getByText("new-session")).toBeInTheDocument());
    workspaceDeferred.resolve({ ok: true, status: 200, json: async () => ({ panes: [workingRow()] }) });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole("button", { name: /^abort$/i })).toBeDisabled();
    expect(screen.queryByText("hello")).not.toBeInTheDocument();
  });

  test("composer open during deferred snapshot: catalog activity does not alter delta ordering", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const initial = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let transcriptCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url.startsWith("/api/transcript")) { transcriptCalls++; return initial.promise; }
      if (url === "/api/catalog/completions") return Promise.resolve({ ok: true, status: 200, json: async () => ({ commands: [{ kind: "command", name: "fake", description: "Fake", insertText: "/fake " }], skills: [] }) });
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    }));
    render(<ChatPane pane={pane()} />);
    FakeEventSource.instances[0]!.emit("transcript.delta", { pane: "w5:p1", kind: "append", entries: [{ kind: "message", ts: "t", id: "e3", role: "user", text: "streamed-early" }], reset: false });
    await userEvent.type(screen.getByLabelText("Prompt"), "/f");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    initial.resolve({ ok: true, status: 200, json: async () => transcriptPayload });
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("streamed-early")).toBeInTheDocument());
    expect(document.body.innerHTML.indexOf("hello")).toBeLessThan(document.body.innerHTML.indexOf("streamed-early"));
    expect(transcriptCalls).toBe(1);
  });

  const pendingControlsForChat = {
    ...controls,
    prompt: { allowed: false, reason: "a questionnaire owns this pane" },
    answer: { allowed: true, reason: "answer the pending questionnaire" },
    cancel: { allowed: true, reason: "cancel the pending questionnaire" },
    model: { allowed: false, reason: "a questionnaire owns this pane" },
    thinking: { allowed: false, reason: "a questionnaire owns this pane" },
  };
  const questionnaireEntry = {
    kind: "message", ts: "t", id: "m1", role: "assistant",
    toolCalls: [{ id: "c1", name: "questionnaire", arguments: { questions: [
      { id: "direction", label: "Direction", options: [{ value: "a", label: "Alpha" }], allowOther: true },
      { id: "prio", label: "Priority", options: [{ value: "hi", label: "High" }], allowOther: false },
    ] } }],
  };

  test("current-generation answer success refreshes transcript exactly once", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let transcriptCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/transcript")) { transcriptCalls++; return { ok: true, status: 200, json: async () => payloadWith([questionnaireEntry], true) }; }
      if (url === "/api/answer") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => ({ panes: [pane({ pending: true, controls: pendingControlsForChat })] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatPane pane={pane({ pending: true, controls: pendingControlsForChat })} />);
    await waitFor(() => expect(screen.getByRole("radio", { name: /Alpha/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("radio", { name: /Alpha/i }));
    await userEvent.click(screen.getByRole("radio", { name: /High/i }));
    await userEvent.click(screen.getByRole("button", { name: /^answer$/i }));
    await waitFor(() => expect(transcriptCalls).toBe(2));
    expect(fetchMock).toHaveBeenCalledWith("/api/answer", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1", answers: [{ option: 0 }, { option: 0 }] }) }));
    await new Promise((r) => setTimeout(r, 20));
    expect(transcriptCalls).toBe(2);
  });

  test("current-generation cancel success refreshes transcript exactly once", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    let transcriptCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/transcript")) { transcriptCalls++; return { ok: true, status: 200, json: async () => payloadWith([questionnaireEntry], true) }; }
      if (url === "/api/cancel") return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === "/api/workspaces") return { ok: true, status: 200, json: async () => ({ panes: [pane({ pending: true, controls: pendingControlsForChat })] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatPane pane={pane({ pending: true, controls: pendingControlsForChat })} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^cancel questionnaire$/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /^cancel questionnaire$/i }));
    await userEvent.click(within(screen.getByRole("dialog", { name: "Cancel the questionnaire?" })).getByRole("button", { name: /^cancel questionnaire$/i }));
    await waitFor(() => expect(transcriptCalls).toBe(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(transcriptCalls).toBe(2);
  });

  test("old-generation deferred answer cannot refresh a new sessionPath generation", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const answerDeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let transcriptCalls = 0;
    const newPayload = payloadWith([{ kind: "message", ts: "t", id: "n1", role: "user", text: "new-session" }], false);
    const fetchMock = vi.fn((url: string) => {
      if (url.startsWith("/api/transcript")) {
        transcriptCalls++;
        return Promise.resolve({ ok: true, status: 200, json: async () => transcriptCalls === 1 ? payloadWith([questionnaireEntry], true) : newPayload });
      }
      if (url === "/api/answer") return answerDeferred.promise;
      if (url === "/api/workspaces") return Promise.resolve({ ok: true, status: 200, json: async () => ({ panes: [pane({ pending: true, controls: pendingControlsForChat })] }) });
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<ChatPane pane={pane({ pending: true, controls: pendingControlsForChat })} />);
    await waitFor(() => expect(screen.getByRole("radio", { name: /Alpha/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("radio", { name: /Alpha/i }));
    await userEvent.click(screen.getByRole("radio", { name: /High/i }));
    await userEvent.click(screen.getByRole("button", { name: /^answer$/i }));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/answer")).toHaveLength(1);
    rerender(<ChatPane pane={pane({ sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\y.jsonl", pending: false })} />);
    await waitFor(() => expect(screen.getByText("new-session")).toBeInTheDocument());
    expect(transcriptCalls).toBe(2);
    answerDeferred.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await new Promise((r) => setTimeout(r, 30));
    expect(transcriptCalls).toBe(2);
    expect(screen.getByText("new-session")).toBeInTheDocument();
  });

  test("old-generation deferred cancel cannot refresh a new sessionPath generation", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const cancelDeferred = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let transcriptCalls = 0;
    const newPayload = payloadWith([{ kind: "message", ts: "t", id: "n1", role: "user", text: "new-session" }], false);
    const fetchMock = vi.fn((url: string) => {
      if (url.startsWith("/api/transcript")) {
        transcriptCalls++;
        return Promise.resolve({ ok: true, status: 200, json: async () => transcriptCalls === 1 ? payloadWith([questionnaireEntry], true) : newPayload });
      }
      if (url === "/api/cancel") return cancelDeferred.promise;
      if (url === "/api/workspaces") return Promise.resolve({ ok: true, status: 200, json: async () => ({ panes: [pane({ pending: true, controls: pendingControlsForChat })] }) });
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<ChatPane pane={pane({ pending: true, controls: pendingControlsForChat })} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^cancel questionnaire$/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /^cancel questionnaire$/i }));
    await userEvent.click(within(screen.getByRole("dialog", { name: "Cancel the questionnaire?" })).getByRole("button", { name: /^cancel questionnaire$/i }));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/cancel")).toHaveLength(1);
    rerender(<ChatPane pane={pane({ sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\y.jsonl", pending: false })} />);
    await waitFor(() => expect(screen.getByText("new-session")).toBeInTheDocument());
    expect(transcriptCalls).toBe(2);
    cancelDeferred.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await new Promise((r) => setTimeout(r, 30));
    expect(transcriptCalls).toBe(2);
    expect(screen.getByText("new-session")).toBeInTheDocument();
  });
});
