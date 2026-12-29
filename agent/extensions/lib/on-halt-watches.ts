/**
 * The pending-watch registry: which `on_halt` watch ids are live right now,
 * readable by anyone in the process — the completion loop's pause signal.
 *
 * **Why `globalThis` + `Symbol.for`:** pi loads each extension through its
 * OWN jiti instance with `moduleCache: false` (verified in
 * dist/core/extensions/loader.js), so module-level state is NOT shared between
 * extensions — two imports of this module in different extensions are two
 * independent copies. The house carrier for cross-extension state is therefore
 * `globalThis` keyed by a registered symbol; the precedents are
 * `agent/extensions/kanban/index.ts` (`Symbol.for("pi.kanban.boards")`, lazy
 * `registry()`) and `agent/extensions/model-fallback/served.ts`
 * (`Symbol.for("dotpi.model-fallback.served")`). A plain `Symbol()` would be
 * per-module-copy and share nothing; `Symbol.for` is process-wide.
 *
 * The registry holds watch ids (`halt-N` strings) published by the on-halt
 * watchdog through its `HaltEffects.onWatch`/`onSettle` hooks: one `Map.set`
 * per successful spawn, one `Map.delete` per settle. Each entry is tagged with the
 * valid root session id that owned the watch, when one was known; untagged
 * entries are legacy or unowned and never match a session probe. The
 * ralph-loop reads `pendingWatchIds()` at settle and pauses only on ids
 * OUTSIDE the set it snapshotted at start — a watch armed across a session
 * switch/reload can have its wake dropped (the send wrapper swallows the
 * throw from the invalidated runtime), so pausing on a pre-existing id could
 * wedge the loop. The diff is the pause signal: "the turn ended to report"
 * vs "the turn ended to WAIT for a background process the loop itself armed"
 * — the latter pauses, not nudges.
 *
 * Imports only `isSessionId` from `session-identity.ts` — no pi package,
 * which `lib/` may not, and no node builtin. A `Map` on `globalThis` cannot
 * throw at load, so this module is inert by construction. An old `Set`
 * left on the same key (a pre-tagging load) is normalized into untagged
 * entries on first access, so legacy ids remain readable.
 *
 * @module extensions/lib/on-halt-watches
 */

import { isSessionId } from "./session-identity.js";

const REGISTRY_KEY = Symbol.for("dotpi.on-halt.watches");

/** Watch id → its valid root session id, or `undefined` when untagged. */
type WatchRegistry = Map<string, string | undefined>;

function registry(): WatchRegistry {
	const g = globalThis as Record<symbol, unknown>;
	const existing = g[REGISTRY_KEY];
	if (existing instanceof Map) return existing as WatchRegistry;
	if (existing instanceof Set) {
		// Pre-tagging loads stored a bare `Set<string>`: keep every id, as
		// untagged, so it stays readable but can never match a session.
		const map: WatchRegistry = new Map();
		for (const id of existing) {
			if (typeof id === "string") map.set(id, undefined);
		}
		g[REGISTRY_KEY] = map;
		return map;
	}
	const map: WatchRegistry = new Map();
	g[REGISTRY_KEY] = map;
	return map;
}

/**
 * Publish a watch id as pending. Idempotent: re-tracking a known id keeps
 * its position, and an existing valid root-session owner is never replaced
 * (a later valid tag only upgrades an untagged entry). An invalid or
 * missing `rootSessionId` is stored as untagged.
 */
export function trackWatch(id: string, rootSessionId?: string): void {
	const incoming = isSessionId(rootSessionId) ? rootSessionId : undefined;
	const map = registry();
	if (map.has(id)) {
		if (map.get(id) === undefined && incoming !== undefined) map.set(id, incoming);
		return;
	}
	map.set(id, incoming);
}

/**
 * Retire a watch id. `Map.delete` is the idempotency guarantee: releasing an
 * unknown or already-released id is a no-op, so a duplicate settle (or a
 * settle without a track) can never corrupt the pending set.
 */
export function releaseWatch(id: string): void {
	registry().delete(id);
}

/**
 * The pending watch ids, in insertion order. The loop's pause signal is the
 * SET DIFFERENCE against the ids it snapshotted at start: a watch armed
 * across a session switch/reload can have its wake dropped (the send wrapper
 * swallows the throw from the invalidated runtime), so pausing on a watch the
 * loop did not arm itself could wedge it. Ids only — membership is the
 * consumer's call.
 */
export function pendingWatchIds(): string[] {
	return [...registry().keys()];
}

/**
 * The pending watch ids owned by exactly `rootSessionId`, in insertion
 * order. Only exact, valid matches count: an invalid query, untagged
 * entries, and foreign owners all yield nothing for that session.
 */
export function pendingWatchIdsForSession(rootSessionId: string): string[] {
	if (!isSessionId(rootSessionId)) return [];
	const ids: string[] = [];
	for (const [id, owner] of registry()) {
		if (owner === rootSessionId) ids.push(id);
	}
	return ids;
}

/**
 * The pending watch ids with no valid root-session owner, in insertion
 * order. Tagged entries never count, whatever their owner; this is the
 * fallback for a process with no usable root identity, and it must not
 * widen into `pendingWatchIds()` — foreign owners stay excluded.
 */
export function pendingUntaggedWatchIds(): string[] {
	const ids: string[] = [];
	for (const [id, owner] of registry()) {
		if (owner === undefined) ids.push(id);
	}
	return ids;
}

/** @internal — test seam: empty the registry between tests. */
export function resetWatchesForTesting(): void {
	registry().clear();
}
