/**
 * Client-side mirror of the additive `/api/workspaces` DTO.
 *
 * Field names/types follow the backend `WorkspacePayload`/`WorkspacePane`
 * (scripts/pi-web/workspace.ts, daemon.ts, snapshot.ts, state.ts,
 * remote-status.ts). This module restates only the wire shape the shell
 * needs; it owns no parsing, classification, or control rules — those
 * stay server-side.
 */

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";
export type SessionRole = "parent" | "child" | "none";
export type WorkspaceKind = "pi" | "terminal" | "unknown";

export interface BusyInfo {
  busy: boolean;
  owner?: string;
  reason: "lease-held" | "terminal-activity" | "idle";
  queueDepth: number;
  queueOldestAgeMs?: number;
}

export type ControlName =
  | "prompt"
  | "steer"
  | "answer"
  | "cancel"
  | "abort"
  | "model"
  | "thinking"
  | "start"
  | "stop"
  | "forceClose";

export interface ControlDecision {
  allowed: boolean;
  reason: string;
}

export type ControlMatrix = Record<ControlName, ControlDecision>;

export type RemoteStatus =
  | { kind: "local"; legacy?: boolean }
  | { kind: "remote"; host: string; state: string; cwd?: string; detail?: string; version?: string; liveSessions: number; here: boolean }
  | { kind: "unknown"; reason: "unrecoverable" | "host-not-live" };

export interface WorkspacePane {
  pane: string;
  status: AgentStatus;
  role: SessionRole;
  label: string;
  name: string;
  cwd: string;
  sessionPath: string;
  pending: boolean;
  modalDisabled: boolean;
  busy: BusyInfo;
  controls: ControlMatrix;
  ownerPane?: string;
  workspaceId: string;
  tabId: string;
  terminalId?: string;
  agentKind?: string;
  kind: WorkspaceKind;
  remote?: RemoteStatus;
}

export interface SnapshotWorkspace {
  workspaceId: string;
  number?: number;
  label?: string;
  focused: boolean;
  paneCount?: number;
  activeTabId?: string;
}

export interface SnapshotTab {
  tabId: string;
  workspaceId: string;
  number?: number;
  label?: string;
  focused: boolean;
  paneCount?: number;
}

export interface WorkspacePayload {
  version?: string;
  protocol?: number;
  focusedWorkspaceId?: string;
  focusedTabId?: string;
  focusedPaneId?: string;
  panes: WorkspacePane[];
  workspaces?: SnapshotWorkspace[];
  tabs?: SnapshotTab[];
}

export interface WorkspaceRoute {
  workspaceId: string;
  tabId: string;
  paneId: string;
}
