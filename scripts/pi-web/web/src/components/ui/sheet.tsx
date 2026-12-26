import { useEffect, useRef, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { inertBackground } from "../modal-layer";
import { useStageVisibility } from "../stage-visibility";

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}

export function Sheet({ open, onClose, title, children }: SheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const { visible } = useStageVisibility();
  const effectiveOpen = open && visible;

  // Capture the focused element during render (before Radix's focus effect
  // runs) so a hidden-stage close can fall back to #main-content, matching
  // the previous hand-rolled behaviour.
  const wasOpenRef = useRef(false);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  if (effectiveOpen && !wasOpenRef.current) {
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement && document.activeElement !== panelRef.current
        ? document.activeElement
        : null;
  }
  wasOpenRef.current = effectiveOpen;

  // Background inertness while open (Radix owns the focus trap + Escape),
  // refcounted/preserved via the shared modal-layer helper so overlapping
  // overlays do not clobber each other's inert state.
  useEffect(() => {
    if (!effectiveOpen) return;
    const panel = panelRef.current;
    if (!panel) return;
    const release = inertBackground(panel);
    // Radix focuses the first focusable; the prior contract focused the
    // panel itself so Tab starts at the Close button.
    panel.focus();
    return () => {
      release();
      const prev = previouslyFocusedRef.current;
      if (prev?.isConnected && prev.closest('[hidden]') === null && document.activeElement !== prev) {
        prev.focus();
      } else if (document.activeElement?.closest('[hidden]') !== null || prev?.closest('[hidden]') !== null) {
        document.getElementById("main-content")?.focus();
      }
    };
  }, [effectiveOpen]);

  // Explicit container/edge handling for Shift+Tab. Radix's FocusScope
  // only wraps when focus is on the first/last *tabbable* element; the
  // panel itself is only programmatically focusable (tabindex -1), so a
  // first Shift+Tab from the panel would walk backwards to a Radix
  // [data-radix-focus-guard] instead of wrapping to the last control.
  // Intercept that edge (panel, first control, or a focus guard) and
  // wrap to the last focusable control.
  useEffect(() => {
    if (!effectiveOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Tab" || !event.shiftKey) return;
      const panel = panelRef.current;
      if (!panel) return;
      // Only the topmost (last in the DOM) active dialog owns the edge.
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panel) return;
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter((el) => el.getAttribute("tabindex") !== "-1" && !el.hasAttribute("disabled"));
      if (focusables.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const atStartEdge =
        active === panel || active === focusables[0] || active?.hasAttribute("data-radix-focus-guard") === true;
      if (!atStartEdge) return;
      event.preventDefault();
      focusables[focusables.length - 1]?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [effectiveOpen]);
  if (!effectiveOpen) return null;
  return (
    <Dialog.Root
      open={effectiveOpen}
      onOpenChange={(next) => {
        if (!next) onCloseRef.current();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="sheet-scrim" />
        <Dialog.Content
          ref={panelRef}
          aria-label={title}
          aria-modal="true"
          className="sheet-panel"
          onInteractOutside={(e) => e.preventDefault()}
        >
          <div className="sheet-head">
            <h2>{title}</h2>
            <Dialog.Close asChild>
              <button type="button" aria-label="Close">
                ✕
              </button>
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
