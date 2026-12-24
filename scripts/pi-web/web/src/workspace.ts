/**
 * Pure routing / rail helpers over the `/api/workspaces` payload.
 *
 * Stale identifiers are reported, never repaired by redirecting to a
 * parent or first pane — the shell renders an actionable empty state.
 */
import type { SnapshotTab, WorkspacePayload, WorkspacePane, WorkspaceRoute } from "./types";

export function decodeRouteSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parsePaneRoute(path: string): WorkspaceRoute | undefined {
  // Match the installed router's end-matching for `/w/:workspaceId/t/:tabId/p/:paneId`:
  // case-insensitive literals and zero-or-more trailing slashes (`\/*$`,
  // @remix-run/router compilePath). Each segment is decoded exactly once, so a
  // literal `%2F` in a raw id (encoded as `%252F`) survives as `%2F`.
  const m = /^\/w\/([^/]+)\/t\/([^/]+)\/p\/([^/]+)\/*$/i.exec(path);
  if (!m) return undefined;
  return { workspaceId: decodeRouteSegment(m[1]!), tabId: decodeRouteSegment(m[2]!), paneId: decodeRouteSegment(m[3]!) };
}

export function paneRoute(route: WorkspaceRoute): string {
  return `/w/${encodeURIComponent(route.workspaceId)}/t/${encodeURIComponent(route.tabId)}/p/${encodeURIComponent(route.paneId)}`;
}

export function paneRouteFor(pane: WorkspacePane): string {
  return paneRoute({ workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.pane });
}
export function selectInitialRoute(payload: WorkspacePayload): string | undefined {
  const first = payload.panes[0];
  return first ? paneRouteFor(first) : undefined;
}

export function routeState(
  payload: WorkspacePayload,
  route: WorkspaceRoute,
): { pane?: WorkspacePane; error?: "stale-workspace" | "stale-tab" | "stale-pane" } {
  const knownWorkspaces = payload.workspaces?.length
    ? new Set(payload.workspaces.map((w) => w.workspaceId))
    : new Set(payload.panes.map((p) => p.workspaceId));
  if (!knownWorkspaces.has(route.workspaceId)) return { error: "stale-workspace" };

  const knownTabs = payload.tabs?.length
    ? payload.tabs.filter((t) => t.workspaceId === route.workspaceId).map((t) => t.tabId)
    : [...new Set(payload.panes.filter((p) => p.workspaceId === route.workspaceId).map((p) => p.tabId))];
  if (!knownTabs.includes(route.tabId)) return { error: "stale-tab" };

  const pane = payload.panes.find(
    (p) => p.pane === route.paneId && p.workspaceId === route.workspaceId && p.tabId === route.tabId,
  );
  if (!pane) return { error: "stale-pane" };
  return { pane };
}

export function tabsForWorkspace(payload: WorkspacePayload, workspaceId: string): SnapshotTab[] {
  if (payload.tabs?.length) return payload.tabs.filter((t) => t.workspaceId === workspaceId);
  const seen = new Map<string, SnapshotTab>();
  for (const p of payload.panes) {
    if (p.workspaceId === workspaceId && !seen.has(p.tabId)) {
      seen.set(p.tabId, { tabId: p.tabId, workspaceId, focused: false });
    }
  }
  return [...seen.values()];
}

export function firstPaneInTab(payload: WorkspacePayload, workspaceId: string, tabId: string): WorkspacePane | undefined {
  return payload.panes.find((p) => p.workspaceId === workspaceId && p.tabId === tabId);
}

export function firstPaneInWorkspace(payload: WorkspacePayload, workspaceId: string): WorkspacePane | undefined {
  return payload.panes.find((p) => p.workspaceId === workspaceId);
}

export function cwdBasename(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

export function isOrphan(pane: WorkspacePane, panes: readonly WorkspacePane[]): boolean {
  if (pane.role !== "child") return false;
  const parentIds = new Set(panes.filter((p) => p.role === "parent").map((p) => p.pane));
  return !pane.ownerPane || !parentIds.has(pane.ownerPane);
}

export interface RailTabSection {
  tab: SnapshotTab;
  pi: WorkspacePane[];
  terminals: WorkspacePane[];
  unknown: WorkspacePane[];
}

export interface RailGroups {
  tabs: RailTabSection[];
  orphans: WorkspacePane[];
}

export function groupRail(payload: WorkspacePayload, workspaceId: string): RailGroups {
  const scoped = payload.panes.filter((p) => p.workspaceId === workspaceId);
  const orphanIds = new Set(scoped.filter((p) => isOrphan(p, payload.panes)).map((p) => p.pane));
  const tabs = tabsForWorkspace(payload, workspaceId).map((tab) => {
    const inTab = scoped.filter((p) => p.tabId === tab.tabId && !orphanIds.has(p.pane));
    return {
      tab,
      pi: inTab.filter((p) => p.kind === "pi"),
      terminals: inTab.filter((p) => p.kind === "terminal"),
      unknown: inTab.filter((p) => p.kind === "unknown"),
    };
  });
  return { tabs, orphans: scoped.filter((p) => orphanIds.has(p.pane)) };
}

export interface AttentionEntry {
  pane: WorkspacePane;
  via: "self" | "child";
  pendingChildren: number;
}

/** Parents awaiting attention, children rolled up — mirrors the legacy bell. */
export function attentionEntries(payload: WorkspacePayload): AttentionEntry[] {
  const entries: AttentionEntry[] = [];
  for (const parent of payload.panes.filter((p) => p.role === "parent")) {
    const pendingChildren = payload.panes.filter((c) => c.pending && c.role === "child" && c.ownerPane === parent.pane).length;
    if (parent.pending) entries.push({ pane: parent, via: "self", pendingChildren });
    else if (pendingChildren > 0) entries.push({ pane: parent, via: "child", pendingChildren });
  }
  return entries;
}

/** Parents only, children rolled up — mirrors the legacy bell count. */
export function attentionCount(payload: WorkspacePayload): number {
  return attentionEntries(payload).length;
}

export function pendingParents(payload: WorkspacePayload): WorkspacePane[] {
  return attentionEntries(payload).map((entry) => entry.pane);
}
