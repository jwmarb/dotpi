import { afterEach, describe, expect, test, vi } from "vitest";
import { enrollFromHash, extractEnrollCode, stripEnrollHash } from "./enrollment";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("enroll hash handling", () => {
  test("extractEnrollCode decodes, and falls back to raw on malformed %", () => {
    expect(extractEnrollCode("#enroll=CODE")).toBe("CODE");
    expect(extractEnrollCode("#enroll=a%20b")).toBe("a b");
    expect(extractEnrollCode("#enroll=%")).toBe("%");
    expect(extractEnrollCode("#other")).toBeUndefined();
    expect(extractEnrollCode("")).toBeUndefined();
  });

  test("enrollFromHash strips before POST and reports success", async () => {
    const order: string[] = [];
    vi.spyOn(window.history, "replaceState").mockImplementation((_, __, url?: string | URL | null) => {
      order.push("strip");
      expect(String(url ?? "")).not.toContain("#enroll=");
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      order.push("fetch");
      expect(url).toBe("/api/enroll");
      expect(JSON.parse(init?.body as string)).toEqual({ code: "CODE" });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }));
    window.history.pushState(null, "", "/#enroll=CODE");
    await expect(enrollFromHash()).resolves.toBe("enrolled");
    expect(order).toEqual(["strip", "fetch"]);
  });

  test("malformed #enroll=% still strips and attempts, then reports failure without throwing", async () => {
    const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ error: "bad" }) })));
    window.history.pushState(null, "", "/#enroll=%");
    await expect(enrollFromHash()).resolves.toBe("failed");
    expect(replaceState).toHaveBeenCalled();
  });

  test("enrollFromHash is a no-op without a hash and swallows a throwing replaceState", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(enrollFromHash()).resolves.toBe("none");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.spyOn(window.history, "replaceState").mockImplementation(() => { throw new Error("blocked"); });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
    window.history.pushState(null, "", "/#enroll=CODE");
    await expect(enrollFromHash()).resolves.toBe("enrolled");
  });

  test("stripEnrollHash never throws when replaceState throws", () => {
    vi.spyOn(window.history, "replaceState").mockImplementation(() => { throw new Error("blocked"); });
    expect(() => stripEnrollHash()).not.toThrow();
  });
});
