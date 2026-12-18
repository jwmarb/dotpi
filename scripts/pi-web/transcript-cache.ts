/**
 * transcript-cache — one parsed transcript per session, invalidated by growth.
 *
 * The daemon's read path used to be a whole-file parse per request: `/api/sessions`
 * walked every pane's JSONL (twice — once for `pending`, once for the bridge
 * latch) and `/api/transcript` parsed the file again, on a 30 s poll, for files
 * this repo measures at **32 MB** (design D9). That is a synchronous multi-MB
 * parse on the event loop per poll, and it blocked every other request behind it.
 *
 * The fix is a cache keyed by transcript path, invalidated by {@link createTailer}:
 *
 *   - a tailer per path reports `append` (bytes arrived) and `rewrite` (a
 *     compaction rewrote the file in place — D9), and each one marks the entry
 *     dirty. The tailer is STARTED with its entry (W2), so growth arrives
 *     push-driven — `fs.watch`, or its 500 ms polling fallback where the
 *     watcher fails — and an `append` SSE event fans out without a request in
 *     flight; `prune`/`stop` tear the tailer down with the entry;
 *   - `branch(path)` polls the cheap signal (one `stat`) and re-parses **only**
 *     when the file moved. A quiet transcript costs one stat, not one parse;
 *   - the first observation of a path establishes the tailer's baseline and
 *     reports nothing (the tailer's own rule), so a daemon starting beside a
 *     running session parses once, not twice.
 *
 * Memory is bounded by the caller: {@link TranscriptCache.prune} drops the
 * entries whose paths left the snapshot, so a long-lived daemon does not hold
 * every session it ever listed.
 *
 * Read-only and total: `parse` throwing (a file pi has not created yet, a
 * transcript being rewritten under us) yields an empty branch and is retried on
 * the next growth — a missing transcript is "no transcript yet" (protocol §4.5),
 * never an error and never a throw on the request path.
 *
 * @module scripts/pi-web/transcript-cache
 */
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { createTailer } from "./tailer.js";
import type { Tailer, TailerEffects } from "./tailer.js";

/** What one path's cache entry reports to the caller (the SSE `append` event). */
export interface TranscriptGrowth {
	/** The transcript path that moved. */
	path: string;
	/** `append` = bytes arrived; `rewrite` = the file was replaced in place (D9). */
	kind: "append" | "rewrite";
}

export interface TranscriptCacheEffects {
	/**
	 * Parse one file into the ACTIVE BRANCH (the caller composes
	 * `activeBranch(parseTranscript(path))`). Injectable so the suite counts
	 * parses instead of reading files.
	 */
	parse(path: string): readonly TranscriptEntry[];
	/** The tailer's filesystem effects. Defaults are the real `stat` + `fs.watch`. */
	tailer?: Partial<TailerEffects>;
	log?(message: string): void;
}

export interface TranscriptCache {
	/** The active branch for `path`, parsed at most once per growth. Never throws. */
	branch(path: string): readonly TranscriptEntry[];
	/** The cheap signal over every watched path (one `stat` each). Growth still fires {@link onGrowth}. */
	poll(): void;
	/** Drop the entries whose path is no longer tracked, so memory follows the snapshot. */
	prune(paths: readonly string[]): number;
	/** Stop every tailer. Idempotent. */
	stop(): void;
	/** Counters for the daemon's log. Never throws. */
	status(): { watched: number; parsed: number; servedFromCache: number; reparseFailures: number };
}

interface Entry {
	tailer: Tailer;
	/** The parsed branch, or null when it has never been parsed. */
	branch: readonly TranscriptEntry[] | null;
	/** The tailer said the file moved since the last parse. */
	dirty: boolean;
}

/**
 * Build the cache. `onGrowth` is the daemon's fan-out seam (the SSE `append`
 * event); it fires from a tailer's derivation, so it must not throw.
 */
export function createTranscriptCache(effects: TranscriptCacheEffects, onGrowth?: (growth: TranscriptGrowth) => void): TranscriptCache {
	const entries = new Map<string, Entry>();
	let parsed = 0;
	let servedFromCache = 0;
	let reparseFailures = 0;

	const entryFor = (path: string): Entry => {
		const existing = entries.get(path);
		if (existing) return existing;
		const entry: Entry = { branch: null, dirty: false, tailer: null as unknown as Tailer };
		entry.tailer = createTailer(
			path,
			(event) => {
				switch (event.kind) {
					case "append":
					case "rewrite": {
						entry.dirty = true;
						// A fan-out that throws must not take the read path down (the
						// webhook module's rule: failures are counted, never thrown).
						try {
							onGrowth?.({ path, kind: event.kind });
						} catch (err) {
							effects.log?.(`transcript growth fan-out failed: ${err instanceof Error ? err.name : "error"}`);
						}
						break;
					}
					case "missing":
					case "reset":
						// The file went away or the path changed: whatever is cached
						// describes content that is not there. Re-derive on the next read.
						entry.branch = null;
						entry.dirty = true;
						break;
					case "truncatedTail":
						// Held, warned, never repaired (the tailer's own rule); the
						// completed lines already fired their `append`.
						break;
				}
			},
			effects.tailer,
		);
		entries.set(path, entry);
		// W2: START the tailer with the entry — the append stream is push-driven,
		// not request-polled: `fs.watch` (or its polling fallback) fires the
		// derivation as the transcript grows, so `onGrowth` fans an `append` SSE
		// event out without a request in flight. `prune`/`stop` tear it down with
		// the entry; `start()` on an already-started tailer is a no-op.
		entry.tailer.start();
		return entry;
	};

	return {
		branch(path: string): readonly TranscriptEntry[] {
			const entry = entryFor(path);
			entry.tailer.poll(); // the cheap signal: one stat, and a growth marks the entry dirty
			if (entry.branch !== null && !entry.dirty) {
				servedFromCache++;
				return entry.branch;
			}
			try {
				entry.branch = effects.parse(path);
				parsed++;
			} catch {
				// Unreadable / not created yet / rewritten under us: "no transcript yet".
				// NOT cached — the tailer reports no event for a file that merely appears
				// (its first sight is a silent baseline), so the next read must retry. A
				// failed parse is one ENOENT, not a multi-MB walk.
				reparseFailures++;
				entry.branch = null;
				entry.dirty = false;
				return [];
			}
			entry.dirty = false;
			return entry.branch;
		},
		poll(): void {
			for (const entry of entries.values()) entry.tailer.poll();
		},
		prune(paths: readonly string[]): number {
			const keep = new Set(paths);
			let dropped = 0;
			for (const [path, entry] of entries) {
				if (keep.has(path)) continue;
				entry.tailer.stop();
				entries.delete(path);
				dropped++;
			}
			return dropped;
		},
		stop(): void {
			for (const entry of entries.values()) entry.tailer.stop();
			entries.clear();
		},
		status(): { watched: number; parsed: number; servedFromCache: number; reparseFailures: number } {
			return { watched: entries.size, parsed, servedFromCache, reparseFailures };
		},
	};
}