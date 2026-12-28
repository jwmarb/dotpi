/**
 * The shared session activity probe: does the current root pi session
 * still own pending asynchronous work?
 *
 * Kanban reminders and the ralph/ulw loops both need this answer, and
 * both must get the *same* answer from the same disk state. This module
 * is that one probe: live tagged `on_halt` watches, plus herdr
 * `meta.json` records stamped with this session's root id, plus the
 * in-flight launch overlay for runs whose `meta.json` has not been
 * written yet. A run counts only when it is `running`, inside
 * `DEFER_MAX_MS`, has no completion sidecar, and carries exactly this
 * root session id — foreign, legacy, malformed, terminal, and expired
 * records never count, so a reminder is never suppressed for another
 * session's work.
 *
 * **Why `globalThis` + `Symbol.for`:** pi loads each extension through
 * its own module cache, so module-level state is not shared between
 * extensions. All state lives lazily under
 * `Symbol.for("dotpi.session-async.probe")`, created on first use and
 * doing no filesystem work at module load.
 *
 * **Cache:** disk classifications are cached per `(sessionId, runsDir)`,
 * so switching session cannot reuse another session's decision. Active
 * candidates are revalidated on every probe (real-directory check,
 * record read, sidecar read, exact root match, `status === "running"`,
 * `deferWithin`). At most every 250 ms the runs dir is enumerated and
 * only unseen or invalid/new candidates are read; settled, foreign,
 * and legacy records are not reread at the discovery interval.
 * `invalidateSessionAsyncRun` drops one run's classification and
 * forces rediscovery on the next probe, whether or not an entry
 * existed. Filesystem and metadata errors fail open: an
 * enumeration failure returns only the live watch/overlay
 * activity (never a stale cached active record) rather than
 * throwing or wedging.
 *
 * @module lib/session-async
 */

import { agentDir } from "./layout.js";
import { pendingWatchIdsForSession } from "./on-halt-watches.js";
import { isSessionId } from "./session-identity.js";
import {
	DEFER_MAX_MS,
	deferWithin,
	isRealDirectory,
	listRunCandidateDirs,
	readExitSidecarAt,
	readRunRecordFromDisk,
	runsDir as herdrRunsDir,
	type RunRecord,
} from "../subagent-herdr/rundir.js";

/** Validated sidecar proof: only a readable sidecar with a finite `at` counts. */
function hasValidatedExitSidecar(dir: string, runId: string): boolean {
	return readExitSidecarAt(dir, runId) !== undefined;
}

/** The answer to "does this session still own pending async work?" */
export interface SessionAsyncActivity {
	pending: boolean;
	count: number;
}

/** Injectable disk seams for {@link probeSessionAsync} (tests). */
export interface SessionAsyncProbeOptions {
	runsDir?: string;
	now?: number;
	listDirs?: typeof listRunCandidateDirs;
	readRecord?: typeof readRunRecordFromDisk;
	hasSidecar?: typeof hasValidatedExitSidecar;
}

/** How a discovered record was classified for one session. */
type DiskKind = "active" | "settled" | "foreign" | "legacy" | "invalid";

interface DiskEntry {
	kind: DiskKind;
	dir: string;
}

interface CacheEntry {
	/** Set when a classification is invalidated: enumerate on the next probe. */
	forceDiscovery: boolean;
	lastDiscoveryAt: number | undefined;
	records: Map<string, DiskEntry>;
}

interface LaunchEntry {
	runId: string;
	rootSessionId?: string;
	dir: string;
	startedAt: number;
}

interface ProbeState {
	caches: Map<string, CacheEntry>;
	launches: Map<symbol, LaunchEntry>;
}

const STATE_KEY = Symbol.for("dotpi.session-async.probe");
/** Discovery re-enumerates at most this often; actives revalidate sooner. */
const DISCOVERY_INTERVAL_MS = 250;

function state(): ProbeState {
	const g = globalThis as Record<symbol, unknown>;
	const existing = g[STATE_KEY];
	if (
		typeof existing === "object" &&
		existing !== null &&
		existing instanceof Map === false &&
		"caches" in existing &&
		"launches" in existing
	) {
		const candidate = existing as ProbeState;
		if (candidate.caches instanceof Map && candidate.launches instanceof Map) {
			return candidate;
		}
	}
	const fresh: ProbeState = { caches: new Map(), launches: new Map() };
	g[STATE_KEY] = fresh;
	return fresh;
}

function cacheFor(sessionId: string, runsDir: string): CacheEntry {
	const caches = state().caches;
	const key = JSON.stringify([sessionId, runsDir]);
	let entry = caches.get(key);
	if (entry === undefined) {
		entry = { forceDiscovery: false, lastDiscoveryAt: undefined, records: new Map() };
		caches.set(key, entry);
	}
	return entry;
}

