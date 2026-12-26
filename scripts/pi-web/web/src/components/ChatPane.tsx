import { useCallback, useEffect, useRef, useState } from "react";
import { api, openEventStream } from "../api";
import { applyTranscriptDelta, initialTranscriptState, setTranscriptFollow, type TranscriptDelta, type TranscriptEntry, type TranscriptState } from "../stream";
import type { WorkspacePane } from "../types";
import { Composer } from "./Composer";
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

interface ChatPaneState {
  transcript: TranscriptState;
  pending: boolean;
  error: string | null;
  compaction: number;
  beforeWindow: boolean;
}

const MAX_BUFFERED_DELTAS = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}


function isValidEntry(value: unknown): value is TranscriptEntry {
  if (!isRecord(value)) return false;
  if (value.id !== undefined && !isString(value.id)) return false;
  if (value.parentId !== undefined && !isString(value.parentId)) return false;
  switch (value.kind) {
    case "session":
      return isString(value.ts);
    case "model_change":
      return isString(value.ts) && isString(value.provider) && isString(value.modelId);
    case "message": {
      if (!isString(value.ts) || !isString(value.role)) return false;
      if (value.text !== undefined && !isString(value.text)) return false;
      if (value.thinking !== undefined && !isString(value.thinking)) return false;
      if (value.provider !== undefined && !isString(value.provider)) return false;
      if (value.model !== undefined && !isString(value.model)) return false;
      if (value.durationMs !== undefined && typeof value.durationMs !== "number") return false;
      if (value.stopReason !== undefined && !isString(value.stopReason)) return false;
      if (value.toolCalls !== undefined) {
        if (!Array.isArray(value.toolCalls)) return false;
        for (const call of value.toolCalls) {
          if (!isRecord(call) || !isString(call.id) || !isString(call.name)) return false;
        }
      }
      return true;
    }
    case "tool_result": {
      if (!isString(value.ts)) return false;
      if (value.durationMs !== undefined && typeof value.durationMs !== "number") return false;
      if (value.toolCallId !== undefined && !isString(value.toolCallId)) return false;
      if (value.runId !== undefined && !isString(value.runId)) return false;
      if (value.toolName !== undefined && !isString(value.toolName)) return false;
      if (value.content !== undefined && !isString(value.content)) return false;
      if (value.isError !== undefined && typeof value.isError !== "boolean") return false;
      if (value.diff !== undefined && !isString(value.diff)) return false;
      if (value.contentTruncated !== undefined && typeof value.contentTruncated !== "boolean") return false;
      return true;
    }
    case "compaction":
      return isString(value.ts);
    case "custom":
      return isString(value.ts) && isString(value.customType);
    case "unknown":
      return isString(value.line);
    default:
      return false;
  }
}

type ParsedSnapshot =
  | { ok: true; payload: TranscriptPayload }
  | { ok: false; message: string };

function parseSnapshot(data: unknown): ParsedSnapshot {
  if (!isRecord(data)) return { ok: false, message: "Invalid transcript snapshot" };
  if (isString(data.error)) return { ok: false, message: `Transcript error: ${data.error}` };
  if (!isString(data.session) || !Array.isArray(data.entries)) return { ok: false, message: "Invalid transcript snapshot" };
  if (!Number.isInteger(data.compaction) || typeof data.pending !== "boolean") return { ok: false, message: "Invalid transcript snapshot" };
  for (const entry of data.entries) {
    if (!isValidEntry(entry)) return { ok: false, message: "Invalid transcript snapshot" };
  }
  return {
    ok: true,
    payload: { session: data.session, entries: data.entries as TranscriptEntry[], compaction: data.compaction as number, pending: data.pending },
  };
}

function parseDelta(data: unknown): TranscriptDelta | null {
  if (!isRecord(data)) return null;
  if (!isString(data.pane)) return null;
  if (data.kind !== "append" && data.kind !== "rewrite") return null;
  if (typeof data.reset !== "boolean" || !Array.isArray(data.entries)) return null;
  for (const entry of data.entries) {
    if (!isValidEntry(entry)) return null;
  }
  return { pane: data.pane, kind: data.kind, entries: data.entries as TranscriptEntry[], reset: data.reset };
}

/**
 * Whether a delta may change the server-owned `pending` flag. The browser
 * never re-derives questionnaire proof: it only asks the server again when
 * a reset, current pending state, a questionnaire call, or a result for a
 * questionnaire call appears.
 */
