import { useEffect, useId, useRef, useState } from "react";
import { api } from "../api";
import type { WorkspacePane } from "../types";
import type { ControlSender } from "./Composer";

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
  const customModelId = `${useId().replace(/[^a-zA-Z0-9_-]/g, "")}-custom-model-id`;
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [fallback, setFallback] = useState(false);
  const [customId, setCustomId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const d = decision(row, "model");
  const disabled = forceDisabled || !d.allowed;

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

  const submitCustom = async () => {
    if (busyRef.current || disabled || !customId.trim()) return;
    busyRef.current = true;
    setBusy(true); setError(null);
    try {
      const outcome = await sendControl("/api/model", { pane: row.pane, model: customId });
      if (!outcome.ok) setError(outcome.reason ?? outcome.error ?? "the server refused the action");
      else setOpen(false);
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
      else setOpen(false);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div>
      <button type="button" aria-haspopup="listbox" aria-expanded={open} disabled={disabled} onClick={() => { setError(null); setOpen((v) => !v); }}>
        Model
      </button>
      {!d.allowed && <p>{d.reason}</p>}
      {open && !disabled && (
        <div>
          {items === null && <p>Loading models…</p>}
          {items !== null && !fallback && (
            <ul role="listbox" aria-label="Models">
              {items.map((item) => (
                <li key={item.id} role="option" aria-selected={false} aria-disabled={busy} onClick={() => void selectItem(item.id)} onKeyDown={(e) => { if (e.key === "Enter") void selectItem(item.id); }}>
                  <button type="button" disabled={busy}>{item.name}</button>
                </li>
              ))}
            </ul>
          )}
          {fallback && (
            <form onSubmit={(event) => { event.preventDefault(); void submitCustom(); }}>
              <label htmlFor={customModelId}>Custom model ID</label>
              <input id={customModelId} type="text" value={customId} onChange={(e) => setCustomId(e.target.value)} />
              <button type="submit" disabled={busy || !customId.trim()}>Use custom model</button>
            </form>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
