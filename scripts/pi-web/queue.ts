/**
 * queue — D7's per-pane injection queue: one injector at a time, FIFO, bounded.
 *
 * Keystroke injection is not transactional and herdr exposes no lock signal
 * (design D7), so a terminal keystroke and a browser tap contending on the same
 * pane is a real race. The queue is the daemon's arbitration seam: every pane
 * mutation acquires a lease first, and a contended inject is a structured
 * refusal — **never last-write-wins** (`{ok:false, reason:"lease-held"}`).
 *
 * The premise is the Phase A sharpening (spikes §Step 4 › "What this changes"):
 * serialise on JSONL evidence, not on `agent_status` — a stale `working`
 * false-confirms a free pane (C1b/C7 measured it). The queue therefore owns no
 * status reads: it is pure bookkeeping, and the control modules (prompt,
 * questionnaire, stop) prove delivery from the transcript *inside* their lease.
 *
 * Pure, per the `release-ledger.ts` precedent: **no timers, no I/O.** Time
 * enters through the injected `now()` (a stale lease is reclaimable only by an
 * operation that arrives after its `expiresAt`), and a dispatched command
 * leaves through the injected `send` (the queue never awaits a sender — the
 * control that took the lease owns its own verify-and-release).
 *
 * Lease semantics:
 *   - `acquire(paneId, owner, ttlMs)` → a lease, or `lease-held` naming the
 *     holder and its expiry;
 *   - `release(paneId, owner)` is a **no-op, not a throw**, when no lease is
 *     held (and a foreign owner cannot release a lease it does not hold);
 *   - a lease from *observed* terminal activity (`observeTerminalActivity`,
 *     the human at the keyboard winning herdr's own events) pre-empts a
 *     machine lease — the human wins — and refreshing it is idempotent;
 *   - releasing pumps: the queue head is dispatched, one command per release,
 *     so two concurrent injects serialise in arrival order.
 *
 * Queue bounds: `enqueue` rejects past `MAX_QUEUE_DEPTH` (a browser tab
 * hammering a busy pane must not build an unbounded keystroke backlog), and a
 * command older than `STALE_CMD_TTL_MS` is evicted — an answer the owner typed
 * two minutes ago into a pane that has moved on is noise, not intent.
 *
 * @module scripts/pi-web/queue
 */

/** Reject past this depth: `{ok:false, reason:"queue-full"}`, never silently drop. */
export const MAX_QUEUE_DEPTH = 8;

/** A queued command older than this is evicted, not dispatched: stale intent. */
export const STALE_CMD_TTL_MS = 120_000;

/** Default lease TTL. Covers the full prompt-delivery bound (8 s settle + 4×2 s Enters + 20 s late window) plus slack. */
export const LEASE_TTL_MS = 45_000;

/** Lease a terminal keystroke takes; a typing human refreshes it, silence lets it lapse. */
export const OBSERVED_LEASE_TTL_MS = 3_000;

/** The terminal's synthetic lease owner (the human, not a request). */
export const TERMINAL_OWNER = "terminal";

/** One pane mutation the queue may serialise. The payload is opaque to the queue. */
export interface InjectCommand<P = unknown> {
	readonly id: string;
	readonly paneId: string;
	/** Who wants to inject: a request id, a control name — anything the UI can name back. */
	readonly owner: string;
	/** When the caller created it (from the injected `now`), for the stale-TTL eviction. */
	readonly issuedAt: number;
	readonly payload: P;
}

/** A held lease. `observed` marks the human-at-the-terminal lease (D7: the human wins). */
export interface Lease {
	readonly paneId: string;
	readonly owner: string;
	readonly acquiredAt: number;
	readonly expiresAt: number;
	readonly observed: boolean;
}

export type AcquireResult =
	| { ok: true; lease: Lease }
	| { ok: false; reason: "lease-held"; holder: string; expiresAt: number };

export type EnqueueResult =
	| { ok: true; position: number }
	| { ok: false; reason: "queue-full"; depth: number };

