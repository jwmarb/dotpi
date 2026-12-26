import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import type { WorkspacePane } from "../types";
import type { ControlSender } from "./Composer";
import { useStageVisibility } from "./stage-visibility";

export interface ModelComboboxProps {
  row: WorkspacePane;
  sendControl: ControlSender;
  forceDisabled?: boolean;
}

interface CatalogItem {
  id: string;
  name: string;
}

function decision(row: WorkspacePane, name: "model") {
  const d = (row.controls as Record<string, unknown> | undefined)?.[name];
  if (d && typeof d === "object" && typeof (d as { allowed?: unknown }).allowed === "boolean") {
    return d as { allowed: boolean; reason: string };
  }
  return { allowed: false, reason: "not offered for this pane" };
}

function isCatalogItem(value: unknown): value is CatalogItem {
  return !!value && typeof value === "object" && typeof (value as Record<string, unknown>).id === "string" &&
    ((value as Record<string, unknown>).id as string).length > 0 &&
    typeof (value as Record<string, unknown>).name === "string" && ((value as Record<string, unknown>).name as string).length > 0;
}

export function ModelCombobox({ row, sendControl, forceDisabled }: ModelComboboxProps) {
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const customModelId = `${baseId}-custom-model-id`;
  const panelId = `${baseId}-model-panel`;
  const listboxId = `${baseId}-model-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;
  const { visible, stageKey } = useStageVisibility();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [fallback, setFallback] = useState(false);
  const [customId, setCustomId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [anchorBlocked, setAnchorBlocked] = useState(false);
  const [rect, setRect] = useState<{ left: number; width: number; top?: number; bottom?: number; maxHeight?: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLUListElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const pressInsideRef = useRef(false);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const d = decision(row, "model");
  const disabled = forceDisabled || !d.allowed;

  useEffect(() => {
    if (!visible || disabled || anchorBlocked) setOpen(false);
  }, [visible, disabled, anchorBlocked]);

  // Anchor-blocked, like SlashCompletion: the button inside a hidden/inert
  // ancestor (or while another modal owns the layer) must not show a portal.
  useEffect(() => {
    if (!visible) { setAnchorBlocked(false); return; }
    const anchor = buttonRef.current;
    if (!anchor) return;
    const measure = () => {
      setAnchorBlocked(
        anchor.closest("[hidden], [inert]") !== null ||
        document.querySelector('[role="dialog"][aria-modal="true"]') !== null,
      );
    };
    measure();
    const observer = typeof MutationObserver === "function" ? new MutationObserver(measure) : null;
    observer?.observe(document.body, { subtree: true, attributes: true, childList: true, attributeFilter: ["hidden", "inert"] });
    const viewport = (window as unknown as { visualViewport?: { addEventListener?: (n: string, cb: () => void) => void; removeEventListener?: (n: string, cb: () => void) => void } }).visualViewport;
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    viewport?.addEventListener?.("resize", measure);
    viewport?.addEventListener?.("scroll", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      viewport?.removeEventListener?.("resize", measure);
      viewport?.removeEventListener?.("scroll", measure);
    };
  }, [visible]);

  useEffect(() => {
    if (!open || disabled) return;
    const generation = ++generationRef.current;
    let cancelled = false;
    void (async () => {
      try {
        const payload = await api<unknown>("/api/catalog/models");
        if (cancelled || !mountedRef.current || generationRef.current !== generation) return;
        const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
        if (rec?.error === "catalog-unavailable" || !Array.isArray(rec?.items)) {
          setItems([]); setFallback(true); return;
        }
        const valid = (rec.items as unknown[]).filter(isCatalogItem).map((item) => ({ id: item.id, name: item.name }));
        setItems(valid);
        setFallback(valid.length === 0);
      } catch {
        if (!cancelled && mountedRef.current && generationRef.current === generation) {
          setItems([]); setFallback(true);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [open, disabled]);

  useLayoutEffect(() => {
    if (!open || disabled || !visible || anchorBlocked) return;
    const measure = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      if (!r || typeof window === "undefined") return;
      // getBoundingClientRect() is in layout-viewport coordinates, while
      // visualViewport's width/height and offsetLeft/offsetTop describe
      // the visual viewport. Convert the anchor into visual coordinates
      // for space/clamping decisions, then convert the chosen visual
      // coordinates back to layout coordinates for fixed positioning.
      const viewport = (window as unknown as { visualViewport?: { width?: number; height?: number; offsetLeft?: number; offsetTop?: number } }).visualViewport;
      const vpWidth = typeof viewport?.width === "number" && viewport.width > 0 ? viewport.width : window.innerWidth;
      const vpHeight = typeof viewport?.height === "number" && viewport.height > 0 ? viewport.height : window.innerHeight;
      const offsetLeft = typeof viewport?.offsetLeft === "number" && Number.isFinite(viewport.offsetLeft) ? viewport.offsetLeft : 0;
      const offsetTop = typeof viewport?.offsetTop === "number" && Number.isFinite(viewport.offsetTop) ? viewport.offsetTop : 0;
      const layoutHeight = typeof window.innerHeight === "number" && window.innerHeight > 0 ? window.innerHeight : vpHeight;
      const anchorLeft = r.left - offsetLeft;
      const anchorTop = r.top - offsetTop;
      const anchorBottom = r.bottom - offsetTop;
      const maxWidth = Math.max(0, vpWidth - 16);
      const panelWidth = maxWidth > 0 ? Math.min(Math.max(r.width, 260), maxWidth) : r.width;
      const clampedLeft = Math.min(Math.max(8, anchorLeft), Math.max(8, vpWidth - panelWidth - 8));
      const left = clampedLeft + offsetLeft;
      const gap = 6;
      const spaceBelow = vpHeight - anchorBottom - gap;
      const spaceAbove = anchorTop - gap;
      const placeAbove = spaceAbove > spaceBelow && spaceBelow < 360;
      const maxHeight = Math.max(0, Math.min(360, placeAbove ? spaceAbove : spaceBelow));
      if (placeAbove) {
        // Distance from the visual viewport's bottom, converted back to a
        // distance from the layout viewport's bottom.
        const bottom = vpHeight - anchorTop + gap + (layoutHeight - offsetTop - vpHeight);
        setRect({ left, width: panelWidth, bottom, maxHeight });
      } else {
        setRect({ left, width: panelWidth, top: anchorBottom + gap + offsetTop, maxHeight });
      }
    };
    measure();
    const viewport = (window as unknown as { visualViewport?: { addEventListener?: (n: string, cb: () => void) => void; removeEventListener?: (n: string, cb: () => void) => void } }).visualViewport;
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    viewport?.addEventListener?.("resize", measure);
    viewport?.addEventListener?.("scroll", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      viewport?.removeEventListener?.("resize", measure);
      viewport?.removeEventListener?.("scroll", measure);
    };
  }, [open, disabled, visible, anchorBlocked]);

  useEffect(() => {
    if (!open) return;
    const ownsFocus = () => {
      const active = document.activeElement;
      return active === buttonRef.current || (panelRef.current?.contains(active as Node) ?? false);
    };
    const inSubtree = (node: Node | null) =>
      !!node && ((buttonRef.current?.contains(node) ?? false) || (panelRef.current?.contains(node) ?? false));
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (buttonRef.current?.contains(target) || panelRef.current?.contains(target)) {
        // A press inside may blur the listbox/input to body (focusout with a
        // null relatedTarget) before the click lands. Defer the blur close
        // to the panel's click handler, which distinguishes options/inputs
        // from padding, loading text, and alerts.
        pressInsideRef.current = true;
        return;
      }
      pressInsideRef.current = false;
      setOpen(false);
    };
    const onMouseUp = () => { pressInsideRef.current = false; };
    const onKeyDown = (event: KeyboardEvent) => {
      pressInsideRef.current = false;
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (!ownsFocus()) return;
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      } else if (event.key === "Tab") {
        // Leaving the panel closes it; do not steal focus or block Tab.
        if (ownsFocus()) setOpen(false);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (buttonRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onFocusOut = (event: FocusEvent) => {
      // Clicking non-focusable panel content (padding, "Loading…", an alert)
      // moves focus to <body>: a blur/focusout with relatedTarget === null
      // and no following focusin. Close when focus leaves the button/panel
      // subtree, including that null-relatedTarget case.
      if (pressInsideRef.current) return;
      const target = event.target as Node | null;
      if (!inSubtree(target)) return;
      const related = event.relatedTarget as Node | null;
      if (related && inSubtree(related)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [open]);

  useEffect(() => {
    if (open) setActiveIndex(0);
  }, [open]);

  useEffect(() => {
    if (items && items.length > 0) {
      setActiveIndex((prev) => Math.min(Math.max(prev, 0), items.length - 1));
    }
  }, [items]);

  useEffect(() => {
    if (open && !disabled && visible && !anchorBlocked && items !== null && !fallback) {
      listboxRef.current?.focus();
    }
  }, [open, disabled, visible, anchorBlocked, items, fallback]);

  useEffect(() => {
    if (open && fallback && !anchorBlocked) {
      customInputRef.current?.focus();
    }
  }, [open, fallback, anchorBlocked]);

  const submitCustom = async () => {
    if (busyRef.current || disabled || !customId.trim()) return;
    busyRef.current = true;
    setBusy(true); setError(null);
    try {
      const outcome = await sendControl("/api/model", { pane: row.pane, model: customId });
      if (!outcome.ok) setError(outcome.reason ?? outcome.error ?? "the server refused the action");
      else { setOpen(false); buttonRef.current?.focus(); }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const selectItem = async (id: string) => {
    if (busyRef.current || disabled) return;
    busyRef.current = true;
    setBusy(true); setError(null);
    try {
      const outcome = await sendControl("/api/model", { pane: row.pane, model: id });
      if (!outcome.ok) setError(outcome.reason ?? outcome.error ?? "the server refused the action");
      else { setOpen(false); buttonRef.current?.focus(); }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const onButtonKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.defaultPrevented || disabled) return;
    if (!open) {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      if (!visible || anchorBlocked) return;
      event.preventDefault();
      setActiveIndex(0);
      setOpen(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    if (items === null || fallback) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    if (event.key === "ArrowDown") {
      setActiveIndex((prev) => (prev + 1) % items.length);
    } else if (event.key === "ArrowUp") {
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
    } else if (event.key === "Enter") {
      const item = items[activeIndex];
      if (item) void selectItem(item.id);
    }
  };

  const onListboxKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Tab") { setOpen(false); return; }
    if (!items || items.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % items.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(items.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = items[activeIndex];
      if (item) void selectItem(item.id);
    }
  };

  return (
    <div className="model-combobox">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={panelId}
        aria-activedescendant={open && items && !fallback ? optionId(activeIndex) : undefined}
        disabled={disabled}
        onClick={() => { setError(null); setOpen((v) => !v); }}
        onKeyDown={onButtonKeyDown}
      >
        Model
      </button>
      {!d.allowed && <p className="model-reason">{d.reason}</p>}
      {open && !disabled && visible && !anchorBlocked && typeof document !== "undefined" && createPortal(
        <div
          id={panelId}
          ref={panelRef}
          className="model-panel"
          data-stage-key={stageKey || undefined}
          style={rect ? { left: rect.left, width: rect.width, top: rect.top, bottom: rect.bottom, maxHeight: rect.maxHeight !== undefined ? `${rect.maxHeight}px` : undefined } : undefined}
          onClick={(event) => {
            // Non-interactive panel content (padding, "Loading…", an alert)
            // is not focusable, so its click can blur to body without a
            // focusin. Close on such clicks; options, inputs, and buttons
            // keep their own handlers.
            const target = event.target as Element | null;
            if (target && target.closest('li[role="option"], input, button, select, textarea, a, label')) return;
            setOpen(false);
          }}
        >
          {items === null && <p>Loading models…</p>}
          {items !== null && !fallback && (
            <ul
              ref={listboxRef}
              id={listboxId}
              role="listbox"
              aria-label="Models"
              tabIndex={-1}
              aria-activedescendant={optionId(activeIndex)}
              onKeyDown={onListboxKeyDown}
            >
              {items.map((item, index) => (
                <li
                  key={item.id}
                  id={optionId(index)}
                  role="option"
                  aria-selected={index === activeIndex}
                  aria-disabled={busy}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => void selectItem(item.id)}
                >
                  <span>{item.name}</span>
                </li>
              ))}
            </ul>
          )}
          {fallback && (
            <form onSubmit={(event) => { event.preventDefault(); void submitCustom(); }}>
              <label htmlFor={customModelId}>Custom model ID</label>
              <input ref={customInputRef} id={customModelId} type="text" value={customId} onChange={(e) => setCustomId(e.target.value)} />
              <button type="submit" disabled={busy || !customId.trim()}>Use custom model</button>
            </form>
          )}
          {error && <p role="alert">{error}</p>}
        </div>,
        document.body,
      )}
    </div>
  );
}
