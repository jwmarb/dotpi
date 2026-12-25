import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";

export interface StageVisibility {
  visible: boolean;
  stageKey: string;
}

const StageVisibilityContext = createContext<StageVisibility>({ visible: true, stageKey: "" });

export function useStageVisibility(): StageVisibility {
  return useContext(StageVisibilityContext);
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

  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!wasVisible || visible) return;
    // visible -> hidden only: if focus is inside this stage (the outer
    // StageHost data-stage-key marker) or a portal marked with this
    // stage key, move it out.
    const active = document.activeElement;
    const inside =
      active instanceof Element && stageKey && active.closest(`[data-stage-key="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(stageKey) : stageKey}"]`) !== null;
    if (inside) callbackRef.current?.();
  }, [visible, stageKey]);

  return (
    <StageVisibilityContext.Provider value={{ visible, stageKey }}>
      {children}
    </StageVisibilityContext.Provider>
  );
}
