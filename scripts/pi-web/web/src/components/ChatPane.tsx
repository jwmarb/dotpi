import { useCallback, useEffect, useRef, useState } from "react";
import { api, openEventStream } from "../api";
import { applyTranscriptDelta, initialTranscriptState, setTranscriptFollow, type TranscriptDelta, type TranscriptEntry, type TranscriptState } from "../stream";
import type { WorkspacePane } from "../types";
import { Transcript } from "./Transcript";

/**
 * Pi-kind panes only (PaneStage owns the `kind` decision). Fetches the
 * server's active-branch snapshot from `/api/transcript?session=<pane>` and
 * merges `transcript.delta` frames over the existing `/api/events` stream.
 * The browser never parses the session file: entries arrive already walked
 * to the active branch by the daemon.
 */

interface TranscriptPayload {
  session: string;
  entries: TranscriptEntry[];
  compaction: number;
  pending: boolean;
}

function isDelta(data: unknown): data is TranscriptDelta {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return typeof d.pane === "string" && (d.kind === "append" || d.kind === "rewrite") && Array.isArray(d.entries) && typeof d.reset === "boolean";
}

export function ChatPane({ pane }: { pane: WorkspacePane }) {
  const [state, setState] = useState<TranscriptState>(() => initialTranscriptState(pane.pane));
  const [pending, setPending] = useState<boolean>(pane.pending);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const stateRef = useRef<TranscriptState>(initialTranscriptState(pane.pane));

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const payload = await api<TranscriptPayload>(`/api/transcript?session=${encodeURIComponent(pane.pane)}`);
      if (request !== requestRef.current) return; // a newer pane/load superseded this one
      setPending(payload.pending);
      const next: TranscriptState = { ...initialTranscriptState(pane.pane), entries: payload.entries, lifecycle: "idle" };
      stateRef.current = next;
      setState(next);
    } catch (err) {
      if (request !== requestRef.current) return;
      setError(err instanceof Error ? err.message : "Transcript request failed");
      setState((prev) => ({ ...prev, lifecycle: "error", needsSnapshot: false }));
    }
  }, [pane.pane]);

  // Snapshot + live deltas, reset whenever the pane changes.
  useEffect(() => {
    stateRef.current = initialTranscriptState(pane.pane);
    setState(initialTranscriptState(pane.pane));
    setError(null);
    void load();
    if (typeof EventSource === "undefined") return () => { requestRef.current++; }; // snapshot-only where SSE is unavailable (e.g. jsdom)

    const source = openEventStream(
      {
        "transcript.delta": (data) => {
          if (!isDelta(data)) return;
          const next = applyTranscriptDelta(stateRef.current, data);
          stateRef.current = next;
          setState(next);
          if (next.needsSnapshot) void load();
        },
      },
      () => {
        // The stream closed (unauthorized): surface it as an error state.
        setError("Event stream closed");
        setState((prev) => ({ ...prev, lifecycle: "error" }));
      },
    );
    return () => {
      requestRef.current++;
      source.close();
    };
  }, [pane.pane, load]);

  return (
    <section aria-label="Chat pane">
      <header>
        <h2>{pane.label || pane.name || pane.pane}</h2>
        <p>
          <span aria-label={`Status: ${pane.status}`}>{pane.status}</span>
          {pending && <span> · waiting for your answer</span>}
        </p>
      </header>
      <Transcript
        entries={state.entries}
        lifecycle={state.lifecycle}
        follow={state.follow}
        onFollowChange={(follow) => { const next = setTranscriptFollow(stateRef.current, follow); stateRef.current = next; setState(next); }}
        error={error}
        onRetry={() => void load()}
      />
    </section>
  );
}
