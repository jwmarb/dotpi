import { useEffect, useRef, useState } from "react";
import type { WorkspacePane } from "../types";

export interface FileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface FileListResponse {
  root: string;
  entries: FileEntry[];
}

export interface FileReadResponse {
  path: string;
  text: string;
  truncated: boolean;
}

async function fetchJson(path: string): Promise<{ ok: true; data: unknown } | { ok: false; message: string }> {
  try {
    const response = await fetch(path, { credentials: "same-origin" });
    if (response.ok) {
      try { return { ok: true, data: await response.json() }; } catch { return { ok: false, message: "Invalid file response" }; }
    }
    let payload: unknown;
    try { payload = await response.json(); } catch { payload = undefined; }
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>;
      const reason = typeof rec.reason === "string" && rec.reason ? rec.reason : typeof rec.error === "string" ? rec.error : undefined;
      if (reason) return { ok: false, message: reason };
    }
    return { ok: false, message: `File request failed: ${response.status}` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "File request failed" };
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function FileTree({ pane, active = true }: { pane: WorkspacePane; active?: boolean }) {
  const [pathState, setPathState] = useState<{ key: string; path: string }>({ key: "", path: "" });
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; text: string; truncated: boolean } | null>(null);
  const generationRef = useRef(0);
  const identityKey = `${pane.pane}\0${pane.workspaceId}\0${pane.tabId}\0${pane.sessionPath}\0${pane.cwd}\0${pane.kind}`;
  const prevKeyRef = useRef<string | null>(null);
  const keyRef = useRef(identityKey);
  keyRef.current = identityKey;
  // On identity change, invalidate immediately: clear root-owned state and
  // bump the generation so in-flight list/read responses cannot commit.
  useEffect(() => {
    if (prevKeyRef.current === identityKey) return;
    prevKeyRef.current = identityKey;
    generationRef.current++;
    setPathState({ key: identityKey, path: "" });
    setEntries([]);
    setPreview(null);
    setError(null);
  }, [identityKey]);

  useEffect(() => {
    if (!active || pathState.key !== identityKey) return;
    const currentPath = pathState.path;
    const generation = ++generationRef.current;
    const keyAtStart = identityKey;
    void (async () => {
      const result = await fetchJson(`/api/files/list?pane=${encodeURIComponent(pane.pane)}&path=${encodeURIComponent(currentPath)}`);
      if (generationRef.current !== generation || keyRef.current !== keyAtStart) return;
      if (!result.ok) { setError(result.message); setEntries([]); return; }
      if (!isRecord(result.data) || !Array.isArray(result.data.entries)) { setError("Invalid file list response"); setEntries([]); return; }
      const valid = (result.data.entries as unknown[]).filter((e): e is FileEntry => isRecord(e) && typeof e.name === "string" && typeof e.path === "string" && typeof e.isDirectory === "boolean");
      setError(null);
      setEntries(valid);
    })();
  }, [identityKey, pathState, active]);

  const openFile = async (path: string) => {
    const generation = ++generationRef.current;
    const keyAtStart = identityKey;
    const result = await fetchJson(`/api/files/read?pane=${encodeURIComponent(pane.pane)}&path=${encodeURIComponent(path)}`);
    if (generationRef.current !== generation || keyRef.current !== keyAtStart) return;
    if (!result.ok) { setError(result.message); return; }
    if (!isRecord(result.data) || typeof result.data.text !== "string" || typeof result.data.truncated !== "boolean" || typeof result.data.path !== "string") {
      setError("Invalid file read response");
      return;
    }
    setError(null);
    setPreview({ path: result.data.path, text: result.data.text, truncated: result.data.truncated });
  };

  const currentPath = pathState.key === identityKey ? pathState.path : "";
  const parentPath = currentPath.includes("/") ? currentPath.slice(0, currentPath.lastIndexOf("/")) : "";
  return (
    <section aria-label="Files" className="file-tree">
      <h3>Files</h3>
      {currentPath && (
        <button type="button" onClick={() => { setPreview(null); setPathState({ key: identityKey, path: parentPath }); }}>Up</button>
      )}
      {error && <p role="alert">{error}</p>}
      <ul>
        {entries.map((entry) => (
          <li key={entry.path}>
            <button type="button" onClick={() => {
              if (entry.isDirectory) { setPreview(null); setPathState({ key: identityKey, path: entry.path }); }
              else void openFile(entry.path);
            }}>
              <span>{entry.name}</span>{entry.isDirectory && <span aria-hidden="true">/</span>}
            </button>
          </li>
        ))}
      </ul>
      {preview && (
        <div aria-label="File preview">
          <p>{preview.path}{preview.truncated ? " (truncated)" : ""}</p>
          <pre>{preview.text}</pre>
        </div>
      )}
    </section>
  );
}
