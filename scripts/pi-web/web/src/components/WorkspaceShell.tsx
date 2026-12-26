import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { openEventStream } from "../api";
import type { WorkspacePayload, WorkspacePane } from "../types";
import { createTerminalRuntime, createTerminalStore, TERMINAL_KEEP_ALIVE_CAPACITY, TerminalReadError, terminalIdentityFromPane, terminalKey, type TerminalIdentity, type TerminalOutputDelta, type TerminalRead, type TerminalRetention, type TerminalRuntime, type TerminalStore } from "../terminal-store";
import { attentionCount, attentionEntries, cwdBasename, firstPaneInTab, firstPaneInWorkspace, groupRail, isOrphan, paneRouteFor, tabsForWorkspace } from "../workspace";
import { KanbanOverlay } from "./KanbanOverlay";
import { PaneStage } from "./PaneStage";
import { ThemePicker } from "./ThemePicker";
import { ToastRegion, type Toast } from "./ToastRegion";
import { UtilitySidebar } from "./UtilitySidebar";
import { Sheet } from "./ui/sheet";
import { StageVisibilityProvider } from "./stage-visibility";

export interface WorkspaceShellProps {
  payload: WorkspacePayload;
  pane?: WorkspacePane;
  routeLocation?: { pathname: string; search: string };
  onRefresh?: () => Promise<WorkspacePayload | undefined | void>;
}

interface MountedStage {
  key: string;
  pane: WorkspacePane;
}

/** Pi stage identity is paneId+sessionPath (tab/cwd remaps preserve ChatPane);
 * terminal identity is the full terminal key, so remaps create a new stage. */
function stageKey(pane: WorkspacePane): string {
  if (pane.kind === "terminal") return terminalKey(terminalIdentityFromPane(pane));
  return `${pane.pane}\0${pane.sessionPath}`;
}

function PaneRow({ pane, active }: { pane: WorkspacePane; active: boolean }) {
  const base = cwdBasename(pane.cwd);
  return (
    <li>
      <Link to={paneRouteFor(pane)} aria-current={active ? "page" : undefined} className="rail-item">
        <span className={`status-dot status-${pane.status}${pane.pending ? " pending" : ""}`} aria-hidden="true" />
        <span className="rail-item-title">{pane.label || pane.name || pane.pane}</span>
        <span className="rail-item-meta">
          {base && <span className="pane-cwd">{base}</span>}
          {pane.remote?.kind === "remote" && <span className="remote-chip">{pane.remote.host}</span>}
          {pane.pending && <span className="chip-wait">waiting for your answer</span>}
        </span>
        <span className="pane-status">{pane.status}</span>
      </Link>
    </li>
  );
}

interface PiStageProps {
  pane: WorkspacePane;
  payload: WorkspacePayload;
  store: TerminalStore;
  runtime: TerminalRuntime;
  onRefresh?: () => Promise<WorkspacePayload | undefined | void>;
  onRetain: (identity: TerminalIdentity) => void;
  stageVisible?: boolean;
  shellRequest?: number;
  addToast: (text: string) => void;
}

/**
 * Per-Pi composition: ChatPane stays mounted while the mobile segmented
 * control switches Chat | Files | Term, and the utility sidebar keeps its
 * Files and Terminal panels mounted across switches and collapse.
 */
function PiStage({ pane, payload, store, runtime, onRefresh, onRetain, addToast, stageVisible, shellRequest }: PiStageProps) {
  const [view, setView] = useState<"chat" | "files" | "term">("chat");
  const [split, setSplit] = useState(false);
  const [terminalEnlarged, setTerminalEnlarged] = useState(false);
  const handledShellRequestRef = useRef(shellRequest ?? 0);
  useEffect(() => {
    if (!shellRequest || handledShellRequestRef.current === shellRequest) return;
    handledShellRequestRef.current = shellRequest;
    if (!stageVisible) return;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches) setView("term");
  }, [shellRequest, stageVisible]);
  return (
    <div className={`pi-composition${split ? " split" : ""}`}>
      <div className="mobile-view-tabs" role="group" aria-label="Pane view">
        <button type="button" aria-pressed={view === "chat"} onClick={() => setView("chat")}>Chat</button>
        <button type="button" aria-pressed={view === "files"} onClick={() => setView("files")}>Files</button>
        <button type="button" aria-pressed={view === "term"} title="Bash / PowerShell terminal" onClick={() => setView("term")}>Term</button>
      </div>
      <div className="pi-chat-view" hidden={view !== "chat" && !split} inert={(view !== "chat" && !split) || terminalEnlarged} aria-hidden={(view !== "chat" && !split) || terminalEnlarged ? true : undefined}>
        <PaneStage pane={pane} />
      </div>
      <UtilitySidebar
        pane={pane}
        payload={payload}
        store={store}
        runtime={runtime}
        onRefresh={onRefresh}
        onRetain={onRetain}
        onToast={addToast}
        stageVisible={stageVisible}
        shellRequest={shellRequest}
        onEnlargeChange={setTerminalEnlarged}
        mobileView={view}
        onOpenUtilities={() => setView("files")}
        onLeave={() => setView("chat")}
        onSplitChange={setSplit}
      />
    </div>
  );
}


