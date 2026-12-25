import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ModelCombobox } from "./ModelCombobox";
import type { ControlOutcome, ControlSender } from "./Composer";
import type { WorkspacePane } from "../types";

const controls = {
  prompt: { allowed: true, reason: "" },
  steer: { allowed: false, reason: "" },
  answer: { allowed: false, reason: "" },
  cancel: { allowed: false, reason: "" },
  abort: { allowed: false, reason: "" },
  model: { allowed: true, reason: "" },
  thinking: { allowed: true, reason: "" },
  start: { allowed: true, reason: "" },
  stop: { allowed: true, reason: "" },
  forceClose: { allowed: true, reason: "" },
};

function pane(overrides: Partial<WorkspacePane> = {}): WorkspacePane {
  return {
    pane: "w5:p1", status: "idle", role: "parent", label: "parent", name: "", cwd: "C:\\x",
    sessionPath: "C:\\x\\s.jsonl", pending: false, modalDisabled: false,
    busy: { busy: false, reason: "idle", queueDepth: 0 }, controls, workspaceId: "w5", tabId: "w5:t1", kind: "pi",
    ...overrides,
  };
}

const okOutcome: ControlOutcome = { ok: true, status: 200 };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ModelCombobox", () => {
  test("fetches catalog on open only and sends only the selected id", async () => {
    const sendControl: ControlSender = vi.fn(async () => okOutcome);
    const fetchMock = vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One", extra: "drop-me" }, { id: "fake-model-2", name: "Fake Two" }] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    expect(fetchMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith("/api/catalog/models", expect.objectContaining({ credentials: "same-origin" }));
    await userEvent.click(screen.getByRole("option", { name: /Fake One/i }));
    expect(sendControl).toHaveBeenCalledTimes(1);
    expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "fake-model-1" });
  });

  test("rejected catalog reveals custom-ID fallback and sends that exact id only", async () => {
    const sendControl: ControlSender = vi.fn(async () => okOutcome);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByLabelText(/custom model id/i)).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText(/custom model id/i), "custom-id-xyz");
    await userEvent.click(screen.getByRole("button", { name: /use custom model/i }));
    expect(sendControl).toHaveBeenCalledTimes(1);
    expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "custom-id-xyz" });
  });

  test("HTTP 200 catalog-unavailable reveals custom-ID fallback", async () => {
    const sendControl: ControlSender = vi.fn(async () => okOutcome);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [], error: "catalog-unavailable" }) })));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByLabelText(/custom model id/i)).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText(/custom model id/i), "distinct-custom-42");
    await userEvent.click(screen.getByRole("button", { name: /use custom model/i }));
    expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "distinct-custom-42" });
  });

  test("disallowed row.controls.model disables picker, shows exact reason, and does not fetch", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    const row = pane({
      status: "working",
      controls: { ...controls, model: { allowed: false, reason: "model switch is disabled mid-run — the composer is busy" } },
    });
    render(<ModelCombobox row={row} sendControl={vi.fn(async () => okOutcome)} />);
    expect(screen.getByRole("button", { name: /^model$/i })).toBeDisabled();
    expect(screen.getByText("model switch is disabled mid-run — the composer is busy")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("missing model decision uses not offered for this pane", () => {
    const row = pane({ controls: { ...controls, model: undefined } as unknown as WorkspacePane["controls"] });
    render(<ModelCombobox row={row} sendControl={vi.fn(async () => okOutcome)} />);
    expect(screen.getByRole("button", { name: /^model$/i })).toBeDisabled();
    expect(screen.getByText("not offered for this pane")).toBeInTheDocument();
  });

  test("li activation is guarded synchronously while deferred", async () => {
    let resolveModel!: (value: ControlOutcome) => void;
    const modelPromise = new Promise<ControlOutcome>((resolve) => { resolveModel = resolve; });
    const sendControl: ControlSender = vi.fn(async () => await modelPromise);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("option", { name: /Fake One/i }));
    await userEvent.click(screen.getByRole("option", { name: /Fake One/i }));
    expect(sendControl).toHaveBeenCalledTimes(1);
    expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "fake-model-1" });
    resolveModel(okOutcome);
    await waitFor(() => expect(screen.queryByRole("option", { name: /Fake One/i })).not.toBeInTheDocument());
  });

  test("nested button activation does not duplicate via li bubbling while deferred", async () => {
    let resolveModel!: (value: ControlOutcome) => void;
    const modelPromise = new Promise<ControlOutcome>((resolve) => { resolveModel = resolve; });
    const sendControl: ControlSender = vi.fn(async () => await modelPromise);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Fake One/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /Fake One/i }));
    await userEvent.click(screen.getByRole("button", { name: /Fake One/i }));
    expect(sendControl).toHaveBeenCalledTimes(1);
    expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "fake-model-1" });
    resolveModel(okOutcome);
    await waitFor(() => expect(screen.queryByRole("button", { name: /Fake One/i })).not.toBeInTheDocument());
  });

  test("custom model submit is guarded synchronously while deferred", async () => {
    let resolveModel!: (value: ControlOutcome) => void;
    const modelPromise = new Promise<ControlOutcome>((resolve) => { resolveModel = resolve; });
    const sendControl: ControlSender = vi.fn(async () => await modelPromise);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByLabelText(/custom model id/i)).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText(/custom model id/i), "custom-id-xyz");
    await userEvent.click(screen.getByRole("button", { name: /use custom model/i }));
    await userEvent.click(screen.getByRole("button", { name: /use custom model/i }));
    expect(sendControl).toHaveBeenCalledTimes(1);
    expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "custom-id-xyz" });
    resolveModel(okOutcome);
    await waitFor(() => expect(screen.queryByLabelText(/custom model id/i)).not.toBeInTheDocument());
  });
});
