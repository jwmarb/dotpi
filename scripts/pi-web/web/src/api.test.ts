import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, api, openEventStream } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api", () => {
  test("fetches same-origin with credentials and returns parsed JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ panes: [] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(api("/api/workspaces")).resolves.toEqual({ panes: [] });
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces", expect.objectContaining({ credentials: "same-origin" }));
    // No token ever rides in the URL.
    expect(fetchMock.mock.calls[0][0]).toBe("/api/workspaces");
  });

  test("throws ApiError with status 401 on unauthorized", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "unauthorized" }) }),
    );
    await expect(api("/api/workspaces")).rejects.toMatchObject({ status: 401 });
    try {
      await api("/api/workspaces");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
    }
  });

  test("forwards method and JSON body unchanged", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", fetchMock);
    await api("/api/enroll", { method: "POST", body: JSON.stringify({ code: "CODE" }) });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/enroll",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ code: "CODE" }) }),
    );
  });
});

describe("openEventStream", () => {
  test("opens /api/events with credentials and dispatches parsed events", () => {
    let instance: FakeEventSource | undefined;
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      listeners = new Map<string, ((event: { data: string }) => void)[]>();
      constructor(public url: string, public opts: { withCredentials: boolean }) {
        instance = this;
      }
      addEventListener(name: string, fn: (event: { data: string }) => void) {
        const list = this.listeners.get(name) ?? [];
        list.push(fn);
        this.listeners.set(name, list);
      }
      emit(name: string, data: unknown) {
        for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(data) });
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    const seen: unknown[] = [];
    const source = openEventStream({ herdr: (data) => seen.push(data) }, () => {});
    expect(instance?.url).toBe("/api/events");
    expect(instance?.opts).toEqual({ withCredentials: true });
    instance!.emit("herdr", { event: "pane_closed" });
    expect(seen).toEqual([{ event: "pane_closed" }]);
    expect(source).toBe(instance);
  });

  test("calls onUnauthorized when the stream closes", () => {
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 2;
      addEventListener(name: string, fn: (event: unknown) => void) {
        if (name === "error") fn({});
      }
      close() {}
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    const onUnauthorized = vi.fn();
    openEventStream({}, onUnauthorized);
    expect(onUnauthorized).toHaveBeenCalled();
  });

  test("openEventStream marks pre-ready frames replayed and resets on reconnect", () => {
    let instance: FakeEventSource | undefined;
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      listeners = new Map<string, ((event: { data: string }) => void)[]>();
      constructor(public url: string, public opts: { withCredentials: boolean }) {
        instance = this;
      }
      addEventListener(name: string, fn: (event: { data: string }) => void) {
        const list = this.listeners.get(name) ?? [];
        list.push(fn);
        this.listeners.set(name, list);
      }
      emit(name: string, data: unknown) {
        for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(data) });
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    const seen: Array<[unknown, { replay: boolean }]> = [];
    openEventStream({ herdr: (data, meta) => seen.push([data, meta]) }, () => {});
    instance!.emit("open", {});
    instance!.emit("herdr", { event: "pre-ready" });
    instance!.emit("ready", {});
    instance!.emit("herdr", { event: "live" });
    instance!.emit("error", {});
    instance!.emit("open", {});
    instance!.emit("herdr", { event: "pre-ready-again" });
    expect(seen).toEqual([
      [{ event: "pre-ready" }, { replay: true }],
      [{ event: "live" }, { replay: false }],
      [{ event: "pre-ready-again" }, { replay: true }],
    ]);
  });
});
