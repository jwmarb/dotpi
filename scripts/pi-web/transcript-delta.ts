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
 * still present, in order, with the same stable `id` and `parentId`. Any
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
 * Diff two active branches by stable identity. Returns the suffix only when
 * `previous` is an exact prefix of `next` by `id` and `parentId`; every
 * other shape (divergence, shortening, missing stable id) is a reset.
 */
export function branchDelta(previous: readonly TranscriptEntry[], next: readonly TranscriptEntry[]): { entries: TranscriptEntry[]; reset: boolean } {
	if (next.length < previous.length) return { entries: [], reset: true };
	for (let i = 0; i < previous.length; i++) {
		const prev = previous[i]!;
		const curr = next[i]!;
		if (prev.id === undefined || curr.id === undefined || prev.id !== curr.id || prev.parentId !== curr.parentId) {
			return { entries: [], reset: true };
		}
	}
	for (let i = previous.length; i < next.length; i++) {
		if (next[i]!.id === undefined) return { entries: [], reset: true };
	}
	return { entries: next.slice(previous.length), reset: false };
}

export interface TranscriptDeltaTracker {
	/** Record the branch `/api/transcript` just served as the baseline. Emits no delta. */
	prime(path: string): void;
	/** Diff the current branch against the baseline for `path`. `undefined` when unchanged (no duplicate). */
	onGrowth(growth: TranscriptGrowth): TranscriptDelta | undefined;
}

/**
 * Track one baseline per path. `branchOf` reads the current active branch
 * through the existing cache — never a second parse.
 */
export function createTranscriptDeltaTracker(branchOf: (path: string) => readonly TranscriptEntry[]): TranscriptDeltaTracker {
	const baselines = new Map<string, readonly TranscriptEntry[]>();

	return {
		prime(path: string): void {
			baselines.set(path, [...branchOf(path)]);
		},
		onGrowth(growth: TranscriptGrowth): TranscriptDelta | undefined {
			const next = branchOf(growth.path);
			if (growth.kind === "rewrite") {
				baselines.set(growth.path, [...next]);
				return { path: growth.path, kind: "rewrite", entries: [], reset: true };
			}
			const previous = baselines.get(growth.path);
			if (previous === undefined) {
				// No baseline to diff against: establish one and ask for a refetch.
				baselines.set(growth.path, [...next]);
				return { path: growth.path, kind: growth.kind, entries: [], reset: true };
			}
			const delta = branchDelta(previous, next);
			baselines.set(growth.path, [...next]);
			if (!delta.reset && delta.entries.length === 0) return undefined; // unchanged: no duplicate
			return { path: growth.path, kind: growth.kind, entries: delta.entries, reset: delta.reset };
		},
	};
}
