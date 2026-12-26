import { cleanup, fireEvent, render } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, test, vi } from "vitest";
import { StageVisibilityProvider, useStageVisibility } from "./stage-visibility";

afterEach(() => cleanup());

function PortalChild() {
  const { visible, stageKey } = useStageVisibility();
  if (!visible) return null;
  return createPortal(
    <div data-stage-key={stageKey}>
      <button type="button" id="portal-btn">portal focus</button>
    </div>,
    document.body,
  );
}

describe("StageVisibilityProvider focus restoration", () => {
  test("restores focus when focus is inside a portal under a hidden/inert ancestor", () => {
    const onRestoreFocus = vi.fn();
    const { rerender } = render(
      <div id="stage-host">
        <StageVisibilityProvider visible stageKey="stage-1" onRestoreFocus={onRestoreFocus}>
          <PortalChild />
        </StageVisibilityProvider>
      </div>,
    );
    const btn = document.getElementById("portal-btn") as HTMLButtonElement;
    expect(btn).not.toBeNull();
    btn.focus();
    fireEvent.focusIn(btn);
    expect(document.activeElement).toBe(btn);
    // Genuinely hide and inert the ancestor, then hide the stage (portal removed).
    document.getElementById("stage-host")!.setAttribute("hidden", "");
    document.getElementById("stage-host")!.setAttribute("inert", "");
    rerender(
      <div id="stage-host" hidden inert>
        <StageVisibilityProvider visible={false} stageKey="stage-1" onRestoreFocus={onRestoreFocus}>
          <PortalChild />
        </StageVisibilityProvider>
      </div>,
    );
    expect(document.getElementById("portal-btn")).toBeNull();
    expect(onRestoreFocus).toHaveBeenCalledTimes(1);
  });

  test("restores focus for a NUL-containing stage key via manual walk, not CSS.escape", () => {
    const stageKey = "w5:p1\0C:\\x\\s.jsonl";
    const onRestoreFocus = vi.fn();
    const { rerender } = render(
      <div data-stage-key={stageKey}>
        <StageVisibilityProvider visible stageKey={stageKey} onRestoreFocus={onRestoreFocus}>
          <button type="button" id="stage-btn">inside</button>
        </StageVisibilityProvider>
      </div>,
    );
    const btn = document.getElementById("stage-btn") as HTMLButtonElement;
    btn.focus();
    fireEvent.focusIn(btn);
    rerender(
      <div data-stage-key={stageKey}>
        <StageVisibilityProvider visible={false} stageKey={stageKey} onRestoreFocus={onRestoreFocus}>
          <button type="button" id="stage-btn">inside</button>
        </StageVisibilityProvider>
      </div>,
    );
    expect(onRestoreFocus).toHaveBeenCalledTimes(1);
  });

  test("does not restore when focus was outside the stage", () => {
    const onRestoreFocus = vi.fn();
    const outside = document.createElement("button");
    outside.id = "outside-focus";
    document.body.appendChild(outside);
    const { rerender } = render(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible stageKey="stage-1" onRestoreFocus={onRestoreFocus}>
          <button type="button" id="stage-btn">inside</button>
        </StageVisibilityProvider>
      </div>,
    );
    outside.focus();
    fireEvent.focusIn(outside);
    rerender(
      <div data-stage-key="stage-1">
        <StageVisibilityProvider visible={false} stageKey="stage-1" onRestoreFocus={onRestoreFocus}>
          <button type="button" id="stage-btn">inside</button>
        </StageVisibilityProvider>
      </div>,
    );
    expect(onRestoreFocus).not.toHaveBeenCalled();
    outside.remove();
  });
});
