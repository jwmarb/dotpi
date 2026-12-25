import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { StageVisibilityProvider } from "./stage-visibility";
import { SlashCompletion } from "./SlashCompletion";
import type { CompletionItem } from "../completion";

const items: CompletionItem[] = [
  { kind: "command", name: "fake", description: "Fake command", insertText: "/fake " },
  { kind: "command", name: "other", description: "Other fake", parameterHint: "[arg]", insertText: "/other " },
  { kind: "skill", name: "fakeskill", description: "Fake skill", insertText: "/skill:fakeskill " },
];

function Harness({ activeIndex = 0, onActiveIndexChange, onSelect, onClose }: {
  activeIndex?: number;
  onActiveIndexChange: (i: number) => void;
  onSelect: (item: CompletionItem) => void;
  onClose: () => void;
}) {
  const anchorRef = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <textarea ref={anchorRef} aria-label="Prompt" defaultValue="/f" />
      <SlashCompletion anchorRef={anchorRef} items={items} activeIndex={activeIndex} onActiveIndexChange={onActiveIndexChange} onSelect={onSelect} onClose={onClose} />
    </>
  );
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("SlashCompletion", () => {
  test("portals listbox into document.body above anchor, keeps textarea focus, sets aria-activedescendant", async () => {
    const onSelect = vi.fn(); const onClose = vi.fn();
    render(<Harness onActiveIndexChange={vi.fn()} onSelect={onSelect} onClose={onClose} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    textarea.focus();
    const listbox = screen.getByRole("listbox");
    expect(listbox.parentElement).toBe(document.body);
    expect(document.body.contains(listbox)).toBe(true);
    expect(document.activeElement).toBe(textarea);
    const firstOption = screen.getAllByRole("option")[0]!;
    expect(textarea.getAttribute("aria-activedescendant")).toBe(firstOption.id);
    expect(textarea.getAttribute("aria-controls")).toBe(listbox.id);
    await waitFor(() => expect(textarea.getAttribute("aria-activedescendant")).toBe(firstOption.id));
  });
  test("uses fixed positioning: bottom = innerHeight - rect.top + 8, left = rect.left, width = rect.width", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 100, left: 20, width: 300, right: 320, bottom: 140, height: 40, x: 20, y: 100, toJSON: () => ({}) } as DOMRect);
    render(<Harness onActiveIndexChange={vi.fn()} onSelect={vi.fn()} onClose={vi.fn()} />);
    const listbox = screen.getByRole("listbox");
    expect(listbox.style.position).toBe("fixed");
    expect(listbox.style.bottom).toBe(`${window.innerHeight - 100 + 8}px`);
    expect(listbox.style.left).toBe("20px");
    expect(listbox.style.width).toBe("300px");
  });
  test("ArrowDown/ArrowUp wrap and Tab/Enter apply, Escape closes without selecting", async () => {
    const onActiveIndexChange = vi.fn(); const onSelect = vi.fn(); const onClose = vi.fn();
    const { rerender } = render(<Harness activeIndex={0} onActiveIndexChange={onActiveIndexChange} onSelect={onSelect} onClose={onClose} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(onActiveIndexChange).toHaveBeenCalledWith(1);
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(onActiveIndexChange).toHaveBeenCalledWith(2); // wraps from 0
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();

    // Enter applies the active item and restores focus.
    onSelect.mockClear(); onClose.mockClear();
    rerender(<Harness activeIndex={1} onActiveIndexChange={onActiveIndexChange} onSelect={onSelect} onClose={onClose} />);
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(items[1]);
    expect(document.activeElement).toBe(textarea);

    // Tab applies as well.
    onSelect.mockClear();
    fireEvent.keyDown(textarea, { key: "Tab" });
    expect(onSelect).toHaveBeenCalledWith(items[1]);
  });

  test("aria-activedescendant follows activeIndex and is removed on close", async () => {
    const { rerender } = render(<Harness activeIndex={0} onActiveIndexChange={vi.fn()} onSelect={vi.fn()} onClose={vi.fn()} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    const options = screen.getAllByRole("option");
    expect(textarea.getAttribute("aria-activedescendant")).toBe(options[0]!.id);
    rerender(<Harness activeIndex={2} onActiveIndexChange={vi.fn()} onSelect={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(textarea.getAttribute("aria-activedescendant")).toBe(options[2]!.id));
    cleanup();
    expect(textarea.getAttribute("aria-activedescendant")).toBeNull();
  });

  test("activeIndex 99 clamps consistently for ARIA, navigation, and Enter", async () => {
    const onActiveIndexChange = vi.fn(); const onSelect = vi.fn(); const onClose = vi.fn();
    render(<Harness activeIndex={99} onActiveIndexChange={onActiveIndexChange} onSelect={onSelect} onClose={onClose} />);
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    const options = screen.getAllByRole("option");
    await waitFor(() => expect(textarea.getAttribute("aria-activedescendant")).toBe(options[2]!.id));
    expect(options.filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(1);
    expect(options[2]!.getAttribute("aria-selected")).toBe("true");
    expect(options[0]!.getAttribute("aria-selected")).toBe("false");
    expect(options[1]!.getAttribute("aria-selected")).toBe("false");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(onActiveIndexChange).toHaveBeenCalledWith(0);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(items[2]);
  });

  test("hiding stage removes portal, cleans anchor ARIA, stops key handling, and does not call onClose", async () => {
    const onActiveIndexChange = vi.fn(); const onSelect = vi.fn(); const onClose = vi.fn();
    const { rerender } = render(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible stageKey="stage-1">
          <Harness onActiveIndexChange={onActiveIndexChange} onSelect={onSelect} onClose={onClose} />
        </StageVisibilityProvider>
      </div>,
    );
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(textarea.getAttribute("aria-controls")).not.toBeNull();
    rerender(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible={false} stageKey="stage-1">
          <Harness onActiveIndexChange={onActiveIndexChange} onSelect={onSelect} onClose={onClose} />
        </StageVisibilityProvider>
      </div>,
    );
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(textarea.getAttribute("aria-controls")).toBeNull();
    expect(textarea.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(onActiveIndexChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  test("provider inserts no wrapper div and restores focus from the outer stage marker", async () => {
    const onRestoreFocus = vi.fn();
    const { rerender } = render(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible stageKey="stage-1" onRestoreFocus={onRestoreFocus}>
          <Harness onActiveIndexChange={vi.fn()} onSelect={vi.fn()} onClose={vi.fn()} />
        </StageVisibilityProvider>
      </div>,
    );
    const textarea = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    expect(textarea.parentElement?.getAttribute("data-stage-key")).toBe("stage-1");
    // Outer StageHost marker plus the portal listbox's own marker; no provider wrapper.
    expect(document.querySelectorAll('[data-stage-key="stage-1"]')).toHaveLength(2);
    textarea.focus();
    rerender(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible={false} stageKey="stage-1" onRestoreFocus={onRestoreFocus}>
          <Harness onActiveIndexChange={vi.fn()} onSelect={vi.fn()} onClose={vi.fn()} />
        </StageVisibilityProvider>
      </div>,
    );
    expect(onRestoreFocus).toHaveBeenCalledTimes(1);
  });
});
