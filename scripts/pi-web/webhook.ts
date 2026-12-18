/**
 * webhook — D1's opt-in outbound notification, metadata only.
 *
 * Off by default: the owner gave no target, so `config.webhook.on` is false and
 * this module makes **zero** network calls. When it is on, it POSTs to the
 * owner's URL (iOS Shortcuts / ntfy / a personal endpoint) on the
 * edge-transition *into* a pending questionnaire. Four hard rules, each a test:
 *
 *   1. **Edge-triggered, not per-poll.** A transition from not-pending to
 *      pending fires once; staying pending across ten polls fires once. The
 *      webhook is a change notifier, not a heartbeat.
 *   2. **Metadata only — never transcript text, never user text, never answers.**
 *      The payload is exactly `{session, pane, label, status, ts}`. Transcripts
 *      demonstrably carry `sk-…` keys and an SSH password asked as a free-text
 *      answer; a payload that carried any transcript-derived string is a
 *      credential leak on the wire to a third-party URL. The payload keys are
 *      asserted exactly, and a fixture whose transcript carries a password and
 *      an `sk-…` string asserts BOTH are absent from the serialized body.
 *   3. **No secrets in the URL.** The URL is a fixed config value; nothing is
 *      ever appended to it. ntfy/Shortcuts endpoints often carry a token in the
 *      path, and a payload query string on top of that puts a second secret in
 *      the URL (which lands in access logs) — so the payload rides the body only.
 *   4. **Failures counted, never thrown.** A webhook is a side effect on a data
 *      path; it must never break a request. Retries are bounded; every exhausted
 *      send increments a counter the daemon surfaces in `/healthz`.
 *
 * Child questionnaires **roll up under the parent**: a parent with N children
 * that each open a question alerts once for the parent, not N alerts (D1's "no
 * alert storm"). The roll-up key is the parent's pane id, supplied by the daemon
 * from the D3 tree.
 *
 * @module scripts/pi-web/webhook
 */

/** The payload's EXACT key set — asserted in the suite; adding a key is a contract change. */
export const WEBHOOK_PAYLOAD_KEYS = ["session", "pane", "label", "status", "ts"] as const;

/** The metadata-only body (D1). No field is transcript-derived. */
export interface WebhookPayload {
	/** The session name/label the owner recognises (e.g. the project, from the snapshot). */
	readonly session: string;
	/** The pane id — an opaque identifier, not content. */
	readonly pane: string;
	/** The herdr pane label (e.g. `worker sub-b545`), when set. */
	readonly label: string;
	/** The status string ("pending-questionnaire" / herdr status) — a state name, not text. */
	readonly status: string;
	/** ISO-8601 timestamp. */
	readonly ts: string;
}

/** Bounded retries so a dead endpoint cannot spin the daemon. */
export const MAX_ATTEMPTS = 3;
/** Base backoff between attempts. */
export const RETRY_BASE_MS = 500;

/** The config the webhook reads (D1: off by default). */
export interface WebhookTarget {
	on: boolean;
	url: string;
}

/** The facts the daemon passes on every poll of one pane. */
export interface PaneObservation {
	/** The pane to alert for — the PARENT's pane id after D3 roll-up. */
	pane: string;
	session: string;
	label: string;
	status: string;
	/** The JSONL questionnaire signal (JSONL-primary, not the dead `blocked` status). */
	pending: boolean;
}

export interface WebhookEffects {
	/** `fetch` — injectable; the default is the global. */
	fetch: typeof fetch;
	now(): number;
	sleep(ms: number): Promise<void>;
	log?(message: string): void;
}

export interface Webhook {
	/**
	 * Observe one pane's state. Fires at most one POST per not-pending→pending
	 * edge. Never throws (a failure is counted).
	 */
	observe(pane: PaneObservation): Promise<void>;
	/** Total POSTs attempted (successes + exhausted failures) — for the log. */
	fired(): number;
	/** Sends whose retries were exhausted — surfaced in `/healthz`. */
	failures(): number;
	/** The pane keys currently in the pending edge (for the daemon's log/tests). */
	activeKeys(): string[];
}

/**
 * Build the payload. Kept separate so the suite asserts the key set on a value
 * that never touched a transcript.
 */
export function buildPayload(pane: PaneObservation, ts: string): WebhookPayload {
	return {
		session: pane.session,
		pane: pane.pane,
		label: pane.label,
		status: "pending-questionnaire",
		ts,
	};
}

/** The ISO timestamp, injectable clock. */
export const defaultNow = (): number => Date.now();

export function createWebhook(target: WebhookTarget, effects: WebhookEffects): Webhook {
	const enabled = target.on && target.url.trim() !== "";
	// The panes currently on the pending edge. A pane is added when it enters
	// pending and removed when it leaves, so a re-entry (answer, then a new
	// question) is a fresh edge and a fresh alert.
	const pendingSet = new Set<string>();
	let fired = 0;
	let failures = 0;

	/** One send with bounded retries. Returns true on a 2xx. Never throws. */
	const send = async (payload: WebhookPayload): Promise<boolean> => {
		fired++;
		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
			try {
				const res = await effects.fetch(target.url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					// The payload is JSON in the BODY — never a URL query (rule 3).
					body: JSON.stringify(payload),
				});
				if (res.status >= 200 && res.status < 300) return true;
			} catch (err) {
				// Names/outcomes only; the payload (metadata) is not logged in full,
				// and no transcript text is ever in scope here.
				effects.log?.(`webhook attempt ${attempt + 1}/${MAX_ATTEMPTS} failed: ${err instanceof Error ? err.name : "error"}`);
			}
			if (attempt < MAX_ATTEMPTS - 1) await effects.sleep(RETRY_BASE_MS * 2 ** attempt);
		}
		failures++;
		effects.log?.(`webhook: exhausted ${MAX_ATTEMPTS} attempts (counted in /healthz, not thrown)`);
		return false;
	};

	return {
		async observe(pane) {
			// Off by default: zero calls, zero state, no network.
			if (!enabled) return;
			const key = pane.pane; // the D3 roll-up key is the parent pane id
			if (pane.pending) {
				if (pendingSet.has(key)) return; // already on the edge: not a new transition
				pendingSet.add(key);
				await send(buildPayload(pane, new Date(effects.now()).toISOString()));
			} else {
				pendingSet.delete(key);
			}
		},
		fired: () => fired,
		failures: () => failures,
		activeKeys: () => [...pendingSet],
	};
}