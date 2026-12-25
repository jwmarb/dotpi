import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import type { CompletionItem } from "../completion";
import { useStageVisibility } from "./stage-visibility";

export interface SlashCompletionProps {
  anchorRef: RefObject<HTMLTextAreaElement | null>;
  items: readonly CompletionItem[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (item: CompletionItem) => void;
  onClose: () => void;
}

export function SlashCompletion({ anchorRef, items, activeIndex, onActiveIndexChange, onSelect, onClose }: SlashCompletionProps) {
  const { visible, stageKey } = useStageVisibility();
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
  useEffect(() => { if (!visible) return; const r = anchorRef.current?.getBoundingClientRect(); if (r) setRect({ top: r.top, left: r.left, width: r.width }); }, [anchorRef, visible]);
  const baseId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const listboxId = `${baseId}-listbox`;
  const clampedActiveIndex = items.length > 0 ? Math.min(Math.max(activeIndex, 0), items.length - 1) : 0;
  const activeRef = useRef(clampedActiveIndex);
  activeRef.current = clampedActiveIndex;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const callbacksRef = useRef({ onActiveIndexChange, onSelect, onClose });
  callbacksRef.current = { onActiveIndexChange, onSelect, onClose };

  // Keep aria-activedescendant / aria-controls on the anchored textarea only while open.
  useEffect(() => {
    if (!visible) return;
    const anchor = anchorRef.current;
    if (!anchor || items.length === 0) return;
    const clamped = clampedActiveIndex;
    anchor.setAttribute("aria-activedescendant", `${baseId}-option-${clamped}`);
    anchor.setAttribute("aria-controls", listboxId);
    anchor.setAttribute("aria-haspopup", "listbox");
    return () => {
      anchor.removeAttribute("aria-activedescendant");
      anchor.removeAttribute("aria-controls");
      anchor.removeAttribute("aria-haspopup");
    };
  }, [anchorRef, activeIndex, items, baseId, listboxId, visible]);

  useEffect(() => {
    if (!visible) return;
    const anchor = anchorRef.current;
    if (!anchor) return;
    const handler = (event: KeyboardEvent) => {
      const currentItems = itemsRef.current;
      if (currentItems.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onActiveIndexChange((activeRef.current + 1) % currentItems.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onActiveIndexChange((activeRef.current - 1 + currentItems.length) % currentItems.length);
      } else if (event.key === "Tab" || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const item = currentItems[Math.min(Math.max(activeRef.current, 0), currentItems.length - 1)];
        if (item) {
          callbacksRef.current.onSelect(item);
          callbacksRef.current.onClose();
          anchor.focus();
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onClose();
        anchor.focus();
      }
    };
    anchor.addEventListener("keydown", handler);
    return () => anchor.removeEventListener("keydown", handler);
  }, [anchorRef, visible]);

  if (!visible || items.length === 0 || typeof document === "undefined") return null;
  const top = rect?.top ?? 0;
  const left = rect?.left ?? 0;
  const width = rect?.width ?? 0;
  const style: React.CSSProperties = {
    position: "fixed",
    bottom: `${window.innerHeight - top + 8}px`,
    left: `${left}px`,
    width: `${width}px`,
    zIndex: 1000,
  };
  return createPortal(
    <div
      id={listboxId}
      role="listbox"
      data-stage-key={stageKey || undefined}
      aria-label="Slash completion"
      style={style}
    >
      {items.map((item, index) => (
        <div
          key={`${item.kind}:${item.name}:${index}`}
          id={`${baseId}-option-${index}`}
          role="option"
          aria-selected={index === clampedActiveIndex}
          onClick={() => { onSelect(item); onClose(); anchorRef.current?.focus(); }}
        >
          <span>{item.name}</span>
          {item.parameterHint ? <span> {item.parameterHint}</span> : null}
          <span> — {item.description}</span>
          <span> ({item.insertText.trim()})</span>
        </div>
      ))}
    </div>,
    document.body,
  );
}
