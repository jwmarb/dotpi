import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Composer, composerAction, postControl } from "./Composer";
import type { WorkspacePane } from "../types";

const idleControls = {
  prompt: { allowed: true, reason: "send a prompt to the composer" },
  steer: { allowed: true, reason: "queue a follow-up message for the next turn" },
  answer: { allowed: false, reason: "no questionnaire is pending — the answer control appears only when the JSONL shows one" },
  cancel: { allowed: false, reason: "no questionnaire is pending" },
  abort: { allowed: true, reason: "interrupt the current turn (Esc = app.interrupt)" },
  model: { allowed: true, reason: "switch model (idle only; confirmed afterwards by a model_change entry on the transcript)" },
  thinking: { allowed: true, reason: "switch thinking level (idle only; confirmed by a thinking_level_change entry)" },
  start: { allowed: true, reason: "start a new session (independent of this pane's state)" },
  stop: { allowed: true, reason: "drain pipeline (Esc → ctrl+d → close); a pending questionnaire is cancelled by the pipeline's leading Esc" },
  forceClose: { allowed: true, reason: "confirm-gated Force close — never auto-fires (D5)" },
};
const workingControls = {
  ...idleControls,
  prompt: { allowed: false, reason: "the composer is busy mid-run — steer a follow-up instead, or abort the turn" },
  model: { allowed: false, reason: "model switch is disabled mid-run — the composer is busy" },
  thinking: { allowed: false, reason: "thinking switch is disabled mid-run" },
  stop: { allowed: true, reason: "opens the confirm sheet (D5: the in-flight turn will be aborted and closed)" },
};
const pendingControls = {
  ...idleControls,
  prompt: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
  steer: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
  answer: { allowed: true, reason: "answer the pending questionnaire (options render from the JSONL tool call)" },
  cancel: { allowed: true, reason: "cancel the pending questionnaire (Esc submits cancelled:true)" },
  abort: { allowed: false, reason: "a questionnaire owns Esc — its cancel button is the Esc there; use answer/cancel" },
  model: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
  thinking: { allowed: false, reason: "a questionnaire owns this pane — answer or cancel it first (JSONL-detected, not status)" },
};

function pane(overrides: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    pane: "w5:p1", status: "idle", role: "parent", label: "parent", name: "", cwd: "C:\\Users\\diept\\.pi",
    sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\x.jsonl", pending: false, modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 }, controls: idleControls, workspaceId: "w5", tabId: "w5:t1", kind: "pi",
    ...overrides,
  };
}

