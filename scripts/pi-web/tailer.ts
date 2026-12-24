/**
 * tailer — incremental, read-only watching of a session transcript.
 *
 * pi appends transcript entries with `appendFileSync`, so the tailer's job is to
 * report **exactly the bytes that arrived** and nothing else. Two measured
 * properties of this repo make that harder than it sounds:
 *
 *   - **a whole-file rewrite.** Compaction rewrites the file in place (D9), so
 *     the size can *shrink*. A tailer that only ever advances an offset would
 *     then read from the middle of a file it no longer has. A shrink, or a
 *     dev/ino change, is a `rewrite`: terminal, and the caller re-walks the
 *     branch from zero.
 *   - **a half-written last line.** pi can be killed mid-write. The trailing
 *     incomplete line is held in a partial buffer and surfaced as a
 *     `truncatedTail` warning. It is **never repaired and never written back** —
 *     an explicit anti-goal, and the reason this module opens files `"r"` and
 *     has no write path at all.
 *
 * ## The detection loop, and why it is shaped like git's index refresh
 *
 * A **cheap signal** (a `stat`: size + file identity) schedules an
 * **authoritative derivation** (the byte range that changed, classified into an
 * event). Nothing is reported from the signal alone, and once a derivation
 * agrees with the signal, the signal never fires again for that state — which is
 * the same reason `git status` is fast on a clean tree: the stat *is* the
 * bookkeeping. `fs.watch` fires the derivation; the polling fallback fires the
 * same derivation on an interval; a caller may call it directly. One code path,
 * so the fallback cannot drift from the watcher.
 * event). Nothing is reported from the signal alone, and once a derivation
 * agrees with the signal, the signal never fires again for that state — which is
 * the same reason `git status` is fast on a clean tree: the stat *is* the
 * bookkeeping. `fs.watch` fires the derivation; the polling fallback fires the
 * same derivation on an interval; a caller may call it directly. One code path,
 * so the fallback cannot drift from the watcher.
 *
 * The **first** observation of a path sets the baseline and reports nothing: the
 * daemon builds its initial view by reading the file (`parseTranscript`), so a
 * tailer that reported the pre-existing bytes would deliver them twice.
 *
 * Effects are injectable, so a test drives the derivation by hand and never
 * depends on the filesystem's notification timing — which is what would make
 * this suite flaky on Windows, where `fs.watch` is unreliable on some mounts.
 *
 * @module scripts/pi-web/tailer
 */
import { closeSync, openSync, readSync, statSync, watch } from "node:fs";

/** What the tailer reports. One sink, discriminated by `kind`. */
export type TailEvent =
	/**
	 * Bytes arrived. `text` is exactly the appended bytes, in order: every line
	 * that completed in this derivation, as one event, because the caller's work
	 * (re-walk the branch, fan out to SSE clients) is per batch, not per line.
	 */
	| { kind: "append"; text: string }
	/** The file shrank or its identity changed: re-walk from zero (D9). */
	| { kind: "rewrite" }
	/** The file's tail is an incomplete line. Held in memory, never repaired. */
	| { kind: "truncatedTail"; text: string }
	/** The watched path changed: the offset no longer means anything. */
	| { kind: "reset"; path: string }
	/** The path does not exist (yet) — a transcript pi has not created. */
	| { kind: "missing"; path: string };

/** The facts one `stat` gives: size for the offset, identity for a rewrite. */
export interface StatInfo {
	/** Bytes in the file: the offset's frontier, and the shrink detector. */
	size: number;
	/** The file behind the path: a replacement at the same path is a rewrite. */
	ino: number;
	dev: number;
}

/** The filesystem facts the tailer needs. Injectable so tests are deterministic. */
export interface TailerEffects {
	/** The file's identity and size, or `null` when it does not exist. */
	stat(path: string): StatInfo | null;
	/** Watch `path`, calling `onChange` on any change. Returns the teardown. */
	watch(path: string, onChange: () => void): () => void;
}

/** How often the polling fallback re-derives when `fs.watch` is unusable. */
export const POLL_INTERVAL_MS = 500;

/** A running tail. */
export interface Tailer {
	/** The path currently watched. */
	readonly path: string;
	/** Refresh the cheap signal and, if it moved, derive. Cheap: one `stat`. */
	poll(): void;
	/** Switch to another session's transcript, resetting the offset. */
	retarget(path: string): void;
	/** Start change detection (`fs.watch`, else polling). */
	start(): void;
	/** Stop change detection and drop the watcher. */
	stop(): void;
	/** Positions and counters for the daemon's log. Never throws. */
	status(): { path: string; readPos: number; pendingBytes: number; rewrites: number; truncatedTails: number };
}

/** The default effects: real filesystem calls. */
const realEffects: TailerEffects = {
	stat(path) {
		try {
			const s = statSync(path);
			return { size: s.size, ino: s.ino, dev: s.dev };
		} catch {
			return null;
		}
	},
	watch(path, onChange) {
		let timer: ReturnType<typeof setInterval> | null = null;
		let stopped = false;
		// The fallback, not a second detection scheme: it fires the same derivation.
		const startPolling = (): void => {
			if (timer !== null || stopped) return;
			timer = setInterval(onChange, POLL_INTERVAL_MS);
			timer.unref();
		};
		try {
			const watcher = watch(path, onChange);
			// Windows surfaces trouble here instead of delivering events; fall back
			// rather than silently stop watching.
			watcher.on("error", () => {
				if (stopped) return;
				try {
					watcher.close();
				} catch {
					// already closed
				}
				startPolling();
			});
			watcher.on("close", startPolling);
		} catch {
			startPolling();
		}
		return () => {
			stopped = true;
			if (timer !== null) clearInterval(timer);
		};
	},
};

