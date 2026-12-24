/**
 * terminal-output — spike-gated terminal streaming by text-snapshot polling.
 *
 * `pane.output_matched` is the only subscribable output event and it is
 * match-driven (it carries a full `recent_unwrapped` snapshot, not a
 * delta), and `revision` stayed 0 at every spike observation point, so
 * neither can drive continuous output. This tracker polls `pane.read`
 * (through the injected `TerminalOutputSource`) every 500 ms per
 * attached pane and diffs the snapshot text with the Task 0 verified
 * rule — in this exact order:
 *
 *   1. prefix append — the snapshot starts with the accumulated text:
 *      append only the remainder;
 *   2. strict-suffix truncation replacement — the snapshot is shorter
 *      than the accumulated text and a strict suffix of it: replace
 *      (checked BEFORE overlap, since a strict suffix also satisfies
 *      the overlap test);
 *   3. longest suffix/prefix overlap append — the largest `k` whose
 *      snapshot head equals the accumulated tail: append only the
 *      non-overlapping remainder;
 *   4. otherwise reset to the snapshot.
 *
 * Identical snapshots publish nothing (idempotent). Output/text
 * snapshots are NEVER human activity: this module has no queue and
 * never calls `observeTerminalActivity` — only explicit browser
 * terminal input (terminal.ts) may refresh a lease.
 *
 * @module scripts/pi-web/terminal-output
 */
import type { TerminalRead } from "./terminal.js";

/** One published delta on `/api/events` as `terminal.output`. */
export interface TerminalOutputDelta {
	pane: string;
	text: string;
	reset: boolean;
}

/** The read seam: daemon wiring supplies `pane.read` via `recent_unwrapped`. */
export interface TerminalOutputSource {
	readRecent(paneId: string): Promise<TerminalRead>;
}

/** Pane identity beyond the id: a same-ID remap (new workspace/tab/cwd) is a different pane for streaming purposes. */
export interface TerminalPaneIdentity {
	paneId: string;
	workspaceId?: string;
	tabId?: string;
	cwd?: string;
}

/** Poll cadence per attached pane (the proof-loop cadence the daemon already uses). */
/** Poll cadence per attached pane (the proof-loop cadence the daemon already uses). */
export const TERMINAL_OUTPUT_POLL_MS = 500;

/** Retention bound: at most this many panes poll at once; attaching past it evicts the oldest (never the just-attached pane). */
export const TERMINAL_OUTPUT_MAX_PANES = 4;