function otherPaneRow(): WorkspacePane {
  return pane({ pane: "w5:p2", sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\other.jsonl", label: "other" });
}
function samePaneDifferentSession(): WorkspacePane {
  return pane({ sessionPath: "C:\\Users\\diept\\.pi\\agent\\sessions\\different.jsonl", status: "working", controls: workingControls });
}
function currentRow(): WorkspacePane {
  return pane({ status: "working", controls: workingControls });
}

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("composerAction", () => {
  test("idle send with nonblank text; blank disabled; model/thinking remain separate decisions", () => {
    expect(composerAction(pane(), "hello")).toEqual({ kind: "send" });
    expect(composerAction(pane(), "   ")).toEqual({ kind: "disabled" });
    expect(composerAction(pane(), "hello")).not.toEqual({ kind: "abort" });
  });

  test("working uses Abort and preserves the exact prompt reason for a refused Send", () => {
    expect(composerAction(pane({ status: "working", controls: workingControls }), "hello")).toEqual({ kind: "abort" });
    expect(composerAction(pane({ status: "working", controls: workingControls }), "hello").kind).not.toBe("send");
    // The Send refusal reason is the matrix prompt reason, not a recomputed one.
    const row = pane({ status: "working", controls: workingControls });
    expect(row.controls.prompt.reason).toBe("the composer is busy mid-run — steer a follow-up instead, or abort the turn");
  });

  test("pending allows only answer/cancel decisions", () => {
    expect(composerAction(pane({ pending: true, controls: pendingControls }), "hello")).toEqual({ kind: "answer" });
    expect(composerAction(pane({ pending: true, controls: { ...pendingControls, answer: { allowed: false, reason: "no answer" } } }), "hello")).toEqual({ kind: "cancel" });
    expect(composerAction(pane({ pending: true, controls: { ...pendingControls, answer: { allowed: false, reason: "no answer" }, cancel: { allowed: false, reason: "no cancel" } } }), "hello")).toEqual({ kind: "disabled", reason: "no answer" });
  });

  test("modalDisabled disables Answer with the exact unproven copy", () => {
    expect(composerAction(pane({ pending: true, modalDisabled: true, controls: pendingControls }), "hello")).toEqual({
      kind: "disabled",
      reason: "a previous answer to this pane's questionnaire went unproven — the modal is disabled; answer at the terminal.",
    });
  });

  test("missing matrix entries use not offered for this pane", () => {
    const row = pane({ controls: { ...idleControls, prompt: undefined } as unknown as WorkspacePane["controls"] });
    expect(composerAction(row, "hello")).toEqual({ kind: "disabled", reason: "not offered for this pane" });
    const pendingRow = pane({ pending: true, controls: { ...pendingControls, answer: undefined, cancel: undefined } as unknown as WorkspacePane["controls"] });
    expect(composerAction(pendingRow, "hello")).toEqual({ kind: "disabled", reason: "not offered for this pane" });
  });
});

describe("postControl", () => {
  test("parses non-2xx JSON and preserves reason and error exactly", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(409, { error: "control-not-allowed", control: "prompt", reason: "the composer is busy mid-run — steer a follow-up instead, or abort the turn" })));
    const outcome = await postControl("/api/prompt", { pane: "w5:p1", text: "hi" });
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(409);
    expect(outcome.error).toBe("control-not-allowed");
    expect(outcome.reason).toBe("the composer is busy mid-run — steer a follow-up instead, or abort the turn");
    expect(outcome.payload).toEqual({ error: "control-not-allowed", control: "prompt", reason: "the composer is busy mid-run — steer a follow-up instead, or abort the turn" });
  });

  test("preserves 422 unproven payload and uses fallback only when reason/error absent", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(422, { error: "unproven", reason: "delivery went unproven" })));
    expect(await postControl("/api/answer", { pane: "w5:p1", answers: [{ option: 0 }] })).toMatchObject({ ok: false, status: 422, error: "unproven", reason: "delivery went unproven" });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, json: async () => { throw new Error("not json"); } })));
    expect(await postControl("/api/abort", { pane: "w5:p1" })).toMatchObject({ ok: false, status: 500, reason: "the server refused the action" });
  });

  test("success returns ok and uses POST, same-origin, JSON content type", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await postControl("/api/prompt", { pane: "w5:p1", text: "hi" })).toMatchObject({ ok: true, status: 200 });
    expect(fetchMock).toHaveBeenCalledWith("/api/prompt", expect.objectContaining({
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pane: "w5:p1", text: "hi" }),
    }));
  });

  test("network failure returns status 0", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("socket closed"); }));
    const outcome = await postControl("/api/prompt", { pane: "w5:p1", text: "hi" });
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(0);
  });
});

