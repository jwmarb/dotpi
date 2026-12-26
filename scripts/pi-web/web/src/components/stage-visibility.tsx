import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";

export interface StageVisibility {
  visible: boolean;
  stageKey: string;
}

const StageVisibilityContext = createContext<StageVisibility>({ visible: true, stageKey: "" });

export function useStageVisibility(): StageVisibility {
  return useContext(StageVisibilityContext);
}

/** Manual ancestor walk: stage keys may contain NUL (`pane\0sessionPath`),
 *  so a CSS.escape-based selector is unsafe. Compare attributes directly. */
export function isInStage(element: Element | null, stageKey: string): boolean {
  if (!element || !stageKey) return false;
  let node: Element | null = element;
  while (node) {
    if (node.getAttribute("data-stage-key") === stageKey) return true;
    node = node.parentElement;
  }
  return false;
}

export function StageVisibilityProvider({
  visible,
  stageKey,
  onRestoreFocus,
  children,
}: {
  visible: boolean;
  stageKey: string;
  onRestoreFocus?: () => void;
  children: ReactNode;
}) {
  const prevVisibleRef = useRef(visible);
  const callbackRef = useRef(onRestoreFocus);
  callbackRef.current = onRestoreFocus;
  const stageKeyRef = useRef(stageKey);
  stageKeyRef.current = stageKey;
  // Recorded on focusin, before any hide can remove the focused portal.
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const lastFocusedInStageRef = useRef(false);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Element | null;
      if (target instanceof HTMLElement) {
        const inside = isInStage(target, stageKeyRef.current);
        lastFocusedInStageRef.current = inside;
        lastFocusedRef.current = inside ? target : null;
      } else {
        lastFocusedInStageRef.current = false;
        lastFocusedRef.current = null;
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);

  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!wasVisible || visible) return;
    // visible -> hidden only. The focused portal may already be removed by
    // the render that hid the stage, so document.activeElement is not
    // trustworthy here; use the focusin-tracked record, falling back to a
    // manual walk of whatever is still focused.
    const active = document.activeElement;
    const inside =
      lastFocusedInStageRef.current ||
      (active instanceof Element && isInStage(active, stageKey));
    if (inside) callbackRef.current?.();
    lastFocusedInStageRef.current = false;
    lastFocusedRef.current = null;
  }, [visible, stageKey]);

  return (
    <StageVisibilityContext.Provider value={{ visible, stageKey }}>
      {children}
    </StageVisibilityContext.Provider>
  );
}
