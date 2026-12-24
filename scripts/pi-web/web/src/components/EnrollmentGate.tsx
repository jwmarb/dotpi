import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api";

export interface EnrollmentGateProps {
  onEnrolled: () => void;
}

/**
 * Preserves the existing enrollment flow: `#enroll=CODE` is stripped with
 * `history.replaceState` BEFORE the POST, so the code never survives in
 * the URL or in JavaScript state. The server sets an HttpOnly cookie;
 * this component never sees or stores a token.
 */
export function EnrollmentGate({ onEnrolled }: EnrollmentGateProps) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const hash = window.location.hash;
    if (!hash.startsWith("#enroll=")) {
      setOpen(true);
      return;
    }
    const code = decodeURIComponent(hash.slice("#enroll=".length));
    // Strip first: the code must not remain visible in the address bar
    // while the exchange is in flight.
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    void attempt(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function attempt(code: string): Promise<void> {
    setSubmitting(true);
    try {
      await api("/api/enroll", { method: "POST", body: JSON.stringify({ code }) });
      onEnrolled();
    } catch {
      setError("Enrollment failed. Check the one-time code and try again.");
      setOpen(true);
    } finally {
      setSubmitting(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const code = String(form.get("code") ?? "").trim();
    if (!code) {
      setError("Enter the one-time enrollment code.");
      return;
    }
    void attempt(code);
  }

  if (!open) return <p role="status">Enrolling this browser…</p>;
  return (
    <section aria-labelledby="gate-title" className="gate">
      <h1 id="gate-title">Enroll this browser</h1>
      <p>Paste the one-time enrollment code from the pi-web daemon:</p>
      <form onSubmit={submit}>
        <label htmlFor="gate-code">One-time enrollment code</label>
        <input
          autoComplete="one-time-code"
          inputMode="text"
          id="gate-code"
          name="code"
          type="password"
          disabled={submitting}
        />
        {error && (
          <p role="alert" className="gate-error">
            {error}
          </p>
        )}
        <button type="submit" disabled={submitting}>
          Enroll
        </button>
      </form>
    </section>
  );
}
