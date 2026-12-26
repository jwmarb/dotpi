import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ModelCombobox } from "./ModelCombobox";
import type { ControlOutcome, ControlSender } from "./Composer";
import type { WorkspacePane } from "../types";
import { StageVisibilityProvider } from "./stage-visibility";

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

  test("single option activation (no nested button) does not duplicate while deferred", async () => {
    let resolveModel!: (value: ControlOutcome) => void;
    const modelPromise = new Promise<ControlOutcome>((resolve) => { resolveModel = resolve; });
    const sendControl: ControlSender = vi.fn(async () => await modelPromise);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    // One interactive option only: no nested button inside it.
    expect(screen.queryByRole("button", { name: /Fake One/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: /Fake One/i }));
    await userEvent.click(screen.getByRole("option", { name: /Fake One/i }));
    expect(sendControl).toHaveBeenCalledTimes(1);
    expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "fake-model-1" });
    resolveModel(okOutcome);
    await waitFor(() => expect(screen.queryByRole("option", { name: /Fake One/i })).not.toBeInTheDocument());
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
  test("renders open listbox in a portal anchored to the Model button", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }, { id: "fake-model-2", name: "Fake Two" }] }) })));
    render(<div className="composer-send-row"><ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} /></div>);
    const button = screen.getByRole("button", { name: /^model$/i }) as HTMLButtonElement;
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 10, top: 100, bottom: 150, right: 130, width: 120, height: 50, x: 10, y: 100 } as DOMRect);
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    const panel = document.querySelector(".model-panel") as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.parentElement).toBe(document.body);
    expect(panel.closest(".composer-send-row")).toBeNull();
    expect(panel).toHaveClass("model-panel");
    expect(panel.style.top).toBe("156px");
    expect(panel.style.left).toBe("10px");
    expect(panel.style.width).toBe("260px");
  });

  test("Escape closes the panel and returns focus to the Model button", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    const button = screen.getByRole("button", { name: /^model$/i });
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("option", { name: /Fake One/i })).not.toBeInTheDocument());
    expect(document.activeElement).toBe(button);
  });

  test("mousedown outside closes the panel while mousedown inside does not", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    const panel = document.querySelector(".model-panel") as HTMLElement;
    fireEvent.mouseDown(panel);
    expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByRole("option", { name: /Fake One/i })).not.toBeInTheDocument());
  });

  test("ArrowDown moves aria-selected and Enter selects the active model", async () => {
    const sendControl: ControlSender = vi.fn(async () => okOutcome);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }, { id: "fake-model-2", name: "Fake Two" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake Two/i })).toBeInTheDocument());
    const listbox = screen.getByRole("listbox");
    expect(screen.getByRole("option", { name: /Fake One/i })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake Two/i })).toHaveAttribute("aria-selected", "true"));
    fireEvent.keyDown(listbox, { key: "Enter" });
    await waitFor(() => expect(sendControl).toHaveBeenCalledWith("/api/model", { pane: "w5:p1", model: "fake-model-2" }));
  });

  test("hiding the stage closes the portal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    const { rerender } = render(<StageVisibilityProvider visible={true} stageKey="stage-1"><ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} /></StageVisibilityProvider>);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    expect(document.querySelector(".model-panel")).not.toBeNull();
    rerender(<StageVisibilityProvider visible={false} stageKey="stage-1"><ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} /></StageVisibilityProvider>);
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
  });

  test("anchor inside a hidden/inert ancestor blocks the portal, even when visible", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    const { container } = render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    container.setAttribute("inert", "");
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
    expect(screen.queryByRole("option", { name: /Fake One/i })).not.toBeInTheDocument();
  });

  test("ArrowDown on the closed Model button opens the panel", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    const button = screen.getByRole("button", { name: /^model$/i });
    button.focus();
    fireEvent.keyDown(button, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  test("Escape does not steal focus when another element owns focus", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    const button = screen.getByRole("button", { name: /^model$/i });
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    const other = document.createElement("button");
    other.textContent = "other";
    document.body.appendChild(other);
    other.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    // Focus stays on the other element; panel is not closed by stealing it.
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  test("Tab leaving the panel closes it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Tab" });
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
  });

  test("places above when there is more space above than below, clamping max-height", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    const button = screen.getByRole("button", { name: /^model$/i }) as HTMLButtonElement;
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 10, top: 600, bottom: 650, right: 130, width: 120, height: 50, x: 10, y: 600 } as DOMRect);
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    const panel = document.querySelector(".model-panel") as HTMLElement;
    expect(panel.style.bottom).toBe(`${window.innerHeight - 600 + 6}px`);
    expect(panel.style.top).toBe("");
    expect(panel.style.maxHeight).toBe("360px");
  });

  test("clamps width and max-height to a short visualViewport", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    Object.defineProperty(window, "visualViewport", { value: { width: 200, height: 300, addEventListener: vi.fn(), removeEventListener: vi.fn() }, configurable: true });
    try {
      render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
      const button = screen.getByRole("button", { name: /^model$/i }) as HTMLButtonElement;
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 10, top: 100, bottom: 150, right: 130, width: 120, height: 50, x: 10, y: 100 } as DOMRect);
      await userEvent.click(button);
      await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
      const panel = document.querySelector(".model-panel") as HTMLElement;
      expect(panel.style.width).toBe("184px");
      expect(panel.style.top).toBe("156px");
      expect(panel.style.maxHeight).toBe("144px");
    } finally {
      Reflect.deleteProperty(window, "visualViewport");
    }
  });

  test("clicking non-focusable panel padding closes the panel", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    const panel = document.querySelector(".model-panel") as HTMLElement;
    await userEvent.click(panel);
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
  });

  test("clicking the Loading text closes the panel", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    const loading = await screen.findByText(/Loading models/i);
    expect(document.querySelector(".model-panel")).not.toBeNull();
    await userEvent.click(loading);
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
  });

  test("clicking an alert closes the panel", async () => {
    const sendControl: ControlSender = vi.fn(async () => ({ ok: false, status: 403, error: "refused", reason: "server refused the model" }));
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={sendControl} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("option", { name: /Fake One/i }));
    const alert = await screen.findByRole("alert");
    expect(document.querySelector(".model-panel")).not.toBeNull();
    await userEvent.click(alert);
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
  });

  test("focusout with a null relatedTarget closes the panel when no focusin follows", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    await userEvent.click(screen.getByRole("button", { name: /^model$/i }));
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    const listbox = screen.getByRole("listbox");
    expect(document.activeElement).toBe(listbox);
    fireEvent.focusOut(listbox, { relatedTarget: null });
    await waitFor(() => expect(document.querySelector(".model-panel")).toBeNull());
  });

  test("focusout back inside the panel does not close it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
    const button = screen.getByRole("button", { name: /^model$/i });
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument());
    fireEvent.focusOut(screen.getByRole("listbox"), { relatedTarget: button });
    expect(document.querySelector(".model-panel")).not.toBeNull();
  });

  test("converts layout rect through a nonzero visualViewport offset for below placement", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    Object.defineProperty(window, "visualViewport", { value: { width: 300, height: 400, offsetLeft: 50, offsetTop: 40, addEventListener: vi.fn(), removeEventListener: vi.fn() }, configurable: true });
    try {
      render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
      const button = screen.getByRole("button", { name: /^model$/i }) as HTMLButtonElement;
      // Visual anchor: left 60, top 100, bottom 150.
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 110, top: 140, bottom: 190, right: 230, width: 120, height: 50, x: 110, y: 140 } as DOMRect);
      await userEvent.click(button);
      await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
      const panel = document.querySelector(".model-panel") as HTMLElement;
      expect(panel.style.width).toBe("260px");
      expect(panel.style.left).toBe("82px");
      expect(panel.style.top).toBe("196px");
      expect(panel.style.bottom).toBe("");
      expect(panel.style.maxHeight).toBe("244px");
    } finally {
      Reflect.deleteProperty(window, "visualViewport");
    }
  });

  test("places above through a nonzero visualViewport offset, converting bottom back to layout", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    Object.defineProperty(window, "visualViewport", { value: { width: 300, height: 500, offsetLeft: 20, offsetTop: 30, addEventListener: vi.fn(), removeEventListener: vi.fn() }, configurable: true });
    try {
      render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
      const button = screen.getByRole("button", { name: /^model$/i }) as HTMLButtonElement;
      // Visual anchor: left 50, top 400, bottom 450.
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 70, top: 430, bottom: 480, right: 190, width: 120, height: 50, x: 70, y: 430 } as DOMRect);
      await userEvent.click(button);
      await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
      const panel = document.querySelector(".model-panel") as HTMLElement;
      expect(panel.style.left).toBe("52px");
      expect(panel.style.bottom).toBe(`${window.innerHeight - 430 + 6}px`);
      expect(panel.style.top).toBe("");
      expect(panel.style.maxHeight).toBe("360px");
    } finally {
      Reflect.deleteProperty(window, "visualViewport");
    }
  });

  test("clamps a short offset visualViewport using visual space, converting back to layout", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [{ id: "fake-model-1", name: "Fake One" }] }) })));
    Object.defineProperty(window, "visualViewport", { value: { width: 200, height: 200, offsetLeft: 10, offsetTop: 20, addEventListener: vi.fn(), removeEventListener: vi.fn() }, configurable: true });
    try {
      render(<ModelCombobox row={pane()} sendControl={vi.fn(async () => okOutcome)} />);
      const button = screen.getByRole("button", { name: /^model$/i }) as HTMLButtonElement;
      // Visual anchor: left 20, top 40, bottom 90.
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ left: 30, top: 60, bottom: 110, right: 150, width: 120, height: 50, x: 30, y: 60 } as DOMRect);
      await userEvent.click(button);
      await waitFor(() => expect(screen.getByRole("option", { name: /Fake One/i })).toBeInTheDocument());
      const panel = document.querySelector(".model-panel") as HTMLElement;
      expect(panel.style.width).toBe("184px");
      expect(panel.style.left).toBe("18px");
      expect(panel.style.top).toBe("116px");
      expect(panel.style.maxHeight).toBe("104px");
    } finally {
      Reflect.deleteProperty(window, "visualViewport");
    }
  });
});
