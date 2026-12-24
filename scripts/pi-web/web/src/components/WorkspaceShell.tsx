import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { WorkspacePayload, WorkspacePane } from "../types";
import { attentionCount, attentionEntries, cwdBasename, firstPaneInTab, firstPaneInWorkspace, groupRail, isOrphan, paneRouteFor, tabsForWorkspace } from "../workspace";
import { PaneStage } from "./PaneStage";
import { ThemePicker } from "./ThemePicker";
import { Sheet } from "./ui/sheet";

export interface WorkspaceShellProps {
  payload: WorkspacePayload;
  pane?: WorkspacePane;
}

function PaneRow({ pane, active }: { pane: WorkspacePane; active: boolean }) {
  const base = cwdBasename(pane.cwd);
  return (
    <li>
      <Link to={paneRouteFor(pane)} aria-current={active ? "page" : undefined}>
        <span className={`status-dot status-${pane.status}${pane.pending ? " pending" : ""}`} aria-hidden="true" />
        <span>{pane.label || pane.name || pane.pane}</span>
        <span className="pane-status">{pane.status}</span>
        {pane.pending && <span className="chip-wait">waiting for your answer</span>}
        {base && <span className="pane-cwd">{base}</span>}
        {pane.remote?.kind === "remote" && <span className="remote-chip">{pane.remote.host}</span>}
      </Link>
    </li>
  );
}

export function WorkspaceShell({ payload, pane }: WorkspaceShellProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);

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

  return (
    <div className="workspace-shell">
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
            🔔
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

        <main id="main-content" tabIndex={-1}>
          <PaneStage pane={pane} />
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
    </div>
  );
}
