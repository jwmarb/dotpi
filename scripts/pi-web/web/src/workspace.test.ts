import { describe, expect, test } from "vitest";
import type { WorkspacePayload, WorkspacePane } from "./types";
import { attentionEntries, cwdBasename, decodeRouteSegment, firstPaneInTab, groupRail, paneRoute, parsePaneRoute, routeState, selectInitialRoute } from "./workspace";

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
    pane({ pane: "w5:p99", tabId: "w5:t57", role: "child", ownerPane: "w5:p999", label: "orphan" }),
  ],
  workspaces: [{ workspaceId: "w5", number: 1, label: ".pi", focused: true, paneCount: 4, activeTabId: "w5:t57" }],
  tabs: [
    { tabId: "w5:t1", workspaceId: "w5", number: 1, label: "parent", focused: false, paneCount: 2 },
    { tabId: "w5:t57", workspaceId: "w5", number: 57, label: "worker sub-b545", focused: true, paneCount: 2 },
  ],
  focusedWorkspaceId: "w5",
  focusedTabId: "w5:t57",
  focusedPaneId: "w5:p65",
};

describe("paneRoute / selectInitialRoute", () => {
  test("paneRoute builds the /w/:workspaceId/t/:tabId/p/:paneId form", () => {
    expect(paneRoute({ workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p1" })).toBe("/w/w5/t/w5%3At1/p/w5%3Ap1");
  });

  test("/ selects the first available pane", () => {
    expect(selectInitialRoute(payload)).toBe("/w/w5/t/w5%3At1/p/w5%3Ap1");
  });
  test("selectInitialRoute returns undefined when there is no pane", () => {
    expect(selectInitialRoute({ panes: [] })).toBeUndefined();
  });
});

describe("routeState", () => {
  test("stale workspace returns stale-workspace and never a pane", () => {
    expect(routeState(payload, { workspaceId: "w9", tabId: "w9:t1", paneId: "w9:p1" })).toEqual({ error: "stale-workspace" });
  });

  test("stale tab returns stale-tab", () => {
    expect(routeState(payload, { workspaceId: "w5", tabId: "w5:t99", paneId: "w5:p1" })).toEqual({ error: "stale-tab" });
  });

  test("stale pane returns stale-pane", () => {
    expect(routeState(payload, { workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p99x" })).toEqual({ error: "stale-pane" });
  });

  test("a pane from another tab is stale-pane for this tab", () => {
    expect(routeState(payload, { workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p65" })).toEqual({ error: "stale-pane" });
  });

  test("a child route selects its actual tab and pane", () => {
    const result = routeState(payload, { workspaceId: "w5", tabId: "w5:t57", paneId: "w5:p65" });
    expect(result.pane?.pane).toBe("w5:p65");
    expect(result.pane?.tabId).toBe("w5:t57");
    expect(result.error).toBeUndefined();
  });

  test("an orphan selects its own pane, never its (missing) parent", () => {
    const result = routeState(payload, { workspaceId: "w5", tabId: "w5:t57", paneId: "w5:p99" });
    expect(result.pane?.pane).toBe("w5:p99");
    expect(result.pane?.pane).not.toBe("w5:p999");
  });
});

describe("cwdBasename / groupRail", () => {
  test("cwdBasename handles windows and posix paths", () => {
    expect(cwdBasename("C:\\Users\\diept\\.pi")).toBe(".pi");
    expect(cwdBasename("/home/user/project")).toBe("project");
    expect(cwdBasename("")).toBe("");
    expect(cwdBasename("/")).toBe("");
  });

  test("groupRail is workspace-scoped, per-tab, Pi/Terminals split, orphans separate", () => {
    const rail = groupRail(payload, "w5");
    expect(rail.tabs.map((t) => t.tab.tabId)).toEqual(["w5:t1", "w5:t57"]);
    const t1 = rail.tabs.find((t) => t.tab.tabId === "w5:t1")!;
    expect(t1.pi.map((p) => p.pane)).toEqual(["w5:p1"]);
    expect(t1.terminals.map((p) => p.pane)).toEqual(["w5:p61"]);
    expect(rail.orphans.map((p) => p.pane)).toEqual(["w5:p99"]);
    // The orphan is not duplicated into its tab's Pi Sessions group.
    const t57 = rail.tabs.find((t) => t.tab.tabId === "w5:t57")!;
    expect(t57.pi.map((p) => p.pane)).toEqual(["w5:p65"]);
    expect(groupRail(payload, "w9")).toEqual({ tabs: [], orphans: [] });
  });

  test("kind is authoritative: role none + kind pi is Pi-only, kind unknown is neither Pi nor terminal", () => {
    const kindPayload: WorkspacePayload = {
      panes: [
        pane({ pane: "w5:p10", tabId: "w5:t1", role: "none", kind: "pi", agentKind: "pi", label: "role-none pi" }),
        pane({ pane: "w5:p11", tabId: "w5:t1", role: "parent", kind: "unknown", label: "unknown" }),
        pane({ pane: "w5:p12", tabId: "w5:t1", role: "none", kind: "terminal", label: "term" }),
      ],
      tabs: [{ tabId: "w5:t1", workspaceId: "w5", focused: true }],
    };
    const rail = groupRail(kindPayload, "w5");
    expect(rail.tabs[0]!.pi.map((p) => p.pane)).toEqual(["w5:p10"]);
    expect(rail.tabs[0]!.terminals.map((p) => p.pane)).toEqual(["w5:p12"]);
    expect(rail.tabs[0]!.unknown.map((p) => p.pane)).toEqual(["w5:p11"]);
  });

  test("attentionEntries rolls pending children up to their parent with a reason", () => {
    const entries = attentionEntries({
      panes: [
        pane({ pane: "w5:p1", pending: false }),
        pane({ pane: "w5:p65", tabId: "w5:t57", role: "child", ownerPane: "w5:p1", pending: true }),
        pane({ pane: "w5:p2", tabId: "w5:t1", role: "parent", pending: true }),
      ],
    });
    expect(entries).toEqual([
      { pane: expect.objectContaining({ pane: "w5:p1" }), via: "child", pendingChildren: 1 },
      { pane: expect.objectContaining({ pane: "w5:p2" }), via: "self", pendingChildren: 0 },
    ]);
  });
});

describe("route encoding and workspace-aware first pane", () => {
  test("paneRoute percent-encodes each segment and round-trips through parsePaneRoute", () => {
    const route = { workspaceId: "w 5", tabId: "w5:t/1", paneId: "w5:p 1" };
    expect(paneRoute(route)).toBe("/w/w%205/t/w5%3At%2F1/p/w5%3Ap%201");
    expect(parsePaneRoute(paneRoute(route))).toEqual(route);
    expect(parsePaneRoute("/w/w5/t/w5:t1/p/w5:p1")).toEqual({ workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p1" });
    expect(parsePaneRoute("/nope")).toBeUndefined();
  });

  test("decodeRouteSegment decodes and falls back to raw on malformed input", () => {
    expect(decodeRouteSegment("w5%3At1")).toBe("w5:t1");
    expect(decodeRouteSegment("%bad")).toBe("%bad");
  });

  test("literal %2F in a raw herdr id round-trips through exactly one decode", () => {
    const route = { workspaceId: "w5", tabId: "w5%2Ft1", paneId: "w5%2Fp1" };
    expect(paneRoute(route)).toBe("/w/w5/t/w5%252Ft1/p/w5%252Fp1");
    expect(parsePaneRoute(paneRoute(route))).toEqual(route);
  });

  test("parsePaneRoute accepts optional trailing slash(es) like router end matching", () => {
    expect(parsePaneRoute("/w/w5/t/w5%3At1/p/w5%3Ap1/")).toEqual({ workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p1" });
    expect(parsePaneRoute("/w/w5/t/w5%3At1/p/w5%3Ap1//")).toEqual({ workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p1" });
    expect(parsePaneRoute("/w/w5/t/w5:t1/p")).toBeUndefined();
    expect(parsePaneRoute("/w//t/w5:t1/p/w5:p1")).toBeUndefined();
  });

  test("parsePaneRoute matches route literals case-insensitively while preserving id case", () => {
    expect(parsePaneRoute("/W/w5/T/w5%3At1/P/w5%3Ap1")).toEqual({ workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p1" });
    expect(parsePaneRoute("/w/W5/t/W5%3At1/p/W5%3Ap1/")).toEqual({ workspaceId: "W5", tabId: "W5:t1", paneId: "W5:p1" });
  });

  test("firstPaneInTab is workspace-aware when tabIds collide", () => {
    const two: WorkspacePayload = {
      panes: [
        pane({ pane: "w5:p1", workspaceId: "w5", tabId: "shared" }),
        pane({ pane: "w6:p1", workspaceId: "w6", tabId: "shared" }),
      ],
    };
    expect(firstPaneInTab(two, "w6", "shared")?.pane).toBe("w6:p1");
    expect(firstPaneInTab(two, "w5", "shared")?.pane).toBe("w5:p1");
  });
});