function mayChangePending(delta: TranscriptDelta, currentEntries: TranscriptEntry[], currentlyPending: boolean): boolean {
  if (delta.reset || currentlyPending) return true;
  const questionnaireIds = new Set<string>();
  const collect = (entries: TranscriptEntry[]) => {
    for (const entry of entries) {
      if (entry.kind === "message" && Array.isArray(entry.toolCalls)) {
        for (const call of entry.toolCalls) {
          if (call.name === "questionnaire") questionnaireIds.add(call.id);
        }
      }
    }
  };
  collect(currentEntries);
  collect(delta.entries);
  for (const entry of delta.entries) {
    if (entry.kind === "message" && Array.isArray(entry.toolCalls) && entry.toolCalls.some((call) => call.name === "questionnaire")) return true;
    if (entry.kind === "tool_result" && entry.toolCallId && questionnaireIds.has(entry.toolCallId)) return true;
  }
  return false;
}

/** Recompute a compaction marker only when one is present in the entries; otherwise preserve the previous metadata. */
function compactionForEntries(entries: TranscriptEntry[], previous: { compaction: number; beforeWindow: boolean }): { compaction: number; beforeWindow: boolean } {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.kind === "compaction") return { compaction: i, beforeWindow: false };
  }
  return { compaction: previous.compaction, beforeWindow: previous.beforeWindow };
}

