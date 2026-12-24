import { useCallback, useEffect, useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes, useParams } from "react-router-dom";
import { ApiError, api } from "./api";
import { EnrollmentGate } from "./components/EnrollmentGate";
import { WorkspaceShell } from "./components/WorkspaceShell";
import type { WorkspacePayload } from "./types";
import { routeState, selectInitialRoute } from "./workspace";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; payload: WorkspacePayload }
  | { status: "unauthorized" }
  | { status: "error"; message: string };

function useWorkspaces() {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const load = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const payload = await api<WorkspacePayload>("/api/workspaces");
      setState({ status: "ready", payload });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setState({ status: "unauthorized" });
      else setState({ status: "error", message: "Could not load workspaces." });
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { state, reload: load };
}

function HomeRoute() {
  const { state, reload } = useWorkspaces();
  if (state.status === "loading") return <p role="status">Loading workspaces…</p>;
  if (state.status === "unauthorized") return <EnrollmentGate onEnrolled={() => void reload()} />;
  if (state.status === "error") return <p role="alert">{state.message}</p>;
  const target = selectInitialRoute(state.payload);
  if (!target) {
    return (
      <main>
        <h1>No workspace available</h1>
        <p>There is no pane to open yet. Try again shortly.</p>
        <button type="button" onClick={() => void reload()}>
          Reload workspaces
        </button>
      </main>
    );
  }
  return <Navigate to={target} replace />;
}

function PaneRoute() {
  const { workspaceId, tabId, paneId } = useParams();
  const { state, reload } = useWorkspaces();
  if (state.status === "loading") return <p role="status">Loading workspaces…</p>;
  if (state.status === "unauthorized") return <EnrollmentGate onEnrolled={() => void reload()} />;
  if (state.status === "error") return <p role="alert">{state.message}</p>;
  if (!workspaceId || !tabId || !paneId) return <p role="alert">Incomplete route.</p>;

  const result = routeState(state.payload, { workspaceId, tabId, paneId });
  if (result.error) {
    const first = selectInitialRoute(state.payload);
    return (
      <main>
        <h1>{result.error}</h1>
        <p>
          The workspace, tab, or pane in this link no longer exists. Nothing was selected for you — pick a pane
          from the list instead.
        </p>
        {first && (
          <Link to={first}>Go to the first available pane</Link>
        )}
        <button type="button" onClick={() => void reload()}>
          Reload workspaces
        </button>
      </main>
    );
  }
  return <WorkspaceShell payload={state.payload} pane={result.pane} />;
}

export default function App() {
  return (
    <BrowserRouter>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <Routes>
        <Route path="/" element={<HomeRoute />} />
        <Route path="/w/:workspaceId/t/:tabId/p/:paneId" element={<PaneRoute />} />
        <Route
          path="*"
          element={
            <main>
              <h1>Page not found</h1>
              <Link to="/">Go to the first available pane</Link>
            </main>
          }
        />
      </Routes>
    </BrowserRouter>
  );
}
