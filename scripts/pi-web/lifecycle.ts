/**
 * lifecycle — the daemon's two lifetime rules: one instance, and a lifetime
 * that counts parents (design D11 + D3).
 *
 * Both rules are decided here as **pure functions over injected effects**, so
 * the suite pins them with a virtual clock and a fake filesystem and never
 * spawns a daemon, binds a port, or waits 60 seconds of wall time.
 *
 * SINGLE INSTANCE (`decideLock` / `acquireLock`). The lock is a pid/heartbeat
 * pair in the state dir (`scripts/pi-web/paths.ts` owns the names):
 *
 *   - no lock, or a pid that is not alive ⇒ **acquire** (write both files);
 *   - a live pid **and** a fresh heartbeat ⇒ **already-running**: the second
 *     instance is a no-op and exits silently (0). This is the race the
 *     launcher's pre-check cannot arbitrate — two parent sessions starting at
 *     once each spawn a process, and exactly one of them owns the lock;
 *   - a pid that is dead, or alive with a stale heartbeat (a recycled Windows
 *     pid, a daemon whose heartbeat writer died first) ⇒ **reclaim**: the lock
 *     is overwritten and this instance proceeds. The tunnel-states/kanban
 *     `sweepDeadRuntimeDirs` precedent: a stale lock is garbage to collect, not
 *     a reason to stay down.
 *
 * Both halves are required for "live" — a pid alone says nothing after the
 * process dies, and a heartbeat alone proves nothing about a process.
 *
 * LIFETIME (`observe` / `createLifetimeWatch`). The daemon counts **parents**
 * only: a subagent pane neither starts, keeps alive, nor terminates it (D3).
 * The rule is a grace, not a latch:
 *
 *   - `parents > 0` ⇒ stay, and the zero-window resets;
 *   - `parents === 0` ⇒ start (or keep) a zero-window;
 *   - the zero-window unbroken for `GRACE_MS` ⇒ exit.
 *
 * So a daemon that starts with no parents at all still lives 60 s before
 * exiting — the grace is the whole point (it is insurance for herdr's own
 * detection lag, and for the parent that is mid-startup when the daemon comes
 * up), and a parent that appears inside the window cancels the exit entirely.
 * Nothing here is a fixed sleep: the window is measured against an injected
 * clock, and the poll cadence is injected too.
 *
 * Shutdown is the caller's: `onExit` is a callback, so `daemon.ts` decides
 * what "stop" means (drop the lock, close the server). This module has no
 * signal handlers and no timers of its own.
 *
 * Crash recovery is NOT here either. The daemon writes nothing that needs
 * repair, so a killed daemon leaves only a stale lock — which the next parent
 * session's launcher re-checks and the next instance reclaims.
 *
 * @module scripts/pi-web/lifecycle
 */

import { parentCount as countParents } from "./sessions.js";
import type { SnapshotPane } from "./snapshot.js";

/**
 * The grace at zero parents (design D3/D11). Not a measurement to tune: it is
 * the insurance window herdr's detection lag hides inside.
 *
 * The launcher duplicates this value as its own `HEARTBEAT_STALE_MS`
 * (`agent/extensions/pi-web/index.ts`) because that file may not import a
 * daemon module — its import allowlist is a test, not a convention.
 */
export const GRACE_MS = 60_000;

/** The watchdog's tick: how often the parent count is re-read. */
export const LIFETIME_POLL_MS = 5_000;

/** How often the daemon rewrites its heartbeat while alive. */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** A heartbeat older than this means the writer died, however live its pid. */
export const HEARTBEAT_STALE_MS = 60_000;

// ---------------------------------------------------------------------------
// Single instance
// ---------------------------------------------------------------------------

/** What one instance of the daemon found in the lock, and did about it. */
export type LockDecision =
	/** This instance owns the lock. `reclaimed` names the pid it replaced, when there was one. */
	| { status: "acquired"; reclaimed?: number }
	/** Another live daemon owns it: no-op, exit silently. */
	| { status: "already-running"; pid: number };

