import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Sheet } from "./sheet";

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
    expect(document.getElementById("outside")?.hasAttribute("inert")).toBe(true);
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
});