interface TerminalTimers {
	setTimeout(cb: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

const realTimers: TerminalTimers = {
	setTimeout: (cb, ms) => setTimeout(cb, ms),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface PaneState {
	accumulated: string;
	timer: unknown | null;
	/** The last raw snapshot seen, for idempotence: a repeat of it publishes nothing even when the accumulated text has grown past it. */
	lastSnapshot: string | undefined;
	/** Identity captured at attach, for remap-aware prune. */
	identity?: { workspaceId?: string; tabId?: string; cwd?: string };
	/** Set on reattach after a detach/eviction: the first snapshot must publish `reset: true` so a client that already applied earlier deltas reconciles instead of appending a duplicate. */
	resetNext?: boolean;
}

/** Diff one snapshot against the accumulated text. `delta` is undefined when nothing changed. `lastSnapshot` makes a repeated raw snapshot idempotent even after an overlap append grew the accumulator past it. */
function diffSnapshot(accumulated: string, snapshot: string, lastSnapshot?: string): { accumulated: string; delta: { text: string; reset: boolean } | undefined } {
	if (lastSnapshot !== undefined && snapshot === lastSnapshot) return { accumulated, delta: undefined };
	if (snapshot.startsWith(accumulated)) {
		const remainder = snapshot.slice(accumulated.length);
		if (remainder === "") return { accumulated, delta: undefined };
		return { accumulated: snapshot, delta: { text: remainder, reset: false } };
	}
	if (accumulated.endsWith(snapshot) && snapshot.length < accumulated.length) {
		return { accumulated: snapshot, delta: { text: snapshot, reset: true } };
	}
	const maxK = Math.min(accumulated.length, snapshot.length);
	for (let k = maxK; k > 0; k--) {
		if (accumulated.endsWith(snapshot.slice(0, k))) {
			return { accumulated: accumulated + snapshot.slice(k), delta: { text: snapshot.slice(k), reset: false } };
		}
	}
	return { accumulated: snapshot, delta: { text: snapshot, reset: true } };
}
function identityMismatch(captured: { workspaceId?: string; tabId?: string; cwd?: string }, live: TerminalPaneIdentity): boolean {
	return ["workspaceId", "tabId", "cwd"].some((key) => {
		const a = captured[key as "workspaceId" | "tabId" | "cwd"];
		const b = live[key as "workspaceId" | "tabId" | "cwd"];
		return a !== undefined && b !== undefined && a !== b;
	});
}


export function createTerminalOutputTracker(
	source: TerminalOutputSource,
	publish: (delta: TerminalOutputDelta) => void,
	timers: TerminalTimers = realTimers,
): { attach(paneId: string, identity?: TerminalPaneIdentity): Promise<void>; detach(paneId: string): void; prune(live: ReadonlySet<string> | readonly string[] | readonly TerminalPaneIdentity[]): void } {
	const states = new Map<string, PaneState>();
	const seen = new Set<string>();

	const pollOnce = async (paneId: string, state: PaneState): Promise<void> => {
		try {
			const read = await source.readRecent(paneId);
			// State identity after the await: a detach (or detach+reattach) during
			// the read must not let this generation publish or mutate the new one.
			if (states.get(paneId) !== state) return;
			if (state.resetNext) {
				state.resetNext = false;
				state.accumulated = read.text;
				state.lastSnapshot = read.text;
				publish({ pane: paneId, text: read.text, reset: true });
				return;
			}
			const diff = diffSnapshot(state.accumulated, read.text, state.lastSnapshot);
			state.accumulated = diff.accumulated;
			state.lastSnapshot = read.text;
			if (diff.delta) publish({ pane: paneId, ...diff.delta });
		} catch {
			// A failed read keeps the accumulator; the next poll retries.
			// Streaming is additive — a transport blip must not lose state.
		}
	};

	const schedule = (paneId: string, state: PaneState): void => {
		state.timer = timers.setTimeout(() => {
			void (async () => {
				if (states.get(paneId) !== state) return;
				await pollOnce(paneId, state);
				if (states.get(paneId) === state) schedule(paneId, state);
			})();
		}, TERMINAL_OUTPUT_POLL_MS);
	};

	const detachState = (paneId: string): void => {
		const state = states.get(paneId);
		if (!state) return;
		if (state.timer !== null) timers.clearTimeout(state.timer);
		states.delete(paneId);
	};

	return {
		async attach(paneId: string, identity?: TerminalPaneIdentity): Promise<void> {
			if (states.has(paneId)) return; // idempotent: no reset, no double poll
			while (states.size >= TERMINAL_OUTPUT_MAX_PANES) {
				const oldest = states.keys().next().value;
				if (oldest === undefined || oldest === paneId) break;
				detachState(oldest);
			}
			const reattach = seen.has(paneId);
			seen.add(paneId);
			const state: PaneState = {
				accumulated: "", timer: null, lastSnapshot: undefined,
				...(identity ? { identity: { workspaceId: identity.workspaceId, tabId: identity.tabId, cwd: identity.cwd } } : {}),
				...(reattach ? { resetNext: true } : {}),
			};
			states.set(paneId, state);
			await pollOnce(paneId, state);
			if (states.get(paneId) === state) schedule(paneId, state);
		},
		detach(paneId: string): void {
			detachState(paneId);
		},
		prune(live: ReadonlySet<string> | readonly string[] | readonly TerminalPaneIdentity[]): void {
			if (live instanceof Set || !Array.isArray(live) || live.length === 0 || typeof live[0] === "string") {
				const ids = live instanceof Set ? live : new Set(live as readonly string[]);
				for (const paneId of [...states.keys()]) {
					if (!ids.has(paneId)) detachState(paneId);
				}
				return;
			}
			const byId = new Map((live as readonly TerminalPaneIdentity[]).map((entry) => [entry.paneId, entry]));
			for (const [paneId, state] of [...states]) {
				const entry = byId.get(paneId);
				if (!entry) { detachState(paneId); continue; }
				if (state.identity && identityMismatch(state.identity, entry)) detachState(paneId);
			}
		},
	};
}