/** A direct inject: dispatched now, or refused — never silently queued. */
export type InjectResult =
	| { ok: true; sent: true }
	| { ok: false; reason: "lease-held"; holder: string; expiresAt: number };

/** The UI's "in use at the terminal" chip reads this (D7's visible arbitration). */
export interface BusyInfo {
	busy: boolean;
	owner?: string;
	reason: "lease-held" | "terminal-activity" | "idle";
	queueDepth: number;
	queueOldestAgeMs?: number;
}

/** Everything the queue touches outside itself. The queue performs no I/O. */
export interface QueueEffects {
	/** The injected clock: no `Date.now()` inside, so staleness is test-pinnable. */
	now(): number;
	/** Dispatch one command (the caller owns delivery + proof + release). Fire-and-forget. */
	send(cmd: InjectCommand): void;
	log?(message: string): void;
}

export interface PaneInjectQueue {
	/** Take the pane's lease, or be refused naming the holder. A lease past its `expiresAt` is reclaimable at the injected `now`. */
	acquire(paneId: string, owner: string, opts?: { ttlMs?: number; observed?: boolean }): AcquireResult;
	/** Release a lease and pump the queue head. No-op (not a throw) with no lease, and a foreign owner cannot release. */
	release(paneId: string, owner?: string): void;
	/** FIFO-append under the depth bound; stale commands are evicted first. */
	enqueue(paneId: string, cmd: InjectCommand): EnqueueResult;
	/** A contended inject is a structured refusal (D7: not last-write-wins). Uncontended: acquire + dispatch. */
	inject(paneId: string, cmd: InjectCommand): InjectResult;
	/** A keystroke reached the pane through herdr's own events: the human takes (or refreshes) the lease. */
	/** A keystroke reached the pane through herdr's own events: the human takes (or refreshes) the lease. */
	observeTerminalActivity(paneId: string): Lease;
	/** Like {@link observeTerminalActivity}, but under a per-request owner: a distinct owner is lease-held while another request holds the observed lease, so concurrent terminal inputs serialise instead of sharing `TERMINAL_OWNER`. */
	/** Like {@link observeTerminalActivity}, but under a per-request owner: a distinct owner is lease-held while another request holds the observed lease, so concurrent terminal inputs serialise instead of sharing `TERMINAL_OWNER`. `opts.ttlMs` overrides the short observed TTL so an awaited send can outlive it. */
	observeTerminalActivityFor(paneId: string, owner: string, opts?: { ttlMs?: number }): AcquireResult;
	/** The chip's state: who holds the pane, how deep the queue is. */
	busyInfo(paneId: string): BusyInfo;
	/** Drop commands older than `STALE_CMD_TTL_MS`; returns how many were dropped. */
	evictStale(paneId: string): number;
}

const liveLease = (lease: Lease | undefined, now: number): lease is Lease =>
	lease !== undefined && now < lease.expiresAt;

