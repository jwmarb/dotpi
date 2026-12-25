import { useCallback, useEffect, useRef, useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { ApiError, api } from "./api";
import { EnrollmentGate } from "./components/EnrollmentGate";
import { WorkspaceShell } from "./components/WorkspaceShell";
import { enrollFromHash } from "./enrollment";
import { initTheme } from "./theme";
import type { WorkspacePayload } from "./types";
import { parsePaneRoute, routeState, selectInitialRoute } from "./workspace";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; payload: WorkspacePayload }
  | { status: "unauthorized" }
  | { status: "error"; message: string };

/**
 * The `#enroll=` exchange runs BEFORE any `/api/workspaces` fetch — on every
 * route and on every failure path (legacy boot: `await enrollFromHash()` then
 * `fetchSessions()`). A valid cookie still gets the exchange; a 500 still
 * gets it first. Only a failed exchange shows the gate instead of loading.
 */
type EnrollmentState = "pending" | "done" | "failed";

function useEnrollmentBootstrap(): [EnrollmentState, (next: EnrollmentState) => void] {
  const [state, setState] = useState<EnrollmentState>(() =>
    window.location.hash.startsWith("#enroll=") ? "pending" : "done",
  );
  const started = useRef(false);
  useEffect(() => {
    if (!window.location.hash.startsWith("#enroll=") || started.current) return;
    started.current = true;
    void enrollFromHash().then((outcome) => setState(outcome === "failed" ? "failed" : "done"));
  }, []);
  return [state, setState];
}

function useWorkspaces(enabled: boolean) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const seqRef = useRef(0);
  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setState({ status: "loading" });
    try {
      const payload = await api<WorkspacePayload>("/api/workspaces");
      if (seq !== seqRef.current) return;
      setState({ status: "ready", payload });
    } catch (err) {
      if (seq !== seqRef.current) return;
      if (err instanceof ApiError && err.status === 401) setState({ status: "unauthorized" });
      else setState({ status: "error", message: "Could not load workspaces." });
    }
  }, []);
  // Background refresh: fetch and commit a ready payload without touching
  // `loading`; a newer request supersedes an older one by sequence guard.
  const refresh = useCallback(async (): Promise<WorkspacePayload | undefined> => {
    const seq = ++seqRef.current;
    try {
      const payload = await api<WorkspacePayload>("/api/workspaces");
      if (seq !== seqRef.current) return undefined;
      setState({ status: "ready", payload });
      return payload;
    } catch {
      return undefined;
    }
  }, []);
  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load]);
  return { state, reload: load, refresh };
}

function Main({ children }: { children: React.ReactNode }) {
  return <main id="main-content" tabIndex={-1}>{children}</main>;
}

function HomeRoute({ enrollment, setEnrollment }: { enrollment: EnrollmentState; setEnrollment: (s: EnrollmentState) => void }) {
  const { state, reload } = useWorkspaces(enrollment === "done");
  if (enrollment === "pending") return <Main><p role="status">Loading workspaces…</p></Main>;
  if (enrollment === "failed") {
    return <EnrollmentGate onEnrolled={() => setEnrollment("done")} />;
  }
  if (state.status === "loading") return <Main><p role="status">Loading workspaces…</p></Main>;
  if (state.status === "unauthorized") return <EnrollmentGate onEnrolled={() => void reload()} />;
  if (state.status === "error") return <Main><p role="alert">{state.message}</p></Main>;
  const target = selectInitialRoute(state.payload);
  if (!target) {
    return (
      <Main>
        <h1>No workspace available</h1>
        <p>There is no pane to open yet. Try again shortly.</p>
        <button type="button" onClick={() => void reload()}>
          Reload workspaces
        </button>
      </Main>
    );
  }
  return <Main><Navigate to={target} replace /></Main>;
}

function PaneRoute({ enrollment, setEnrollment }: { enrollment: EnrollmentState; setEnrollment: (s: EnrollmentState) => void }) {
  const { pathname, search } = useLocation();
  const { state, reload, refresh } = useWorkspaces(enrollment === "done");
  if (enrollment === "pending") return <Main><p role="status">Loading workspaces…</p></Main>;
  if (enrollment === "failed") {
    return <EnrollmentGate onEnrolled={() => setEnrollment("done")} />;
  }
  if (state.status === "loading") return <Main><p role="status">Loading workspaces…</p></Main>;
  if (state.status === "unauthorized") return <EnrollmentGate onEnrolled={() => void reload()} />;
  if (state.status === "error") return <Main><p role="alert">{state.message}</p></Main>;
  // Parse the RAW pathname exactly once (parsePaneRoute): React Router's
  // useParams applies a second %2F -> / rewrite, which would corrupt a raw
  // herdr id that literally contains "%2F" (e.g. w5%2Ft1 encoded as w5%252Ft1).
  const route = parsePaneRoute(pathname);
  if (!route) return <Main><p role="alert">Incomplete route.</p></Main>;
  const result = routeState(state.payload, route);
  if (result.error) {
    const first = selectInitialRoute(state.payload);
    return (
      <Main>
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
      </Main>
    );
  }
  return <WorkspaceShell payload={state.payload} pane={result.pane} routeLocation={{ pathname, search }} onRefresh={refresh} />;
}
function NotFoundRoute({ enrollment, setEnrollment }: { enrollment: EnrollmentState; setEnrollment: (s: EnrollmentState) => void }) {
  if (enrollment === "pending") return <Main><p role="status">Loading workspaces…</p></Main>;
  if (enrollment === "failed") {
    return <EnrollmentGate onEnrolled={() => setEnrollment("done")} />;
  }
  return (
    <Main>
      <h1>Page not found</h1>
      <Link to="/">Go to the first available pane</Link>
    </Main>
  );
}

export default function App() {
  const [enrollment, setEnrollment] = useEnrollmentBootstrap();
  // Theme init runs before enrollment/workspace loading, like legacy boot.
  useEffect(() => initTheme(), []);
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<HomeRoute enrollment={enrollment} setEnrollment={setEnrollment} />} />
        <Route path="/w/:workspaceId/t/:tabId/p/:paneId" element={<PaneRoute enrollment={enrollment} setEnrollment={setEnrollment} />} />
        <Route path="*" element={<NotFoundRoute enrollment={enrollment} setEnrollment={setEnrollment} />} />
      </Routes>
    </BrowserRouter>
  );
}
