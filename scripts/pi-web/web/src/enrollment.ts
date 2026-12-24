/**
 * The `#enroll=` QR bootstrap, shared by the app-level bootstrap (which runs
 * before any `/api/workspaces` fetch) and the EnrollmentGate form.
 *
 * The code is a credential: it is decoded defensively, stripped from the URL
 * with `history.replaceState` BEFORE the exchange, and never kept in state.
 * Both the decode and the strip are protected — a malformed value such as
 * `#enroll=%` must still strip and open the gate, not throw.
 */
import { api } from "./api";

export type EnrollOutcome = "none" | "enrolled" | "failed";

export function extractEnrollCode(hash: string): string | undefined {
  if (!hash.startsWith("#enroll=")) return undefined;
  const raw = hash.slice("#enroll=".length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function stripEnrollHash(): void {
  try {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch {
    // A blocked replaceState must not take boot down; the exchange still runs.
  }
}

export async function enrollFromHash(): Promise<EnrollOutcome> {
  const code = extractEnrollCode(window.location.hash);
  if (code === undefined) return "none";
  stripEnrollHash();
  try {
    await api("/api/enroll", { method: "POST", body: JSON.stringify({ code }) });
    return "enrolled";
  } catch {
    return "failed";
  }
}
