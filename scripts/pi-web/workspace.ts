/**
 * workspace — the additive workspace projection over the sessions payload.
 *
 * `projectWorkspace` takes the snapshot's metadata (workspaces, tabs, focus
 * pointers) and the `/api/sessions` rows `buildSessionsPayload` produced, and
 * returns the same rows augmented with the workspace/tab identity of their
 * matching `SnapshotPane`, plus a `kind` classification. Every existing
 * `SessionRow` field is preserved verbatim and in row order; the projection
 * never mutates its inputs, so `/api/sessions` and `/api/workspaces` cannot
 * drift apart on the shared rows.
 *
 * @module scripts/pi-web/workspace
 */
import type { SessionRow } from "./daemon.js";
import type { RemoteStatus } from "./remote-status.js";
import type { Snapshot, SnapshotPane } from "./snapshot.js";

export type WorkspaceKind = "pi" | "terminal" | "unknown";

export interface WorkspacePane extends SessionRow {
	workspaceId: string;
	tabId: string;
	terminalId?: string;
	agentKind?: string;
	kind: WorkspaceKind;
	/** Remote status, when the optional seam supplies one for a session-bearing pane. */
	remote?: RemoteStatus;
}

export type WorkspacePayload = Omit<Snapshot, "panes"> & { panes: WorkspacePane[] };

/**
 * Classify one pane from its snapshot reading and its sessions row.
 *
 * `pi` when the row is a session (`role !== "none"` or herdr detected `pi`)
 * and the pane carries a session path; `terminal` when herdr detected a
 * non-pi agent, or when the row is `none` with no session path; otherwise
 * `unknown` — the evidence does not decide, and inventing a kind would.
 */
export function classifyWorkspacePane(pane: SnapshotPane, row: SessionRow): WorkspaceKind {
	if ((row.role !== "none" || pane.agentKind === "pi") && pane.sessionPath) return "pi";
	if ((pane.agentKind !== undefined && pane.agentKind !== "pi") || (row.role === "none" && !pane.sessionPath)) return "terminal";
	return "unknown";
}

/**
 * Project the snapshot + sessions rows into the workspace payload. A row
 * whose pane is absent from the snapshot, or whose matching pane has no
 * usable (non-empty) workspace/tab identity, is omitted: emitting an empty
 * `workspaceId`/`tabId` would produce a `/w//t//p/<pane>` route that no
 * router can resolve, so unroutable rows are dropped rather than faked.
 * Routable rows keep their order and every existing `SessionRow` field.
 */
export function projectWorkspace(snapshot: Snapshot, rows: readonly SessionRow[], remoteStatusFor?: (pane: SnapshotPane) => RemoteStatus | undefined): WorkspacePayload {
	const { panes: _panes, ...meta } = snapshot;
	const byId = new Map(snapshot.panes.map((pane) => [pane.paneId, pane]));
	const panes: WorkspacePane[] = [];
	for (const row of rows) {
		const pane = byId.get(row.pane);
		if (!pane || !pane.workspaceId || !pane.tabId) continue;
		const remote = remoteStatusFor && pane.sessionPath ? remoteStatusFor(pane) : undefined;
		panes.push({
			...row,
			workspaceId: pane.workspaceId,
			tabId: pane.tabId,
			...(pane.terminalId === undefined ? {} : { terminalId: pane.terminalId }),
			...(pane.agentKind === undefined ? {} : { agentKind: pane.agentKind }),
			kind: classifyWorkspacePane(pane, row),
			...(remote === undefined ? {} : { remote }),
		});
	}
	return { ...meta, panes };
}
