/**
 * Pure routing / rail helpers over the `/api/workspaces` payload.
 *
 * Stale identifiers are reported, never repaired by redirecting to a
 * parent or first pane — the shell renders an actionable empty state.
 */
import type { SnapshotTab, WorkspacePayload, WorkspacePane, WorkspaceRoute } from "./types";

export function paneRoute(route: WorkspaceRoute): string {
  return `/w/${route.workspaceId}/t/${route.tabId}/p/${route.paneId}`;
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

export function firstPaneInTab(payload: WorkspacePayload, tabId: string): WorkspacePane | undefined {
  return payload.panes.find((p) => p.tabId === tabId);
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
      pi: inTab.filter((p) => p.kind === "pi" || (p.kind === "unknown" && p.role !== "none")),
      terminals: inTab.filter((p) => p.kind === "terminal" || p.role === "none"),
    };
  });
  return { tabs, orphans: scoped.filter((p) => orphanIds.has(p.pane)) };
}

/** Parents only, children rolled up — mirrors the legacy bell count. */
export function attentionCount(payload: WorkspacePayload): number {
  return pendingParents(payload).length;
}

export function pendingParents(payload: WorkspacePayload): WorkspacePane[] {
  const parents = payload.panes.filter((p) => p.role === "parent");
  return parents.filter(
    (p) => p.pending || payload.panes.some((c) => c.pending && c.role === "child" && c.ownerPane === p.pane),
  );
}