/**
 * Classify one freshly read record for `sessionId`. A record that
 * cannot be read is `invalid` (retried at the next discovery
 * interval); a present but malformed root id is `legacy` — absent
 * for ownership purposes, like a missing root id, and not retried
 * at discovery intervals; a valid root id for another session is
 * `foreign`; a matching root that is not currently pending is
 * `settled`.
 */
function classifyRecord(
	rec: RunRecord | undefined,
	sessionId: string,
	dir: string,
	runId: string,
	now: number,
	hasSidecar: typeof hasValidatedExitSidecar,
): DiskEntry {
	if (rec === undefined) return { kind: "invalid", dir };
	const root = rec.rootSessionId;
	if (root === undefined) return { kind: "legacy", dir };
	if (!isSessionId(root)) return { kind: "legacy", dir };
	if (root !== sessionId) return { kind: "foreign", dir };
	if (rec.status !== "running" || !deferWithin(rec, now)) return { kind: "settled", dir };
	let sidecar: boolean;
	try {
		sidecar = hasSidecar(dir, runId);
	} catch {
		return { kind: "invalid", dir };
	}
	return { kind: sidecar ? "settled" : "active", dir };
}

/** Read and classify one candidate directory, containing every error. */
function readAndClassify(
	runId: string,
	dir: string,
	runsDir: string,
	sessionId: string,
	now: number,
	readRecord: typeof readRunRecordFromDisk,
	hasSidecar: typeof hasValidatedExitSidecar,
): DiskEntry {
	let rec: RunRecord | undefined;
	try {
		rec = readRecord(runsDir, runId);
	} catch {
		return { kind: "invalid", dir };
	}
	return classifyRecord(rec, sessionId, dir, runId, now, hasSidecar);
}

/**
 * Revalidate one previously active candidate against disk right now.
 * A vanished or symlinked directory, an unreadable record, or any
 * failed pending check drops the entry from the active set; the new
 * classification decides whether a later discovery retries it.
 */
function revalidateActive(
	runId: string,
	entry: DiskEntry,
	runsDir: string,
	sessionId: string,
	now: number,
	readRecord: typeof readRunRecordFromDisk,
	hasSidecar: typeof hasValidatedExitSidecar,
): DiskEntry {
	if (!isRealDirectory(entry.dir)) return { kind: "invalid", dir: entry.dir };
	let rec: RunRecord | undefined;
	try {
		rec = readRecord(runsDir, runId);
	} catch {
		return { kind: "invalid", dir: entry.dir };
	}
	return classifyRecord(rec, sessionId, entry.dir, runId, now, hasSidecar);
}

/**
 * Enumerate candidates and read the unseen/invalid ones. Returns
 * `false` only when enumeration itself failed: the caller then
 * fails open to live watch/overlay activity only. A failed or
 * empty *forced* scan keeps `forceDiscovery` set, so the
 * invalidation that forced it is not lost before a scan actually
 * sees the directory.
 */
function discover(
	cache: CacheEntry,
	sessionId: string,
	runsDir: string,
	now: number,
	listDirs: typeof listRunCandidateDirs,
	readRecord: typeof readRunRecordFromDisk,
	hasSidecar: typeof hasValidatedExitSidecar,
): boolean {
	const wasForced = cache.forceDiscovery;
	let candidates: Array<{ runId: string; dir: string }>;
	try {
		candidates = listDirs([runsDir]);
	} catch {
		// Enumeration failed: keep the forced flag (and the stale
		// `lastDiscoveryAt`) so the next probe retries, and let the
		// live watch/overlay activity answer this probe.
		cache.forceDiscovery = true;
		return false;
	}
	cache.lastDiscoveryAt = now;
	if (!(wasForced && candidates.length === 0)) cache.forceDiscovery = false;
	for (const { runId, dir } of candidates) {
		const existing = cache.records.get(runId);
		if (existing !== undefined && existing.kind !== "invalid") continue;
		cache.records.set(
			runId,
			readAndClassify(runId, dir, runsDir, sessionId, now, readRecord, hasSidecar),
		);
	}
	return true;
}

/** Is a launch overlay entry pending for `sessionId` at `now`? */
function overlayPending(
	entry: LaunchEntry,
	sessionId: string,
	now: number,
	hasSidecar: typeof hasValidatedExitSidecar,
): boolean {
	if (!isSessionId(entry.rootSessionId) || entry.rootSessionId !== sessionId) return false;
	if (!Number.isFinite(entry.startedAt) || now - entry.startedAt >= DEFER_MAX_MS) return false;
	try {
		return !hasSidecar(entry.dir, entry.runId);
	} catch {
		return true;
	}
}

