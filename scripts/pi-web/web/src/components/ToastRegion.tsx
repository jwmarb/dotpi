/**
 * Explicit error/info toasts only. Terminal output never routes through
 * this component and is never announced in a live region: only explicit
 * user-visible failures (server refusals, create errors) become toasts.
 */

export interface Toast {
  id: string;
  text: string;
}

export interface ToastRegionProps {
  toasts: readonly Toast[];
  onDismiss: (id: string) => void;
}

export function ToastRegion({ toasts, onDismiss }: ToastRegionProps) {
  if (toasts.length === 0) return null;
  return (
    <div aria-label="Notifications" className="toast-region">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast">
          <span>{toast.text}</span>
          <button type="button" aria-label={`Dismiss ${toast.text}`} onClick={() => onDismiss(toast.id)}>✕</button>
        </div>
      ))}
    </div>
  );
}
