import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Questionnaire } from "./Questionnaire";
import type { ControlOutcome, ControlSender } from "./Composer";
import type { TranscriptEntry } from "../stream";
import type { WorkspacePane } from "../types";

const controls = {
  prompt: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
  steer: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
  answer: { allowed: true, reason: "answer the pending questionnaire (options render from the JSONL tool call)" },
  cancel: { allowed: true, reason: "cancel the pending questionnaire (Esc submits cancelled:true)" },
  abort: { allowed: false, reason: "a questionnaire owns Esc — its cancel button is the Esc there; use answer/cancel" },
  model: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
  thinking: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
  start: { allowed: true, reason: "" }, stop: { allowed: true, reason: "" }, forceClose: { allowed: true, reason: "" },
};

function pane(overrides: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    pane: "w5:p1", status: "working", role: "parent", label: "parent", name: "", cwd: "C:\\x",
    sessionPath: "C:\\x\\s.jsonl", pending: true, modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 }, controls, workspaceId: "w5", tabId: "w5:t1", kind: "pi",
    ...overrides,
  };
}

const questions = [
  {
    id: "direction", label: "Direction", prompt: "Pick a direction",
    options: [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }],
    allowOther: true,
  },
  {
    id: "prio", label: "Priority",
    options: [{ value: "hi", label: "High" }, { value: "lo", label: "Low" }],
    allowOther: false,
  },
];

function qEntry(callId = "c1"): TranscriptEntry {
  return {
    kind: "message", ts: "t", id: "m1", role: "assistant",
    toolCalls: [{ id: callId, name: "questionnaire", arguments: { questions } }],
  } as TranscriptEntry;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Questionnaire", () => {
  test("renders server labels/options and option 0 sends exactly answers [{option:0}] per question", async () => {
    const sendControl: ControlSender = vi.fn(async () => ({ ok: true, status: 200 } satisfies ControlOutcome));
    render(<Questionnaire row={pane()} pending entries={[qEntry()]} sendControl={sendControl} onTranscriptRefresh={vi.fn()} />);
    expect(screen.getByText("Direction")).toBeInTheDocument();
    expect(screen.getByText("Priority")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Alpha/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: /Alpha/i }));
    await userEvent.click(screen.getByRole("radio", { name: /High/i }));
    await userEvent.click(screen.getByRole("button", { name: /^answer$/i }));
    await waitFor(() => expect(sendControl).toHaveBeenCalledTimes(1));
    expect(sendControl).toHaveBeenCalledWith("/api/answer", { pane: "w5:p1", answers: [{ option: 0 }, { option: 0 }] });
  });

  test("Other with text sends exactly [{other:\"text\"}] for that question, no extra fields", async () => {
    const sendControl: ControlSender = vi.fn(async () => ({ ok: true, status: 200 }));
    render(<Questionnaire row={pane()} pending entries={[qEntry()]} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("radio", { name: /High/i }));
    await userEvent.type(screen.getByLabelText(/other answer for direction/i), "text");
    await userEvent.click(screen.getByRole("button", { name: /^answer$/i }));
    await waitFor(() => expect(sendControl).toHaveBeenCalledTimes(1));
    expect(sendControl).toHaveBeenCalledWith("/api/answer", { pane: "w5:p1", answers: [{ other: "text" }, { option: 0 }] });
  });

  test("modalDisabled disables Answer and shows the exact unproven copy", () => {
    render(<Questionnaire row={pane({ modalDisabled: true })} pending entries={[qEntry()]} sendControl={vi.fn(async () => ({ ok: true, status: 200 }))} />);
    expect(screen.getByRole("button", { name: /^answer$/i })).toBeDisabled();
    expect(screen.getByText("a previous answer to this pane's questionnaire went unproven — the modal is disabled; answer at the terminal.")).toBeInTheDocument();
  });

  test("unproven refusal preserves reason, latches, does not blind-retry on rerender, Cancel stays available", async () => {
    const sendControl: ControlSender = vi.fn(async () => ({ ok: false, status: 422, error: "unproven", reason: "delivery went unproven" } satisfies ControlOutcome));
    const { rerender } = render(<Questionnaire row={pane()} pending entries={[qEntry()]} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("radio", { name: /Alpha/i }));
    await userEvent.click(screen.getByRole("radio", { name: /High/i }));
    await userEvent.click(screen.getByRole("button", { name: /^answer$/i }));
    await waitFor(() => expect(sendControl).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/delivery went unproven/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^answer$/i })).toBeDisabled();
    // Rerender / delta must not blind-retry.
    rerender(<Questionnaire row={pane()} pending entries={[qEntry()]} sendControl={sendControl} />);
    expect(sendControl).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /cancel questionnaire/i })).not.toBeDisabled();
  });

  test("modal-disabled refusal also latches", async () => {
    const sendControl: ControlSender = vi.fn(async () => ({ ok: false, status: 422, error: "modal-disabled", reason: "modal is disabled" }));
    render(<Questionnaire row={pane()} pending entries={[qEntry()]} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("radio", { name: /Alpha/i }));
    await userEvent.click(screen.getByRole("radio", { name: /High/i }));
    await userEvent.click(screen.getByRole("button", { name: /^answer$/i }));
    await waitFor(() => expect(screen.getByText(/modal is disabled/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /^answer$/i })).toBeDisabled();
  });

  test("Cancel uses its own confirmation and exact /api/cancel body, never /api/session/stop", async () => {
    const sendControl: ControlSender = vi.fn(async () => ({ ok: true, status: 200 }));
    render(<Questionnaire row={pane()} pending entries={[qEntry()]} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^cancel questionnaire$/i }));
    expect(sendControl).not.toHaveBeenCalled();
    expect(screen.getByText("Cancel the questionnaire?")).toBeInTheDocument();
    expect(screen.getByText("Sends Esc — ask-user's cancel: the questionnaire submits cancelled:true. The session keeps running; only this questionnaire is cancelled.")).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Cancel the questionnaire?" });
    await userEvent.click(within(dialog).getByRole("button", { name: /^cancel questionnaire$/i }));
    await waitFor(() => expect(sendControl).toHaveBeenCalledWith("/api/cancel", { pane: "w5:p1" }));
    expect(sendControl).not.toHaveBeenCalledWith("/api/session/stop", expect.anything());
  });

  test("unusable structured arguments show terminal fallback, not a blank form", () => {
    const bad: TranscriptEntry = {
      kind: "message", ts: "t", id: "m1", role: "assistant",
      toolCalls: [{ id: "c1", name: "questionnaire", arguments: { questions: "not-an-array" } }],
    } as TranscriptEntry;
    render(<Questionnaire row={pane()} pending entries={[bad]} sendControl={vi.fn()} />);
    expect(screen.getByText(/answer at the terminal/i)).toBeInTheDocument();
  });

  test("answered questionnaire (matching tool_result) renders nothing", () => {
    const result: TranscriptEntry = { kind: "tool_result", ts: "t", id: "r1", toolCallId: "c1", content: "answered" } as TranscriptEntry;
    const { container } = render(<Questionnaire row={pane()} pending entries={[qEntry(), result]} sendControl={vi.fn()} />);
    expect(container.querySelector("fieldset")).toBeNull();
  });
});
