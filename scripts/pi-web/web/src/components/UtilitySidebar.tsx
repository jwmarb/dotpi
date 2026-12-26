import { useEffect, useRef, useState } from "react";
import type { WorkspacePane, WorkspacePayload } from "../types";
import {
  terminalIdentityFromPane,
  terminalKey,
  type TerminalIdentity,
  type TerminalRetention,
  type TerminalRuntime,
  type TerminalStore,
} from "../terminal-store";
import { FileTree } from "./FileTree";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./ui/tabs";
import { TerminalPane } from "./TerminalPane";

export interface UtilitySidebarProps {
  pane: WorkspacePane;
  payload: WorkspacePayload;
  store: TerminalStore;
  runtime: TerminalRuntime;
  onRefresh?: () => Promise<WorkspacePayload | undefined | void>;
  onRetain?: (identity: TerminalIdentity) => void;
  onToast?: (text: string) => void;
  evictedIds?: readonly string[];
  retention?: TerminalRetention;
  stageVisible?: boolean;
  onLeave?: () => void;
  onOpenUtilities?: () => void;
  /** Mobile per-Pi Chat | Files | Term selection from the shell. */
  mobileView?: "chat" | "files" | "term";
  onSplitChange?: (split: boolean) => void;
  /** Incremented by the rail "Open shell" entry; opens + enlarges the terminal. */
  shellRequest?: number;
  onEnlargeChange?: (enlarged: boolean) => void;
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

function isPureTerminal(pane: WorkspacePane): boolean {
  return pane.kind === "terminal" && pane.role === "none" && !pane.sessionPath && !pane.ownerPane && pane.agentKind !== "pi";
}

/** Exact remote host evidence only; unknown evidence never counts as local. */
function candidateHost(pane: WorkspacePane): string | "local" | "unknown" {
  const loose = pane as unknown as { host?: unknown; remote?: unknown };
  if ("remote" in loose) {
    const remote = isRecord(loose.remote) ? loose.remote : undefined;
    if (remote?.kind === "local") return "local";
    if (remote?.kind === "remote" && typeof remote.host === "string" && remote.host.length > 0 && remote.host !== "local") return remote.host;
    return "unknown";
  }
  if ("host" in loose) {
    if (typeof loose.host === "string" && loose.host.length > 0) return loose.host === "local" ? "local" : loose.host;
    return "unknown";
  }
  return "local";
}

function exactRemoteTerminal(payload: WorkspacePayload, target: WorkspacePane, host: string): WorkspacePane | undefined {
  return payload.panes.find((candidate) => {
    if (!isPureTerminal(candidate)) return false;
    if (candidate.workspaceId !== target.workspaceId || candidate.cwd !== target.cwd) return false;
    return candidateHost(candidate) === host;
  });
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
  retention,
  stageVisible = true,
  onLeave,
  onOpenUtilities,
  mobileView,
  onSplitChange,
  shellRequest = 0,
  onEnlargeChange,
}: UtilitySidebarProps) {
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<"files" | "terminal">("files");
  const [enlarged, setEnlarged] = useState(false);
  const [filesActivated, setFilesActivated] = useState(false);
  const [terminalIdentity, setTerminalIdentity] = useState<TerminalIdentity | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState<"narrow" | "wide">("narrow");
  const [wideViewport, setWideViewport] = useState(false);
  const [narrowViewport, setNarrowViewport] = useState(false);
  const creatingRef = useRef(false);
  const handledShellRequestRef = useRef(shellRequest);
  const mobileTermStartedRef = useRef(false);
  const selectionGenRef = useRef(0);
  const ownerKeyRef = useRef(terminalKey(terminalIdentityFromPane(pane)));

  const mobileFiles = mobileView === "files";
  const mobileTerm = mobileView === "term";
  const effectiveExpanded = stageVisible && expanded && !(narrowViewport && mobileView === "chat");
  const effectiveTab: "files" | "terminal" = mobileTerm ? "terminal" : mobileFiles ? "files" : tab;
  const split = wideViewport && width === "wide" && effectiveExpanded;
  const effectiveEnlarged = enlarged && effectiveExpanded && effectiveTab === "terminal";

  useEffect(() => { onSplitChange?.(split); }, [split, onSplitChange]);
  useEffect(() => { onEnlargeChange?.(effectiveEnlarged); }, [effectiveEnlarged, onEnlargeChange]);
  useEffect(() => { if (effectiveTab !== "terminal") setEnlarged(false); }, [effectiveTab]);
  // Wide viewport tracking.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 1600px)");
    const update = () => setWideViewport(mq.matches);
    update();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setNarrowViewport(mq.matches);
    update();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (mobileFiles || mobileTerm) setExpanded(true);
    if (mobileFiles) setFilesActivated(true);
  }, [mobileFiles, mobileTerm]);

  // Owner change: clear selection and reset lazy attach flags.
  useEffect(() => {
    const ownerKey = terminalKey(terminalIdentityFromPane(pane));
    if (ownerKeyRef.current !== ownerKey) {
      ownerKeyRef.current = ownerKey;
      selectionGenRef.current++;
      creatingRef.current = false;
      setCreating(false);
      selectionGenRef.current++;
      setTerminalIdentity(null);
      setError(null);
      creatingRef.current = false;
      mobileTermStartedRef.current = false;
    }
  }, [pane]);

  // Payload reconciliation: derive the current pane from payload; removal
  // clears selection, disposes the old identity, and resets lazy flags.
  const terminalPane = terminalIdentity
    ? payload.panes.find((p) => terminalKey(terminalIdentityFromPane(p)) === terminalKey(terminalIdentity)) ?? null
    : null;
  useEffect(() => {
    if (terminalIdentity && !terminalPane) {
      runtime.dispose?.(terminalIdentity);
      selectionGenRef.current++;
      creatingRef.current = false;
      setCreating(false);
      setTerminalIdentity(null);
      setError(null);
      creatingRef.current = false;
      mobileTermStartedRef.current = false;
    }
  }, [terminalIdentity, terminalPane, runtime]);

  const attachTerminal = async () => {
    if (creatingRef.current || terminalPane) return;
    const generation = ++selectionGenRef.current;
    const ownerKey = terminalKey(terminalIdentityFromPane(pane));
    const host = hostFor(pane);
    if (host === "unknown") {
      setError("Remote status is unknown for this pane — refusing to create a terminal.");
      return;
    }
    if (host !== "local") {
      const exact = exactRemoteTerminal(payload, pane, host);
      if (exact) {
        setTerminalIdentity(terminalIdentityFromPane(exact));
        setError(null);
        return;
      }
      setError(`unsupported_host: host ${host} is not supported by the local herdr endpoint`);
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
      if (selectionGenRef.current !== generation || terminalKey(terminalIdentityFromPane(pane)) !== ownerKey) return;
      if (!response.ok) {
        setError(await refusalReason(response as { status: number; json: () => Promise<unknown> }));
        return;
      }
      let created: unknown;
      try { created = await response.json(); } catch { created = undefined; }
      if (selectionGenRef.current !== generation || terminalKey(terminalIdentityFromPane(pane)) !== ownerKey) return;
      if (!isRecord(created) || typeof created.paneId !== "string" || created.paneId.length === 0) {
        setError("Invalid terminal create response");
        return;
      }
      const refreshed = await onRefresh?.();
      if (selectionGenRef.current !== generation || terminalKey(terminalIdentityFromPane(pane)) !== ownerKey) return;
      const panes = refreshed && Array.isArray(refreshed.panes) ? refreshed.panes : payload.panes;
      const createdPane = panes.find((p) => p.pane === created.paneId);
      if (!createdPane) {
        setError(`Terminal ${created.paneId} is not present in the refreshed workspace`);
        return;
      }
      setTerminalIdentity(terminalIdentityFromPane(createdPane));
    } catch (err) {
      if (selectionGenRef.current === generation) setError(err instanceof Error ? err.message : "Terminal create failed");
    } finally {
      if (selectionGenRef.current === generation) {
        creatingRef.current = false;
        setCreating(false);
      }
    }
  };

  const ownerKey = terminalKey(terminalIdentityFromPane(pane));
  useEffect(() => {
    if (!mobileTerm || mobileTermStartedRef.current) return;
    mobileTermStartedRef.current = true;
    void attachTerminal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mobileTerm, ownerKey]);

  useEffect(() => {
    if (!shellRequest || handledShellRequestRef.current === shellRequest) return;
    handledShellRequestRef.current = shellRequest;
    if (!stageVisible) return;
    setExpanded(true);
    setTab("terminal");
    setEnlarged(true);
    void attachTerminal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shellRequest, stageVisible]);

  const selectTerminal = () => {
    setTab("terminal");
    void attachTerminal();
  };

  const expandUtilities = () => {
    setExpanded(true);
    if (effectiveTab === "files") setFilesActivated(true);
    else void attachTerminal();
  };

  const enlarge = () => {
    setExpanded(true);
    setTab("terminal");
    setEnlarged(true);
    void attachTerminal();
  };

  const collapse = () => {
    setEnlarged(false);
    setExpanded(false);
    onLeave?.();
  };

  const handleEscape = () => {
    if (enlarged) { setEnlarged(false); return; }
    collapse();
  };

  useEffect(() => {
    return () => { selectionGenRef.current++; creatingRef.current = false; };
  }, []);

  const effectiveRetention = retention ?? (typeof runtime.retention === "function" ? runtime.retention() : undefined);
  const evicted = terminalPane && terminalIdentity
    ? (effectiveRetention ? effectiveRetention.evicted.includes(terminalKey(terminalIdentity)) || (effectiveRetention.attached.includes(terminalKey(terminalIdentity)) && !effectiveRetention.retained.includes(terminalKey(terminalIdentity))) : false)
    : false;

  return (
    <aside
      aria-label="Utility sidebar"
      className={`utility-sidebar ${effectiveExpanded ? "expanded" : "collapsed"} utility-${width}${split ? " split" : ""}${effectiveEnlarged ? " utility-enlarged" : ""}`}
    >
    <Tabs value={effectiveTab} onChange={(value) => { if (value === "terminal") selectTerminal(); else { setTab("files"); setFilesActivated(true); } }} className="utility-tabs-root">
      <div className="utility-head">
        {effectiveExpanded ? (
          <>
              <TabsList className="utility-tabs" label="Utility panels">
                <TabsTrigger value="files" onClick={() => { setTab("files"); setFilesActivated(true); }}>Files</TabsTrigger>
                <TabsTrigger value="terminal" onClick={selectTerminal}>Terminal</TabsTrigger>
                <span className="utility-shell-label" aria-hidden="true">Bash / PowerShell</span>
              </TabsList>
            {effectiveTab === "terminal" && (
              <button type="button" className="terminal-enlarge" aria-label={enlarged ? "Restore terminal size" : "Enlarge terminal"} aria-pressed={enlarged} onClick={enlarged ? () => setEnlarged(false) : enlarge}>⤢</button>
            )}
            <button type="button" aria-label="Resize utilities" onClick={() => setWidth((w) => (w === "narrow" ? "wide" : "narrow"))}>⇔</button>
            <button type="button" aria-label="Collapse utilities" onClick={collapse}>▸</button>
          </>
        ) : (
          <button type="button" aria-label="Expand utilities" onClick={() => { if (narrowViewport) onOpenUtilities?.(); else expandUtilities(); }}>▤</button>
        )}
      </div>
      <div className="utility-panels" hidden={!effectiveExpanded}>
          <TabsContent value="files" forceMount className="utility-panel utility-files" aria-labelledby={undefined} aria-label="Files utility panel" hidden={!split && effectiveTab !== "files"} inert={!split && effectiveTab !== "files"}>
            <FileTree pane={pane} active={effectiveExpanded && filesActivated} />
          </TabsContent>
          <TabsContent value="terminal" forceMount className="utility-panel utility-terminal" aria-labelledby={undefined} aria-label="Terminal utility panel" hidden={!split && effectiveTab !== "terminal"} inert={!split && effectiveTab !== "terminal"}>
            {error && <p role="alert">{error}</p>}
            {creating && <p role="status">Creating terminal…</p>}
            {terminalPane && evicted && terminalIdentity && (
              <div className="terminal-evicted">
                <p>Terminal {terminalPane.pane} was evicted to keep at most 4 terminals alive.</p>
                <button type="button" onClick={() => onRetain?.(terminalIdentity)}>Re-retain terminal</button>
              </div>
            )}
            {terminalPane && !evicted && (
              <TerminalPane
                pane={terminalPane}
                store={store}
                runtime={runtime}
                active={effectiveExpanded && (split || effectiveTab === "terminal")}
                onEscape={handleEscape}
                onToast={onToast}
              />
            )}
            {!terminalPane && !creating && !error && (
              <p>Select Terminal to attach or create a terminal for this session.</p>
            )}
          </TabsContent>
    </div>
  </Tabs>
    </aside>
  );
}
