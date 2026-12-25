import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ToastRegion } from "./ToastRegion";

afterEach(() => cleanup());

describe("ToastRegion", () => {
  test("empty region renders nothing", () => {
    const { container } = render(<ToastRegion toasts={[]} onDismiss={vi.fn()} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByLabelText("Notifications")).not.toBeInTheDocument();
  });

  test("renders explicit toasts with dismiss buttons and placement class", async () => {
    const onDismiss = vi.fn();
    render(<ToastRegion toasts={[{ id: "1", text: "Server refused" }, { id: "2", text: "Saved" }]} onDismiss={onDismiss} />);
    const region = screen.getByLabelText("Notifications");
    expect(region).toHaveClass("toast-region");
    expect(screen.getByText("Server refused")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /dismiss.*server refused/i }));
    expect(onDismiss).toHaveBeenCalledWith("1");
  });

  test("terminal output is not rendered as live-region text by this component", () => {
    render(<ToastRegion toasts={[{ id: "1", text: "explicit error" }]} onDismiss={vi.fn()} />);
    expect(document.querySelector('[aria-live]')).toBeNull();
    expect(screen.queryByText("terminal-output")).not.toBeInTheDocument();
  });
});
