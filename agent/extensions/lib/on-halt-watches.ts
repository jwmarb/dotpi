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
 * watchdog through its `HaltEffects.onWatch`/`onSettle` hooks: one `add` per
 * successful spawn, one `delete` per settle. The ralph-loop reads
 * `pendingWatchIds()` at settle and pauses only on ids OUTSIDE the set it
 * snapshotted at start — a watch armed across a session switch/reload can have
 * its wake dropped (the send wrapper swallows the throw from the invalidated
 * runtime), so pausing on a pre-existing id could wedge the loop. The diff is
 * the pause signal: "the turn ended to report" vs "the turn ended to WAIT for a
 * background process the loop itself armed" — the latter pauses, not nudges.
 *
 * Imports nothing at all — no pi package, which `lib/` may not, and no node
 * builtin. A `Set` on `globalThis` cannot throw at load, so this module is
 * inert by construction.
 *
 * @module extensions/lib/on-halt-watches
 */

const REGISTRY_KEY = Symbol.for("dotpi.on-halt.watches");

function registry(): Set<string> {
	const g = globalThis as Record<symbol, Set<string> | undefined>;
	return (g[REGISTRY_KEY] ??= new Set());
}

/** Publish a watch id as pending. Idempotent: a Set add of a known id is a no-op. */
export function trackWatch(id: string): void {
	registry().add(id);
}

/**
 * Retire a watch id. `Set.delete` is the idempotency guarantee: releasing an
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
	return [...registry()];
}

/** @internal — test seam: empty the registry between tests. */
export function resetWatchesForTesting(): void {
	registry().clear();
}