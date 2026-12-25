import { useEffect, useRef, type ReactNode } from "react";
import { useStageVisibility } from "../stage-visibility";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Sheet({ open, onClose, title, children }: SheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const { visible } = useStageVisibility();
  const effectiveOpen = open && visible;

  useEffect(() => {
    if (!effectiveOpen) return;
    const panel = panelRef.current;
    if (!panel) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Background inertness: everything outside the dialog is inert while open.
    const inerted: HTMLElement[] = [];
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      if (panel.contains(el) || el.contains(panel)) continue;
      el.setAttribute("inert", "");
      inerted.push(el);
    }
    panel.focus();
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.removeEventListener("keydown", handler);
      const hiddenTarget = previouslyFocused?.closest('[hidden]') !== null;
      for (const el of inerted) el.removeAttribute("inert");
      if (previouslyFocused?.isConnected && !hiddenTarget) previouslyFocused.focus();
      else document.getElementById('main-content')?.focus();
    };
  }, [effectiveOpen]);

  if (!effectiveOpen) return null;
  return (
    <div className="sheet-scrim">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="sheet-panel"
      >
        <div className="sheet-head">
          <h2>{title}</h2>
          <button type="button" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
