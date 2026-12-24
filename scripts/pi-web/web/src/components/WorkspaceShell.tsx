import { useState } from "react";
import { Link } from "react-router-dom";
import type { WorkspacePayload, WorkspacePane } from "../types";
import { attentionCount, cwdBasename, firstPaneInTab, firstPaneInWorkspace, groupRail, paneRouteFor, pendingParents, tabsForWorkspace } from "../workspace";
import { PaneStage } from "./PaneStage";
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
        <span className={`status-dot status-${pane.status}`} aria-hidden="true" />
        <span>{pane.label || pane.name || pane.pane}</span>
        <span className="pane-status">{pane.status}</span>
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
  const pending = pendingParents(payload);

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
        <div className="bell-wrap">
          <button type="button" aria-haspopup="true" aria-expanded={bellOpen} aria-controls="bell-menu" aria-label="Sessions waiting for you" onClick={() => setBellOpen((v) => !v)}>
            🔔
            {count > 0 && (
              <span aria-label="Attention count" className="bell-count">
                {count}
              </span>
            )}
          </button>
          {bellOpen && (
            <div id="bell-menu" role="menu" aria-label="Sessions waiting for you" className="bell-menu">
              {pending.length === 0 ? (
                <p>No sessions are waiting.</p>
              ) : (
                <ul>
                  {pending.map((p) => (
                    <li key={p.pane}>
                      <Link to={paneRouteFor(p)}>{p.label || p.name || p.pane}</Link>
                    </li>
                  ))}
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
              const target = firstPaneInTab(payload, tab.tabId);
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

        <main id="main-content">
          <PaneStage pane={pane} />
        </main>
      </div>

      <Sheet open={switcherOpen} onClose={() => setSwitcherOpen(false)} title="Switch workspace or tab">
        <nav aria-label="Workspace and tab switcher">
          {workspaces.map((w) => (
            <section key={w.workspaceId}>
              <h3>{w.label ?? w.workspaceId}</h3>
              <ul>
                {tabsForWorkspace(payload, w.workspaceId).map((tab) => {
                  const target = firstPaneInTab(payload, tab.tabId);
                  return (
                    <li key={tab.tabId}>
                      {target ? (
                        <Link to={paneRouteFor(target)} onClick={() => setSwitcherOpen(false)}>
                          {tab.tabId} — {tab.label ?? tab.tabId}
                        </Link>
                      ) : (
                        <span>{tab.tabId}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </nav>
      </Sheet>
    </div>
  );
}
