import { useEffect, useId, useRef, useState } from "react";
import { api } from "../api";
import { applySlashCompletion, slashCompletion, type CompletionItem } from "../completion";
import type { TranscriptEntry } from "../stream";
import type { ControlName, WorkspacePane, WorkspacePayload } from "../types";
import { Button } from "./ui/button";
import { Sheet } from "./ui/sheet";
import { ModelCombobox } from "./ModelCombobox";
import { Questionnaire } from "./Questionnaire";
import { SlashCompletion } from "./SlashCompletion";

export interface ControlOutcome {
  ok: boolean;
  status: number;
  reason?: string;
  error?: string;
  payload?: unknown;
}

export type ControlSender = (path: string, body: Record<string, unknown>) => Promise<ControlOutcome>;

const UNPROVEN_COPY = "a previous answer to this pane's questionnaire went unproven — the modal is disabled; answer at the terminal.";
const REFUSAL_FALLBACK = "the server refused the action";

function decision(row: WorkspacePane, name: ControlName): { allowed: boolean; reason: string } {
  const d = (row.controls as Record<string, unknown> | undefined)?.[name];
  if (d && typeof d === "object" && typeof (d as { allowed?: unknown }).allowed === "boolean") {
    return d as { allowed: boolean; reason: string };
  }
  return { allowed: false, reason: "not offered for this pane" };
}

export function composerAction(
  row: WorkspacePane,
  text: string,
): { kind: "send" | "abort" | "answer" | "cancel" | "disabled"; reason?: string } {
  if (row.pending) {
    if (row.modalDisabled) return { kind: "disabled", reason: UNPROVEN_COPY };
    const answer = decision(row, "answer");
    if (answer.allowed) return { kind: "answer" };
    const cancel = decision(row, "cancel");
    if (cancel.allowed) return { kind: "cancel" };
    return { kind: "disabled", reason: answer.reason };
  }
  const prompt = decision(row, "prompt");
  if (!prompt.allowed) {
    // Working rows use Abort rather than Send; other non-ready rows fail closed
    // with the prompt matrix reason.
    if (row.status === "working") {
      const abort = decision(row, "abort");
      if (abort.allowed) return { kind: "abort" };
      return { kind: "disabled", reason: prompt.reason };
    }
    return { kind: "disabled", reason: prompt.reason };
  }
  if (!text.trim()) return { kind: "disabled" };
  return { kind: "send" };
}

export async function postControl(path: string, body: Record<string, unknown>): Promise<ControlOutcome> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { ok: false, status: 0, reason: err instanceof Error ? err.message : REFUSAL_FALLBACK };
  }
  if (response.ok) {
    let payload: unknown;
    try { payload = await response.json(); } catch { payload = undefined; }
    return { ok: true, status: response.status, payload };
  }
  let payload: unknown;
  try { payload = await response.json(); } catch { payload = undefined; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, status: response.status, reason: REFUSAL_FALLBACK, payload };
  }
  const rec = payload as Record<string, unknown>;
  const error = typeof rec.error === "string" ? rec.error : undefined;
  const reason = typeof rec.reason === "string" && rec.reason ? rec.reason : error ?? REFUSAL_FALLBACK;
  return { ok: false, status: response.status, reason, error, payload };
}

export interface ComposerProps {
  row: WorkspacePane;
  transcriptPending?: boolean;
  entries?: readonly TranscriptEntry[];
  onTranscriptRefresh?: () => void;
}

interface ConfirmState {
  title: string;
  body: string;
  buttonLabel: string;
  onConfirm: () => Promise<void> | void;
}

function isCompletionItem(value: unknown): value is CompletionItem {
  return !!value && typeof value === "object" && (((value as Record<string, unknown>).kind === "command" || (value as Record<string, unknown>).kind === "skill") &&
    typeof (value as Record<string, unknown>).name === "string" && ((value as Record<string, unknown>).name as string).length > 0 &&
    typeof (value as Record<string, unknown>).description === "string" &&
    typeof (value as Record<string, unknown>).insertText === "string" &&
    ((value as Record<string, unknown>).parameterHint === undefined || typeof (value as Record<string, unknown>).parameterHint === "string"));
}

