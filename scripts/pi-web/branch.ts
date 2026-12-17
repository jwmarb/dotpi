/**
 * branch — D9's active-branch selection, over the parsed transcript.
 *
 * A session file is a **tree**, not a list: every entry carries `id` and
 * `parentId`, and an abandoned branch stays in the file forever. Rendering it
 * linearly shows the owner text that was branched away, which reads as
 * corruption on a phone (design D9, measured: 8 `compaction` entries in one
 * 32 MB file). So the renderer's input is a *walk*, not a slice.
 *
 * The walk goes **leaf→root** and is then reversed, which is what makes the
 * direction cheap: the root has no `parentId` to resolve, so the chain ends on
 * its own, and the result is already in display order.
 *
 * ## What the corpus actually looks like
 *
 * Measured over all 83 session files in `agent/sessions/` (20,832 entries):
 *
 *   - **every** entry type carries an `id`, and every `parentId` resolves to an
 *     id present in the same file — the tree is intact, including the
 *     `context_edit` / `thinking_level_change` / `custom` records that pi's
 *     renderer does not surface;
 *   - **no parent has more than one child** in any file, so real branching is
 *     not yet a property of this corpus — but D9 still requires the walk, and
 *     the property is what a forked session would produce;
 *   - **the last entry carrying an id is the true leaf in 83/83 files.** That is
 *     the fact {@link lastLeafId} rests on, and it is *positional*, not
 *     graph-theoretic: the `session` entry is never referenced as a parent, so
 *     "a node with no children" would name the session entry as a leaf too.
 *
 * Pure: no fs, no pi, no timers. The caller reads the file (one parser per
 * format — `parseTranscript`) and hands the entries in.
 *
 * @module scripts/pi-web/branch
 */
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";

/**
 * The entry a branch is read from: the last one that carries an id.
 *
 * Positional on purpose. A graph-theoretic leaf (an id nothing references as a
 * parent) is wrong here — the `session` entry is never a parent, so it would
 * always qualify, and 83/83 files would then read from the wrong end.
 *
 * `undefined` only when the file has no entry with an id at all: every line
 * malformed, or a file pi has not written to yet. Callers render nothing rather
 * than guessing.
 */
export function lastLeafId(entries: readonly TranscriptEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const id = entries[i]!.id;
		if (id !== undefined) return id;
	}
	return undefined;
}

/**
 * The active branch, root→leaf — the only entries the renderer may show.
 *
 * `leafId` selects a specific leaf (the tailer re-walks after a whole-file
 * rewrite, and the UI pins a branch the owner opened). Omitted, it reads from
 * {@link lastLeafId}. A `leafId` that names no entry in `entries` yields `[]`
 * rather than another branch: showing a *different* conversation than the one
 * asked for is worse than showing none, and an abandoned branch must never
 * render (D9).
 *
 * The walk stops, without throwing, in three cases:
 *
 *   - `parentId` absent — the root; this is the normal end;
 *   - `parentId` naming an entry that is not in `entries` — an orphan, which
 *     happens when a caller passes a partial slice, and terminates the walk
 *     where the chain stops being resolvable;
 *   - a cycle — a corrupt file whose ids point at each other. Guarded, because
 *     an unguarded walk over malformed input is an infinite loop in the daemon.
 *
 * Entries with no id at all (a line that failed to parse) are unreachable and
 * are therefore not part of any branch. They are dropped, matching the parser's
 * own contract for malformed lines.
 */
export function activeBranch(entries: readonly TranscriptEntry[], leafId?: string): TranscriptEntry[] {
	const byId = new Map<string, TranscriptEntry>();
	for (const entry of entries) {
		if (entry.id !== undefined) byId.set(entry.id, entry);
	}

	const leaf = leafId ?? lastLeafId(entries);
	if (leaf === undefined) return [];
	const start = byId.get(leaf);
	if (start === undefined) return [];

	// Root→leaf as we walk, then reversed: the chain is followed against the display
	// order, which is the direction that terminates. The cursor is an *id*, not the
	// entry — the entry is looked up from the map each step.
	const walked: TranscriptEntry[] = [];
	const seen = new Set<string>();
	let cursorId: string | undefined = leaf;
	while (cursorId !== undefined) {
		if (seen.has(cursorId)) break; // cycle: stop rather than spin
		const entry = byId.get(cursorId);
		if (entry === undefined) break; // orphan: the chain stops being resolvable
		seen.add(cursorId);
		walked.push(entry);
		cursorId = entry.parentId;
	}
	walked.reverse();
	return walked;
}

/**
 * The index of the compaction boundary in `branch`, or `-1` when the branch has
 * none.
 *
 * The **last** compaction, not the first: what matters is the boundary that
 * summarised the most recent window, and everything before it is text the owner
 * was told had been summarised away. The renderer draws the boundary there and
 * collapses what precedes it.
 *
 * Call this on the **full** branch, before {@link capTail}: a capped payload can
 * cut the boundary out of the slice, and a transcript that silently dropped its
 * compaction marker is exactly the read-as-corruption failure D9 exists to
 * prevent.
 */
export function compactionBoundaryIndex(branch: readonly TranscriptEntry[]): number {
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i]!.kind === "compaction") return i;
	}
	return -1;
}

/**
 * The newest `max` entries of `branch`, in branch order — the phone's initial
 * payload cap (D9). The remainder lazy-loads on scroll-up.
 *
 * Order is preserved and the tail is never dropped: `max <= 0` yields `[]`
 * rather than the whole branch, because an unbounded payload on a phone is the
 * failure this exists to prevent. Whether anything was cut is `branch.length >
 * result.length`, so the caller does not need a second return value — and
 * {@link compactionBoundaryIndex} belongs on the uncapped branch.
 */
export function capTail(branch: readonly TranscriptEntry[], max: number): TranscriptEntry[] {
	if (max <= 0) return [];
	if (branch.length <= max) return [...branch];
	return [...branch.slice(branch.length - max)];
}
