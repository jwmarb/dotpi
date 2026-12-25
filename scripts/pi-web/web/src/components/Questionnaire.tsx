import { useEffect, useRef, useState } from "react";
import type { TranscriptEntry } from "../stream";
import type { WorkspacePane } from "../types";
import type { ControlSender } from "./Composer";
import { Button } from "./ui/button";
import { Sheet } from "./ui/sheet";

export interface QuestionnaireProps {
  row: WorkspacePane;
  pending: boolean;
  entries: readonly TranscriptEntry[];
  sendControl: ControlSender;
  onTranscriptRefresh?: () => void;
}

const UNPROVEN_COPY = "a previous answer to this pane's questionnaire went unproven — the modal is disabled; answer at the terminal.";

interface QuestionOption {
  value: string;
  label: string;
  description?: string;
}
interface Question {
  id: string;
  label: string;
  prompt?: string;
  options: QuestionOption[];
  allowOther: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function str(rec: Record<string, unknown>, key: string): string | undefined {
  return typeof rec[key] === "string" ? (rec[key] as string) : undefined;
}

function parseQuestions(args: unknown): Question[] | null {
  const rec = isRecord(args) ? args : null;
  const raw = rec?.questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: Question[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = isRecord(raw[i]) ? raw[i] : null;
    if (!q || !Array.isArray(q.options)) return null;
    const options: QuestionOption[] = [];
    for (const rawOpt of q.options as unknown[]) {
      const o = isRecord(rawOpt) ? rawOpt : null;
      const label = o ? str(o, "label") : undefined;
      if (!o || label === undefined) return null;
      const description = str(o, "description");
      options.push({ value: str(o, "value") ?? label, label, ...(description !== undefined ? { description } : {}) });
    }
    if (options.length === 0) return null;
    questions.push({
      id: str(q, "id") ?? `Q${i + 1}`,
      label: str(q, "label") ?? `Q${i + 1}`,
      ...(str(q, "prompt") !== undefined ? { prompt: str(q, "prompt") } : {}),
      options,
      allowOther: q.allowOther !== false,
    });
  }
  return questions;
}

function decision(row: WorkspacePane, name: "answer" | "cancel") {
  const d = (row.controls as Record<string, unknown> | undefined)?.[name];
  if (d && typeof d === "object" && typeof (d as { allowed?: unknown }).allowed === "boolean") {
    return d as { allowed: boolean; reason: string };
  }
  return { allowed: false, reason: "not offered for this pane" };
}

function latestUnanswered(entries: readonly TranscriptEntry[]): { toolCallId: string; arguments: unknown } | null {
  const answered = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "tool_result" && entry.toolCallId) answered.add(entry.toolCallId);
  }
  let found: { toolCallId: string; arguments: unknown } | null = null;
  for (const entry of entries) {
    if (entry.kind !== "message" || !entry.toolCalls) continue;
    for (const call of entry.toolCalls) {
      if (call.name === "questionnaire" && !answered.has(call.id)) {
        found = { toolCallId: call.id, arguments: call.arguments };
      }
    }
  }
  return found;
}