/** The three readings `decideLock` needs, injected: no fs in this module. */
export interface LockProbe {
	/** The pid in the pid file, or `undefined` when it is absent or unreadable. */
	readPid(): number | undefined;
	/** `process.kill(pid, 0)`'s verdict — EPERM counts as alive (the pid exists and is not ours). */
	isPidAlive(pid: number): boolean;
	/** The heartbeat file's age in ms, or `undefined` when it is absent (a half-written lock). */
	heartbeatAgeMs(): number | undefined;
}

/**
 * Decide the lock from the probe's readings. Pure: same readings, same
 * decision, on any host.
 */
export function decideLock(probe: LockProbe, nowMs: number): LockDecision {
	const pid = probe.readPid();
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return { status: "acquired" };
	if (!probe.isPidAlive(pid)) return { status: "acquired", reclaimed: pid };
	const age = probe.heartbeatAgeMs();
	// No heartbeat at all is a half-written lock, not a daemon: reclaim.
	if (age === undefined || age > HEARTBEAT_STALE_MS) return { status: "acquired", reclaimed: pid };
	return { status: "already-running", pid };
}

/** The effects `acquireLock` writes through. */
export interface LockEffects {
	probe: LockProbe;
	now(): number;
	/** Claim the lock: create the state dir if needed, write the pid file and the heartbeat. */
	claim(pid: number): void;
	/** Names and pids only — never a value that could be a secret (no secret logging). */
	log(message: string): void;
}

/**
 * Decide, then claim. A `claim` that throws (a locked state dir, a full disk)
 * propagates: an instance that cannot write its own lock must not run as one,
 * because the next startup would then spawn a second daemon beside it.
 */
export function acquireLock(effects: LockEffects): LockDecision {
	const decision = decideLock(effects.probe, effects.now());
	if (decision.status === "already-running") {
		effects.log(`daemon already running (pid ${decision.pid}); this instance is a no-op`);
		return decision;
	}
	effects.claim(process.pid);
	if (decision.reclaimed !== undefined) effects.log(`reclaimed a stale lock (pid ${decision.reclaimed} is gone)`);
	return decision.reclaimed === undefined ? { status: "acquired" } : { status: "acquired", reclaimed: decision.reclaimed };
}

/** Drop the lock: the clean-shutdown half of `acquireLock` (SIGTERM, or the grace expiring). */
export function releaseLock(effects: { release(): void; log(message: string): void }): void {
	try {
		effects.release();
	} catch (err) {
		// A lock we cannot drop costs the next startup one wasted spawn, which
		// reclaims it — never a reason to fail the shutdown.
		effects.log(`could not release the lock: ${err instanceof Error ? err.message : String(err)}`);
	}
}

// ---------------------------------------------------------------------------
// Lifetime: the parent-count watchdog
// ---------------------------------------------------------------------------

/** The watchdog's state: how many parents, and since when it has been zero. */
export interface LifetimeState {
	parents: number;
	/** When the zero-window opened; `undefined` while a parent is present. */
	zeroSince: number | undefined;
}

export interface LifetimeDecision {
	/** `exit` when the unbroken zero-window has reached the grace. */
	action: "stay" | "exit";
	/** The state to carry into the next observation. */
	state: LifetimeState;
	/** Why — logged, and the reason `onExit` receives. */
	reason: string;
}

/**
 * One observation of the parent count. Pure, and the whole rule:
 *
 *   - parents > 0 ⇒ `stay`, and the zero-window closes;
 *   - parents === 0 with no window open ⇒ open one and `stay` — **this is why
 *     a daemon that starts with no parents still lives `GRACE_MS`**;
 *   - parents === 0 with a window open for ≥ `graceMs` ⇒ `exit`.
 */
