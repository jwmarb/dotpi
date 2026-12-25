import { useEffect, useRef, useState } from "react";
import type { WorkspacePane, WorkspacePayload } from "../types";
import type { TerminalRuntime, TerminalStore } from "../terminal-store";
import { FileTree } from "./FileTree";
import { TerminalPane } from "./TerminalPane";

/**
 * Pi-session-scoped utility sidebar: collapsible/resizable, read-only Files
 * plus a herdr-backed Terminal. Below 1600px the two panels are exposed as
 * Files | Terminal tabs; wider layouts may split vertically (CSS only).
 * Both panels stay mounted once activated — switch, collapse and resize
 * change CSS/hidden state only. Terminal attach/create is an explicit user
 * action; the server owns reuse and target selection, and an unknown remote
 * status fails closed without creating a local shell.
 */

export interface UtilitySidebarProps {
  pane: WorkspacePane;
  payload: WorkspacePayload;
  store: TerminalStore;
  runtime: TerminalRuntime;
  onRefresh?: () => Promise<WorkspacePayload | undefined | void>;
  onRetain?: (paneId: string) => void;
  onToast?: (text: string) => void;
  evictedIds?: readonly string[];
  /** Mobile per-Pi Chat | Files | Term selection from the shell. */
  mobileView?: "chat" | "files" | "term";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hostFor(pane: WorkspacePane): string | "unknown" {
  const remote = pane.remote;
  if (!remote) return "local";
  if (remote.kind === "local") return "local";
  if (remote.kind === "remote") return remote.host;
  return "unknown";
}

async function refusalReason(response: { status: number; json: () => Promise<unknown> }): Promise<string> {
  let payload: unknown;
  try { payload = await response.json(); } catch { payload = undefined; }
  if (isRecord(payload)) {
    const reason = typeof payload.reason === "string" && payload.reason
      ? payload.reason
      : typeof payload.error === "string" ? payload.error : undefined;
    if (reason) return reason;
  }
  return `Terminal create failed: ${response.status}`;
}

export function UtilitySidebar({
  pane,
  payload,
  store,
  runtime,
  onRefresh,
  onRetain,
  onToast,
  evictedIds = [],
  mobileView,
}: UtilitySidebarProps) {
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<"files" | "terminal">("files");
  const [filesActivated, setFilesActivated] = useState(false);
  const [terminalPane, setTerminalPane] = useState<WorkspacePane | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState<"narrow" | "wide">("narrow");
  const creatingRef = useRef(false);
  const mobileTermStartedRef = useRef(false);

  const mobileFiles = mobileView === "files";
  const mobileTerm = mobileView === "term";
  const effectiveExpanded = expanded || mobileFiles || mobileTerm;
  const effectiveTab: "files" | "terminal" = mobileTerm ? "terminal" : mobileFiles ? "files" : tab;

  useEffect(() => {
    if (mobileFiles) setFilesActivated(true);
  }, [mobileFiles]);

  const attachTerminal = async () => {
    if (creatingRef.current || terminalPane) return;
    const host = hostFor(pane);
    if (host === "unknown") {
      setError("Remote status is unknown for this pane — refusing to create a terminal.");
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const response = await fetch("/api/terminal/create", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: pane.workspaceId, cwd: pane.cwd, label: "Terminal", host }),
      });
      if (!response.ok) {
        setError(await refusalReason(response as { status: number; json: () => Promise<unknown> }));
        return;
      }
      let created: unknown;
      try { created = await response.json(); } catch { created = undefined; }
      if (!isRecord(created) || typeof created.paneId !== "string" || created.paneId.length === 0) {
        setError("Invalid terminal create response");
        return;
      }
      const refreshed = await onRefresh?.();
      const panes = refreshed && Array.isArray(refreshed.panes) ? refreshed.panes : payload.panes;
      const createdPane = panes.find((p) => p.pane === created.paneId);
      if (!createdPane) {
        setError(`Terminal ${created.paneId} is not present in the refreshed workspace`);
        return;
      }
      setTerminalPane(createdPane);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Terminal create failed");
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  useEffect(() => {
    if (!mobileTerm || mobileTermStartedRef.current) return;
    mobileTermStartedRef.current = true;
    void attachTerminal();
  });

  const selectTerminal = () => {
    setTab("terminal");
    void attachTerminal();
  };

  const evicted = terminalPane ? evictedIds.includes(terminalPane.pane) : false;

  return (
    <aside
      aria-label="Utility sidebar"
      className={`utility-sidebar ${effectiveExpanded ? "expanded" : "collapsed"} utility-${width}`}
    >
      <div className="utility-head">
        {effectiveExpanded ? (
          <>
            <div className="utility-tabs" aria-label="Utility panels">
              <button
                type="button"
                aria-pressed={effectiveTab === "files"}
                onClick={() => { setTab("files"); setFilesActivated(true); }}
              >
                Files
              </button>
              <button
                type="button"
                aria-pressed={effectiveTab === "terminal"}
                onClick={selectTerminal}
              >
                Terminal
              </button>
            </div>
            <button type="button" aria-label="Resize utilities" onClick={() => setWidth((w) => (w === "narrow" ? "wide" : "narrow"))}>⇔</button>
            <button type="button" aria-label="Collapse utilities" onClick={() => setExpanded(false)}>▸</button>
          </>
        ) : (
          <button type="button" aria-label="Expand utilities" onClick={() => setExpanded(true)}>▤</button>
        )}
      </div>
      <div className="utility-panels" hidden={!effectiveExpanded}>
          <div className="utility-panel utility-files" hidden={effectiveTab !== "files"}>
            <FileTree pane={pane} active={effectiveExpanded && filesActivated} />
          </div>
          <div className="utility-panel utility-terminal" hidden={effectiveTab !== "terminal"}>
            {error && <p role="alert">{error}</p>}
            {creating && <p role="status">Creating terminal…</p>}
            {terminalPane && evicted && (
              <div className="terminal-evicted">
                <p>Terminal {terminalPane.pane} was evicted to keep at most 4 terminals alive.</p>
                <button type="button" onClick={() => onRetain?.(terminalPane.pane)}>Re-retain terminal</button>
              </div>
            )}
            {terminalPane && !evicted && (
              <TerminalPane
                pane={terminalPane}
                store={store}
                runtime={runtime}
                active={effectiveExpanded && effectiveTab === "terminal"}
                onEscape={() => setExpanded(false)}
                onToast={onToast}
              />
            )}
            {!terminalPane && !creating && !error && (
              <p>Select Terminal to attach or create a terminal for this session.</p>
            )}
          </div>
        </div>
    </aside>
  );
}
