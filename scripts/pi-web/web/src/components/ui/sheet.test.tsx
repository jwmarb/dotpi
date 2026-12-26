import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Sheet } from "./sheet";
import { StageVisibilityProvider } from "../stage-visibility";

afterEach(() => cleanup());

describe("Sheet focus management", () => {
  test("traps Tab inside the dialog and restores focus on close", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open";
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    render(
      <>
        <button type="button" id="outside">outside</button>
        <Sheet open onClose={onClose} title="Switch">
          <a href="/x">first link</a>
          <button type="button">second</button>
        </Sheet>
      </>,
    );
    const dialog = screen.getByRole("dialog", { name: "Switch" });
    expect(document.activeElement).toBe(dialog);
    expect(document.getElementById("outside")?.closest('[inert]')).not.toBeNull();
    await userEvent.tab();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
    await userEvent.tab();
    expect(document.activeElement?.textContent).toBe("first link");
    await userEvent.tab();
    expect(document.activeElement?.textContent).toBe("second");
    await userEvent.tab(); // wraps, does not escape to the outside button
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
    trigger.remove();
  });

  test("restores focus to the previously focused element when it closes", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "trigger";
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const { rerender } = render(
      <Sheet open onClose={onClose} title="Switch">
        <button type="button">inside</button>
      </Sheet>,
    );
    expect(document.activeElement?.getAttribute("role")).toBe("dialog");
    rerender(
      <Sheet open={false} onClose={onClose} title="Switch">
        <button type="button">inside</button>
      </Sheet>,
    );
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
  test("hidden stage removes dialog, cleans inert, and restores focus to main", async () => {
    const main = document.createElement("main");
    main.id = "main-content";
    main.tabIndex = -1;
    document.body.appendChild(main);
    const onClose = vi.fn();
    // Focus a stage element first so Sheet captures it as previously focused.
    const stageButton = document.createElement("button");
    stageButton.id = "pre-focus";
    const host = document.createElement("div");
    host.appendChild(stageButton);
    document.body.appendChild(host);
    stageButton.focus();
    const { rerender } = render(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible stageKey="stage-1">
          <button type="button" id="outside">outside</button>
          <Sheet open onClose={onClose} title="Switch">
            <button type="button">inside</button>
          </Sheet>
        </StageVisibilityProvider>
      </div>,
    );
    expect(document.getElementById("outside")?.parentElement?.getAttribute("data-stage-key")).toBe("stage-1");
    expect(screen.getByRole("dialog", { name: "Switch" })).toBeInTheDocument();
    expect(document.getElementById("outside")?.closest('[inert]')).not.toBeNull();
    host.hidden = true;
    rerender(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible={false} stageKey="stage-1">
          <button type="button" id="outside">outside</button>
          <Sheet open onClose={onClose} title="Switch">
            <button type="button">inside</button>
          </Sheet>
        </StageVisibilityProvider>
      </div>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.getElementById("outside")?.closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(main);
    host.remove();
    main.remove();
  });

  test("provider inserts no wrapper div around Sheet children", async () => {
    render(
      <div data-stage-key="stage-2">
        <StageVisibilityProvider visible stageKey="stage-2">
          <button type="button" id="direct-child">direct</button>
        </StageVisibilityProvider>
      </div>,
    );
    expect(document.getElementById("direct-child")?.parentElement?.getAttribute("data-stage-key")).toBe("stage-2");
    expect(document.querySelectorAll('[data-stage-key="stage-2"]')).toHaveLength(1);
  });
  test("Radix dialog is aria-modal with a scrim and labelled heading", () => {
    render(
      <Sheet open onClose={vi.fn()} title="Switch">
        <button type="button">inside</button>
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog", { name: "Switch" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(document.querySelector(".sheet-scrim")).not.toBeNull();
    expect(document.querySelector(".sheet-panel")).toBe(dialog);
  });
  test("Shift+Tab from the panel wraps to the last focusable control instead of a focus guard", async () => {
    render(
      <>
        <button type="button" id="outside">outside</button>
        <Sheet open onClose={vi.fn()} title="Switch">
          <a href="/x">first link</a>
          <button type="button">second</button>
        </Sheet>
      </>,
    );
    const dialog = screen.getByRole("dialog", { name: "Switch" });
    expect(document.activeElement).toBe(dialog);
    await userEvent.tab({ shift: true });
    expect(document.activeElement?.hasAttribute("data-radix-focus-guard")).toBe(false);
    expect(document.activeElement?.textContent).toBe("second");
    await userEvent.tab({ shift: true });
    expect(document.activeElement?.textContent).toBe("first link");
    await userEvent.tab({ shift: true });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
    // Shift+Tab from the first control wraps to the last again.
    await userEvent.tab({ shift: true });
    expect(document.activeElement?.textContent).toBe("second");
    expect(document.getElementById("outside")).not.toBe(document.activeElement);
  });
});
