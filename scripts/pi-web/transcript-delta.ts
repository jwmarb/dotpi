/**
 * transcript-delta — incremental transcript deltas over the existing
 * authenticated SSE channel.
 *
 * The daemon already streams a metadata-only `append` event when a transcript
 * grows (`transcript-cache`'s `onGrowth`). This module adds the payload that
 * event only hinted at: the entries that actually arrived, computed against
 * the active branch the daemon last served.
 *
 * No second parser: `branchOf` is the existing `TranscriptCache.branch`
 * (the repo's one `parseTranscript` + `activeBranch` composition), and the
 * delta is a pure common-prefix comparison over the resulting branches.
 *
 * Safety rule: a delta is only an append suffix when every previous entry is
 * still present, in order, with the complete entry payload unchanged — `id`
 * and `parentId` alone do not prove that (a rewrite can keep both while
 * changing `text`, `usage`, `toolCalls`, `ts`, or any other field). Any
 * non-prefix change, a missing stable `id`, a shortened branch, or a rewrite
 * (compaction, D9) is a `reset` with no entries — the client refetches
 * `/api/transcript` instead of merging a suffix onto a branch that no
 * longer matches.
 *
 * @module scripts/pi-web/transcript-delta
 */
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import type { TranscriptGrowth } from "./transcript-cache.js";

/** One growth's delta, as published on `/api/events` as `transcript.delta`. */
export interface TranscriptDelta {
	/** The transcript path that moved. */
	path: string;
	/** Mirrors the growth that produced it. */
	kind: "append" | "rewrite";
	/** The suffix entries that arrived; empty on a reset. */
	entries: TranscriptEntry[];
	/** True when the branch no longer extends the baseline — refetch instead of merging. */
	reset: boolean;
}

/**
 * Diff two active branches by complete entry payload. Returns the suffix only when
 * `previous` is an exact prefix of `next` — every previous entry must be
 * deeply equal to its counterpart, not merely share `id`/`parentId`; every
 * other shape (divergence, shortening, missing stable id, payload change, or a compaction in
 */
export function branchDelta(previous: readonly TranscriptEntry[], next: readonly TranscriptEntry[]): { entries: TranscriptEntry[]; reset: boolean } {
	if (next.length < previous.length) return { entries: [], reset: true };
	for (let i = 0; i < previous.length; i++) {
		const prev = previous[i]!;
		const curr = next[i]!;
		if (prev.id === undefined || curr.id === undefined || !sameEntry(prev, curr)) {
			return { entries: [], reset: true };
		}
	}
	for (let i = previous.length; i < next.length; i++) {
		if (next[i]!.id === undefined || next[i]!.kind === "compaction") return { entries: [], reset: true };
	}
	return { entries: next.slice(previous.length), reset: false };
}

export interface TranscriptDeltaTracker {
	/** Record the branch `/api/transcript` just served as the baseline. Emits no delta. */
	prime(path: string, served: readonly TranscriptEntry[]): void;
	/** Diff the current branch against the baseline for `path`. `undefined` when unchanged (no duplicate). */
	onGrowth(growth: TranscriptGrowth): TranscriptDelta | undefined;
	/** Drop baselines for paths that left the snapshot, so stale baselines cannot diff later growth. */
	prune(paths: readonly string[]): void;
}

/** Structural deep equality over entry payloads (plain objects/arrays/primitives). `undefined` values count as absent, matching how optional entry fields are omitted. */
function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, i) => deepEqual(item, b[i]));
	}
	if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
		const aKeys = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
		const bKeys = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
		if (aKeys.length !== bKeys.length) return false;
		return aKeys.every((k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
	}
	return false;
}

function sameEntry(a: TranscriptEntry, b: TranscriptEntry): boolean {
	return deepEqual(a, b);
}

/**
 * Whether two branches are the same by complete entry payload. Deliberately independent of `branchDelta`'s missing-id rule: an unchanged branch
 * that happens to contain a missing-id entry is still unchanged, and must not
 * re-emit a reset on every growth. A payload change with the same `id` /
 * `parentId` / `kind` is NOT unchanged — it must reset, not be suppressed.
 */
function sameBranch(previous: readonly TranscriptEntry[], next: readonly TranscriptEntry[]): boolean {
	if (previous.length !== next.length) return false;
	for (let i = 0; i < previous.length; i++) {
		if (!sameEntry(previous[i]!, next[i]!)) return false;
	}
	return true;
}

/**
 * Track one baseline per path. `branchOf` reads the current active branch
 * through the existing cache — never a second parse. `prime` stores exactly
 * what the caller served (the capped payload), without re-reading.
 */
export function createTranscriptDeltaTracker(branchOf: (path: string) => readonly TranscriptEntry[]): TranscriptDeltaTracker {
	const baselines = new Map<string, readonly TranscriptEntry[]>();

	return {
		prime(path: string, served: readonly TranscriptEntry[]): void {
			baselines.set(path, [...served]);
		},
		prune(paths: readonly string[]): void {
			const keep = new Set(paths);
			for (const path of baselines.keys()) {
				if (!keep.has(path)) baselines.delete(path);
			}
		},
		onGrowth(growth: TranscriptGrowth): TranscriptDelta | undefined {
			const next = branchOf(growth.path);
			const previous = baselines.get(growth.path);
			if (previous !== undefined && sameBranch(previous, next)) return undefined; // unchanged: no duplicate, even for rewrite/missing-ID
			baselines.set(growth.path, [...next]);
			if (growth.kind === "rewrite" || previous === undefined) {
				return { path: growth.path, kind: growth.kind, entries: [], reset: true };
			}
			const delta = branchDelta(previous, next);
			if (!delta.reset && delta.entries.length === 0) return undefined; // unchanged: no duplicate
			return { path: growth.path, kind: growth.kind, entries: delta.entries, reset: delta.reset };
		},
	};
}