function StageHost({ entry, isActive, children }: { entry: MountedStage; isActive: boolean; children: React.ReactNode }) {
  return (
    <div className="stage-host" data-pane={entry.pane.pane} data-stage-key={entry.key} hidden={!isActive} inert={!isActive} aria-hidden={isActive ? undefined : true}>
      <StageVisibilityProvider visible={isActive} stageKey={entry.key} onRestoreFocus={() => document.getElementById("main-content")?.focus()}>
        {children}
      </StageVisibilityProvider>
    </div>
  );
}

export function WorkspaceShell({ payload, pane, routeLocation, onRefresh }: WorkspaceShellProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [shellRequest, setShellRequest] = useState(0);
  const openSidebarShell = () => setShellRequest((v) => v + 1);
  const [bellOpen, setBellOpen] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);
  const shellRef = useRef<HTMLDivElement>(null);

  const location = useLocation();
  const navigate = useNavigate();
  const currentPathname = routeLocation?.pathname ?? location.pathname;
  const currentSearch = routeLocation?.search ?? location.search;
  const params = new URLSearchParams(currentSearch);
  const kanbanOpen = params.get("kanban") === "open";

  const addToast = useCallback((text: string) => {
    const id = `toast-${++toastSeq.current}`;
    setToasts((prev) => [...prev, { id, text }].slice(-5));
  }, []);

  // One bounded store/runtime per shell. Terminal retention is capped at 4;
  // chat retention has no artificial cap and no eviction policy.
  const mountedRef = useRef<MountedStage[]>([]);
  const [mounted, setMounted] = useState<MountedStage[]>([]);
  const [retention, setRetention] = useState<TerminalRetention>({ retained: [], attached: [], evicted: [] });
  const prevEvictedRef = useRef<readonly string[]>([]);
  const terminalRef = useRef<{ store: TerminalStore; runtime: TerminalRuntime } | null>(null);
  if (!terminalRef.current) {
    const store = createTerminalStore(TERMINAL_KEEP_ALIVE_CAPACITY);
    const runtime = createTerminalRuntime(store, {
      read: async (identity: TerminalIdentity, signal: AbortSignal): Promise<TerminalRead> => {
        if (signal.aborted) throw new TerminalReadError("Terminal read aborted", "aborted");
        const response = await fetch(`/api/terminal/read?pane=${encodeURIComponent(identity.paneId)}&source=recent_unwrapped`, {
          credentials: "same-origin",
          signal,
        });
        if (!response.ok) {
          let payload: unknown;
          try { payload = await response.json(); } catch { payload = undefined; }
          let reason = `Terminal read failed: ${response.status}`;
          if (payload && typeof payload === "object" && !Array.isArray(payload)) {
            const rec = payload as Record<string, unknown>;
            if (typeof rec.reason === "string" && rec.reason) reason = rec.reason;
            else if (typeof rec.error === "string" && rec.error) reason = rec.error;
          }
          throw new TerminalReadError(reason, "refused");
        }
        let data: unknown;
        try { data = await response.json(); } catch { throw new TerminalReadError("Malformed terminal read response", "malformed"); }
        if (!data || typeof data !== "object" || Array.isArray(data) || typeof (data as Record<string, unknown>).text !== "string" || typeof (data as Record<string, unknown>).source !== "string" || typeof (data as Record<string, unknown>).truncated !== "boolean") {
          throw new TerminalReadError("Malformed terminal read response", "malformed");
        }
        return data as TerminalRead;
      },
      subscribe: (handler) => {
        // Reuse the daemon's existing /api/events terminal.output stream.
        const source = openEventStream(
          {
            "terminal.output": (data, meta) => {
              if (data && typeof data === "object") handler(data as TerminalOutputDelta, meta);
            },
          },
          () => {},
        );
        return () => source.close();
      },
      onEvict: (keys) => {
        const evictedKeys = new Set(keys);
        const next = mountedRef.current.filter((entry) => !evictedKeys.has(entry.key));
        mountedRef.current = next;
        setMounted(next);
      },
      onRetentionChange: (value) => { setRetention(value); },
    });
    terminalRef.current = { store, runtime };
  }
  const { store, runtime } = terminalRef.current;

  const handleRetain = useCallback(
    (identity: TerminalIdentity) => {
      runtime.activate?.(identity);
    },
    [runtime],
  );

  // A new eviction notice for a different key may reattach the active
  // terminal once; runtime coalesces repeated calls. Sync-error/quarantined
  // records are never auto-retried here.
  useEffect(() => {
    const freshEvicted = retention.evicted.filter((key) => !prevEvictedRef.current.includes(key));
    prevEvictedRef.current = [...retention.evicted];
    if (!freshEvicted.length || !pane || pane.kind !== "terminal") return;
    const activeIdentity = terminalIdentityFromPane(pane);
    if (freshEvicted.includes(terminalKey(activeIdentity))) return;
    runtime.reattach?.(activeIdentity);
  }, [retention, pane, runtime]);

  // Shell unmount closes the single terminal subscription and disposes all state.
  useEffect(() => {
    return () => {
      runtime.dispose();
    };
  }, [runtime]);

  // Keep visited stages mounted by pane identity; only identity removal from
  // the payload (or shell unmount) drops one. Navigation hides, never unmounts.
  useEffect(() => {
    const live = new Map(payload.panes.map((p) => [stageKey(p), p]));
    const next: MountedStage[] = [];
    const removedTerminals: TerminalIdentity[] = [];
    for (const entry of mountedRef.current) {
      const current = live.get(entry.key);
      if (!current || stageKey(current) !== entry.key) {
        if (entry.pane.kind === "terminal") removedTerminals.push(terminalIdentityFromPane(entry.pane));
        continue;
      }
      next.push({ key: entry.key, pane: current });
    }
    for (const identity of removedTerminals) runtime.dispose?.(identity);
    runtime.prune?.(payload.panes.filter((p) => p.kind === "terminal").map(terminalIdentityFromPane));
    if (pane) {
      const key = stageKey(pane);
      if (!next.some((entry) => entry.key === key)) next.push({ key, pane });
    }
    mountedRef.current = next;
    setMounted(next);
  }, [payload, pane, runtime]);

  // Refresh-driven remap: if the current paneId now resolves under a different
  // workspace/tab, follow the new route so the stage (keyed by paneId for Pi)
  // is preserved instead of going stale.
  useEffect(() => {
    if (!pane || !onRefresh) return;
    const found = payload.panes.find((p) => p.pane === pane.pane);
    if (found && (found.workspaceId !== pane.workspaceId || found.tabId !== pane.tabId || found.cwd !== pane.cwd)) {
      const next = paneRouteFor(found);
      if (next !== currentPathname) navigate(next, { replace: true });
    }
  }, [payload, pane, onRefresh, currentPathname, navigate]);

  // visualViewport: keep the shell sized to the visible viewport.
  useEffect(() => {
    const shell = shellRef.current;
    const viewport = (window as unknown as { visualViewport?: { height?: number; offsetTop?: number; addEventListener?: (n: string, cb: () => void) => void; removeEventListener?: (n: string, cb: () => void) => void } }).visualViewport;
    if (!shell || !viewport || typeof viewport.addEventListener !== "function") return;
    const update = () => {
      if (typeof viewport.height === "number") shell.style.setProperty("--app-height", `${viewport.height}px`);
      if (typeof viewport.offsetTop === "number") shell.style.setProperty("--app-offset-top", `${viewport.offsetTop}px`);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener?.("resize", update);
      viewport.removeEventListener?.("scroll", update);
    };
  }, []);

  const activeWorkspaceId = pane?.workspaceId ?? payload.focusedWorkspaceId ?? payload.panes[0]?.workspaceId ?? "";
  const workspaces: import("../types").SnapshotWorkspace[] = payload.workspaces?.length
    ? payload.workspaces
    : [...new Set(payload.panes.map((p) => p.workspaceId))].map((id) => ({ workspaceId: id, focused: id === activeWorkspaceId, label: undefined }));
  const tabs = tabsForWorkspace(payload, activeWorkspaceId);
  const rail = groupRail(payload, activeWorkspaceId);
  const count = attentionCount(payload);
  const entries = attentionEntries(payload);

  // Bell menu: Escape and outside clicks close it, like the legacy bell.
  useEffect(() => {
    if (!bellOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBellOpen(false);
    };
    const onClick = (event: MouseEvent) => {
      if (!(event.target as Element).closest?.(".bell-wrap")) setBellOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onClick);
    };
  }, [bellOpen]);

  const openKanban = () => {
    const next = new URLSearchParams(currentSearch);
    next.set("kanban", "open");
    navigate({ pathname: currentPathname, search: `?${next.toString()}` });
  };
  const closeKanban = () => {
    const next = new URLSearchParams(currentSearch);
    next.delete("kanban");
    const qs = next.toString();
    navigate({ pathname: currentPathname, search: qs ? `?${qs}` : "" }, { replace: true });
  };

  const leaveTerminal = () => {
    document.getElementById("main-content")?.focus();
  };

  // Render the active pane immediately, even before the registry effect runs.
  const displayStages: MountedStage[] = [...mounted];
  if (pane) {
    const key = stageKey(pane);
    if (!displayStages.some((entry) => entry.key === key)) displayStages.push({ key, pane });
  }
  const activeKey = pane ? stageKey(pane) : undefined;

  return (
    <div className="workspace-shell" ref={shellRef}>
      <header className="topbar">
        <h1 className="brand">pi-web</h1>
        <button type="button" className="mobile-switcher" aria-haspopup="dialog" aria-expanded={switcherOpen} onClick={() => setSwitcherOpen(true)}>
          Switch workspace or tab
        </button>
        <nav aria-label="Workspaces" className="workspace-tabs">
          <ul>
            {workspaces.map((w) => {
              const target = firstPaneInWorkspace(payload, w.workspaceId);
              return (
                <li key={w.workspaceId}>
                  {target ? (
                    <Link to={paneRouteFor(target)} aria-current={w.workspaceId === activeWorkspaceId ? "page" : undefined}>
                      {w.label ?? w.workspaceId}
                    </Link>
                  ) : (
                    <span aria-current={w.workspaceId === activeWorkspaceId ? "page" : undefined}>{w.label ?? w.workspaceId}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="topbar-tools" role="group" aria-label="Workspace tools">
        <button type="button" className="kanban-toggle" aria-pressed={kanbanOpen} onClick={kanbanOpen ? closeKanban : openKanban}>
          Kanban
        </button>
        <ThemePicker />
        <div className="bell-wrap">
          <button
            type="button"
            className={`bell${count > 0 ? " urgent" : ""}`}
            aria-haspopup="true"
            aria-expanded={bellOpen}
            aria-controls="bell-menu"
            aria-label={count > 0 ? `${count} session${count > 1 ? "s" : ""} waiting for you` : "No sessions waiting"}
            onClick={() => setBellOpen((v) => !v)}
          >
            <span className="bell-label" aria-hidden="true">Notifications</span>
            {count > 0 && (
              <span aria-label="Attention count" className="bell-count">
                {count}
              </span>
            )}
          </button>
          {bellOpen && (
            <div id="bell-menu" role="menu" aria-label="Sessions waiting for you" className="bell-menu">
              {entries.length === 0 ? (
                <p>No sessions are waiting.</p>
              ) : (
                <ul>
                  {entries.map((entry) => {
                    const via = entry.via === "self"
                      ? "a questionnaire is open"
                      : `${entry.pendingChildren} subagent${entry.pendingChildren > 1 ? "s" : ""} waiting`;
                    return (
                      <li key={entry.pane.pane}>
                        <Link role="menuitem" to={paneRouteFor(entry.pane)} onClick={() => setBellOpen(false)}>
                          <span className="name">{entry.pane.label || entry.pane.name || entry.pane.pane}</span>
                          <span className="via">{via}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
        </div>
      </header>

      {tabs.length > 1 && (
        <nav aria-label="Tabs" className="tab-strip">
          <ul>
            {tabs.map((tab) => {
              const target = firstPaneInTab(payload, activeWorkspaceId, tab.tabId);
              return (
                <li key={tab.tabId}>
                  {target ? (
                    <Link to={paneRouteFor(target)} aria-current={tab.tabId === pane?.tabId ? "page" : undefined}>
                      {tab.label ?? tab.tabId}
                    </Link>
                  ) : (
                    <span>{tab.label ?? tab.tabId}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </nav>
      )}

      <div className="shell-body">
        <aside aria-label="Workspace panes" className="rail">
          {pane?.kind === "pi" && (
            <div className="utility-shell-entry">
              <button type="button" onClick={openSidebarShell}>
                Open shell <span className="utility-shell-label">Bash / PowerShell</span>
              </button>
            </div>
          )}
          {rail.tabs.map((section) => (
            <section key={section.tab.tabId} aria-label={`Tab ${section.tab.tabId}`}>
              <h2>{section.tab.label ?? section.tab.tabId}</h2>
              {section.pi.length > 0 && (
                <>
                  <h3>Pi Sessions</h3>
                  <ul>
                    {section.pi.map((p) => (
                      <PaneRow key={p.pane} pane={p} active={pane?.pane === p.pane} />
                    ))}
                  </ul>
                </>
              )}
              {section.terminals.length > 0 && (
                <>
                  <h3>Terminals</h3>
                  <ul>
                    {section.terminals.map((p) => (
                      <PaneRow key={p.pane} pane={p} active={pane?.pane === p.pane} />
                    ))}
                  </ul>
                </>
              )}
              {section.unknown.length > 0 && (
                <>
                  <h3>Unknown</h3>
                  <ul>
                    {section.unknown.map((p) => (
                      <PaneRow key={p.pane} pane={p} active={pane?.pane === p.pane} />
                    ))}
                  </ul>
                </>
              )}
            </section>
          ))}
          {rail.orphans.length > 0 && (
            <section aria-label="Orphans">
              <h2>Orphans</h2>
              <ul>
                {rail.orphans.map((p) => (
                  <PaneRow key={p.pane} pane={p} active={pane?.pane === p.pane} />
                ))}
              </ul>
            </section>
          )}
        </aside>

        <main id="main-content" tabIndex={-1} className="stage-registry">
          {displayStages.map((entry) => {
            const isActive = entry.key === activeKey;
            const staged = entry.pane;
            if (staged.kind === "pi") {
              return (
                <StageHost key={entry.key} entry={entry} isActive={isActive}>
                  <PiStage
                    pane={staged}
                    payload={payload}
                    store={store}
                    runtime={runtime}
                    onRefresh={onRefresh}
                    onRetain={handleRetain}
                    addToast={addToast}
                    stageVisible={isActive}
                    shellRequest={shellRequest}
                  />
                </StageHost>
              );
            }
            if (staged.kind === "terminal") {
              const isEvicted = retention.evicted.includes(entry.key);
              return (
                <StageHost key={entry.key} entry={entry} isActive={isActive}>
                  {isEvicted ? (
                    <section aria-label="Terminal evicted" className="terminal-evicted">
                      <p>Terminal {staged.pane} was evicted to keep at most 4 terminals alive.</p>
                      {isActive && <button type="button" onClick={() => handleRetain(terminalIdentityFromPane(staged))}>Re-retain terminal</button>}
                    </section>
                  ) : (
                    <PaneStage
                      pane={staged}
                      terminal={{ store, runtime, active: isActive, onEscape: leaveTerminal, onToast: addToast }}
                    />
                  )}
                </StageHost>
              );
            }
            return (
              <StageHost key={entry.key} entry={entry} isActive={isActive}>
                <PaneStage pane={staged} />
              </StageHost>
            );
          })}
        </main>
      </div>

      <Sheet open={switcherOpen} onClose={() => setSwitcherOpen(false)} title="Switch workspace or tab">
        <nav aria-label="Workspace and tab switcher">
          {workspaces.map((w) => {
            const orphans = payload.panes.filter((p) => p.workspaceId === w.workspaceId && isOrphan(p, payload.panes));
            return (
              <section key={w.workspaceId}>
                <h3>{w.label ?? w.workspaceId}</h3>
                {tabsForWorkspace(payload, w.workspaceId).map((tab) => {
                  const panesInTab = payload.panes.filter((p) => p.workspaceId === w.workspaceId && p.tabId === tab.tabId && !isOrphan(p, payload.panes));
                  return (
                    <div key={tab.tabId}>
                      <h4>{tab.tabId} — {tab.label ?? tab.tabId}</h4>
                      <ul>
                        {panesInTab.map((p) => (
                          <li key={p.pane}>
                            <Link to={paneRouteFor(p)} onClick={() => setSwitcherOpen(false)}>
                              {p.label || p.name || p.pane} ({tab.tabId} / {p.pane}){p.pending && <span className="chip-wait">waiting for your answer</span>}
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
                {orphans.length > 0 && (
                  <>
                    <h4>Orphans</h4>
                    <ul>
                      {orphans.map((p) => (
                        <li key={p.pane}>
                          <Link to={paneRouteFor(p)} onClick={() => setSwitcherOpen(false)}>
                            {p.label || p.name || p.pane} ({p.pane}){p.pending && <span className="chip-wait">waiting for your answer</span>}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </section>
            );
          })}
        </nav>
      </Sheet>

      <KanbanOverlay workspaceId={activeWorkspaceId} open={kanbanOpen} onClose={closeKanban} />
      <ToastRegion toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((toast) => toast.id !== id))} />
    </div>
  );
}