export function Questionnaire({ row, pending, entries, sendControl, onTranscriptRefresh }: QuestionnaireProps) {
  const selected = pending ? latestUnanswered(entries) : null;
  const toolCallId = selected?.toolCallId ?? "";
  const parsed = selected ? parseQuestions(selected.arguments) : null;

  const [selectedOptions, setSelectedOptions] = useState<number[]>([]);
  const [otherTexts, setOtherTexts] = useState<string[]>([]);
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const [latched, setLatched] = useState(false);
  const [latchMessage, setLatchMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const prevToolCallIdRef = useRef<string>("");
  const prevModalDisabledRef = useRef(row.modalDisabled);

  // A new questionnaire identity (or a server-row latch clearing) resets the latch.
  useEffect(() => {
    if (toolCallId && prevToolCallIdRef.current && prevToolCallIdRef.current !== toolCallId) {
      setLatched(false);
      setLatchMessage(null);
      setError(null);
      setSelectedOptions([]);
      setOtherTexts([]);
      setDismissedId(null);
    }
    prevToolCallIdRef.current = toolCallId;
    if (prevModalDisabledRef.current && !row.modalDisabled) {
      setLatched(false);
      setLatchMessage(null);
    }
    prevModalDisabledRef.current = row.modalDisabled;
  }, [toolCallId, row.modalDisabled]);

  if (!pending || !selected || dismissedId === toolCallId) return null;
  if (!parsed) {
    return (
      <section aria-label="Questionnaire">
        <p role="alert">Questionnaire data is unusable — answer at the terminal.</p>
        {decision(row, "cancel").allowed && (
          <Button type="button" onClick={() => setConfirmCancelOpen(true)}>Cancel questionnaire</Button>
        )}
        <Sheet open={confirmCancelOpen} onClose={() => setConfirmCancelOpen(false)} title="Cancel the questionnaire?">
          <p>Sends Esc — ask-user's cancel: the questionnaire submits cancelled:true. The session keeps running; only this questionnaire is cancelled.</p>
          <Button type="button" onClick={() => void doCancel()}>Cancel questionnaire</Button>
          <Button type="button" variant="ghost" onClick={() => setConfirmCancelOpen(false)}>Keep questionnaire</Button>
        </Sheet>
      </section>
    );
  }

  const answerDecision = decision(row, "answer");
  const cancelDecision = decision(row, "cancel");
  const modalDisabled = row.modalDisabled === true;
  const answerDisabled = latched || modalDisabled || !answerDecision.allowed;

  async function doCancel() {
    setConfirmCancelOpen(false);
    const outcome = await sendControl("/api/cancel", { pane: row.pane });
    if (outcome.ok) {
      setDismissedId(toolCallId);
      onTranscriptRefresh?.();
    } else {
      setError(outcome.reason ?? outcome.error ?? "the server refused the action");
    }
  }

  async function doSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (answerDisabled) return;
    // Validate: every question needs an option or non-empty Other (when allowed).
    for (let i = 0; i < parsed!.length; i++) {
      const other = otherTexts[i]?.trim();
      if (other) continue;
      if (selectedOptions[i] === undefined || selectedOptions[i]! < 0 || selectedOptions[i]! >= parsed![i]!.options.length) {
        setError(`question ${i} (${parsed![i]!.id}) has no answer`);
        return;
      }
    }
    const answers: Array<{ option: number } | { other: string }> = parsed!.map((q, i) => {
      const other = otherTexts[i];
      if (other && other.trim() && q.allowOther) return { other };
      return { option: selectedOptions[i]! };
    });
    setError(null);
    const outcome = await sendControl("/api/answer", { pane: row.pane, answers });
    if (outcome.ok) {
      setDismissedId(toolCallId);
      onTranscriptRefresh?.();
      return;
    }
    if (outcome.error === "unproven" || outcome.error === "modal-disabled") {
      const reason = outcome.reason ?? outcome.error ?? "the server refused the action";
      setLatched(true);
      setLatchMessage(`${reason} — the modal is disabled; answer at the terminal.`);
      return;
    }
    setError(outcome.reason ?? outcome.error ?? "the server refused the action");
  }

  return (
    <section aria-label="Questionnaire">
      <form onSubmit={doSubmit}>
        {parsed.map((q, qi) => (
          <fieldset key={`${q.id}-${qi}`}>
            <legend>{q.label}</legend>
            {q.prompt && <p>{q.prompt}</p>}
            {q.options.map((option, oi) => (
              <label key={`${option.value}-${oi}`}>
                <input
                  type="radio"
                  name={`question-${qi}`}
                  value={String(oi)}
                  checked={selectedOptions[qi] === oi}
                  onChange={() => setSelectedOptions((prev) => { const next = [...prev]; next[qi] = oi; return next; })}
                />
                {option.label}
                {option.description ? <span> — {option.description}</span> : null}
              </label>
            ))}
            {q.allowOther && (
              <label>
                Other
                <input
                  type="text"
                  aria-label={`Other answer for ${q.label}`}
                  value={otherTexts[qi] ?? ""}
                  onChange={(e) => setOtherTexts((prev) => { const next = [...prev]; next[qi] = e.target.value; return next; })}
                />
              </label>
            )}
          </fieldset>
        ))}
        <Button type="submit" disabled={answerDisabled}>Answer</Button>
        <Button type="button" disabled={!cancelDecision.allowed} onClick={() => setConfirmCancelOpen(true)}>Cancel questionnaire</Button>
      </form>
      {modalDisabled && <p role="alert">{UNPROVEN_COPY}</p>}
      {!answerDecision.allowed && !modalDisabled && <p>{answerDecision.reason}</p>}
      {!cancelDecision.allowed && <p>{cancelDecision.reason}</p>}
      {latchMessage && <p role="alert">{latchMessage}</p>}
      {error && <p role="alert">{error}</p>}
      <Sheet open={confirmCancelOpen} onClose={() => setConfirmCancelOpen(false)} title="Cancel the questionnaire?">
        <p>Sends Esc — ask-user's cancel: the questionnaire submits cancelled:true. The session keeps running; only this questionnaire is cancelled.</p>
        <Button type="button" onClick={() => void doCancel()}>Cancel questionnaire</Button>
        <Button type="button" variant="ghost" onClick={() => setConfirmCancelOpen(false)}>Keep questionnaire</Button>
      </Sheet>
    </section>
  );
}