export function Composer({ row, transcriptPending, entries, onTranscriptRefresh }: ComposerProps) {
  const idPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [controlRow, setControlRow] = useState<WorkspacePane>(row);
  const controlRowRef = useRef(row);
  controlRowRef.current = controlRow;
  const prevIdentityRef = useRef(`${row.pane}\0${row.sessionPath}`);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const refreshIdentityRef = useRef(`${row.pane}\0${row.sessionPath}`);
  const refreshGenerationRef = useRef(0);
  const sendBusyRef = useRef(false);
  const inputLockedRef = useRef(false);
  if (refreshIdentityRef.current !== `${row.pane}\0${row.sessionPath}`) {
    refreshIdentityRef.current = `${row.pane}\0${row.sessionPath}`;
    refreshGenerationRef.current += 1;
  }

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  useEffect(() => {
    const identity = `${row.pane}\0${row.sessionPath}`;
    if (prevIdentityRef.current !== identity) {
      prevIdentityRef.current = identity;
      setControlRow(row);
      setDraft("");
    } else {
      setControlRow(row);
    }
  }, [row.pane, row.sessionPath, row]);

  const [draft, setDraft] = useState("");
  const [controlError, setControlError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionError, setNewSessionError] = useState<string | null>(null);
  const [project, setProject] = useState("");
  const [cwd, setCwd] = useState("");
  const [firstPrompt, setFirstPrompt] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [completionItems, setCompletionItems] = useState<CompletionItem[]>([]);
  const [completionLoaded, setCompletionLoaded] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [completionDismissed, setCompletionDismissed] = useState(false);
  const [sendBusy, setSendBusy] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const refreshWorkspaces = async (captured: WorkspacePane) => {
    const seq = ++refreshSeqRef.current;
    try {
      const payload = await api<WorkspacePayload>("/api/workspaces");
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      if (controlRowRef.current.pane !== captured.pane || controlRowRef.current.sessionPath !== captured.sessionPath) return;
      if (!payload || !Array.isArray(payload.panes)) return;
      const matches = payload.panes.filter((p) => p.pane === captured.pane && p.sessionPath === captured.sessionPath);
      if (matches.length !== 1) return;
      setControlRow(matches[0]!);
    } catch {
      // Preserve the current local row on network/parse failures.
    }
  };

  const sendControl: ControlSender = async (path, body) => {
    const captured = controlRowRef.current;
    const outcome = await postControl(path, body);
    if (outcome.status !== 0) {
      void refreshWorkspaces(captured);
    }
    if (!outcome.ok) {
      setControlError(outcome.reason ?? outcome.error ?? REFUSAL_FALLBACK);
    }
    return outcome;
  };

  // Fetch the completion catalog lazily, only when a slash token is present.
  const lastWhitespace = Math.max(draft.lastIndexOf(" "), draft.lastIndexOf("\t"), draft.lastIndexOf("\n"));
  const trailingToken = draft.slice(lastWhitespace + 1);
  const wantsCompletion = trailingToken.startsWith("/");
  useEffect(() => {
    if (!wantsCompletion || completionLoaded) return;
    let cancelled = false;
    void (async () => {
      try {
        const payload = await api<unknown>("/api/catalog/completions");
        if (cancelled || !mountedRef.current) return;
        const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
        const all = [...(Array.isArray(rec?.commands) ? rec.commands : []), ...(Array.isArray(rec?.skills) ? rec.skills : [])];
        setCompletionItems(all.filter(isCompletionItem));
      } catch {
        if (!cancelled && mountedRef.current) setCompletionItems([]);
      } finally {
        if (!cancelled && mountedRef.current) setCompletionLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, [wantsCompletion, completionLoaded]);

  const completion = !completionDismissed && completionLoaded && wantsCompletion ? slashCompletion(draft, completionItems) : undefined;
  const disagreement = transcriptPending !== undefined && transcriptPending !== controlRow.pending;
  const inputLocked = disagreement || (transcriptPending ?? controlRow.pending) === true;
  inputLockedRef.current = inputLocked;
  const rawAction = composerAction(controlRow, draft);
  const action = disagreement ? { kind: "disabled" as const } : rawAction;
  const promptDecision = decision(controlRow, "prompt");
  const thinkingDecision = decision(controlRow, "thinking");
  const abortDecision = decision(controlRow, "abort");
  const showQuestionnaire = !disagreement && (transcriptPending ?? controlRow.pending) === true;
  const capturedRefreshGeneration = refreshGenerationRef.current;
  const guardedOnTranscriptRefresh = onTranscriptRefresh ? () => {
    if (!mountedRef.current) return;
    if (refreshGenerationRef.current !== capturedRefreshGeneration) return;
    onTranscriptRefresh();
  } : undefined;

  const autogrow = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  };

  const doSend = async () => {
    if (sendBusyRef.current || inputLockedRef.current || action.kind !== "send") return;
    const sentDraft = draft;
    const text = draft.trim();
    if (!text) return;
    sendBusyRef.current = true;
    setSendBusy(true);
    try {
      setControlError(null);
      const outcome = await sendControl("/api/prompt", { pane: controlRowRef.current.pane, text });
      if (outcome.ok) setDraft((current) => current === sentDraft ? "" : current);
    } finally {
      sendBusyRef.current = false;
      setSendBusy(false);
    }
  };

  const openConfirm = (state: ConfirmState) => setConfirm(state);

  const submitNewSession = async (event: React.FormEvent) => {
    event.preventDefault();
    const projectValue = project.trim();
    const cwdValue = cwd.trim();
    const promptValue = firstPrompt.trim();
    if (!projectValue || !cwdValue) {
      setNewSessionError("project and cwd are both required");
      return;
    }
    const outcome = await sendControl("/api/session/start", {
      project: projectValue, cwd: cwdValue, ...(promptValue ? { firstPrompt: promptValue } : {}),
    });
    if (outcome.ok) {
      setNewSessionOpen(false);
      setProject(""); setCwd(""); setFirstPrompt(""); setNewSessionError(null);
    } else {
      setNewSessionError(outcome.reason ?? outcome.error ?? REFUSAL_FALLBACK);
    }
  };

  return (
    <section aria-label="Composer" className="composer">
      {showQuestionnaire && (
        <Questionnaire row={controlRow} pending={transcriptPending ?? controlRow.pending} entries={entries ?? []} sendControl={sendControl} onTranscriptRefresh={guardedOnTranscriptRefresh} />
      )}
      <div className="composer-row">
        <label htmlFor={`${idPrefix}-composer-prompt`}>Prompt</label>
        <textarea
          id={`${idPrefix}-composer-prompt`}
          ref={textareaRef}
          aria-label="Prompt"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); setCompletionDismissed(false); setActiveIndex(completionLoaded ? (slashCompletion(e.target.value, completionItems)?.activeIndex ?? 0) : 0); autogrow(e.target); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.defaultPrevented && !(e.nativeEvent as KeyboardEvent).isComposing && !completion && action.kind === "send") {
              e.preventDefault();
              void doSend();
            }
          }}
        />
        {completion && (
          <SlashCompletion
            anchorRef={textareaRef}
            items={completion.items}
            activeIndex={activeIndex}
            onActiveIndexChange={setActiveIndex}
            onSelect={(item) => { setDraft(applySlashCompletion(draft, item)); setActiveIndex(0); setCompletionDismissed(true); textareaRef.current?.focus(); }}
            onClose={() => { setActiveIndex(0); setCompletionDismissed(true); }}
          />
        )}
      </div>
      <div className="composer-row composer-send-row">
        <ModelCombobox row={controlRow} sendControl={sendControl} forceDisabled={inputLocked} />
        <label htmlFor={`${idPrefix}-thinking-level`}>Thinking</label>
        <select
          id={`${idPrefix}-thinking-level`}
          aria-label="Thinking level"
          disabled={inputLocked || !thinkingDecision.allowed}
          defaultValue=""
          onChange={(e) => {
            const level = e.target.value;
            if (!level || inputLocked || !thinkingDecision.allowed) return;
            void sendControl("/api/thinking", { pane: controlRowRef.current.pane, level });
          }}
        >
          <option value="">Select thinking level</option>
          <option value="off">off</option>
          <option value="minimal">minimal</option>
          <option value="low">low</option>
          <option value="medium">medium</option>
          <option value="high">high</option>
          <option value="xhigh">xhigh</option>
          <option value="max">max</option>
        </select>
        <button type="button" aria-label="Composer controls" aria-controls={`${idPrefix}-composer-controls`} aria-expanded={controlsOpen} onClick={() => setControlsOpen((v) => !v)}>More</button>
        <span className="spacer" />
        <Button type="button" variant="ghost" disabled={inputLocked || !abortDecision.allowed} onClick={() => openConfirm({
          title: "Abort this run?",
          body: "Esc lands on the pane once, the server-side way (the run's cancelled flag is not guaranteed — D5).",
          buttonLabel: "Abort",
          onConfirm: async () => { if (inputLockedRef.current || !decision(controlRowRef.current, "abort").allowed) return; setControlError(null); await sendControl("/api/abort", { pane: controlRowRef.current.pane }); },
        })}>Abort</Button>
        <Button type="button" variant="primary" className="composer-send" disabled={sendBusy || inputLocked || action.kind !== "send"} onClick={() => void doSend()}>Send</Button>
        <div className="composer-reasons">
          {!promptDecision.allowed && <span>{promptDecision.reason}</span>}
          {!thinkingDecision.allowed && <span>{thinkingDecision.reason}</span>}
          {disagreement && <span>Waiting for the transcript and workspace state to agree.</span>}
        </div>
        {controlError && <p role="alert">{controlError}</p>}
      </div>
      <div id={`${idPrefix}-composer-controls`} className={`composer-row composer-secondary${controlsOpen ? "" : " is-collapsed"}`}>
        <Button type="button" disabled={!decision(controlRow, "start").allowed} onClick={() => { setNewSessionError(null); setNewSessionOpen(true); }}>New session</Button>
        <Button type="button" disabled={!decision(controlRow, "stop").allowed} onClick={() => {
          if (controlRow.status === "working") {
            openConfirm({
              title: "Stop this session?",
              body: "D5: a working session opens this confirm first. The drain pipeline begins with Esc.",
              buttonLabel: "Stop",
              onConfirm: async () => { await sendControl("/api/session/stop", { pane: controlRowRef.current.pane, confirmed: true }); },
            });
          } else {
            void sendControl("/api/session/stop", { pane: controlRowRef.current.pane, confirmed: true });
          }
        }}>Stop session</Button>
        <Button type="button" disabled={!decision(controlRow, "forceClose").allowed} onClick={() => openConfirm({
          title: "Force-close this pane?",
          body: "force:true — the session is closed without the drain pipeline (D5: never auto-fires).",
          buttonLabel: "Force close",
          onConfirm: async () => { await sendControl("/api/session/stop", { pane: controlRowRef.current.pane, confirmed: true, force: true }); },
        })}>Force close</Button>
      </div>
      <Sheet open={Boolean(confirm)} onClose={() => setConfirm(null)} title={confirm?.title ?? ""}>
        {confirm && (
          <>
            <p>{confirm.body}</p>
            <Button type="button" onClick={() => { const handler = confirm.onConfirm; setConfirm(null); void handler(); }}>{confirm.buttonLabel}</Button>
            <Button type="button" variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button>
          </>
        )}
      </Sheet>
      <Sheet open={newSessionOpen} onClose={() => setNewSessionOpen(false)} title="New session">
        <form onSubmit={submitNewSession}>
          <label htmlFor={`${idPrefix}-new-session-project`}>Project</label>
          <input id={`${idPrefix}-new-session-project`} type="text" value={project} onChange={(e) => setProject(e.target.value)} />
          <label htmlFor={`${idPrefix}-new-session-cwd`}>cwd</label>
          <input id={`${idPrefix}-new-session-cwd`} type="text" value={cwd} onChange={(e) => setCwd(e.target.value)} />
          <label htmlFor={`${idPrefix}-new-session-first-prompt`}>First prompt</label>
          <input id={`${idPrefix}-new-session-first-prompt`} type="text" value={firstPrompt} onChange={(e) => setFirstPrompt(e.target.value)} />
          {newSessionError && <p role="alert">{newSessionError}</p>}
          <Button type="submit">Create session</Button>
          <Button type="button" variant="ghost" onClick={() => setNewSessionOpen(false)}>Cancel</Button>
        </form>
      </Sheet>
    </section>
  );
}
