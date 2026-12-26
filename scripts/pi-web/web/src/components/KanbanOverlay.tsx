import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { inertBackground } from "./modal-layer";

/**
 * Read-only Kanban slide-over. Consumes the daemon's Task 8 projection
 * through `GET /api/kanban?workspace=<id>` and renders cards/columns only:
 * the kanban extension is the sole writer, so there are no add/move/edit/
 * delete controls and no mutation requests here.
 */

export interface KanbanCard {
  id: string;
  title: string;
  column: string;
  note?: string;
  runIds?: string[];
}

export interface KanbanProjectionDTO {
  sessionId?: string;
  sessionName?: string;
  generatedAt?: string;
  state?: { cards?: KanbanCard[] };
}

const COLUMNS: Array<{ id: string; label: string }> = [
  { id: "backlog", label: "Backlog" },
  { id: "in_progress", label: "In progress" },
  { id: "blocked", label: "Blocked" },
  { id: "review", label: "Review" },
  { id: "done", label: "Done" },
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseProjection(data: unknown): KanbanProjectionDTO | null | "invalid" {
  if (data === null) return null;
  if (!isRecord(data)) return "invalid";
  const state = data.state;
  if (!isRecord(state) || !Array.isArray(state.cards)) return "invalid";
  const cards: KanbanCard[] = [];
  for (const raw of state.cards) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.title !== "string" || typeof raw.column !== "string") {
      return "invalid";
    }
    const card: KanbanCard = { id: raw.id, title: raw.title, column: raw.column };
    if (typeof raw.note === "string") card.note = raw.note;
    if (Array.isArray(raw.runIds) && raw.runIds.every((r) => typeof r === "string")) card.runIds = raw.runIds as string[];
    cards.push(card);
  }
  const projection: KanbanProjectionDTO = { state: { cards } };
  if (typeof data.sessionId === "string") projection.sessionId = data.sessionId;
  if (typeof data.sessionName === "string") projection.sessionName = data.sessionName;
  if (typeof data.generatedAt === "string") projection.generatedAt = data.generatedAt;
  return projection;
}

export interface KanbanOverlayProps {
  workspaceId: string;
  open: boolean;
  onClose: () => void;
}

export function KanbanOverlay({ workspaceId, open, onClose }: KanbanOverlayProps) {
  const [projection, setProjection] = useState<KanbanProjectionDTO | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const response = await fetch(`/api/kanban?workspace=${encodeURIComponent(workspaceId)}`, { credentials: "same-origin" });
        if (cancelled) return;
        if (!response.ok) {
          let payload: unknown;
          try { payload = await response.json(); } catch { payload = undefined; }
          if (isRecord(payload)) {
            const reason = typeof payload.reason === "string" && payload.reason ? payload.reason : typeof payload.error === "string" ? payload.error : undefined;
            if (reason) { setError(reason); setProjection(null); setLoading(false); return; }
          }
          setError(`Kanban request failed: ${response.status}`);
          setProjection(null);
          setLoading(false);
          return;
        }
        let payload: unknown;
        try { payload = await response.json(); } catch { payload = undefined; }
        if (cancelled) return;
        const parsed = parseProjection(payload);
        if (parsed === "invalid") {
          setError("Invalid Kanban projection");
          setProjection(null);
        } else {
          setProjection(parsed);
        }
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Kanban request failed");
        setProjection(null);
        setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [workspaceId, open]);

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    const release = dialog ? inertBackground(dialog) : null;
    closeButtonRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") { event.preventDefault(); onCloseRef.current(); return; }
      if (event.key !== "Tab") return;
      const target = dialogRef.current;
      if (!target) return;
      const focusables = Array.from(target.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter((el) => el.getAttribute("tabindex") !== "-1");
      if (focusables.length === 0) { event.preventDefault(); closeButtonRef.current?.focus(); return; }
      const active = document.activeElement as HTMLElement | null;
      if (!active || !target.contains(active)) { event.preventDefault(); focusables[0]?.focus(); return; }
      const idx = focusables.indexOf(active);
      if (!event.shiftKey && idx === focusables.length - 1) { event.preventDefault(); focusables[0]?.focus(); }
      else if (event.shiftKey && idx === 0) { event.preventDefault(); focusables[focusables.length - 1]?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      release?.();
      if (previous?.isConnected && previous !== document.body) previous.focus();
    };
  }, [open]);

  if (!open) return null;

  const cards = projection?.state?.cards ?? [];

  const dialog = (
    <aside ref={dialogRef} role="dialog" aria-modal="true" aria-label="Kanban board" className="kanban-overlay">
      <header className="kanban-head">
        <h2>Kanban</h2>
        <button ref={closeButtonRef} type="button" aria-label="Close Kanban" onClick={onClose}>✕</button>
      </header>
      {loading && <p role="status">Loading Kanban…</p>}
      {error && <p role="alert">{error}</p>}
      {!loading && !error && projection === null && (
        <p>No Kanban board is available for this workspace yet. Open a Pi session in this workspace and add a card from the kanban tool.</p>
      )}
      {!loading && !error && projection !== null && (
        <div className="kanban-columns" role="region" aria-label="Kanban columns" tabIndex={0}>
          {COLUMNS.map((column) => {
            const inColumn = cards.filter((card) => card.column === column.id);
            return (
              <section key={column.id} aria-label={column.label} className="kanban-column">
                <h3>{column.label}</h3>
                {inColumn.length === 0 ? (
                  <p>—</p>
                ) : (
                  <ul>
                    {inColumn.map((card) => (
                      <li key={card.id} className="kanban-card">
                        <span className="kanban-card-id">{card.id}</span>
                        <span className="kanban-card-title">{card.title}</span>
                        {card.note && <span className="kanban-card-note">{card.note}</span>}
                        {card.runIds && card.runIds.length > 0 && <span className="kanban-card-runs">{card.runIds.join(", ")}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </aside>
  );
  // Body portal: the overlay must not be inerted by the app root it sits in.
  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}
