import { useEffect, useRef, useState } from "react";
import type { WorkspacePane } from "../types";
import {
  terminalIdentityFromPane,
  terminalKey,
  type TerminalIdentity,
  type TerminalOutputDelta,
  type TerminalReadError,
  type TerminalRuntime,
  type TerminalStore,
} from "../terminal-store";

export interface TerminalPaneProps {
  pane: WorkspacePane;
  store: TerminalStore;
  runtime: TerminalRuntime;
  active?: boolean;
  evicted?: boolean;
  onEscape: () => void;
  onToast?: (text: string) => void;
  enlarged?: boolean;
  onToggleEnlarge?: () => void;
}

async function postTerminalInput(
  paneId: string,
  body: { pane: string; text: string } | { pane: string; keys: string[] },
  onToast?: (text: string) => void,
): Promise<void> {
  try {
    const response = await fetch("/api/terminal/input", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.ok) return;
    let payload: unknown;
    try { payload = await response.json(); } catch { payload = undefined; }
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>;
      const reason = typeof rec.reason === "string" && rec.reason ? rec.reason : typeof rec.error === "string" ? rec.error : undefined;
      if (reason) { onToast?.(reason); return; }
    }
    onToast?.(`Terminal input failed: ${response.status}`);
  } catch (err) {
    onToast?.(err instanceof Error ? err.message : "Terminal input failed");
  }
}

export function TerminalPane({ pane, store, runtime, active, evicted, onEscape, onToast, enlarged, onToggleEnlarge }: TerminalPaneProps) {
  const fitRef = useRef<{ fit?: () => void } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const paneId = pane.pane;
  const identity: TerminalIdentity = terminalIdentityFromPane(pane);
  const key = terminalKey(identity);
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const prevActiveRef = useRef(false);
  const [readError, setReadError] = useState<string | null>(null);

  // Recency only; activation (false -> true) is a separate intentional read.
  useEffect(() => {
    if (active) runtime.retain?.(identity);
  }, [active, key, runtime]);

  useEffect(() => {
    if (active && !prevActiveRef.current) {
      runtime.activate?.(identity);
    }
    prevActiveRef.current = !!active;
  }, [active, key, runtime]);

  useEffect(() => {
    if (evicted) {
      const current = cleanupRef.current;
      current?.();
      if (cleanupRef.current === current) cleanupRef.current = null;
    }
  }, [evicted]);
  // Re-fit xterm when the container resizes (enlarge/collapse changes
  // only the local viewport; the herdr pane geometry is untouched).
  useEffect(() => {
    if (typeof ResizeObserver !== "function" || !containerRef.current) return;
    const observer = new ResizeObserver(() => { fitRef.current?.fit?.(); });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [key]);


  useEffect(() => {
    setReadError(null);
    let cancelled = false;
    let detach: (() => void) | null = null;
    let term: any = null;
    let fit: any = null;
    const cleanup = () => {
      detach?.();
      detach = null;
      try { fit?.dispose?.(); } catch { /* ignore */ }
      fitRef.current = null;
      try { term?.dispose?.(); } catch { /* ignore */ }
      term = null;
      fit = null;
    };
    cleanupRef.current = cleanup;
    // Attach before dynamic imports: the runtime/store own deltas until
    // xterm is ready, and cleanup can detach immediately on remap.
    detach = runtime.attach(identity, (delta: TerminalOutputDelta) => {
      if (cancelled || !term) return;
      setReadError(null);
      if (delta.reset) {
        try { term.reset(); } catch { /* ignore */ }
      }
      term.write(delta.text);
    }, (error: TerminalReadError) => {
      if (cancelled) return;
      setReadError(error?.message ?? "Terminal read failed");
    });
    void (async () => {
      try {
        const [{ Terminal }, { FitAddon }] = await Promise.all([
          import("@xterm/xterm"),
          import("@xterm/addon-fit"),
        ]);
        if (cancelled || !containerRef.current) return;
        term = new Terminal({ cursorBlink: true });
        fit = new FitAddon();
        try { term.loadAddon?.(fit); } catch { /* ignore */ }
        fitRef.current = fit as unknown as { fit?: () => void } | null;
        term.open(containerRef.current);
        try { fit.fit?.(); } catch { /* jsdom / hidden */ }
        // Write the current ordered baseline once; deltas received while
        // imports were pending are already reflected in the store snapshot.
        const snapshot = store.snapshot(key);
        if (snapshot) term.write(snapshot);
        term.onData((data: string) => {
          if (data === "\r" || data === "\r\n") {
            void postTerminalInput(paneId, { pane: paneId, keys: ["enter"] }, onToastRef.current);
          } else if (data) {
            void postTerminalInput(paneId, { pane: paneId, text: data }, onToastRef.current);
          }
        });
        term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
          if (event.ctrlKey && event.shiftKey && (event.key === "Escape" || event.key === "Esc")) {
            event.preventDefault();
            onEscapeRef.current();
            return false;
          }
          return true;
        });
      } catch {
        // xterm unavailable: keep the header/canvas shell mounted.
      }
    })();
    return () => {
      cancelled = true;
      if (cleanupRef.current === cleanup) cleanupRef.current = null;
      cleanup();
    };
    // Identity key includes workspace/tab/cwd: a remapped pane is a new
    // generation. active/onEscape/onToast are handled via refs/separate effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return (
    <section aria-label="Terminal pane" className="terminal-pane">
      <header className="terminal-header">
        <h2>{pane.label || pane.name || pane.pane}</h2>
        <p><span aria-label={`Status: ${pane.status}`}>{pane.status}</span></p>
        <div className="terminal-header-actions">
          <span className="utility-shell-label">Bash / PowerShell</span>
          {onToggleEnlarge && (
            <button type="button" className="terminal-enlarge" aria-label={enlarged ? "Restore terminal size" : "Enlarge terminal"} aria-pressed={enlarged} onClick={(e) => { onToggleEnlarge(); e.currentTarget.focus(); }}>⤢</button>
          )}
        </div>
      </header>
      {readError && (
        <div role="alert" className="terminal-read-error">
          <p>{readError}</p>
          <button type="button" onClick={() => { setReadError(null); runtime.retry?.(identity); }}>Retry terminal read</button>
        </div>
      )}
      <div ref={containerRef} aria-label="Terminal canvas" className="terminal-canvas" />
      <div className="terminal-touch" aria-label="Terminal touch controls">
        <button type="button" onClick={() => void postTerminalInput(paneId, { pane: paneId, keys: ["enter"] }, onToastRef.current)}>Enter</button>
        <button type="button" onClick={onEscape}>Leave terminal</button>
      </div>
    </section>
  );
}