describe("Composer controls", () => {
  test("Send posts trimmed text only on click and clears draft only on success", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/prompt") return jsonResponse(200, { ok: true });
      if (url === "/api/workspaces") return jsonResponse(200, { panes: [currentRow()] });
      return jsonResponse(404, { error: "not-found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.type(screen.getByLabelText("Prompt"), "  hello  ");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/prompt", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1", text: "hello" }) })));
    await waitFor(() => expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe(""));
  });

  test("refused Send keeps draft and shows exact reason, then refreshes workspaces", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/prompt") return jsonResponse(409, { error: "control-not-allowed", reason: "the composer is busy mid-run — steer a follow-up instead, or abort the turn" });
      if (url === "/api/workspaces") return jsonResponse(200, { panes: [currentRow()] });
      return jsonResponse(404, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.type(screen.getByLabelText("Prompt"), "hello");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(screen.getAllByText("the composer is busy mid-run — steer a follow-up instead, or abort the turn").length).toBeGreaterThanOrEqual(1));
    expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe("hello");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/workspaces", expect.objectContaining({ credentials: "same-origin" })));
  });

  test("network failure on Send does not trigger workspace refresh", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/prompt") throw new Error("offline");
      return jsonResponse(200, { panes: [currentRow()] });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.type(screen.getByLabelText("Prompt"), "hello");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/workspaces", expect.anything());
  });

  test("Abort requires confirmation and posts exactly {pane}", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/workspaces" ? jsonResponse(200, { panes: [currentRow()] }) : jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane({ status: "working", controls: workingControls })} />);
    expect(screen.getByRole("button", { name: /^send$/i })).toBeDisabled();
    expect(screen.getByText("the composer is busy mid-run — steer a follow-up instead, or abort the turn")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^abort$/i }));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/abort", expect.anything());
    expect(screen.getByText("Abort this run?")).toBeInTheDocument();
    expect(screen.getByText("Esc lands on the pane once, the server-side way (the run's cancelled flag is not guaranteed — D5).")).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Abort this run?" });
    await userEvent.click(within(dialog).getByRole("button", { name: /^abort$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/abort", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1" }) })));
  });

  test("thinking posts exactly {pane, level}", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/workspaces" ? jsonResponse(200, { panes: [pane()] }) : jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.selectOptions(screen.getByLabelText(/thinking level/i), "high");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/thinking", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1", level: "high" }) })));
  });

  test("working Stop requires confirmation and posts confirmed:true; Force close requires confirmation and force:true", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/workspaces" ? jsonResponse(200, { panes: [currentRow()] }) : jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane({ status: "working", controls: workingControls })} />);
    await userEvent.click(screen.getByRole("button", { name: /stop session/i }));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/session/stop", expect.anything());
    expect(screen.getByText("Stop this session?")).toBeInTheDocument();
    expect(screen.getByText("D5: a working session opens this confirm first. The drain pipeline begins with Esc.")).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole("dialog", { name: "Stop this session?" })).getByRole("button", { name: /^stop$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/session/stop", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1", confirmed: true }) })));

    await userEvent.click(screen.getByRole("button", { name: /force close/i }));
    expect(screen.getByText("Force-close this pane?")).toBeInTheDocument();
    expect(screen.getByText("force:true — the session is closed without the drain pipeline (D5: never auto-fires).")).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole("dialog", { name: "Force-close this pane?" })).getByRole("button", { name: /force close/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/session/stop", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1", confirmed: true, force: true }) })));
  });

  test("idle Stop posts directly without confirmation", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/workspaces" ? jsonResponse(200, { panes: [pane()] }) : jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.click(screen.getByRole("button", { name: /stop session/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/session/stop", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1", confirmed: true }) })));
    expect(screen.queryByText("Stop this session?")).not.toBeInTheDocument();
  });

  test("New session requires project and cwd, then posts exactly the start body", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/workspaces" ? jsonResponse(200, { panes: [pane()] }) : jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.click(screen.getByRole("button", { name: /new session/i }));
    await userEvent.click(screen.getByRole("button", { name: /create session/i }));
    expect(screen.getByText("project and cwd are both required")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/session/start", expect.anything());
    await userEvent.type(screen.getByLabelText(/project/i), "proj");
    await userEvent.type(screen.getByLabelText(/^cwd$/i), "C:\\somewhere");
    await userEvent.type(screen.getByLabelText(/first prompt/i), "go");
    await userEvent.click(screen.getByRole("button", { name: /create session/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/session/start", expect.objectContaining({ body: JSON.stringify({ project: "proj", cwd: "C:\\somewhere", firstPrompt: "go" }) })));
  });

  test("no Steer button or /api/steer call", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    expect(screen.queryByRole("button", { name: /steer/i })).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Prompt"), "hello");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/prompt", expect.anything()));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/steer", expect.anything());
  });

  test("workspace refresh selects only exact pane+sessionPath row, last in payload", async () => {
    // First row is another pane, second is same pane id with different sessionPath,
    // third (last) is the exact current row. Only the exact row may update controls:
    // its working matrix disables Send and enables Abort.
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/prompt") return jsonResponse(200, { ok: true });
      if (url === "/api/workspaces") return jsonResponse(200, { panes: [otherPaneRow(), samePaneDifferentSession(), currentRow()] });
      return jsonResponse(404, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.type(screen.getByLabelText("Prompt"), "hello");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/workspaces", expect.objectContaining({ credentials: "same-origin" })));
    await waitFor(() => expect(screen.getByRole("button", { name: /^abort$/i })).not.toBeDisabled());
    expect(screen.getByRole("button", { name: /^send$/i })).toBeDisabled();
  });

  test("missing/ambiguous workspace match preserves current local row", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/prompt") return jsonResponse(200, { ok: true });
      if (url === "/api/workspaces") return jsonResponse(200, { panes: [otherPaneRow(), samePaneDifferentSession()] });
      return jsonResponse(404, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    await userEvent.type(screen.getByLabelText("Prompt"), "hello");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/workspaces", expect.anything()));
    await new Promise((r) => setTimeout(r, 20));
    // Draft was cleared on success, so Send is blank-disabled. The identity signal is the
    // model/thinking matrix: a (wrong) working-row adoption would disable Model
    // (and show the prompt reason); the idle row keeps Model enabled.
    expect(screen.getByRole("button", { name: /^model$/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /^send$/i })).toBeDisabled();
    expect(screen.queryByText("the composer is busy mid-run — steer a follow-up instead, or abort the turn")).not.toBeInTheDocument();
  });

  test("transcriptPending disagreement suppresses Send (fail closed)", async () => {
    render(<Composer row={pane()} transcriptPending={true} />);
    await userEvent.type(screen.getByLabelText("Prompt"), "hello");
    expect(screen.getByRole("button", { name: /^send$/i })).toBeDisabled();
  });

  test("slash catalog loads and completion applies insertText, preserving preceding text", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/catalog/completions") return jsonResponse(200, { commands: [{ kind: "command", name: "fake", description: "Fake", insertText: "/fake " }], skills: [] });
      if (url === "/api/workspaces") return jsonResponse(200, { panes: [pane()] });
      return jsonResponse(404, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    await userEvent.type(textarea, "before /f");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith("/api/catalog/completions", expect.objectContaining({ credentials: "same-origin" }));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(textarea.value).toBe("before /fake "));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/prompt", expect.anything());
  });

  test("real Escape dismisses completion, keeps draft and focus, and editing reopens", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/catalog/completions") return jsonResponse(200, { commands: [{ kind: "command", name: "fake", description: "Fake", insertText: "/fake " }], skills: [] });
      if (url === "/api/workspaces") return jsonResponse(200, { panes: [pane()] });
      return jsonResponse(404, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    await userEvent.type(textarea, "/f");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(textarea.value).toBe("/f");
    expect(document.activeElement).toBe(textarea);
    expect(fetchMock).not.toHaveBeenCalledWith("/api/prompt", expect.anything());
    await userEvent.type(textarea, "a");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    expect(textarea.value).toBe("/fa");
  });

  test("draft edit resets activeIndex to the new projection (index 0)", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/catalog/completions") return jsonResponse(200, { commands: [{ kind: "command", name: "fake", description: "Fake", insertText: "/fake " }, { kind: "command", name: "far", description: "Far", insertText: "/far " }], skills: [] });
      return jsonResponse(404, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    await userEvent.type(textarea, "/f");
    await waitFor(() => expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2));
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(textarea.getAttribute("aria-activedescendant")).toBe(within(screen.getByRole("listbox")).getAllByRole("option")[1]!.id));
    await userEvent.type(textarea, "ake");
    await waitFor(() => expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1));
    const only = within(screen.getByRole("listbox")).getAllByRole("option")[0]!;
    await waitFor(() => expect(textarea.getAttribute("aria-activedescendant")).toBe(only.id));
    expect(only.getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByRole("listbox")).getAllByRole("option").filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(1);
  });

  for (const [name, rowPending, transcriptPending] of [
    ["transcriptPending=true vs row pending=false", false, true],
    ["transcriptPending=false vs row pending=true", true, false],
    ["agreeing pending", true, true],
  ] as const) {
    test(`pending disagreement/agreement locks Send, Abort, model, and thinking: ${name}`, async () => {
      const fetchMock = vi.fn(async () => jsonResponse(200, { ok: true }));
      vi.stubGlobal("fetch", fetchMock);
      render(<Composer row={pane({ pending: rowPending, controls: idleControls })} transcriptPending={transcriptPending} />);
      await userEvent.type(screen.getByLabelText("Prompt"), "hello");
      expect(screen.getByRole("button", { name: /^send$/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /^abort$/i })).toBeDisabled();
      expect(screen.getByRole("button", { name: /^model$/i })).toBeDisabled();
      expect(screen.getByLabelText(/thinking level/i)).toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
      await userEvent.click(screen.getByRole("button", { name: /^abort$/i }));
      await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
      fireEvent.change(screen.getByLabelText(/thinking level/i), { target: { value: "high" } });
      expect(fetchMock).not.toHaveBeenCalledWith("/api/prompt", expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith("/api/abort", expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith("/api/model", expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith("/api/thinking", expect.anything());
    });
  }

  for (const status of ["idle", "done"] as const) {
    test(`Abort uses its own D10 decision on ${status} rows with a blank draft`, async () => {
      const fetchMock = vi.fn(async (url: string) => url === "/api/workspaces" ? jsonResponse(200, { panes: [pane({ status })] }) : jsonResponse(200, { ok: true }));
      vi.stubGlobal("fetch", fetchMock);
      render(<Composer row={pane({ status, controls: idleControls })} />);
      expect(screen.getByRole("button", { name: /^abort$/i })).not.toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: /^abort$/i }));
      await userEvent.click(within(screen.getByRole("dialog", { name: "Abort this run?" })).getByRole("button", { name: /^abort$/i }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/abort", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1" }) })));
    });
  }

  test("Abort confirmation rechecks pending disagreement before posting", async () => {
    const fetchMock = vi.fn(async (url: string) => url === "/api/workspaces" ? jsonResponse(200, { panes: [pane({ status: "working", controls: workingControls })] }) : jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerender } = render(<Composer row={pane({ status: "working", controls: workingControls })} />);
    await userEvent.click(screen.getByRole("button", { name: /^abort$/i }));
    expect(screen.getByText("Abort this run?")).toBeInTheDocument();
    rerender(<Composer row={pane({ status: "working", controls: workingControls })} transcriptPending={true} />);
    await userEvent.click(within(screen.getByRole("dialog", { name: "Abort this run?" })).getByRole("button", { name: /^abort$/i }));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/abort", expect.anything());
  });

  test("duplicate Send by click and Enter sends exactly once", async () => {
    let resolvePrompt!: (value: ReturnType<typeof jsonResponse>) => void;
    const promptPromise = new Promise<ReturnType<typeof jsonResponse>>((resolve) => { resolvePrompt = resolve; });
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/prompt") return promptPromise;
      if (url === "/api/workspaces") return Promise.resolve(jsonResponse(200, { panes: [pane()] }));
      return Promise.resolve(jsonResponse(404, {}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    await userEvent.type(textarea, "hello");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^send$/i })).toBeDisabled());
    textarea.focus();
    await userEvent.keyboard("{Enter}");
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/prompt")).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/prompt", expect.objectContaining({ body: JSON.stringify({ pane: "w5:p1", text: "hello" }) }));
    resolvePrompt(jsonResponse(200, { ok: true }));
    await waitFor(() => expect(textarea.value).toBe("") );
  });

  test("late Send success preserves a newer draft", async () => {
    let resolvePrompt!: (value: ReturnType<typeof jsonResponse>) => void;
    const promptPromise = new Promise<ReturnType<typeof jsonResponse>>((resolve) => { resolvePrompt = resolve; });
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/prompt") return promptPromise;
      if (url === "/api/workspaces") return Promise.resolve(jsonResponse(200, { panes: [pane()] }));
      return Promise.resolve(jsonResponse(404, {}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer row={pane()} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    await userEvent.type(textarea, "first");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    fireEvent.change(textarea, { target: { value: "newer draft" } });
    expect(textarea.value).toBe("newer draft");
    resolvePrompt(jsonResponse(200, { ok: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(textarea.value).toBe("newer draft");
  });
  test("Composer controls toggle expands secondary controls while Send stays primary", async () => {
    render(<Composer row={pane()} />);
    const toggle = screen.getByRole("button", { name: /composer controls/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toHaveClass(/is-collapsed/);
    expect(screen.getByRole("button", { name: /^send$/i })).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByRole("button", { name: /^send$/i })).toHaveClass(/btn-primary/);
    expect(screen.getByRole("button", { name: /^send$/i })).toHaveClass(/composer-send/);
    expect(screen.getByRole("button", { name: /^send$/i }).className).not.toContain("catalog");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).not.toHaveClass(/is-collapsed/);
    expect(screen.getByRole("button", { name: /^abort$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^new session$/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/thinking level/i)).toBeInTheDocument();
  });
});