export function observe(state: LifetimeState, parents: number, nowMs: number, graceMs = GRACE_MS): LifetimeDecision {
	if (parents > 0) {
		return {
			action: "stay",
			state: { parents, zeroSince: undefined },
			reason: state.zeroSince !== undefined ? `a parent returned inside the grace; the exit is cancelled` : `${parents} parent(s)`,
		};
	}
	if (state.zeroSince === undefined) {
		return { action: "stay", state: { parents: 0, zeroSince: nowMs }, reason: "no parents: the grace window opens" };
	}
	const waited = nowMs - state.zeroSince;
	if (waited < graceMs) return { action: "stay", state, reason: `no parents for ${Math.round(waited / 1000)}s of ${graceMs / 1000}s` };
	return { action: "exit", state: { parents: 0, zeroSince: state.zeroSince }, reason: `zero parents for ${graceMs / 1000}s (D3: children never keep the daemon alive)` };
}

/** The effects the watchdog runs on: every one injected, so no test waits and no test spawns. */
export interface LifetimeEffects {
	/** The daemon's parent count right now (the caller wires this to a snapshot read). */
	parentCount(): Promise<number>;
	now(): number;
	sleep(ms: number): Promise<void>;
	/** Rewrite the heartbeat so a live daemon keeps proving it is live. */
	heartbeat(): void;
	log(message: string): void;
	/** The daemon's shutdown. Called exactly once. */
	onExit(reason: string): void;
}

export interface LifetimeWatch {
	/** Poll until the grace expires. Resolves when the watch ends (exit or stop). */
	start(): Promise<void>;
	/** Ask the watch to end at its next observation — the SIGTERM path. */
	stop(): void;
	/** The last observation, for the log and for tests. */
	state(): LifetimeState;
}

/**
 * The parent-count watchdog. One loop: count → `observe` → act.
 *
 * The heartbeat rides the same loop (every `HEARTBEAT_INTERVAL_MS` of virtual
 * time), so a daemon whose clock stopped is a daemon whose lock goes stale —
 * which is the reclaim rule's premise, not an accident.
 */
export function createLifetimeWatch(effects: LifetimeEffects, options: { graceMs?: number; pollMs?: number; heartbeatMs?: number } = {}): LifetimeWatch {
	const graceMs = options.graceMs ?? GRACE_MS;
	const pollMs = options.pollMs ?? LIFETIME_POLL_MS;
	const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;

	let state: LifetimeState = { parents: 0, zeroSince: undefined };
	let stopped = false;
	let lastBeat = effects.now();

	return {
		async start() {
			for (;;) {
				if (stopped) return;
				let parents: number;
				try {
					parents = await effects.parentCount();
				} catch (err) {
					// An unreadable herdr is not "zero parents": it is a failed
					// observation. Stay, and say so — exiting on a transport
					// failure would take the daemon down every time herdr blinked.
					effects.log(`parent count unavailable (${err instanceof Error ? err.message : String(err)}); staying up`);
					parents = state.parents;
				}
				const decision = observe(state, parents, effects.now(), graceMs);
				const prevZero = state.zeroSince;
				state = decision.state;
				// The two transitions are the operator-visible events: a window that
				// opens and one that closes. The steady state logs nothing, so the
				// log is not a 5-second heartbeat of its own.
				if (prevZero === undefined && state.zeroSince !== undefined) effects.log(`no parents: the ${graceMs / 1000}s grace window is open`);
				else if (prevZero !== undefined && state.zeroSince === undefined) effects.log("a parent returned inside the grace; the exit is cancelled");
				if (decision.action === "exit") {
					effects.log(`lifetime: ${decision.reason}`);
					effects.onExit(decision.reason);
					return;
				}

				const now = effects.now();
				if (now - lastBeat >= heartbeatMs) {
					effects.heartbeat();
					lastBeat = now;
				}
				await effects.sleep(pollMs);
			}
		},
		stop() {
			stopped = true;
		},
		state() {
			return state;
		},
	};
}

/**
 * The lifetime's parent count over a snapshot's panes — the D3 rule, applied.
 * Exported so the wiring in `daemon.ts` is one line and the rule stays testable
 * without a socket: a child-only pane list counts **zero**.
 */
export function parentCountOf(panes: readonly SnapshotPane[]): number {
	return countParents(panes);
}