/**
 * Does `sessionId` still own pending async work — tagged live
 * watches, active disk records, and in-flight launches — under
 * `options.runsDir` (default: this process's herdr runs dir)?
 * Never throws: disk failures leave only watch/overlay activity.
 */
export function probeSessionAsync(
	sessionId: string,
	options: SessionAsyncProbeOptions = {},
): SessionAsyncActivity {
	const runsDir = options.runsDir ?? herdrRunsDir(agentDir());
	const now = options.now ?? Date.now();
	const listDirs = options.listDirs ?? listRunCandidateDirs;
	const readRecord = options.readRecord ?? readRunRecordFromDisk;
	const hasSidecar = options.hasSidecar ?? hasValidatedExitSidecar;
	const cache = cacheFor(sessionId, runsDir);

	// Actives discovered by an earlier probe are revalidated on every
	// probe, before discovery, so a newly discovered record is read
	// exactly once on the probe that finds it.
	for (const [runId, entry] of [...cache.records]) {
		if (entry.kind === "active") {
			cache.records.set(runId, revalidateActive(runId, entry, runsDir, sessionId, now, readRecord, hasSidecar));
		}
	}

	let enumerationFailed = false;
	if (
		cache.forceDiscovery ||
		cache.lastDiscoveryAt === undefined ||
		now - cache.lastDiscoveryAt >= DISCOVERY_INTERVAL_MS
	) {
		enumerationFailed = !discover(cache, sessionId, runsDir, now, listDirs, readRecord, hasSidecar);
	}

	const keys = new Set<string>();
	let watchIds: string[] = [];
	try {
		watchIds = pendingWatchIdsForSession(sessionId);
	} catch {
		watchIds = [];
	}
	for (const id of watchIds) keys.add(`watch:${id}`);

	const activeRunIds = new Set<string>();
	// On an enumeration failure the cached disk classifications are
	// not trusted for this probe: only live watches and in-flight
	// overlays answer, never a stale cached active record.
	if (!enumerationFailed) {
		for (const [runId, entry] of cache.records) {
			if (entry.kind === "active") {
				keys.add(`run:${runId}`);
				activeRunIds.add(runId);
			}
		}
	}
	for (const entry of state().launches.values()) {
		if (activeRunIds.has(entry.runId)) continue;
		if (overlayPending(entry, sessionId, now, hasSidecar)) keys.add(`launch:${entry.runId}`);
	}

	return { pending: keys.size > 0, count: keys.size };
}

/**
 * Register an in-flight launch whose `meta.json` may not exist yet,
 * so a probe counts the run before the launch writes it. Returns an
 * opaque token that only its own {@link endSessionAsyncLaunch} call
 * retires. Invalidates the run's cached classification.
 */
export function beginSessionAsyncLaunch(input: {
	runId: string;
	rootSessionId?: string;
	dir: string;
	startedAt: number;
}): symbol {
	const token = Symbol(`session-async-launch:${input.runId}`);
	state().launches.set(token, {
		runId: input.runId,
		rootSessionId: input.rootSessionId,
		dir: input.dir,
		startedAt: input.startedAt,
	});
	invalidateSessionAsyncRun(input.runId);
	return token;
}

/**
 * Retire one launch overlay by its token. Ending a token that was
 * already ended is a no-op, so a stale `finally` cannot remove a
 * newer launch of the same run. Invalidates the run's cached
 * classification so the next probe re-reads its record.
 */
export function endSessionAsyncLaunch(token: symbol): void {
	const entry = state().launches.get(token);
	if (entry === undefined) return;
	state().launches.delete(token);
	invalidateSessionAsyncRun(entry.runId);
}

/**
 * Drop `runId`'s cached disk classification from every
 * `(sessionId, runsDir)` cache and force the next probe to
 * re-enumerate — whether or not an entry for `runId` existed:
 * a run written inside the discovery window (or not yet written
 * when the launch began) has no entry to delete, and an
 * entry-only force would let the next probe skip discovery and
 * miss it. Called on launch begin/end and from `saveMeta`, so a
 * newly stamped or transitioned record is not masked by a stale
 * cache.
 */
export function invalidateSessionAsyncRun(runId: string): void {
	for (const cache of state().caches.values()) {
		cache.records.delete(runId);
		cache.forceDiscovery = true;
	}
}

/** @internal — test seam: drop all probe caches and launch overlays. */
export function resetSessionAsyncForTesting(): void {
	delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
}