export function ChatPane({ pane }: { pane: WorkspacePane }) {
  const initialState: ChatPaneState = {
    transcript: initialTranscriptState(pane.pane),
    pending: pane.pending,
    error: null,
    compaction: -1,
    beforeWindow: false,
  };
  const [state, setState] = useState<ChatPaneState>(() => initialState);
  const stateRef = useRef<ChatPaneState>(initialState);
  const generationRef = useRef(0);
  const retryRef = useRef<() => void>(() => {});

  const commit = useCallback((next: ChatPaneState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    const generation = ++generationRef.current;
    const isCurrent = () => generationRef.current === generation;

    // Per-generation scheduler state. Resetting on every effect run means a
    // late response or event from a superseded generation (same pane id, new
    // sessionPath) can never touch the new generation's state.
    let inflight = false;
    let dirty = false;
    let barrier = 0;
    let seq = 0;
    let snapshotValid = false;
    let buffer: Array<{ seq: number; delta: TranscriptDelta }> = [];
    let appendCredits = 0;

    commit({
      transcript: initialTranscriptState(pane.pane),
      pending: pane.pending,
      error: null,
      compaction: -1,
      beforeWindow: false,
    });

    const fetchSnapshot = async () => {
      try {
        const raw = await api<unknown>(`/api/transcript?session=${encodeURIComponent(pane.pane)}`);
        if (!isCurrent()) return;
        inflight = false;
        const parsed = parseSnapshot(raw);
        if (!parsed.ok) {
          snapshotValid = false;
          commit({
            ...stateRef.current,
            error: parsed.message,
            transcript: { ...stateRef.current.transcript, lifecycle: "error", needsSnapshot: true },
          });
          if (dirty) {
            dirty = false;
            scheduleSnapshot();
          }
          return;
        }
        const follow = stateRef.current.transcript.follow;
        commit({
          transcript: { ...initialTranscriptState(pane.pane), entries: parsed.payload.entries, follow, needsSnapshot: false, lifecycle: "idle" },
          pending: parsed.payload.pending,
          error: null,
          compaction: parsed.payload.compaction,
          beforeWindow: Number.isInteger(parsed.payload.compaction) && parsed.payload.compaction >= 0 && parsed.payload.entries[parsed.payload.compaction]?.kind !== "compaction",
        });
        snapshotValid = true;

        // Replay only deltas that arrived after this request's barrier, in
        // arrival order. A reset during replay re-enters needsSnapshot,
        // leaves later deltas buffered, and requests one follow-up snapshot.
        const replay = buffer.filter((item) => item.seq > barrier).sort((a, b) => a.seq - b.seq);
        buffer = [];
        let pendingDirty = false;
        for (let i = 0; i < replay.length; i++) {
          if (!isCurrent()) return;
          const current = stateRef.current;
          const nextTranscript = applyTranscriptDelta(current.transcript, replay[i]!.delta);
          if (replay[i]!.delta.reset) {
            buffer = replay.slice(i + 1);
            commit({ ...current, transcript: nextTranscript });
            snapshotValid = false;
            scheduleSnapshot();
            return;
          }
          if (mayChangePending(replay[i]!.delta, current.transcript.entries, current.pending)) pendingDirty = true;
          commit({ ...current, transcript: nextTranscript, error: null, ...compactionForEntries(nextTranscript.entries, current) });
        }
        if (pendingDirty || dirty) {
          dirty = false;
          scheduleSnapshot();
        }
      } catch (err) {
        if (!isCurrent()) return;
        inflight = false;
        snapshotValid = false;
        commit({
          ...stateRef.current,
          error: err instanceof Error ? err.message : "Transcript request failed",
          transcript: { ...stateRef.current.transcript, lifecycle: "error", needsSnapshot: true },
        });
        if (dirty) {
          dirty = false;
          scheduleSnapshot();
        }
      }
    };

    function scheduleSnapshot() {
      if (!isCurrent()) return;
      if (inflight) {
        dirty = true;
        return;
      }
      inflight = true;
      barrier = seq;
      void fetchSnapshot();
    }

    const handleDelta = (data: unknown) => {
      if (!isCurrent()) return;
      const delta = parseDelta(data);
      if (!delta) {
        // Invalid deltas never render; they invalidate the snapshot.
        snapshotValid = false;
        commit({
          ...stateRef.current,
          transcript: { ...stateRef.current.transcript, needsSnapshot: true },
        });
        scheduleSnapshot();
        return;
      }
      if (delta.pane !== pane.pane) return;
      seq += 1;
      if (inflight || !snapshotValid) {
        if (buffer.length >= MAX_BUFFERED_DELTAS) {
          // Overflow: discard the buffer and force a fresh snapshot instead
          // of silently dropping data the snapshot may already include.
          buffer = [];
          if (inflight) {
            dirty = true;
          } else {
            scheduleSnapshot();
          }
          return;
        }
        buffer.push({ seq, delta });
        appendCredits += 1;
        if (!inflight) scheduleSnapshot();
        return;
      }
      const current = stateRef.current;
      const nextTranscript = applyTranscriptDelta(current.transcript, delta);
      if (delta.reset) {
        appendCredits += 1;
        commit({ ...current, transcript: nextTranscript });
        snapshotValid = false;
        scheduleSnapshot();
        return;
      }
      appendCredits += 1;
      commit({ ...current, transcript: nextTranscript, error: null, ...compactionForEntries(nextTranscript.entries, current) });
      if (mayChangePending(delta, current.transcript.entries, current.pending)) scheduleSnapshot();
    };

    const handleLegacyAppend = (data: unknown) => {
      if (!isCurrent() || !isRecord(data) || !isString(data.pane) || data.pane !== pane.pane) return;
      if (data.kind !== "append" && data.kind !== "rewrite") return;
      // The server publishes transcript.delta before this legacy hint, so a
      // credit means the delta already handled the growth.
      if (appendCredits > 0) {
        appendCredits -= 1;
        return;
      }
      scheduleSnapshot();
    };

    retryRef.current = () => scheduleSnapshot();

    if (typeof EventSource === "undefined") {
      scheduleSnapshot();
      return () => {
        generationRef.current += 1;
        retryRef.current = () => {};
      };
    }

    // Open the event stream before requesting the initial snapshot so early
    // deltas are captured (buffered) rather than missed.
    const source = openEventStream(
      { "transcript.delta": handleDelta, append: handleLegacyAppend },
      () => {
        if (!isCurrent()) return;
        commit({
          ...stateRef.current,
          error: "Event stream closed",
          transcript: { ...stateRef.current.transcript, lifecycle: "error" },
        });
      },
    );
    scheduleSnapshot();
    return () => {
      generationRef.current += 1;
      retryRef.current = () => {};
      source.close();
    };
  }, [pane.pane, pane.sessionPath, commit]);

  return (
    <section aria-label="Chat pane" className="chat-pane">
      <header className="chat-header">
        <h2>{pane.label || pane.name || pane.pane}</h2>
        <p>
          <span className={`status-dot status-${pane.status}${pane.pending ? " pending" : ""}`} aria-hidden="true" />
          <span aria-label={`Status: ${pane.status}`}>{pane.status}</span>
          {state.pending && <span> · waiting for your answer</span>}
        </p>
      </header>
      <Transcript
        entries={state.transcript.entries}
        lifecycle={state.transcript.lifecycle}
        follow={state.transcript.follow}
        onFollowChange={(follow) => commit({ ...stateRef.current, transcript: setTranscriptFollow(stateRef.current.transcript, follow) })}
        error={state.error}
        onRetry={() => retryRef.current()}
        compaction={state.compaction}
        beforeWindow={state.beforeWindow}
      />
      <Composer key={`${pane.pane}:${pane.sessionPath}`} row={pane} transcriptPending={state.pending} entries={state.transcript.entries} onTranscriptRefresh={() => retryRef.current()} />
    </section>
  );
}