/**
 * Read the byte range `[start, end)` without materialising the file.
 *
 * The fd read is what keeps this off a 32 MB transcript per poll — the transcript
 * D9 measured was 32 MB, and the UI reads it on every session open. A short read
 * (the file shrank between the stat and the read, a compaction landing mid-poll)
 * returns what there is rather than throwing; the next derivation sees the shrink.
 */
function readRange(path: string, start: number, end: number): Buffer {
	if (end <= start) return Buffer.alloc(0);
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.allocUnsafe(end - start);
		let filled = 0;
		while (filled < buf.length) {
			const n = readSync(fd, buf, filled, buf.length - filled, start + filled);
			if (n === 0) break;
			filled += n;
		}
		return filled === buf.length ? buf : buf.subarray(0, filled);
	} finally {
		closeSync(fd);
	}
}

/**
 * Tail `path`, reporting changes to `onEvent`.
 *
 * Bytes are tracked as bytes, not characters, so a transcript carrying multi-byte
 * text splits on the last `\n` in byte space — `\n` is one byte in UTF-8, so
 * there is no ambiguity about where a line ends.
 */
export function createTailer(path: string, onEvent: (event: TailEvent) => void, effects: Partial<TailerEffects> = {}): Tailer {
	const eff: TailerEffects = { ...realEffects, ...effects };

	let current = path;
	/** Bytes read from the file, including any held as a partial line. */
	let readPos = 0;
	/** Bytes read but not yet reported: the incomplete trailing line. */
	let pending: Buffer = Buffer.alloc(0);
	/** The state the last derivation agreed with. Null = never seen, or it went away. */
	let baseline: StatInfo | null = null;
	let rewrites = 0;
	let truncatedTails = 0;
	/** A held tail has been warned about; re-armed when it completes. */
	let warnedAboutTail = false;
	let teardown: (() => void) | null = null;
	/** Stopped tailers report nothing — a watcher callback already in flight must not resurrect a pruned entry. */
	let stopped = false;

	/**
	 * Discard the position. Every path here — a rewrite, a vanished file, a
	 * retarget — invalidates the offset, and the held partial goes with it: those
	 * bytes belonged to content that is no longer there.
	 */
	const clearOffset = (): void => {
		readPos = 0;
		pending = Buffer.alloc(0);
		warnedAboutTail = false;
	};

	/** Split what is held into the lines that completed and the tail that did not. */
	const classify = (): void => {
		// One event per derivation, carrying every line completed in it.
		const cut = pending.lastIndexOf(0x0a);
		if (cut !== -1) {
			const complete = pending.subarray(0, cut + 1);
			pending = pending.subarray(cut + 1);
			onEvent({ kind: "append", text: complete.toString("utf8") });
		}
		if (pending.length === 0) {
			warnedAboutTail = false; // the tail completed; arm the next warning
		} else if (!warnedAboutTail) {
			// Edge-triggered: one warning per held tail, not one per derivation.
			warnedAboutTail = true;
			truncatedTails++;
			onEvent({ kind: "truncatedTail", text: pending.toString("utf8") });
		}
	};

	const poll = (): void => {
		if (stopped) return; // stopped: a stale watcher callback is inert
		let info: StatInfo | null;
		try {
			info = eff.stat(current);
		} catch {
			return; // a stat that throws proves nothing; the next refresh asks again
		}

		if (info === null) {
			if (baseline !== null) {
				// It was here and now is not: a session switch, a moved file, a prune.
				baseline = null;
				clearOffset();
				onEvent({ kind: "missing", path: current });
			}
			return;
		}

		// The cheap gate: a state the last derivation agreed with needs no work.
		// The cheap gate: a state the last derivation agreed with needs no work. Size
		// and identity only, deliberately — an append always grows the file and a
		// compaction always shrinks it, so those two cover every change pi makes, and
		// `mtimeMs` on a Windows filesystem is coarse enough that gating on it would
		// make a fast caller's behaviour depend on clock resolution.
		if (baseline !== null && baseline.size === info.size && baseline.ino === info.ino && baseline.dev === info.dev) {
			return;
		}

		// First sight of this path: take the position, report nothing. The caller
		// already has these bytes from its own read.
		if (baseline === null) {
			baseline = info;
			readPos = info.size;
			return;
		}

		// A size regression, or a different file at the same path, means the offset
		// is meaningless against the content (D9). Terminal: `rewrite` tells the
		// caller to re-walk, so these bytes are not also handed over as an append.
		if (info.size < readPos || baseline.ino !== info.ino || baseline.dev !== info.dev) {
			rewrites++;
			clearOffset();
			baseline = info;
			readPos = info.size;
			onEvent({ kind: "rewrite" });
			return;
		}

		baseline = info;
		const fresh = readRange(current, readPos, info.size);
		readPos += fresh.length;
		if (fresh.length === 0) return; // raced a truncation; the next derivation sees the shrink
		pending = pending.length === 0 ? fresh : Buffer.concat([pending, fresh]);
		classify();
	};

	return {
		get path() {
			return current;
		},
		poll,
		retarget(next) {
			if (next === current) return;
			current = next;
			baseline = null;
			clearOffset();
			// The watcher is watching the old path: drop it so `start()` re-arms on
			// the new one.
			this.stop();
			stopped = false; // retarget re-arms manual polls; start() re-arms the watcher
			onEvent({ kind: "reset", path: next });
		},
		start() {
			if (teardown !== null) return;
			stopped = false;
			teardown = eff.watch(current, poll);
		},
		stop() {
			stopped = true;
			if (teardown === null) return;
			teardown();
			teardown = null;
		},
		status() {
			return { path: current, readPos, pendingBytes: pending.length, rewrites, truncatedTails };
		},
	};
}
