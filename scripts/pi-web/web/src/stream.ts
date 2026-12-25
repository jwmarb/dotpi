/**
 * Client-side streaming state for the active-branch transcript.
 *
 * The server owns the one transcript parser and the active-branch walk; this
 * module only merges the wire shapes it already serves — `/api/transcript`
 * snapshots and `transcript.delta` SSE frames — into renderable state. No
 * JSONL parsing happens in the browser.
 */

export interface ToolCallRef {
  id: string;
  name: string;
  arguments?: unknown;
}

export interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  total?: number;
}

/**
 * Client mirror of the server's parsed entry union (analytics.ts). Field
 * names follow the wire shape exactly; this restates only what the browser
 * renders and never re-derives branch, pairing, or questionnaire rules.
 */
export type TranscriptEntry =
  | { kind: "session"; ts: string; id?: string; parentId?: string; cwd?: string }
  | { kind: "model_change"; ts: string; id?: string; parentId?: string; provider: string; modelId: string }
  | {
      kind: "message";
      ts: string;
      id?: string;
      parentId?: string;
      role: string;
      text?: string;
      thinking?: string;
      provider?: string;
      model?: string;
      usage?: Usage;
      durationMs?: number;
      stopReason?: string;
      toolCalls?: readonly ToolCallRef[];
    }
  | {
      kind: "tool_result";
      ts: string;
      id?: string;
      parentId?: string;
      durationMs?: number;
      toolCallId?: string;
      runId?: string;
      toolName?: string;
      content?: string;
      isError?: boolean;
      diff?: string;
      contentTruncated?: true;
    }
  | { kind: "compaction"; ts: string; id?: string; parentId?: string }
  | { kind: "custom"; ts: string; id?: string; parentId?: string; customType: string }
  | { kind: "unknown"; line: string; id?: string; parentId?: string };

export interface TranscriptState {
  pane: string;
  entries: TranscriptEntry[];
  follow: boolean;
  needsSnapshot: boolean;
  lifecycle: "idle" | "streaming" | "error";
}

export interface TranscriptDelta {
  pane: string;
  kind: "append" | "rewrite";
  entries: TranscriptEntry[];
  reset: boolean;
}

export function initialTranscriptState(pane: string): TranscriptState {
  return { pane, entries: [], follow: true, needsSnapshot: false, lifecycle: "idle" };
}

export function setTranscriptFollow(state: TranscriptState, follow: boolean): TranscriptState {
  return follow === state.follow ? state : { ...state, follow };
}

/** Coarse, human-readable lifecycle label — the only text a live region announces. */
export function lifecycleLabel(lifecycle: TranscriptState["lifecycle"]): string {
  switch (lifecycle) {
    case "streaming":
      return "Transcript streaming";
    case "error":
      return "Transcript error";
    case "idle":
      return "Transcript idle";
  }
}

/**
 * Merge one `transcript.delta` frame into state. Idempotent for appends:
 * entries are deduplicated by stable `id`, so a replayed frame (e.g. after a
 * reconnect) never duplicates rows. `reset: true` clears the branch and marks
 * `needsSnapshot` so the caller refetches `/api/transcript` instead of
 * merging a suffix onto a branch that no longer matches. Non-reset appends
 * and rewrites preserve `needsSnapshot`; only a validated snapshot (the
 * caller, in ChatPane) may clear it.
 * panes are ignored.
 */
export function applyTranscriptDelta(state: TranscriptState, delta: TranscriptDelta): TranscriptState {
  if (!delta || delta.pane !== state.pane || !Array.isArray(delta.entries)) return state;
  if (delta.reset) {
    return { ...state, entries: [], needsSnapshot: true, lifecycle: "idle" };
  }
  if (delta.kind === "rewrite") {
    const seen = new Set<string>();
    const entries: TranscriptEntry[] = [];
    for (const entry of delta.entries) {
      if (typeof entry?.id === "string" && entry.id) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
      }
      entries.push(entry);
    }
    return { ...state, entries, needsSnapshot: state.needsSnapshot, lifecycle: entries.length > 0 ? "streaming" : state.lifecycle };
  }
  // append
  const seen = new Set<string>();
  for (const entry of state.entries) {
    if (typeof entry?.id === "string" && entry.id) seen.add(entry.id);
  }
  const fresh: TranscriptEntry[] = [];
  for (const entry of delta.entries) {
    if (typeof entry?.id === "string" && entry.id) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
    }
    fresh.push(entry);
  }
  if (fresh.length === 0) return state;
  return { ...state, entries: [...state.entries, ...fresh], needsSnapshot: state.needsSnapshot, lifecycle: "streaming" };
}