export function createInjectQueue(effects: QueueEffects): PaneInjectQueue {
	const leases = new Map<string, Lease>();
	const queues = new Map<string, InjectCommand[]>();

	const evictStale = (paneId: string): number => {
		const queue = queues.get(paneId);
		if (!queue || queue.length === 0) return 0;
		const cutoff = effects.now() - STALE_CMD_TTL_MS;
		const kept = queue.filter((cmd) => cmd.issuedAt > cutoff);
		const dropped = queue.length - kept.length;
		if (dropped > 0) {
			queues.set(paneId, kept);
			effects.log?.(`queue ${paneId}: evicted ${dropped} stale command(s) past ${STALE_CMD_TTL_MS}ms`);
		}
		return dropped;
	};

	/** Dispatch the head if (and only if) the pane is unleased. One command per call — serialisation is the point. */
	const pump = (paneId: string): void => {
		if (liveLease(leases.get(paneId), effects.now())) return;
		const queue = queues.get(paneId);
		if (!queue || queue.length === 0) return;
		const head = queue.shift() as InjectCommand;
		const acquired = acquire(paneId, head.owner);
		if (!acquired.ok) return; // raced a live lease between the check and the shift; the next release re-pumps
		effects.send(head);
	};

	const acquire = (paneId: string, owner: string, opts: { ttlMs?: number; observed?: boolean } = {}): AcquireResult => {
		const now = effects.now();
		const held = leases.get(paneId);
		if (liveLease(held, now)) {
			if (opts.observed && !held.observed) {
				// The human pre-empts a machine lease (D7: "so the human wins").
				const lease: Lease = { paneId, owner, acquiredAt: now, expiresAt: now + (opts.ttlMs ?? OBSERVED_LEASE_TTL_MS), observed: true };
				leases.set(paneId, lease);
				effects.log?.(`queue ${paneId}: terminal activity pre-empts lease held by ${held.owner}`);
				return { ok: true, lease };
			}
			if (opts.observed && held.observed && held.owner === owner) {
				// Refreshing the human's own lease is idempotent, never a re-arm race.
				const lease: Lease = { ...held, expiresAt: now + (opts.ttlMs ?? OBSERVED_LEASE_TTL_MS) };
				leases.set(paneId, lease);
				return { ok: true, lease };
			}
			return { ok: false, reason: "lease-held", holder: held.owner, expiresAt: held.expiresAt };
		}
		const lease: Lease = { paneId, owner, acquiredAt: now, expiresAt: now + (opts.ttlMs ?? LEASE_TTL_MS), observed: opts.observed === true };
		leases.set(paneId, lease);
		return { ok: true, lease };
	};

	return {
		acquire,
		release(paneId, owner) {
			const held = leases.get(paneId);
			if (!held) return; // no lease: a no-op, not a throw (the anti-double-release case)
			if (owner !== undefined && held.owner !== owner) return; // a foreign release cannot steal
			leases.delete(paneId);
			pump(paneId);
		},
		enqueue(paneId, cmd) {
			evictStale(paneId);
			const queue = queues.get(paneId) ?? [];
			if (queue.length >= MAX_QUEUE_DEPTH) {
				return { ok: false, reason: "queue-full", depth: queue.length };
			}
			queue.push(cmd);
			queues.set(paneId, queue);
			return { ok: true, position: queue.length - 1 };
		},
		inject(paneId, cmd) {
			evictStale(paneId);
			const acquired = acquire(paneId, cmd.owner);
			if (!acquired.ok) return { ok: false, reason: "lease-held", holder: acquired.holder, expiresAt: acquired.expiresAt };
			effects.send(cmd);
			return { ok: true, sent: true };
		},
		observeTerminalActivity(paneId) {
			const acquired = acquire(paneId, TERMINAL_OWNER, { observed: true });
			// acquire with `observed` cannot refuse (it pre-empts or refreshes), so the cast is structural.
			if (!acquired.ok) throw new Error(`observed acquire refused on ${paneId}: ${acquired.holder}`);
			return acquired.lease;
		},
		observeTerminalActivityFor(paneId, owner, opts) {
			return acquire(paneId, owner, { observed: true, ...(opts?.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}) });
		},
		busyInfo(paneId) {
			evictStale(paneId);
			const now = effects.now();
			const held = leases.get(paneId);
			const queue = queues.get(paneId) ?? [];
			const oldest = queue.length > 0 ? now - queue[0]!.issuedAt : undefined;
			if (liveLease(held, now)) {
				return {
					busy: true,
					owner: held.owner,
					reason: held.observed ? "terminal-activity" : "lease-held",
					queueDepth: queue.length,
					...(oldest !== undefined ? { queueOldestAgeMs: oldest } : {}),
				};
			}
			return {
				busy: false,
				reason: "idle",
				queueDepth: queue.length,
				...(oldest !== undefined ? { queueOldestAgeMs: oldest } : {}),
			};
		},
		evictStale,
	};
}
