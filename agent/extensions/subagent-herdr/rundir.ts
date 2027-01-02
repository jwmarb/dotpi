/**
 * The layout of a run directory, and the shapes of the files inside it.
 *
 * A delegated run is a directory under `<agentDir>/subagent-runs/<runId>/`
 * holding everything two processes need to agree on:
 *
 * ```
 * subagent-runs/sub-a3f1b2c3/
 *   meta.json                     the parent's registry record
 *   system-prompt.md              the child's composed system prompt
 *   reports.jsonl                 child → orchestrator messages, appended
 *   run-hold.json                 this run's active holds (see below)
 *   live-watches.json             this run's live on_halt watch ids (durable)
 *   <timestamp>_sub-a3f1b2c3.jsonl.exit   the completion sidecar
 * ```
 *
 * ## Why this is its own module
 *
 * The contract spans a process seam: the parent (`index.ts`, `lib.ts`) reads
 * what the child (`child-done.ts`) writes. The child is launched with pi's `-e`
 * and imports nothing from the parent, so both halves used to hand-write the
 * same paths and the same JSON shapes — the `.exit` suffix was spelled in two
 * files, `"reports.jsonl"` in two more, and the report record was built in one
 * place and re-validated field-by-field in another. Nothing linked them, so
 * nothing would have caught them drifting apart.
 *
 * pi's extension loader resolves a `-e` module's imports through jiti with
 * `tryNative: false`, so a child extension can import its siblings exactly like
 * the parent does. That makes one shared module possible, and a writer and a
 * reader that cannot disagree is worth more than either half's independence.
 *
 * ## What is deliberately not here
 *
 * The async reads and the bulky writes. This module answers "where does it live
 * and what shape is it", and it owns the *small synchronous* reads whose trust
 * rule is part of that shape — `hasExitSidecar`, `readExitSidecarAt`,
 * `readRunRecordFromDisk` and the `listRunCandidates` built from them — because
 * both halves of the handshake, and the child process that imports nothing else
 * from the parent, have to ask the same question of disk. What stays out is the
 * bulk I/O: `readReports` and `extractRunResult` live in `lib.ts` where the
 * parent's async I/O is, and `appendReport`/`writeSidecar` stay in
 * `child-done.ts` where the child's crash-path-sensitive writes are. Paths and
 * shapes, and the one reader of each small file that decides them, are the part
 * both sides must agree on.
 *
 * @module subagent-herdr/rundir
 */

import { createHash, createPublicKey, generateKeyPairSync, KeyObject, randomBytes, randomUUID, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { appendFileSync, closeSync, constants as FS_CONSTANTS, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { COMPATIBLE_RUN_ID_PATTERN, COMPATIBLE_RUN_ID_SOURCE } from "../lib/run-identity.js";

/**
 * Directory holding every run's session, sidecar and metadata (gitignored).
 *
 * Takes the agent directory rather than resolving it (`lib/layout.ts` is what
 * resolves it): a path function that accepts its root is testable against a
 * temp directory, and the child already receives its run directory as env, so
 * neither side needs this module to go looking.
 *
 * @param agentDir - pi's agent directory.
 */
export function runsDir(agentDir: string): string {
	return join(agentDir, "subagent-runs");
}

/**
 * One run's directory.
 *
 * Derived from the run id rather than stored: the path is always the same
 * function of the id, and a persisted copy is state that can contradict where
 * the file was actually found (after a moved agent dir, a renamed home, a
 * record copied between machines).
 *
 * @param agentDir - pi's agent directory.
 * @param runId - The run id, e.g. `sub-a3f1b2c3`.
 */
export function runDir(agentDir: string, runId: string): string {
	return join(runsDir(agentDir), runId);
}

/** The parent's registry record for a run. */
export function metaPath(runDirPath: string): string {
	return join(runDirPath, "meta.json");
}

/** The fixed file name of the early launch marker. */
export const LAUNCHING_FILE = "launching.json";

/**
 * The early launch marker for a run: a snapshot of its record written at
 * registration, before the long launch window in which it has no pane and
 * no `meta.json` yet. It exists so another process (the root approving a
 * planner that is itself spawning) can see the in-flight spawn as a
 * pending candidate. `meta.json` is authoritative whenever readable; the
 * marker is only a fallback, and is removed when the launch settles.
 */
export function launchingPath(runDirPath: string): string {
	return join(runDirPath, LAUNCHING_FILE);
}
/** The child's composed system prompt, passed to pi by path, not by value. */
export function systemPromptPath(runDirPath: string): string {
	return join(runDirPath, "system-prompt.md");
}

/** The child's report log, appended by the child's report tool. */
export function reportsPath(runDirPath: string): string {
	return join(runDirPath, "reports.jsonl");
}

/**
 * The completion sidecar for a session file.
 *
 * Deliberately derived from the session file rather than the run directory: the
 * child knows its session path (pi mints the timestamp prefix) and the parent
 * discovers it by globbing for `*_<runId>.jsonl`, so the sidecar has to hang off
 * whatever that file turned out to be called.
 *
 * @param sessionFile - The child's session transcript path.
 */
export function exitPath(sessionFile: string): string {
	return `${sessionFile}.exit`;
}

/**
 * Does this directory entry look like the session file for `runId`?
 *
 * pi names a session `<timestamp>_<sessionId>.jsonl`, so ownership by run id is
 * unambiguous and a resumed session cannot be mistaken for a different run.
 *
 * @param fileName - A bare file name from the run directory.
 * @param runId - The run id to match.
 */
export function isSessionFileFor(fileName: string, runId: string): boolean {
	return fileName.endsWith(`_${runId}.jsonl`);
}

/**
 * Has the child written its completion sidecar? Synchronous and never throws.
 *
 * One listing of the run directory: a session file for `runId` whose
 * {@link exitPath} sibling is in the same listing. Every filesystem error is
 * "no", because a sidecar nobody can read proves nothing. Shared by the
 * parent's run lifecycle and the kanban board, so "the sidecar is on disk" is
 * decided in one place.
 *
 * @param runDirPath - The run's directory.
 * @param runId - The run id whose session file to look for.
 */
export function hasExitSidecar(runDirPath: string, runId: string): boolean {
	try {
		assertRealDirectoryChain(runDirPath, dirname(runDirPath));
		const names = readdirSync(runDirPath);
		return names.some((n) => {
			if (!isSessionFileFor(n, runId) || !names.includes(exitPath(n))) return false;
			try {
				const stat = lstatSync(join(runDirPath, exitPath(n)));
				return stat.isFile() && !stat.isSymbolicLink();
			} catch {
				return false;
			}
		});
	} catch {
		return false;
	}
}

/**
 * The one transcript-selection rule, as a pure function over a directory
 * listing: the `.exit`-settled transcript wins, else the newest (ISO-prefixed
 * names sort chronologically). `findSessionFile` and the lifecycle's
 * `evidenceStamp` (a sync reader) share it so a resumed dir fingerprints and
 * answers from the same file; {@link readExitSidecarAt} selects through it so
 * a resumed dir with two sidecars stamps `finishedAt` from the newest settled
 * completion, not from whichever file the directory enumeration surfaced
 * first. The rule lives here because a name rule *is* the layout contract.
 */
export function pickSessionName(names: readonly string[], runId: string): string | undefined {
	const own = names.filter((n) => isSessionFileFor(n, runId));
	if (own.length === 0) return undefined;
	own.sort();
	const settled = own.filter((n) => names.includes(exitPath(n)));
	return settled.length > 0 ? settled[settled.length - 1] : own[own.length - 1];
}

/**
 * When did the child write its completion sidecar? `undefined` when there is
 * none, it cannot be read, or its `at` is not a finite number.
 *
 * Same name rule as {@link hasExitSidecar} (one listing, the sidecar must sit
 * beside a session file for this run id), and the same "a sidecar nobody can
 * read proves nothing" answer for every filesystem or parse error. Where
 * {@link hasExitSidecar} answers *whether*, this answers *when*, which is what
 * a settlement needs to stamp `finishedAt` with the real completion time
 * rather than the time somebody got round to noticing.
 *
 * The session is selected through {@link pickSessionName} — the one
 * transcript-selection rule `findSessionFile` and `evidenceStamp` share — so
 * a resumed dir with two settled transcripts answers from the newest
 * completion, and a newer transcript with *no* sidecar (a post-completion
 * resume) does not shadow the settled one. Selection is by name, before any
 * parse: an *unparseable* sidecar on the selected transcript proves nothing
 * and yields `undefined`, never an older sibling's `at` — a stale completion
 * time is worse than none.
 *
 * @param runDirPath - The run's directory.
 * @param runId - The run id whose session file to look for.
 */
export function readExitSidecarAt(runDirPath: string, runId: string): number | undefined {
	try {
		assertRealDirectoryChain(runDirPath, dirname(runDirPath));
		const names = readdirSync(runDirPath);
		const name = pickSessionName(names, runId);
		if (name === undefined) return undefined;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readRealFile(join(runDirPath, exitPath(name)), dirname(runDirPath)).toString("utf-8"));
		} catch {
			return undefined;
		}
		const at = (parsed as { at?: unknown } | null | undefined)?.at;
		return typeof at === "number" && Number.isFinite(at) ? at : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Every way a run can stand, as recorded in `meta.json` — the ONE list
 * `RunStatus`, {@link isRunStatus} and the kanban board's reader derive from.
 */
export const RUN_STATUSES = ["running", "done", "failed", "cancelled"] as const;

/** How a run ended (or that it has not), as recorded in `meta.json`. */
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Is `v` one of {@link RUN_STATUSES}? */
export function isRunStatus(v: unknown): v is RunStatus {
	return (RUN_STATUSES as readonly unknown[]).includes(v);
}
/**
 * Can this *record* still produce a `.exit` sidecar — the ONE terminal rule the
 * pending-spawn predicate applies by default, and the mirror of the
 * lifecycle's own legality rule (`run-lifecycle.ts`):
 *
 * - `done` / `cancelled` — the run ended; no sidecar is coming.
 * - `failed` **with** `failedAttempts` — the launch failed before the process
 *   started (no composer, no prompt, nothing left to answer), so a sidecar
 *   can never be coming.
 * - `failed` **without** `failedAttempts` — terminal only **after**
 *   `REVIVAL_WINDOW_MS` has elapsed since it settled (`finishedAt`): that is
 *   the state the lifecycle keeps recoverable (`failed → done` legal exactly
 *   while `failedAttempts === undefined` and the window has not run out), a
 *   pane kept alive as evidence, a composer that may still finish the run.
 *   Measured on the recorded corpus, 12 such records settled `failed` and went
 *   on to write a sidecar, so a rule that released a bare `failed`
 *   *unconditionally* was wrong. The rule now releases them only once the
 *   window has run: while it runs the record keeps holding, and past it the
 *   state is closed in every sense the lifecycle recognises, so it releases.
 *
 * A record, not a status: the question is "can a sidecar still be coming
 * from this run", and only the record answers it — a `failed` status alone
 * cannot.
 *
 * `now` is the caller's clock; the revival-window clause is the only reason a
 * `finishedAt` is consulted. A bare `failed` with a `finishedAt` that is
 * missing or not a finite number is treated as **still recoverable** (pending):
 * a record too broken to say when it closed keeps holding rather than
 * releasing on an untrusted timestamp.
 * A missing or unrecognised `status` is NOT terminal: a broken record keeps
 * holding its parent rather than silently releasing it.
 */
export function isTerminalRecord(rec: RunRecord, now: number): boolean {
	if (rec.status === "done" || rec.status === "cancelled") return true;
	if (rec.status === "failed") {
		// A failed launch attempt means the process never started, so no sidecar
		// is ever coming: terminal now, regardless of the revival window.
		if (rec.failedAttempts !== undefined) return true;
		// A bare `failed` is the lifecycle's recoverable state. It stays pending
		// until REVIVAL_WINDOW_MS has passed since it settled (`finishedAt`);
		// past that the state is closed and releases its waiting parent. A
		// missing or non-finite `finishedAt` fails closed to pending: a record
		// too broken to say when it closed keeps holding.
		const finishedAt = rec.finishedAt;
		if (typeof finishedAt !== "number" || !Number.isFinite(finishedAt))
			return false;
		return now - finishedAt >= REVIVAL_WINDOW_MS;
	}
	return false;
}

/**
 * One launch attempt that failed before the run started.
 *
 * Kept on the record so a failed spawn is diagnosable after the fact. At most
 * one entry exists now (one launch attempt), and `model` names the router the
 * attempt ran on, not a head ref.
 */
export interface FailedAttempt {
	/** The model the attempt ran on — the router, since there is no other path. */
	model?: string;
	/** Why it failed, as reported by the launcher. */
	error: string;
}

/**
 * One delegated run, persisted verbatim as `meta.json`.
 *
 * No `runDir`: see {@link runDir} — the path is derived from `runId`, so storing
 * it would be a second source of truth for something already known.
 */
export interface RunRecord {
	runId: string;
	agent: string;
	task: string;
	cwd: string;
	model?: string;
	paneId?: string;
	tabId?: string;
	status: RunStatus;
	startedAt: number;
	finishedAt?: number;
	/**
	 * Persisted lifecycle timeout/shutdown diagnostic, when the run ended
	 * for a diagnosable reason (a hold timeout, a shutdown cleanup) rather
	 * than ordinarily. Absent on old records and ordinary cancellations.
	 */
	diagnostic?: string;
	/**
	 * Legacy: the launch-fallback model, written by the pre-router launch loop
	 * (one attempt per candidate model). Nothing reads it anymore — it is kept
	 * only so old records stay valid — and nothing writes it. Every launch is
	 * on `fallback/auto`, so `model` plus `fallbackChain` is the whole story;
	 * what answered a given request is the child's own transcript, where each
	 * assistant message names its physical model.
	resolvedModel?: string;
	/**
	 * The runtime fallback chain handed to the child, when it has one.
	 *
	 * Recorded so a reader of a finished run can tell a child that *could* hop
	 * from one that could not, which `resolvedModel` alone no longer answers.
	 */
	fallbackChain?: string[];
	/** The failed launch attempt, when there is one — at most one entry now. */
	failedAttempts?: FailedAttempt[];
	/**
	 * The target run id for a programmatically spawned health-check run. Absent
	 * for ordinary runs (the common case); when present it must be a string, and
	 * a health-check record points back at the run it is diagnosing. A present
	 * non-string value is ignored (treated as absent) by {@link hasRunId} and
	 * {@link isRunRecord}; the reading sites guard with `typeof === "string"` checks.
	 */
	healthCheckOf?: string;
	/**
	 * The root pi session that owns this run's async work, stamped at spawn
	 * from process-stamped identity (`lib/session-identity.js`): the
	 * spawning process's current session id for a root, the inherited
	 * `PI_SUBAGENT_ROOT_SESSION_ID` for a nested child. Absent on legacy
	 * records written before this field existed, which stay loadable; a
	 * present non-string value (a planted `meta.json`) is treated as
	 * absent at guarded read sites — it is not record-fatal.
	 */
	rootSessionId?: string;
	/**
	 * The child's resolved remote environment (`local` or a configured host
	 * name), as admitted by `admitSpawn`. Absent on legacy records written
	 * before this field existed, which stay loadable; a present non-string
	 * value (a planted `meta.json`) is treated as absent at guarded read
	 * sites, like `healthCheckOf` above — it is not record-fatal, and no
	 * run-id/record validation grammar is changed for it.
	 */
	environment?: string;
	/**
	 * The herdr pane id of the spawning parent process (from its
	 * `HERDR_PANE_ID`), stamped at spawn. The run dir is global across all pi
	 * processes, so this is what lets a process tell its own records apart from
	 * every other session's: only the owning pane's process may *autonomously*
	 * sweep the run (flush sweep, liveness tick, stranded-release scan).
	 * Absent on legacy records (pre-ownership), which are loadable but
	 * unsweepable — they stay globally queryable, they are just never swept.
	 * `runId` remains the only record-fatal validation ({@link hasRunId}): a present non-string
	 * `ownerPane` is accepted and treated as absent at the guarded read sites
	 * (string equality only), so a corrupted value cannot make a run invisible.
	 */
	ownerPane?: string;
	/**
	 * The kanban card id this delegation does, when the parent passed one. The
	 * child is told the id (env `PI_KANBAN_CARD` + the `## Assigned Kanban Card`
	 * block in its system prompt) and must build its todo list from the card;
	 * the board reads the child's todo progress from its session file and shows
	 * it under the run line. Absent for ordinary runs.
	 */
	card?: string;
	/**
	 * The run id of the process that launched this run, stamped at spawn from
	 * that process's own `PI_SUBAGENT_RUN_ID` — process-stamped, never taken
	 * from model output, the same rule as {@link ownerPane} and the ancestry
	 * chain. Present only for a nested delegation (a child's own child); the
	 * orchestrator's runs have no run id to inherit and leave it absent.
	 *
	 * It exists because `ownerPane` names a *pane*, not a run: an orchestrator
	 * session reuses one pane for days of successive delegations, so the pane
	 * relation cannot say which run did the launching. Old records stay valid
	 * without it — {@link launchedBy} falls back to `ownerPane` — and a present
	 * non-string value is treated as absent (the same rule as `ownerPane` at
	 * the guarded read sites), so a planted value cannot claim a parent.
	 */
	parentRunId?: string;
	/**
	 * The tracked `<cwd>/.pi` of the project this run was admitted under,
	 * whenever that project carried trust-requiring resources. `resourceRoots`
	 * (lib/project-layer.ts) sets it when the project layer was loaded; the
	 * spawn stamp keeps tracking it when the layer was NOT, so an untrusted
	 * child can be told `--no-approve` about the very dir it must not prompt
	 * about. Presence is NOT the trust state — that is {@link projectTrusted}:
	 * an absent or non-`true` `projectTrusted` means UNtrusted, so a record
	 * carrying `projectDir` alone loads as profile-only. The readers are
	 * tolerant ({@link hasRunId} looks only at `runId`), so a record without
	 * the field at all still loads.
	 */
	projectDir?: string;
	/**
	 * Whether that project's layer was actually loaded at spawn: the trust
	 * grant (`isProjectTrusted() && hasTrustRequiringProjectResources`). The
	 * child's launch flag (`childApproveFlag` in `subagent-herdr/lib.ts`)
	 * derives from the pair, and `rootsForRun` (same lib) re-derives the
	 * record's roots from it. An absent or non-`true` value means UNtrusted —
	 * a legacy record carrying `projectDir` alone therefore loads as
	 * profile-only, never as a trust grant.
	 */
	projectTrusted?: boolean;
}

// ---------------------------------------------------------------------------
// Pending spawns: is a run still waiting on runs it launched?
// ---------------------------------------------------------------------------

/**
 * How long another run's unfinished spawn may hold this run's completion open.
 *
 * Measured over the recorded nested runs: p90 duration 31 min, max 67 min, so
 * 75 min clears every case the corpus contains. The bound therefore only ever
 * fires on something that will never finish anyway — a spawn whose pane died
 * silently, or a record planted in the world-writable run dir.
 *
 * It bounds the deferral *decision*: on any re-evaluation after it expires,
 * the spawn no longer counts as pending, so it cannot hold its parent. The
 * bound does not itself wake anything, and nothing watches the expired spawn:
 * the release is noticed by whoever next re-evaluates the *waiting* run — its
 * owner's liveness tick (open while that owner holds any `running` record),
 * or the waiting child's own next `agent_end` / `subagent_done`.
 *
 * Most closed states do not reach this bound: the terminal rule
 * ({@link isTerminalRecord}) releases a `done`, `cancelled`, or
 * `failed`-with-`failedAttempts` record immediately, and a bare `failed` once
 * its `REVIVAL_WINDOW_MS` has run (the state is recoverable — and a spawn that
 * keeps holding — only while the lifecycle still allows `failed → done`). The
 * bound is the residual backstop for what neither the sidecar nor that
 * time-bounded rule releases: a `running` record whose pane died silently, or a
 * record broken enough to say nothing.
 */
export const DEFER_MAX_MS = 75 * 60 * 1000;
/**
 * How long after it settled a bare `failed` run stays the lifecycle's
 * recoverable state (and therefore a pending spawn that keeps holding its
 * parent): six liveness intervals. A false failure is corrected now, not
 * hours later, and after a restart history is not re-read on every tick.
 *
 * Lives here, not in `run-lifecycle.ts`, because the pending-spawn terminal
 * rule in this contract module needs it and `run-lifecycle.ts` imports from
 * this one — the number is spelled once and re-exported by the lifecycle.
 */
export const REVIVAL_WINDOW_MS = 6 * 60_000;

/**
 * The parent half of the pending-spawn relation: the asking run, identified by
 * its run id, plus the pane its un-stamped (legacy) children were recorded to.
 */
export type ParentRef = { runId: string; paneId?: string };

/**
 * Was `rec` launched by `parent`?
 *
 * `parentRunId` decides whenever the record carries a usable one; the legacy
 * `ownerPane` relation is consulted only for records that predate the field.
 * The stamp *wins* rather than narrowing the pane match: a record stamped with
 * a different parent belongs to that parent even when the pane also matches,
 * which is what keeps a pane reused across sessions from adopting unrelated
 * records.
 *
 * Exported because the pending-spawn predicate and the spawns block a parent
 * renders must agree on exactly one parent relation.
 */
export function launchedBy(rec: RunRecord, parent: ParentRef): boolean {
	const parentId = typeof rec.parentRunId === "string" ? rec.parentRunId : undefined;
	if (parentId !== undefined) return parentId === parent.runId;
	const owner = typeof rec.ownerPane === "string" ? rec.ownerPane : undefined;
	return owner !== undefined && parent.paneId !== undefined && owner === parent.paneId;
}

/**
 * The runs `run` launched that have not finished — the ONE pending-spawn rule,
 * applied identically by the child that wants to stop and the parent that
 * would otherwise settle it.
 *
 * **Unfinished means: no *validated* `.exit` sidecar (a readable finite
 * `at`), and a status that is not terminal**
 * ({@link isTerminalRecord}: `done`, `cancelled`, `failed` *with*
 * `failedAttempts`, or a bare `failed` once `REVIVAL_WINDOW_MS` has passed
 * since it settled — while that window runs a bare `failed` is the lifecycle's
 * recoverable state, so it keeps holding). The sidecar alone was not enough.
 * Some spawns can never write one — a launch that failed before the process
 * started, a run its parent cancelled — and holding the waiting worker for the
 * whole {@link DEFER_MAX_MS} over those defeated the liveness tick that exists
 * to end the wait. A terminal status is written by the owning process, never
 * by the run, so it is not a child's premature claim of done.
 *
 * `DEFER_MAX_MS` is applied here rather than at each caller, measured from the
 * pending spawn's own `startedAt`: one rule, so the child deferring its own
 * completion and the parent declining to settle it cannot disagree about when
 * the wait has run out. A `startedAt` that is not a finite number is treated as
 * expired — a record too broken to say when it started cannot hold anything
 * open.
 *
 * @param run - The run asking, identified by its run id (or, for a record with
 *   no `parentRunId` stamp, by the pane its children were stamped with).
 * @param candidates - Every record the caller can see, with the directory it
 *   was read from ({@link listRunCandidates} produces this shape).
 * @param now - The caller's clock, so the rule is testable without sleeping.
 * @param hasSidecar - "Is this run finished?" — by default the validated
 *   {@link readExitSidecarAt} check: a sidecar counts only when it parses
 *   with a finite `at`, so a torn or malformed `.exit` holds the parent
 *   exactly as the lifecycle refuses to settle on it. {@link hasExitSidecar}
 *   (existence alone) must not be substituted here. Injectable only so a
 *   replay can ask the same rule *as of* a past moment (a sidecar counts
 *   once its own `at` is no later than that moment) without a second copy
 *   of the rule drifting from this one.
 *
 * @param isTerminal - "Can this spawn still produce a sidecar?" — {@link
 *   isTerminalRecord} on the record for every live caller. Injectable for the
 *   same historical reason: a replay asks about a past moment, and a record's
 *   `status` TODAY (settled since by the migration or its owner) says nothing
 *   about what it was then. A replay that skipped this would read every settled
 *   child as "not pending" and report the whole late population as early.
 *   The predicate receives the caller's `now` (the same value `pendingSpawnsOf`
 *   is given) so the revival-window clause of {@link isTerminalRecord} is
 *   evaluated at the same instant as the {@link DEFER_MAX_MS} bound.
 */
export function pendingSpawnsOf(
	run: ParentRef,
	candidates: readonly { rec: RunRecord; dir: string }[],
	now: number,
	hasSidecar: (dir: string, runId: string) => boolean = (dir, runId) => readExitSidecarAt(dir, runId) !== undefined,
	isTerminal: (rec: RunRecord, now: number) => boolean = isTerminalRecord,
): RunRecord[] {
	const pending: RunRecord[] = [];
	for (const { rec, dir } of candidates) {
		// A record that *is* the asking run (legacy pane match on its own
		// stamp) is not its own spawn.
		if (rec.runId === run.runId) continue;
		if (!launchedBy(rec, run)) continue;
		if (hasSidecar(dir, rec.runId)) continue;
		if (isTerminal(rec, now)) continue;
		if (!deferWithin(rec, now)) continue;
		pending.push(rec);
	}
	return pending;
}

/**
 * Is `rec` young enough to still hold its parent: inside {@link DEFER_MAX_MS},
 * measured from the pending child's own `startedAt`? The bound is one
 * expression so the pending-spawn predicate and the spawns-block fallback that
 * mirrors it cannot drift.
 *
 * A `startedAt` that is missing or not a finite number is NOT within: a record
 * too broken to say when it started cannot hold anything open.
 */
export function deferWithin(rec: RunRecord, now: number): boolean {
	return (
		typeof rec.startedAt === "number" &&
		Number.isFinite(rec.startedAt) &&
		now - rec.startedAt < DEFER_MAX_MS
	);
}

/**
 * Did `rec` start within the parent's lifetime, i.e. at or after `parentStart`?
 * The ledger's attribution clause for a pane id reused across herdr sessions.
 * An undefined `parentStart` means no window, so every candidate is inside it.
 */
export function withinLifetime(rec: RunRecord, parentStart: number | undefined): boolean {
	if (parentStart === undefined) return true;
	return (
		typeof rec.startedAt === "number" &&
		Number.isFinite(rec.startedAt) &&
		rec.startedAt >= parentStart
	);
}

/**
 * Reads and validates one run's `meta.json` from a runs dir.
 *
 * The one reader of that file, shared by the parent's registry, its adoption
 * paths and {@link listRunCandidates}. It lives here because its trust rule *is*
 * part of the layout contract: the id must match `COMPATIBLE_RUN_ID_PATTERN` **before** any
 * path is built (so a model-supplied `../x` cannot reach the filesystem through
 * this API, guard in the reader rather than at the call sites), and the record's
 * own `runId` must equal the caller's — the layout assumes that identity, and a
 * mismatch is a partial dir (a crash mid-spawn), not a run.
 *
 * `hasRunId`, not the strict {@link isRunRecord}: a reader must not drop a
 * record whose `status` is missing or unrecognised (an older or truncated
 * `meta.json`).
 * The survivor is widened through {@link asRunRecord}.
 *
 * Synchronous on purpose: the input hook that reaches it is synchronous, and
 * the read is one small file.
 *
 * @param runsDir - The runs directory (the `subagent-runs` dir).
 * @param runId - The run id; must match `COMPATIBLE_RUN_ID_PATTERN`.
 */
export function readRunRecordFromDisk(runsDir: string, runId: string): RunRecord | undefined {
	if (!COMPATIBLE_RUN_ID_PATTERN.test(runId)) return undefined;
	const runDir = join(runsDir, runId);
	if (!isRealDirectory(runDir)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readRealFile(metaPath(runDir), runsDir).toString("utf-8"));
	} catch {
		return undefined;
	}
	return hasRunId(parsed) && parsed.runId === runId ? asRunRecord(parsed) : undefined;
}

/**
 * Read a run's early launch marker (`launching.json`) from a runs dir.
 *
 * The marker is only the pre-`meta.json` view of a spawn: it is admitted
 * solely when the record it names is still `running` and its `runId`
 * matches the directory, with the same run-id gate as
 * {@link readRunRecordFromDisk}. A settled, mismatched, corrupt, or
 * missing marker answers `undefined` — a launch that has settled is
 * represented by its `meta.json`, never by a stale marker.
 *
 * @param runsDir - The runs directory (the `subagent-runs` dir).
 * @param runId - The run id; must match `COMPATIBLE_RUN_ID_PATTERN`.
 */
export function readLaunchingRecordFromDisk(runsDir: string, runId: string): RunRecord | undefined {
	if (!COMPATIBLE_RUN_ID_PATTERN.test(runId)) return undefined;
	const runDir = join(runsDir, runId);
	if (!isRealDirectory(runDir)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readRealFile(launchingPath(runDir), runsDir).toString("utf-8"));
	} catch {
		return undefined;
	}
	return hasRunId(parsed) && parsed.runId === runId && (parsed as { status?: unknown }).status === "running"
		? asRunRecord(parsed)
		: undefined;
}

/**
 * Is this entry a directory in its own right, rather than a link to one?
 *
 * `lstatSync`, not `statSync`: the stat that follows a link reports the target,
 * so a planted `sub-ffff -> <a directory>` would pass it — and
 * {@link readRunRecordFromDisk} reads `meta.json` *through* the link, so the
 * entry itself is the thing under test. The runs dir is writable by every pi
 * process, which is what makes the planted entry a realistic input rather than a
 * theoretical one. Any stat error — a dangling link, an entry removed between
 * the listing and this call — is "no", this module's standing answer for a
 * directory it cannot read.
 */
function realChainComponents(base: string, directory: string): string[] {
	const rel = relative(base, directory);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error(`artifact path escapes its run base: ${directory}`);
	}
	return rel.split(sep);
}

/** Require every component of a directory chain below base to be a real directory. */
export function assertRealDirectoryChain(directory: string, base: string): void {
	const baseStat = lstatSync(base);
	if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
		throw new Error(`artifact base is not a real directory: ${base}`);
	}
	let current = base;
	for (const component of realChainComponents(base, directory)) {
		current = join(current, component);
		const stat = lstatSync(current);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`artifact ancestor is not a real directory: ${current}`);
		}
	}
}

/** Create missing chain components without following a symlinked ancestor. */
export function ensureRealDirectoryChain(directory: string, base: string): void {
	const baseStat = lstatSync(base);
	if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
		throw new Error(`artifact base is not a real directory: ${base}`);
	}
	let current = base;
	for (const component of realChainComponents(base, directory)) {
		current = join(current, component);
		try {
			const stat = lstatSync(current);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new Error(`artifact ancestor is not a real directory: ${current}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			mkdirSync(current);
		}
		const stat = lstatSync(current);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`artifact ancestor is not a real directory: ${current}`);
		}
	}
}

function openRealFile(path: string, base: string, flags: number): number {
	assertRealDirectoryChain(dirname(path), base);
	const noFollow = FS_CONSTANTS.O_NOFOLLOW;
	if (noFollow === undefined) {
		// Deferred Windows compatibility path: retain the old lstat/read behavior.
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`artifact is not a regular file: ${path}`);
		return openSync(path, flags | (FS_CONSTANTS.O_NONBLOCK ?? 0));
	}
	const fd = openSync(path, flags | noFollow | (FS_CONSTANTS.O_NONBLOCK ?? 0));
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`artifact is not a regular file: ${path}`);
		return fd;
	} catch (error) {
		try { closeSync(fd); } catch { /* best effort */ }
		throw error;
	}
}

/** Open a regular file without following its final symlink and validate ancestors. */
export function assertRealFile(path: string, base: string): void {
	const fd = openRealFile(path, base, FS_CONSTANTS.O_RDONLY);
	closeSync(fd);
}

/** Read a regular file without following its final symlink. */
export function readRealFile(path: string, base: string): Buffer {
	const fd = openRealFile(path, base, FS_CONSTANTS.O_RDONLY);
	try {
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** Atomically publish an artifact without following a destination symlink. */
export function writeRunArtifact(base: string, path: string, data: Buffer | string): void {
	writeRealFileAtomic(base, path, data);
}

/** Append to a regular artifact without following its final symlink. */
export function appendRealFile(base: string, path: string, data: Buffer | string): void {
	assertRealDirectoryChain(dirname(path), base);
	const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
	const noFollow = FS_CONSTANTS.O_NOFOLLOW;
	if (noFollow === undefined) {
		appendFileSync(path, bytes);
		return;
	}
	const fd = openSync(path, FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_CREAT | FS_CONSTANTS.O_APPEND | noFollow | (FS_CONSTANTS.O_NONBLOCK ?? 0), 0o666);
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`artifact is not a regular file: ${path}`);
		let offset = 0;
		while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, null);
	} finally {
		closeSync(fd);
	}
}

function writeTemporary(path: string, base: string, data: Buffer | string): string {
	ensureRealDirectoryChain(dirname(path), base);
	let temporary: string | undefined;
	let fd: number | undefined;
	let created = false;
	try {
		for (let attempt = 0; attempt < 8; attempt++) {
			temporary = join(dirname(path), `.artifact-${randomUUID().replaceAll("-", "")}.tmp`);
			try {
				fd = openSync(temporary, "wx");
				created = true;
				break;
			} catch (error) {
				fd = undefined;
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		if (!created || temporary === undefined) throw new Error(`could not allocate a temporary artifact for ${path}`);
		const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
		let offset = 0;
		while (offset < bytes.length) offset += writeSync(fd!, bytes, offset, bytes.length - offset, null);
		fsyncSync(fd!);
		closeSync(fd!);
		fd = undefined;
		return temporary;
	} catch (error) {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
		if (created && temporary !== undefined) {
			try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
		}
		throw error;
	}
}

/** Publish a complete file by same-directory atomic rename. */
export function writeRealFileAtomic(base: string, path: string, data: Buffer | string): void {
	const temporary = writeTemporary(path, base, data);
	try {
		assertRealDirectoryChain(dirname(path), base);
		renameSync(temporary, path);
	} catch (error) {
		try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
		throw error;
	}
}

/** Publish a complete file only if the destination does not already exist. */
export function writeRealFileExclusive(base: string, path: string, data: Buffer | string): void {
	const temporary = writeTemporary(path, base, data);
	try {
		assertRealDirectoryChain(dirname(path), base);
		linkSync(temporary, path);
	} finally {
		try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
	}
}

/** Remove one artifact entry without following a symlinked parent chain. */
export function removeRealFile(path: string, base: string): void {
	assertRealDirectoryChain(dirname(path), base);
	try {
		const stat = lstatSync(path);
		if (stat.isDirectory() && !stat.isSymbolicLink()) throw new Error(`artifact is a directory: ${path}`);
		unlinkSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

export function isRealDirectory(path: string): boolean {
	try {
		return lstatSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Every real run *directory* under `bases`, without reading metadata.
 *
 * The name half of {@link listRunCandidates}, split out so a probe can
 * enumerate directories and then read only the records it has not
 * already classified — reading every `meta.json` on every probe would
 * defeat the cache that exists to avoid it. The trust rule is the same
 * as the candidate scan's: the name must match {@link COMPATIBLE_RUN_ID_PATTERN}
 * and the entry must be a directory in its own right
 * ({@link isRealDirectory}), so a planted symlink is refused here too.
 * Deduped by run id with the first base winning (by directory
 * existence alone — metadata is not read here, so
 * {@link listRunCandidates} re-dedupes after a successful read).
 */
export function listRunCandidateDirs(
	bases: readonly string[],
): Array<{ runId: string; dir: string }> {
	const out: Array<{ runId: string; dir: string }> = [];
	const seen = new Set<string>();
	for (const base of bases) {
		let names: string[];
		try {
			names = readdirSync(base);
		} catch (err) {
			// Only a missing runs dir is "nothing to enumerate". Any
			// other listing error (ENOTDIR, EACCES, ...) is explicit:
			// propagate it so callers fail open on enumeration instead
			// of silently treating a broken base as empty.
			if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw err;
		}
		for (const name of names) {
			if (!COMPATIBLE_RUN_ID_PATTERN.test(name) || seen.has(name)) continue;
			// The name is a run id; the entry still has to be a run *directory*.
			if (!isRealDirectory(join(base, name))) continue;
			seen.add(name);
			out.push({ runId: name, dir: join(base, name) });
		}
	}
	return out;
}

/**
 * Every record readable under `bases`, each with the directory it was found in.
 *
 * The candidate set {@link pendingSpawnsOf} and the spawns block are evaluated
 * over. This process's in-memory registry is *not* enough: the runs dir is
 * global to every pi process, a nested child's record may have been written by
 * a process that has since exited, and a different agent dir moves it — so
 * "does this run have unfinished spawns?" is a question about disk, asked of
 * {@link runDirBases}-shaped bases by whoever holds them.
 *
 * Hostile by assumption: every field of a returned record came out of a
 * world-writable directory, which is why the predicates guard each one
 * (`launchedBy`'s `typeof` checks, {@link pendingSpawnsOf}'s finite
 * `startedAt`) and why the block renderer prints only what matches a pattern. It
 * is also why an entry has to be a directory in its own right: a symlink planted
 * at a run id is refused here ({@link isRealDirectory}), because the record read
 * below follows the link and would admit the target's fields as a run's.
 *
 * The launch-marker fallback is on by default (every pending-spawn question
 * needs it); the registry rebuild opts out, so a marker-only spawn does not
 * enter a process's `runs` map before its spawning process has settled it.
 *
 * A run whose `meta.json` is not yet readable falls back to its early
 * launch marker ({@link readLaunchingRecordFromDisk}): the spawn is
 * visible to another process for the whole launch window, before its
 * first `meta.json`. `meta.json` always wins when readable, so a stale
 * marker left beside a settled record is never surfaced.
 *
 * Deduped by run id with the first base winning — the same rule
 * `findRunRecordInAnyBase` applies — so a record present in both this process's
 * dir and a foreign base is counted once. Only a successful
 * metadata read claims an id: a first-base directory with missing
 * or corrupt `meta.json` does not shadow a valid second-base
 * record for the same run id.
 *
 * A listing error on one base is contained per base: records
 * already gathered are kept and later bases are still read, so a
 * broken base (ENOTDIR, EACCES, ...) neither throws nor hides a
 * valid base behind it. Callers such as `loadRegistry` run at
 * module load with no guard, so this scan must not throw on a
 * bad base. Strict propagation stays in `listRunCandidateDirs`,
 * which the session-async probe calls directly so an enumeration
 * failure there fails open instead of looking empty.
 */
export function listRunCandidates(bases: readonly string[], opts?: { includeLaunchMarkers?: boolean }): { rec: RunRecord; dir: string }[] {
	const out: { rec: RunRecord; dir: string }[] = [];
	const seen = new Set<string>();
	for (const base of bases) {
		let dirs: Array<{ runId: string; dir: string }>;
		try {
			dirs = listRunCandidateDirs([base]);
		} catch {
			// Contain the listing error to this base: keep what
			// earlier bases gathered and still read later bases.
			continue;
		}
		for (const { runId, dir } of dirs) {
			if (seen.has(runId)) continue;
			const rec = readRunRecordFromDisk(dirname(dir), runId) ?? (opts?.includeLaunchMarkers === false ? undefined : readLaunchingRecordFromDisk(dirname(dir), runId));
			if (!rec) continue;
			seen.add(runId);
			out.push({ rec, dir });
		}
	}
	return out;
}

/**
 * The bases a process enumerates run records from, in the one order every
 * caller has to agree on: this process's own runs dir, then — when a caller
 * names a different one — the runs dir a run was adopted from. Defaults to a
 * single base, which is every production call: only the process's own dir.
 *
 * {@link listRunCandidates} dedupes with the first base winning, so an order two
 * callers disagree about is a record one caller sees and the other does not — and
 * that is exactly the split that would make a delegating worker look finished to
 * its parent while looking waiting to itself. The parent calls this with its own
 * agent dir; a child calls it with the dir it would spawn into. Same function,
 * same answer, by construction.
 */
// `otherRunsDir` has no production caller today — one agent dir means the
// default is every base — but it stays for a future foreign-base caller, and
// the two-base ordering above is what its tests pin.
export function runDirBasesOf(ownRunsDir: string, otherRunsDir: string = ownRunsDir): string[] {
	return ownRunsDir === otherRunsDir ? [ownRunsDir] : [ownRunsDir, otherRunsDir];
}

/**
 * An `agent` name reduced to what a name is allowed to look like.
 *
 * Every field of a {@link RunRecord} came out of a world-writable directory, and
 * this one is model-supplied at spawn. It is about to be printed into another
 * model's context (the spawns block, the child's own refusal), so anything
 * outside the id shape prints as `"?"`: the text still says how many runs are
 * pending and which ids they are, which is all it exists to say. A run *id* needs
 * no such guard — {@link listRunCandidates} only returns names that already match
 * `COMPATIBLE_RUN_ID_PATTERN`.
 */
export function printableAgent(agent: unknown): string {
	return typeof agent === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(agent) ? agent : "?";
}

/** What {@link hasRunId} proves about a parsed value: it carries a `runId`. */
export type RunIdBearing = { runId: string };

/**
 * Does this parsed JSON carry a usable `runId`? The load and adoption guard.
 *
 * The registry is rebuilt by reading every `meta.json` on disk, where a record
 * can be truncated (the parent crashed mid-spawn) or predate a field. Only
 * `runId` is load-bearing for keying the registry, so a record with a missing
 * or unrecognised `status` still loads. A present non-string
 * `healthCheckOf` is ignored (treated as absent) rather than record-fatal:
 * the reading sites in index.ts guard with `typeof rec.healthCheckOf ===
 * "string"` checks, so a corrupted value cannot key a bogus registry entry.
 *
 * It narrows to {@link RunIdBearing} and nothing more: every other field is
 * unvalidated *by design*, so a caller that needs a {@link RunRecord} widens at
 * the load boundary through {@link asRunRecord} and keeps its own `typeof`
 * guards where it reads each field.
 */
export function hasRunId(value: unknown): value is RunIdBearing {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { runId?: unknown }).runId === "string"
	);
}

/**
 * Widen a {@link RunIdBearing} read from disk to a {@link RunRecord}: the one
 * deliberate unvalidated cast in the extension, applied where a record enters
 * the process from the world-writable run dir. Readers keep their own `typeof`
 * guards on every field they consult; a reader that *renders* `status` must
 * gate with {@link isRunRecord} instead of widening through this.
 */
export function asRunRecord(value: RunIdBearing): RunRecord {
	return value as RunRecord;
}

/**
 * Is this parsed JSON a {@link RunRecord} whose `status` is one of
 * {@link RUN_STATUSES}? The strict reader guard: a reader that renders the
 * status (the kanban board) must not trust an unrecognised one. Loading and
 * adoption use {@link hasRunId}, which does not look at `status`.
 */
export function isRunRecord(value: unknown): value is RunRecord {
	return hasRunId(value) && isRunStatus((value as { status?: unknown }).status);
}

/** One child → orchestrator message, one JSON object per line of the log. */
export interface ChildReport {
	/** When it was written (ms), for ordering. */
	at: number;
	message: string;
}

/**
 * Serialise one report as a line for {@link reportsPath}.
 *
 * The trailing newline is part of the format, not the caller's business: the log
 * is append-only from a process that may die mid-write, and the reader drops a
 * partial final line.
 */
export function formatReportLine(message: string, at: number = Date.now()): string {
	return `${JSON.stringify({ at, message } satisfies ChildReport)}\n`;
}

/**
 * Parse one line of {@link reportsPath}, or `undefined` if it is not a report.
 *
 * Tolerates the partial final line of a log being appended to as it is read, and
 * defaults a missing `at` to 0 so an old or truncated record still orders.
 */
export function parseReportLine(line: string): ChildReport | undefined {
	if (!line.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		typeof (parsed as { message?: unknown }).message !== "string"
	) {
		return undefined;
	}
	const rec = parsed as { at?: unknown; message: string };
	return {
		at: typeof rec.at === "number" ? rec.at : 0,
		message: rec.message,
	};
}

/** The completion sidecar's contents. */
export interface ExitSidecar {
	type: "done";
	at: number;
}

/**
 * Serialise the completion sidecar.
 *
 * The sidecar says *when* a run finished, never what it concluded: the child's
 * transcript already carries the answer, and duplicating it here would put a
 * size limit on something that is already on disk in full.
 */
export function formatExitSidecar(at: number = Date.now()): string {
	return JSON.stringify({ type: "done", at } satisfies ExitSidecar);
}

// ---------------------------------------------------------------------------
// The wake notice: child → orchestrator, carried as a prompt
// ---------------------------------------------------------------------------

/**
 * What a child is telling its orchestrator.
 *
 * - `report` — a mid-run message; the child keeps working.
 * - `done` — the child finished and is shutting down.
 * - `stalled` — a one-shot phase-overrun signal (a stream, or one tool call,
 *   that has gone quiet past its threshold). It is *not* a direct orchestrator
 *   briefing: the parent consumes it and spawns a health check, and that health
 *   check is what actually briefs the orchestrator.
 */
export type NoticeKind = "report" | "done" | "stalled";

/**
 * The reroute annotation of a notice whose parent pane was gone: the original
 * parent it was addressed to, and the ancestor that received it. Present only
 * on a notice the child's delivery walker re-routed (`child-done.ts`).
 */
export interface NoticeReroute {
	/** The original parent's agent name. */
	parentAgent: string;
	/** The original parent's run id. */
	parentRunId: string;
	/**
	 * The surviving ancestor that received the notice, human-readable:
	 * `orchestrator` for the root, or `agent runId`.
	 */
	deliveredTo: string;
}

/** A parsed wake notice. */
export interface Notice {
	runId: string;
	agent: string;
	kind: NoticeKind;
	/** The message body; empty for a bare `done`. */
	text: string;
	/** Set when the notice was re-routed to a surviving ancestor. */
	reroute?: NoticeReroute;
}

/**
 * Serialise a notice for `herdr agent prompt`.
 *
 * This is the *only* way a child reaches a sleeping orchestrator, so the
 * grammar is spelled here rather than at either end: the child formats a
 * notice, and the parent's input hook re-parses it out of its own TUI input.
 * A writer and a reader that cannot disagree is the whole point of this module.
 *
 * The prefix is what lets the orchestrator tell a child's message apart from a
 * human's — the parent swallows anything matching this shape, so a shape that
 * drifted would surface as the orchestrator eating the user's typing.
 */
export function formatNotice(
	runId: string,
	agent: string,
	kind: NoticeKind,
	message = "",
	reroute?: NoticeReroute,
): string {
	const head = `[subagent ${runId} (${agent}) ${kind}]`;
	if (!reroute) return message ? `${head} ${message}` : head;
	const marker = rerouteMarker(reroute);
	return message ? `${head} ${marker} ${message}` : `${head} ${marker}`;
}

/**
 * The reroute marker {@link formatNotice} prepends to the body.
 *
 * Spelled here — not inside `formatNotice` — because the receiver can have to
 * reconstitute it: a marker the receiver decides to treat as ordinary text (a
 * direct delivery whose body happens to carry the marker shape) must come back
 * out of the briefing byte-for-byte the way the child's model typed it, and a
 * second spelling of the marker in the receiver is the drift this module
 * exists to prevent.
 */
export function rerouteMarker(r: NoticeReroute): string {
	return (
		`[rerouted: addressed to parent ${r.parentAgent} ${r.parentRunId}, ` +
		`which has finished; delivered to ancestor ${r.deliveredTo}]`
	);
}

/**
 * The shape {@link formatNotice} produces.
 *
 * Deliberately strict on current eight-hex and legacy four-hex ids, plus herdr's agent-name
 * rule): the parent *swallows* every input that matches, so a loose pattern
 * would silently eat a human's message that happened to start with a bracket.
 */
const NOTICE_RE = new RegExp(
	String.raw`^\[subagent (${COMPATIBLE_RUN_ID_SOURCE}) \(([a-z][a-z0-9_-]{0,31})\) (report|done|stalled)\][ \t]?([\s\S]*)$`,
);

/**
 * The reroute marker {@link formatNotice} prepends to the body.
 *
 * Applied only to the body of a notice that already matched {@link NOTICE_RE} —
 * the marker alone is not a notice, and widening `NOTICE_RE` to carry it is
 * the anti-pattern this split exists to avoid (a marker in a human's message
 * must not make the input hook swallow the input).
 */
const REROUTE_RE = new RegExp(
	String.raw`^\[rerouted: addressed to parent ([a-z][a-z0-9_-]{0,31}) (${COMPATIBLE_RUN_ID_SOURCE}), which has finished; delivered to ancestor (orchestrator|[a-z][a-z0-9_-]{0,31} ${COMPATIBLE_RUN_ID_SOURCE})\][ \t]?([\s\S]*)$`,
);

/**
 * Prefix of the inert hex-encoded envelope a root-hop `pane run` fallback
 * carries instead of the bare notice. The hex payload contains no shell
 * metacharacters, so the notice reaches the pane as inert text; the parent
 * decodes it exactly once through {@link parseNotice}.
 */
export const PANE_NOTICE_PREFIX = ": subagent-hex-v1:";

/** Encode a notice as a {@link PANE_NOTICE_PREFIX} envelope of lowercase UTF-8 hex. */
export function encodePaneNotice(notice: string): string {
	return PANE_NOTICE_PREFIX + Buffer.from(notice, "utf8").toString("hex");
}


/**
 * Parse one wake notice, or `undefined` when the text is not one.
 *
 * `undefined` is the safe answer: the caller passes the input through to the
 * agent untouched, so a human typing something bracket-shaped is never lost.
 *
 * @param text - Raw input text as it arrived in the orchestrator's session.
 */
/** Decode the hex envelope once, or report that there is no envelope / a malformed one. */
function decodePaneEnvelope(trimmed: string): { status: "plain" } | { status: "malformed" } | { status: "decoded"; text: string } {
	if (!trimmed.startsWith(PANE_NOTICE_PREFIX)) return { status: "plain" };
	const hex = trimmed.slice(PANE_NOTICE_PREFIX.length);
	if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return { status: "malformed" };
	const decoded = Buffer.from(hex, "hex").toString("utf8");
	if (Buffer.from(decoded, "utf8").toString("hex") !== hex) return { status: "malformed" };
	return { status: "decoded", text: decoded };
}

/** Parse an ordinary (non-pointer) notice body, or `undefined`. */
function parseOrdinaryNotice(candidate: string): Notice | undefined {
	const m = NOTICE_RE.exec(candidate.trim());
	if (!m) return undefined;
	const reroute = REROUTE_RE.exec(m[4]);
	if (reroute) {
		return {
			runId: m[1],
			agent: m[2],
			kind: m[3] as NoticeKind,
			text: reroute[4].trim(),
			reroute: { parentAgent: reroute[1], parentRunId: reroute[2], deliveredTo: reroute[3] },
		};
	}
	return { runId: m[1], agent: m[2], kind: m[3] as NoticeKind, text: m[4].trim() };
}

export function parseNotice(text: string): Notice | undefined {
	const incoming = parseIncomingNotice(text);
	return incoming.kind === "notice" ? incoming.notice : undefined;
}

/** Prefix of a disk-backed plan pointer: the compact stand-in for a large plan notice. */
export const PLAN_POINTER_PREFIX = ": subagent-plan-pointer-v1:";

/** Raw byte cap for a formatted plan pointer, so the no-reroute form fits the smallest (darwin) encoded budget. */
export const PLAN_POINTER_MAX_BYTES = 240;

/** A disk-backed pointer to one report in a run's `reports.jsonl`. */
export interface PlanPointer {
	runId: string;
	nonce: string;
	at: number;
	hash: string;
	reroute?: NoticeReroute;
}

function parsePlanPointerValue(value: unknown): PlanPointer | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const keys = Object.keys(value);
	if (keys.length < 4 || keys.length > 5) return undefined;
	for (const k of keys) if (k !== "runId" && k !== "nonce" && k !== "at" && k !== "hash" && k !== "reroute") return undefined;
	const v = value as Record<string, unknown>;
	if (typeof v.runId !== "string" || !COMPATIBLE_RUN_ID_PATTERN.test(v.runId)) return undefined;
	if (!isReplyNonce(v.nonce)) return undefined;
	if (typeof v.at !== "number" || !Number.isSafeInteger(v.at) || v.at <= 0) return undefined;
	if (typeof v.hash !== "string" || !/^[0-9a-f]{64}$/.test(v.hash)) return undefined;
	if (v.reroute !== undefined) {
		const r = v.reroute;
		if (typeof r !== "object" || r === null || Array.isArray(r)) return undefined;
		const rk = Object.keys(r);
		if (rk.length !== 3 || !rk.includes("parentAgent") || !rk.includes("parentRunId") || !rk.includes("deliveredTo")) return undefined;
		const rr = r as Record<string, unknown>;
		if (typeof rr.parentAgent !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(rr.parentAgent)) return undefined;
		if (typeof rr.parentRunId !== "string" || !COMPATIBLE_RUN_ID_PATTERN.test(rr.parentRunId)) return undefined;
		if (rr.deliveredTo !== "orchestrator") return undefined;
		return { runId: v.runId, nonce: v.nonce, at: v.at, hash: v.hash, reroute: { parentAgent: rr.parentAgent, parentRunId: rr.parentRunId, deliveredTo: "orchestrator" } };
	}
	return { runId: v.runId, nonce: v.nonce, at: v.at, hash: v.hash };
}

function parsePlanPointerBody(body: string): PlanPointer | undefined {
	let parsed: unknown;
	try { parsed = JSON.parse(body); } catch { return undefined; }
	return parsePlanPointerValue(parsed);
}

/** Format a plan pointer as strict JSON under {@link PLAN_POINTER_PREFIX}, or `undefined` when invalid or over the byte cap. */
export function formatPlanPointer(pointer: unknown): string | undefined {
	const validated = parsePlanPointerValue(pointer);
	if (!validated) return undefined;
	const text = PLAN_POINTER_PREFIX + JSON.stringify(validated);
	return Buffer.byteLength(text, "utf8") <= PLAN_POINTER_MAX_BYTES ? text : undefined;
}

/** SHA-256 over the exact UTF-8 bytes of a report message, before any trimming. */
export function planBodyHash(message: string): string {
	return createHash("sha256").update(message, "utf8").digest("hex");
}

export type IncomingNotice =
	| { kind: "notice"; notice: Notice }
	| { kind: "plan-pointer"; pointer: PlanPointer }
	| { kind: "invalid-plan-pointer" }
	| { kind: "not-a-notice" };

/** Decode one incoming input text: ordinary notice, plan pointer, invalid pointer, or not a notice. */
export function parseIncomingNotice(text: string): IncomingNotice {
	const trimmed = text.trim();
	const decoded = decodePaneEnvelope(trimmed);
	if (decoded.status === "malformed") return { kind: "not-a-notice" };
	const candidate = decoded.status === "decoded" ? decoded.text : trimmed;
	if (decoded.status === "decoded" && candidate.startsWith(PLAN_POINTER_PREFIX)) {
		const pointer = parsePlanPointerBody(candidate.slice(PLAN_POINTER_PREFIX.length));
		return pointer ? { kind: "plan-pointer", pointer } : { kind: "invalid-plan-pointer" };
	}
	const notice = parseOrdinaryNotice(candidate);
	return notice ? { kind: "notice", notice } : { kind: "not-a-notice" };
}

/** Read the highest-index report matching a plan pointer's `at` and body hash, from a bounded tail. */
export function readPlanPointerReport(runDirPath: string, pointer: PlanPointer): ChildReport | undefined {
	const validated = parsePlanPointerValue(pointer);
	if (!validated) return undefined;
	if (basename(runDirPath) !== validated.runId || !isRealDirectory(runDirPath)) return undefined;
	const O_RDONLY = FS_CONSTANTS.O_RDONLY;
	const O_NOFOLLOW = FS_CONSTANTS.O_NOFOLLOW;
	const O_NONBLOCK = FS_CONSTANTS.O_NONBLOCK;
	if (O_RDONLY === undefined || O_NOFOLLOW === undefined || O_NONBLOCK === undefined) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(reportsPath(runDirPath), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
		const st = fstatSync(fd);
		if (!st.isFile()) return undefined;
		const TAIL_BYTES = 1024 * 1024;
		const start = st.size > TAIL_BYTES ? st.size - TAIL_BYTES : 0;
		const length = st.size - start;
		if (length <= 0) return undefined;
		const buf = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const n = readSync(fd, buf, read, length - read, start + read);
			if (n <= 0) break;
			read += n;
		}
		let text = buf.toString("utf8", 0, read);
		if (start > 0) {
			const preceding = Buffer.alloc(1);
			const precedingRead = readSync(fd, preceding, 0, 1, start - 1);
			if (precedingRead !== 1) return undefined;
			if (preceding[0] !== 10) {
				const firstNewline = text.indexOf("\n");
				if (firstNewline < 0) return undefined;
				text = text.slice(firstNewline + 1);
			}
		}
		let found: ChildReport | undefined;
		for (const line of text.split("\n")) {
			const report = parseReportLine(line);
			if (report && report.at === validated.at && planBodyHash(report.message) === validated.hash) found = report;
		}
		return found;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
	}
}

// ---------------------------------------------------------------------------
// The ancestry chain: what a parent stamps into its child
// ---------------------------------------------------------------------------

/**
 * The env var carrying the delegation ancestry: each ancestor process's pane,
 * run id, and agent, nearest first, `pane|runId|agent` per entry, entries
 * joined by `;`.
 *
 * Stamped by processes, never read from model output — the same rule as
 * `PI_SUBAGENT_LINEAGE` (`../lib/agents.ts`): the parent writes it, the child
 * reads it one process later, so nothing a model says can forge its own
 * ancestry.
 *
 * The delimiters: `;` separates entries because a pane id carries `:` (and an
 * agent name may carry `-`/`_`), and `|` separates fields because none of the
 * three fields may contain it. `PI_SUBAGENT_LINEAGE` owns `,` in
 * `../lib/agents.ts` (`parseLineage`), so the two chains cannot be conflated
 * by a reader that splits on the wrong byte.
 *
 * This lives in `rundir.ts` — not in `../lib/agents.ts` beside the lineage —
 * because both halves of *this* module read it (the parent stamps it via
 * `lib.ts`, the child walks it in `child-done.ts`), and `dynamic-prompt.ts`
 * does not need it.
 */
export const ANCESTRY_ENV = "PI_SUBAGENT_ANCESTRY";

/** The parsed chain's bound: the delivery route has at most this many hops plus the parent. */
export const MAX_ANCESTRY = 8;

/** One link in the ancestry chain, nearest ancestor first. */
export interface AncestorEntry {
	/** The ancestor process's herdr pane id. */
	pane: string;
	/** Its run id; `""` for the human's orchestrator (which has no run). */
	runId: string;
	/** Its agent name; `""` for the human's orchestrator. */
	agent: string;
}

/** Serialise an ancestry chain for {@link ANCESTRY_ENV}. */
export function formatAncestry(entries: readonly AncestorEntry[]): string {
	return entries.map((e) => `${e.pane}|${e.runId}|${e.agent}`).join(";");
}

/**
 * Parse an {@link ANCESTRY_ENV} value, dropping malformed entries and
 * truncating to {@link MAX_ANCESTRY}.
 *
 * An entry is well-formed when its pane matches herdr's pane-id alphabet and
 * its runId/agent pair is either both empty (the human's orchestrator) or a
 * valid run id plus a valid agent name. Anything else is dropped rather than
 * fatal: a chain that cannot be read is no chain, and the child then behaves
 * exactly as one whose parent stamped nothing.
 */
export function parseAncestry(raw: string | undefined): AncestorEntry[] {
	if (!raw) return [];
	const out: AncestorEntry[] = [];
	for (const entry of raw.split(";")) {
		if (!entry) continue;
		const [pane, runId, agent] = entry.split("|");
		if (pane === undefined || !/^[A-Za-z0-9:._-]+$/.test(pane)) continue;
		const r = runId ?? "";
		const a = agent ?? "";
		if (r === "" && a === "") {
			out.push({ pane, runId: "", agent: "" });
		} else if (COMPATIBLE_RUN_ID_PATTERN.test(r) && /^[a-z][a-z0-9_-]{0,31}$/.test(a)) {
			out.push({ pane, runId: r, agent: a });
		}
	}
	return out.slice(0, MAX_ANCESTRY);
}

/** The human-facing name of a chain entry: `orchestrator`, or `agent runId`. */
export function ancestorLabel(e: AncestorEntry): string {
	return e.runId === "" ? "orchestrator" : `${e.agent} ${e.runId}`;
}

/** Env var carrying the per-ancestor ephemeral Ed25519 public keys, alongside {@link ANCESTRY_ENV}. */
export const REPLY_KEYS_ENV = "PI_SUBAGENT_REPLY_KEYS";

/** One ancestor's reply-signing public key, stamped with its identity. */
export interface ReplyKeyEntry {
	pane: string;
	runId: string;
	agent: string;
	/** Lowercase hex of the 32-byte raw Ed25519 public key. */
	publicKey: string;
}

export function isReplyPublicKey(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function formatReplyKeys(entries: readonly ReplyKeyEntry[]): string {
	return entries.map((e) => `${e.pane}|${e.runId}|${e.agent}|${e.publicKey}`).join(";");
}

/** Parse {@link REPLY_KEYS_ENV}, dropping malformed entries and truncating to {@link MAX_ANCESTRY}. */
export function parseReplyKeys(raw: string | undefined): ReplyKeyEntry[] {
	if (!raw) return [];
	const out: ReplyKeyEntry[] = [];
	for (const entry of raw.split(";")) {
		if (!entry) continue;
		const [pane, runId, agent, publicKey] = entry.split("|");
		if (pane === undefined || !/^[A-Za-z0-9:._-]+$/.test(pane)) continue;
		const r = runId ?? "";
		const a = agent ?? "";
		const k = publicKey ?? "";
		if (!isReplyPublicKey(k)) continue;
		if (r === "" && a === "") {
			out.push({ pane, runId: "", agent: "", publicKey: k });
		} else if (COMPATIBLE_RUN_ID_PATTERN.test(r) && /^[a-z][a-z0-9_-]{0,31}$/.test(a)) {
			out.push({ pane, runId: r, agent: a, publicKey: k });
		}
	}
	return out.slice(0, MAX_ANCESTRY);
}

/** The exactly-one key entry for `(pane, runId)`, or `undefined` when absent or ambiguous. */
export function findReplyKey(keys: readonly ReplyKeyEntry[], pane: string, runId: string): ReplyKeyEntry | undefined {
	const matches = keys.filter((k) => k.pane === pane && k.runId === runId);
	return matches.length === 1 ? matches[0] : undefined;
}

/** A fresh 128-bit CSPRNG nonce, as 32 lowercase hex chars, for one reply-wait hold. */
export function makeReplyNonce(): string {
	return randomBytes(16).toString("hex");
}

export function isReplyNonce(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/**
 * An ephemeral per-process reply-signing keypair. The private key is a
 * {@link KeyObject} held only in RAM by the owning process: it is never
 * serialised into env, files, or directives. Only {@link ReplyKeyEntry.publicKey}
 * crosses to children.
 */
export interface ReplyKeyPair {
	privateKey: KeyObject;
	publicKey: string;
}

export function generateReplyKeyPair(): ReplyKeyPair {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	// `export` with `format: "der"` for the public key yields the SPKI prefix
	// plus the 32-byte raw key; the raw key is the last 32 bytes.
	const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
	return { privateKey, publicKey: der.subarray(der.length - 32).toString("hex") };
}

/**
 * The `globalThis` slot for the process reply keypair. Keyed by a
 * `Symbol.for` so every module instance loaded in one OS process — including
 * an extension reload, which re-evaluates `index.ts` — sees the same cache
 * entry and therefore the same key. A real process restart starts with an
 * empty `globalThis` and mints a fresh key, which is what rotates
 * `targetPublicKey` stamps. The private key never leaves RAM: the cache
 * lives only in this process's heap.
 */
export const PROCESS_REPLY_KEYPAIR_KEY: symbol = Symbol.for("pi.subagent-herdr.replyKeyPair");

/**
 * The process-wide reply-signing keypair, minted on first use and then
 * cached on `globalThis` (see {@link PROCESS_REPLY_KEYPAIR_KEY}). Repeated
 * calls — and reloaded module instances — return the identical keypair;
 * clearing the cache slot is the only way to get a new key in-process, and
 * a new OS process always starts uncached.
 */
export function processReplyKeyPair(): ReplyKeyPair {
	const cache = globalThis as unknown as Record<symbol, ReplyKeyPair | undefined>;
	const cached = cache[PROCESS_REPLY_KEYPAIR_KEY];
	if (cached !== undefined && typeof cached === "object" && isReplyPublicKey(cached.publicKey) && cached.privateKey instanceof KeyObject && cached.privateKey.type === "private") {
		return cached;
	}
	const fresh = generateReplyKeyPair();
	cache[PROCESS_REPLY_KEYPAIR_KEY] = fresh;
	return fresh;
}

const ED25519_SPKI_DER_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function ed25519PublicKeyFromHex(hex: string): KeyObject | undefined {
	if (!isReplyPublicKey(hex)) return undefined;
	try {
		return createPublicKey({ key: Buffer.concat([ED25519_SPKI_DER_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
	} catch {
		return undefined;
	}
}


// ---------------------------------------------------------------------------
// The answer contract: what counts as a finished subagent's answer
// ---------------------------------------------------------------------------

/**
 * Does this agent's own system prompt put its answer under a `<result>`
 * contract?
 *
 * Every agent in `agent/agents/` ends its prompt with "Only what is inside
 * `<result>` reaches the orchestrator", but an agent shipped by a skill
 * (`skills/*​/agents/*.md`) need not, and a future one need not either. So the
 * requirement is *read off the prompt the child was actually launched with*
 * rather than hardcoded here or declared twice in frontmatter: an agent that
 * never mentions the tag is held to the weaker rule, and one that does is held
 * to its own stated contract.
 *
 * @param systemPrompt - The child's composed prompt (`systemPromptPath`), or
 *   `undefined` when it cannot be read.
 */
export function requiresResultBlock(systemPrompt: string | undefined): boolean {
	return !!systemPrompt && systemPrompt.includes("<result>");
}

/**
 * One content part of an assistant message, as little as these rules need.
 *
 * Deliberately structural rather than imported from pi: this module is the
 * parent/child seam and the child reads its own live session while the parent
 * reads JSONL off disk, so the shape has to be described once, here, for both.
 */
export interface VisiblePart {
	type?: string;
	text?: string;
}

/**
 * The visible text of an assistant message: `text` parts only, joined.
 *
 * Lives here, with the predicate that consumes it, because *what text is fed
 * to the rule* is as much of the contract as the rule itself. It was briefly
 * implemented twice — once in `child-done.ts` for the live session, once in
 * `lib.ts` for the transcript — and the two had already diverged on string
 * `content` before they were merged, which is precisely the drift the
 * "one parser per format" convention exists to stop: the child could have
 * passed its gate on a message the parent then read as unanswered.
 *
 * Thinking is excluded, and that exclusion is the point. A report composed
 * inside reasoning is invisible to the orchestrator, however complete it looks
 * in the child's own pane.
 */
export function visibleTextOf(message: { content?: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part): part is VisiblePart =>
				!!part &&
				typeof part === "object" &&
				(part as VisiblePart).type === "text" &&
				typeof (part as VisiblePart).text === "string",
		)
		.map((part) => part.text as string)
		.join("\n")
		.trim();
}

/**
 * Does this text carry a complete `<result>` element?
 *
 * The pair is what matters, in order. A model that opened the tag and ran out
 * of output has not delivered a report, and neither has one that wrote the
 * closing tag first — both looked like success to a bare `includes("<result>")`.
 */
export function hasResultBlock(text: string): boolean {
	return /<result>[\s\S]*?<\/result>/.test(text);
}

/**
 * Is this text an answer the orchestrator can actually use?
 *
 * This is the single rule both halves of the handshake apply: the child gates
 * its own completion on it (`child-done.ts`) and the parent decides what to
 * surface with it (`lib.ts`). It lives here, beside the paths and the notice
 * grammar, because it spans the same process seam — and because the two halves
 * disagreeing about what "finished" means is exactly how an answer goes
 * missing. Nine of thirty-seven recorded `explorer` runs ended with the report
 * stranded in a tool argument, in the model's thinking, or nowhere at all,
 * while both ends believed the run had succeeded.
 *
 * Thinking is never passed in: reasoning is not visible to the orchestrator, so
 * a `<result>` composed there is not an answer no matter how complete it is.
 *
 * @param text - Candidate answer text, already extracted from visible content.
 * @param systemPrompt - The child's composed prompt, for {@link requiresResultBlock}.
 */
export function qualifiesAsAnswer(text: string, systemPrompt: string | undefined): boolean {
	if (!text.trim()) return false;
	return requiresResultBlock(systemPrompt) ? hasResultBlock(text) : true;
}

/**
 * Minimum length for a stranded payload to be worth surfacing as a report.
 *
 * Set from the real cases: the three recorded runs that handed their write-up
 * to the tool passed 7.5 KB, 9.2 KB and 17.4 KB, while the filler lines they
 * left as their visible "answer" were 48, 62 and 63 characters. Anything in
 * between is not a judgement this function can make well, so the bar sits far
 * above the filler and far below the reports.
 */
export const SUBSTANTIAL_ANSWER_CHARS = 400;

/**
 * The cap on the transcript tail a completion-evidence read may take.
 *
 * The completion boundary (the `subagent_done` call, or the last assistant
 * message) sits at the end of a finished run's transcript, so a bounded tail
 * is enough to find a clean answer — and the read can sit on a serialized
 * path (the wake path's parent proof, the board's ladder) where a
 * multi-megabyte whole-file read would block every briefing. Two readers
 * bound at the same 4 MB and share this one name so they cannot drift: the
 * wake path's evidence read (`index.ts`) and the kanban board's ladder top
 * rung (`kanban/runs.ts`). Measured 2026-10-30 over the recorded corpus
 * (554 run dirs, 546 session transcripts — `2026*.jsonl`, not the `*.jsonl` glob, which counts the `reports.jsonl` sidecars), each quantity labelled: max transcript
 * 7.90 MB (file size, not the gating quantity), p90 transcript ~1.0 MB,
 * largest single line 985 KiB (1,008,398 B), max gap from EOF to a todo snapshot's line
 * start 2.67 MiB (~2.7 MB) — the gap, not the size, is what the cap gates.
 * Every transcript past the cap carries a `.exit` sidecar and keeps its
 * completion boundary inside the last 4 MB, so the cap is safe today.
 */
export const EVIDENCE_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Is this *salvaged* text worth showing the orchestrator?
 *
 * Deliberately weaker than {@link qualifiesAsAnswer}, and only ever applied
 * after the fact, to text the child already committed somewhere unintended.
 * The distinction matters because the two questions are different:
 *
 * - The **gate** asks "may this run finish?", while the child can still fix it.
 *   There it must be strict, or the contract is not a contract.
 * - **Salvage** asks "is there anything here worth forwarding?", once the run
 *   is over and the alternative is `(no final answer in transcript)`.
 *
 * Measured against the real failures, strictness here would discard every one:
 * all three reports handed to `subagent_done` were truncated mid-document (the
 * model spent its output budget on an argument it should not have been writing)
 * or carried no tags at all, so none has a closing `</result>`. A 17 KB map
 * with a missing tag is still the recon the orchestrator asked for.
 *
 * So: a complete `<result>` always qualifies, and so does any substantial
 * text. A short line never does — that is the filler this whole fix exists to
 * stop being mistaken for an answer.
 *
 * Length is the only extra signal, deliberately. Requiring even an *opening*
 * `<result>` was tried and measured against the real runs: it would have thrown
 * away sub-c459 (7.5 KB) and sub-e987 (9.2 KB), which carried no tags at all.
 * The tag tells you the model remembered the format; it does not tell you
 * whether there is a report, and the report is what the orchestrator needs.
 */
export function qualifiesAsSalvage(text: string, systemPrompt: string | undefined): boolean {
	if (qualifiesAsAnswer(text, systemPrompt)) return true;
	return text.trim().length >= SUBSTANTIAL_ANSWER_CHARS;
}

// ---------------------------------------------------------------------------
// The enforcement pause marker: a broken rule pauses a subagent until fixed
// ---------------------------------------------------------------------------

/** Name of the marker file a subagent writes when an enforcement rule errors. */
export const ENFORCEMENT_PAUSED_FILE = "enforcement-paused.json";

/** One broken enforcement rule that has paused a subagent run. */
export interface EnforcementPausedEntry {
	readonly ruleId: string;
	readonly scope: "global" | "project";
	readonly rulePath: string;
	readonly error: string;
	readonly toolName: string;
	readonly pausedAt: number;
}

/** The marker's contents: `{ paused: [...] }`. */
export interface EnforcementPausedState {
	readonly paused: readonly EnforcementPausedEntry[];
}

/** Path to the pause marker inside a run directory. */
export function enforcementPausedPath(runDirPath: string): string {
	return join(runDirPath, ENFORCEMENT_PAUSED_FILE);
}

/** Is this parsed item a well-formed {@link EnforcementPausedEntry}? */
function isPausedEntry(value: unknown): value is EnforcementPausedEntry {
	if (typeof value !== "object" || value === null) return false;
	const e = value as Record<string, unknown>;
	return (
		typeof e.ruleId === "string" &&
		e.ruleId.length > 0 &&
		(e.scope === "global" || e.scope === "project") &&
		typeof e.rulePath === "string" &&
		e.rulePath.length > 0 &&
		typeof e.error === "string" &&
		e.error.length > 0 &&
		typeof e.toolName === "string" &&
		e.toolName.length > 0 &&
		typeof e.pausedAt === "number" &&
		Number.isFinite(e.pausedAt)
	);
}

/**
 * Read the pause marker. Missing, corrupt, or malformed state is
 * `{ paused: [] }`; malformed items are filtered out so a torn write or a
 * partially bad list never wedges a child permanently.
 */
export function readEnforcementPaused(runDirPath: string): EnforcementPausedState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readRealFile(enforcementPausedPath(runDirPath), dirname(runDirPath)).toString("utf-8"));
	} catch {
		return { paused: [] };
	}
	if (typeof parsed !== "object" || parsed === null) return { paused: [] };
	const paused = (parsed as { paused?: unknown }).paused;
	if (!Array.isArray(paused)) return { paused: [] };
	return { paused: paused.filter(isPausedEntry) };
}

/**
 * The pause marker's temp-name state: a per-process nonce plus a monotonic
 * sequence, so two writes in the same millisecond — and two processes that
 * reuse a pid — never share a temp name. The reset seam lets a test pin the
 * name exactly.
 */
let pauseTempNonce = randomNonce();
let pauseTempSeq = 0;

function randomNonce(): string {
	return randomBytes(4).toString("hex");
}

function nextPauseTempPath(path: string): string {
	pauseTempSeq += 1;
	return `${path}.${pauseTempNonce}.${pauseTempSeq}.tmp`;
}

/**
 * Test-only: reset the nonce and the sequence so the next temp names are
 * predictable (`<marker>.<nonce>.<seq>.tmp`, seq restarting at 1).
 */
export function resetEnforcementPausedTemp(nonce: string = randomNonce()): void {
	pauseTempNonce = nonce;
	pauseTempSeq = 0;
}

/**
 * Write the pause marker atomically (temp file + rename). An empty list
 * deletes the marker instead of writing `{ paused: [] }`. On Windows a rename
 * over an existing destination fails with EPERM, so an EPERM rename removes
 * the old marker best-effort and retries the rename once; any other rename
 * failure (EACCES, …) is not retried and the old marker survives. fs errors
 * throw so callers report them loudly; the temp file is removed best-effort
 * when the write or the rename fails, and the original failure is preserved.
 */
export function writeEnforcementPaused(
	runDirPath: string,
	state: EnforcementPausedState,
): void {
	const path = enforcementPausedPath(runDirPath);
	if (state.paused.length === 0) {
		removeRealFile(path, dirname(runDirPath));
		return;
	}
	const tmp = nextPauseTempPath(path);
	try {
		writeRunArtifact(dirname(tmp), tmp, JSON.stringify(state, null, 2));
		try {
			renameSync(tmp, path);
		} catch (err) {
			// Windows: rename over an existing destination fails with EPERM.
			// Remove the old marker best-effort and retry the rename once; a
			// non-EPERM failure is not retried and propagates unchanged.
			if (!isEperm(err)) throw err;
			try {
				removeRealFile(path, dirname(runDirPath));
			} catch {
				// Best-effort; the retry below reports the real failure.
			}
			renameSync(tmp, path);
		}
	} catch (err) {
		try {
			removeRealFile(tmp, dirname(tmp));
		} catch {
			// Best-effort cleanup; preserve the original failure.
		}
		throw err;
	}
}

/** Is `err` the Windows rename-over-existing-destination failure? */
function isEperm(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "EPERM";
}

/**
 * Record one broken rule, keyed by canonical `rulePath`. Identical
 * `(rulePath, error)` is a no-op; a changed error updates in place; a new
 * path appends. Always atomic.
 */
export function recordEnforcementPause(
	runDirPath: string,
	entry: EnforcementPausedEntry,
): { state: EnforcementPausedState; added: boolean } {
	const current = readEnforcementPaused(runDirPath);
	const index = current.paused.findIndex((e) => e.rulePath === entry.rulePath);
	if (index !== -1) {
		const existing = current.paused[index];
		if (existing.error === entry.error) {
			return { state: current, added: false };
		}
		const paused = current.paused.slice();
		paused[index] = entry;
		const state: EnforcementPausedState = { paused };
		writeEnforcementPaused(runDirPath, state);
		return { state, added: true };
	}
	const state: EnforcementPausedState = { paused: [...current.paused, entry] };
	writeEnforcementPaused(runDirPath, state);
	return { state, added: true };
}

/**
 * Remove every entry whose `rulePath === canonicalRulePath`. A non-matching
 * path leaves the file untouched. A non-empty remainder is written back; an
 * empty remainder deletes the marker. fs write/unlink errors throw.
 */
export function removeEnforcementPauseByPath(
	runDirPath: string,
	canonicalRulePath: string,
): { matched: boolean; remaining: readonly EnforcementPausedEntry[]; cleared: boolean } {
	const current = readEnforcementPaused(runDirPath);
	const remaining = current.paused.filter((e) => e.rulePath !== canonicalRulePath);
	if (remaining.length === current.paused.length) {
		return { matched: false, remaining: current.paused, cleared: false };
	}
	if (remaining.length > 0) {
		writeEnforcementPaused(runDirPath, { paused: remaining });
		return { matched: true, remaining, cleared: false };
	}
	writeEnforcementPaused(runDirPath, { paused: [] });
	return { matched: true, remaining: [], cleared: true };
}

// ---------------------------------------------------------------------------
// The run-hold marker: a bounded wait for a human or a peer
// ---------------------------------------------------------------------------

/** Name of the marker file holding a run's active holds. */
export const RUN_HOLD_FILE = "run-hold.json";

/** What a hold is waiting on. */
export type RunHoldKind = "plan-review" | "reply-wait" | "async-wait";

/** Whose answer a hold is waiting on. */
export type RunHoldTarget = "orchestrator" | "parent";

/** One active hold on a run. */
export interface RunHold {
	kind: RunHoldKind;
	createdAt: number;
	timeoutAt: number;
	ownerPane: string;
	ownerRunId?: string;
	target: RunHoldTarget;
	targetPane: string;
	targetRunId?: string;
	/** Per-hold 128-bit nonce (32 hex), required for `reply-wait` only. */
	nonce?: string;
	/** Owned `on_halt` watch ids, required for `async-wait` holds only. */
	watchIds?: readonly string[];
	/**
	 * The target's reply-signing public key as stamped from the child's
	 * launch `PI_SUBAGENT_REPLY_KEYS` env when the `reply-wait` was created.
	 * Optional for legacy holds written before stamping existed. Advisory
	 * only: it records which key the holder expected, so a parent whose key
	 * has rotated can refuse a doomed directive — it is never a trust
	 * anchor, and child verification stays anchored only in the launch env.
	 */
	targetPublicKey?: string;
}

/** The marker's contents: `{ holds: [...] }`. */
export interface RunHoldState {
	holds: readonly RunHold[];
}

/** Path to the hold marker inside a run directory. */
export function runHoldPath(runDirPath: string): string {
	return join(runDirPath, RUN_HOLD_FILE);
}

/**
 * Mint a hold bounded by {@link DEFER_MAX_MS}: `timeoutAt` is always
 * `createdAt + DEFER_MAX_MS`, so no hold can outlive the deferral bound
 * no matter who asks for one.
 */
export function makeRunHold(input: Omit<RunHold, "timeoutAt">): RunHold {
	return { ...input, timeoutAt: input.createdAt + DEFER_MAX_MS };
}

/** Is `v` a non-empty run id, or the empty id a run-less root carries? */
function isRunIdOrEmpty(v: unknown): boolean {
	return typeof v === "string" && (v === "" || COMPATIBLE_RUN_ID_PATTERN.test(v));
}

/**
 * Validate one parsed hold, returning a normalised copy or `undefined`.
 *
 * Every field is checked and a malformed entry is dropped rather than
 * trusted: a missing field, an invalid `kind`/`target`, a non-finite
 * timestamp, or a bad run id must never wedge a run. A persisted
 * `timeoutAt` past `createdAt + DEFER_MAX_MS` is clamped back to that
 * bound, so a planted marker cannot extend a hold.
 */
function normalizeRunHold(value: unknown): RunHold | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const h = value as Record<string, unknown>;
	if (h.kind !== "plan-review" && h.kind !== "reply-wait" && h.kind !== "async-wait") return undefined;
	if (typeof h.createdAt !== "number" || !Number.isFinite(h.createdAt)) return undefined;
	if (typeof h.timeoutAt !== "number" || !Number.isFinite(h.timeoutAt)) return undefined;
	if (h.timeoutAt <= h.createdAt) return undefined;
	if (typeof h.ownerPane !== "string" || h.ownerPane.length === 0) return undefined;
	if (h.target !== "orchestrator" && h.target !== "parent") return undefined;
	if (typeof h.targetPane !== "string" || h.targetPane.length === 0) return undefined;
	if (h.ownerRunId !== undefined && !isRunIdOrEmpty(h.ownerRunId)) return undefined;
	if (h.targetRunId !== undefined && !isRunIdOrEmpty(h.targetRunId)) return undefined;
	if (h.nonce !== undefined && !isReplyNonce(h.nonce)) return undefined;
	if (h.kind === "reply-wait" && !isReplyNonce(h.nonce)) return undefined;
	if (h.watchIds !== undefined) {
		if (!Array.isArray(h.watchIds) || h.watchIds.length === 0 || !h.watchIds.every((id) => typeof id === "string" && id.length > 0)) return undefined;
	}
	if (h.kind === "async-wait" && !Array.isArray(h.watchIds)) return undefined;
	if (h.targetPublicKey !== undefined && !isReplyPublicKey(h.targetPublicKey)) return undefined;
	const hold: RunHold = {
		kind: h.kind,
		createdAt: h.createdAt,
		timeoutAt: Math.min(h.timeoutAt, h.createdAt + DEFER_MAX_MS),
		ownerPane: h.ownerPane,
		target: h.target,
		targetPane: h.targetPane,
	};
	if (typeof h.ownerRunId === "string") hold.ownerRunId = h.ownerRunId;
	if (typeof h.targetRunId === "string") hold.targetRunId = h.targetRunId;
	if (isReplyNonce(h.nonce)) hold.nonce = h.nonce;
	if (Array.isArray(h.watchIds) && h.watchIds.every((id) => typeof id === "string" && id.length > 0)) hold.watchIds = [...h.watchIds];
	if (isReplyPublicKey(h.targetPublicKey)) hold.targetPublicKey = h.targetPublicKey;
	return hold;
}

/**
 * Read the hold marker. Missing, corrupt, or malformed state is
 * `{ holds: [] }`; malformed entries are filtered out and survivors are
 * normalised (see {@link normalizeRunHold}), so a torn or hostile write
 * never wedges a run.
 */
export function readRunHold(runDirPath: string): RunHoldState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readRealFile(runHoldPath(runDirPath), dirname(runDirPath)).toString("utf-8"));
	} catch {
		return { holds: [] };
	}
	if (typeof parsed !== "object" || parsed === null) return { holds: [] };
	const holds = (parsed as { holds?: unknown }).holds;
	if (!Array.isArray(holds)) return { holds: [] };
	const normalised: RunHold[] = [];
	for (const entry of holds) {
		const hold = normalizeRunHold(entry);
		if (hold !== undefined) normalised.push(hold);
	}
	return { holds: normalised };
}

let holdTempNonce = randomNonce();
let holdTempSeq = 0;

function nextHoldTempPath(path: string): string {
	holdTempSeq += 1;
	return `${path}.${holdTempNonce}.${holdTempSeq}.tmp`;
}

// ---------------------------------------------------------------------------
// Run-hold lock: serialise read-modify-write mutations across processes.
// `readRunHold` stays lock-free (atomic rename gives complete snapshots),
// but every public mutator runs its read/filter/write inside this lock so
// two processes can never interleave a stale read with a write. Acquisition
// is `O_EXCL` on `run-hold.json.lock`; a lock older than the stale threshold
// with parseable ownership is evictable under a separate `.evict` guard.
// ---------------------------------------------------------------------------

const RUN_HOLD_LOCK_TIMEOUT_MS = 2_000;
const RUN_HOLD_LOCK_STALE_MS = 30_000;

function runHoldLockPath(runDirPath: string): string {
	return `${runHoldPath(runDirPath)}.lock`;
}

interface RunHoldLockInfo {
	token: string;
	pid: number;
	createdAt: number;
}

function parseRunHoldLock(raw: string): RunHoldLockInfo | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const info = parsed as Record<string, unknown>;
		if (typeof info.token !== "string" || info.token.length === 0) return undefined;
		if (typeof info.pid !== "number" || !Number.isFinite(info.pid)) return undefined;
		if (typeof info.createdAt !== "number" || !Number.isFinite(info.createdAt)) return undefined;
		return { token: info.token, pid: info.pid, createdAt: info.createdAt };
	} catch {
		return undefined;
	}
}

/** Whether the lock at `lockPath` is stale: old by mtime AND parseable. Empty or
 * unparseable locks are never treated as stale — a just-created lock may not
 * have been written yet, so evicting it would break mutual exclusion. */
function staleLockInfo(lockPath: string, now: number): RunHoldLockInfo | undefined {
	try {
		if (now - statSync(lockPath).mtimeMs < RUN_HOLD_LOCK_STALE_MS) return undefined;
	} catch {
		return undefined;
	}
	try {
		return parseRunHoldLock(readRealFile(lockPath, dirname(lockPath)).toString("utf-8"));
	} catch {
		return undefined;
	}
}

/** Evict a stale lock, only while holding a fresh `.evict` `O_EXCL` guard and
 * only after re-checking mtime and token immediately before unlinking. */
function tryEvictStaleRunHoldLock(lockPath: string, now: number, observed: RunHoldLockInfo): void {
	const guardPath = `${lockPath}.evict`;
	let guardFd: number;
	try {
		guardFd = openSync(guardPath, "wx");
	} catch {
		return; // Another evictor owns the guard, or the guard cannot be made.
	}
	try {
		try {
			writeSync(guardFd, JSON.stringify({ token: observed.token, pid: process.pid, createdAt: Date.now() }));
		} catch {
			// Best-effort provenance; the re-check below is what authorises unlink.
		}
		const rechecked = staleLockInfo(lockPath, Date.now());
		if (rechecked !== undefined && rechecked.token === observed.token) {
			try {
				unlinkSync(lockPath);
			} catch {
				// Already gone or raced away; the acquire loop re-tries either way.
			}
		}
	} finally {
		try {
			closeSync(guardFd);
		} catch {
			// Guard fd already closed.
		}
		try {
			unlinkSync(guardPath);
		} catch {
			// Guard already removed.
		}
	}
}

function acquireRunHoldLock(lockPath: string): string {
	const token = `${randomNonce()}:${process.pid}:${Date.now()}`;
	const deadline = Date.now() + RUN_HOLD_LOCK_TIMEOUT_MS;
	let backoff = 5;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		let fd: number;
		try {
			fd = openSync(lockPath, "wx");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			const observed = staleLockInfo(lockPath, Date.now());
			if (observed !== undefined) tryEvictStaleRunHoldLock(lockPath, Date.now(), observed);
			if (Date.now() >= deadline) throw new Error(`run-hold lock timeout: ${lockPath}`);
			Atomics.wait(wait, 0, 0, backoff);
			backoff = Math.min(backoff * 2, 50);
			continue;
		}
		try {
			writeSync(fd, JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }));
		} catch {
			try {
				closeSync(fd);
			} catch {
				// Nothing to close.
			}
			try {
				unlinkSync(lockPath);
			} catch {
				// Lock already gone.
			}
			throw new Error(`run-hold lock write failed: ${lockPath}`);
		}
		closeSync(fd);
		return token;
	}
}

function releaseRunHoldLock(lockPath: string, token: string): void {
	// Only unlink when the file on disk still carries our token: a stale lock
	// evicted and re-acquired by a peer must not be removed from under it.
	try {
		if (parseRunHoldLock(readRealFile(lockPath, dirname(lockPath)).toString("utf-8"))?.token !== token) return;
	} catch {
		return;
	}
	try {
		unlinkSync(lockPath);
	} catch {
		// Already gone.
	}
}

/** Run `fn` holding this run's hold lock; rethrows on lock timeout. */
function withRunHoldLock<T>(runDirPath: string, fn: () => T): T {
	const lockPath = runHoldLockPath(runDirPath);
	const token = acquireRunHoldLock(lockPath);
	try {
		return fn();
	} finally {
		releaseRunHoldLock(lockPath, token);
	}
}


/**
 * Write the hold marker atomically (temp file + rename), normalising the
 * state first. An empty list deletes the marker instead of writing
 * `{ holds: [] }`. The Windows EPERM rename-over-existing handling and
 * best-effort temp cleanup mirror {@link writeEnforcementPaused}; fs
 * errors throw so callers report them loudly.
 */
function writeRunHoldUnlocked(runDirPath: string, state: RunHoldState): void {
	const holds: RunHold[] = [];
	for (const entry of state.holds) {
		const hold = normalizeRunHold(entry);
		if (hold !== undefined) holds.push(hold);
	}
	const path = runHoldPath(runDirPath);
	if (holds.length === 0) {
		rmSync(path, { force: true });
		return;
	}
	const tmp = nextHoldTempPath(path);
	try {
		writeRunArtifact(dirname(tmp), tmp, JSON.stringify({ holds }, null, 2));
		try {
			renameSync(tmp, path);
		} catch (err) {
			if (!isEperm(err)) throw err;
			try {
				rmSync(path, { force: true });
			} catch {
				// Best-effort; the retry below reports the real failure.
			}
			renameSync(tmp, path);
		}
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort cleanup; preserve the original failure.
		}
		throw err;
	}
}

/** Write the hold marker under the run-hold lock. Throws on lock timeout. */
export function writeRunHold(runDirPath: string, state: RunHoldState): void {
	withRunHoldLock(runDirPath, () => writeRunHoldUnlocked(runDirPath, state));
}


/**
 * Insert or replace a hold. For other kinds an existing entry of the same
 * kind is replaced in place and every other kind is preserved. An
 * `async-wait` replacement removes only the entry with the same owner/target
 * identity (`ownerPane`, `ownerRunId`, `target`, `targetPane`, `targetRunId`,
 * with run ids compared exactly, including absence) — a foreign same-kind
 * hold is never dropped by another owner's sync. Returns the resulting state.
 *
 * The incoming hold is validated and normalised *before* any existing
 * entry is touched: a malformed hold throws and leaves the marker
 * exactly as it was, so a bad replacement can never erase a valid
 * same-kind hold (or collapse the marker to empty).
 */
export function upsertRunHold(runDirPath: string, hold: RunHold): RunHoldState {
	const normalised = normalizeRunHold(hold);
	if (normalised === undefined) {
		const kind = typeof hold === "object" && hold !== null ? String((hold as RunHold).kind) : "unknown";
		throw new Error(`invalid run hold (kind=${kind})`);
	}
	return withRunHoldLock(runDirPath, () => {
		const current = readRunHold(runDirPath);
		const holds =
			normalised.kind === "async-wait"
				? current.holds.filter(
					(h) =>
						h.kind !== "async-wait" ||
						h.ownerPane !== normalised.ownerPane ||
						h.ownerRunId !== normalised.ownerRunId ||
						h.target !== normalised.target ||
						h.targetPane !== normalised.targetPane ||
						h.targetRunId !== normalised.targetRunId,
				)
				: current.holds.filter((h) => h.kind !== normalised.kind);
		holds.push(normalised);
		writeRunHoldUnlocked(runDirPath, { holds });
		return readRunHold(runDirPath);
	});
}

/** The owner a hold removal must match: pane always, run id exactly (including absence). */
export interface RunHoldOwner {
	ownerPane: string;
	ownerRunId?: string;
}

/** The exact target a hold removal must match: pane always, run id exactly (including absence). */
export interface RunHoldTargetIdentity {
	targetPane: string;
	targetRunId?: string;
}

/**
 * Remove the hold(s) of `kind`, and only those whose `target` matches when
 * `target` is given. When `owner` is given, only holds owned by exactly that
 * pane/run-id pair are removed — a foreign hold is left untouched. Returns
 * whether anything was removed; a non-match leaves the file untouched.
 */
export function removeRunHold(
	runDirPath: string,
	kind: RunHoldKind,
	target?: RunHoldTarget,
	owner?: RunHoldOwner,
	targetIdentity?: RunHoldTargetIdentity,
): boolean {
	return withRunHoldLock(runDirPath, () => {
		const current = readRunHold(runDirPath);
		const remaining = current.holds.filter(
			(h) =>
				h.kind !== kind ||
				(target !== undefined && h.target !== target) ||
				(owner !== undefined && (h.ownerPane !== owner.ownerPane || h.ownerRunId !== owner.ownerRunId)) ||
				(targetIdentity !== undefined && (h.targetPane !== targetIdentity.targetPane || h.targetRunId !== targetIdentity.targetRunId)),
		);
		if (remaining.length === current.holds.length) return false;
		writeRunHoldUnlocked(runDirPath, { holds: remaining });
		return true;
	});
}

/** Owner-only removal: `owner` is required. */
export function removeRunHoldOwned(
	runDirPath: string,
	kind: RunHoldKind,
	target: RunHoldTarget,
	owner: RunHoldOwner,
	targetIdentity?: RunHoldTargetIdentity,
): boolean {
	return removeRunHold(runDirPath, kind, target, owner, targetIdentity);
}
/**
 * Whether an `async-wait` hold's stamped `watchIds` exactly match the
 * current live watch set, in order. `undefined` live watches (a scan that
 * could not run) and an empty live set prove no match: a stale hold is
 * never treated as durable on an unknown or cleared watch set, and a
 * non-`async-wait` hold or a hold without stamped ids never matches.
 */
export function asyncWaitMatchesWatches(hold: RunHold, liveWatches: readonly string[] | undefined): boolean {
	if (hold.kind !== "async-wait" || hold.watchIds === undefined || liveWatches === undefined || liveWatches.length === 0) return false;
	return hold.watchIds.length === liveWatches.length && hold.watchIds.every((id, i) => id === liveWatches[i]);
}


/** Holds still in time at `now`; a `NaN` clock fails closed to none. */
export function activeRunHolds(state: RunHoldState, now: number): RunHold[] {
	if (Number.isNaN(now)) return [];
	return state.holds.filter((h) => now < h.timeoutAt);
}

/**
 * The active `reply-wait` a sender may answer, or `undefined` when there is
 * none: kind, target, waiting run (`ownerRunId`), sender pane/run-id
 * (`targetPane`/`targetRunId`), nonce, and TTL must all match. This is the
 * one target-matching rule the parent (Task 4) uses before signing.
 */
export function findActiveReplyWait(
	state: RunHoldState,
	input: { target: RunHoldTarget; targetRunId: string; fromPane: string; fromRunId: string; now: number },
): RunHold | undefined {
	return activeRunHolds(state, input.now).find(
		(h) =>
			h.kind === "reply-wait" &&
			h.target === input.target &&
			h.ownerRunId === input.targetRunId &&
			h.targetPane === input.fromPane &&
			h.targetRunId === input.fromRunId &&
			isReplyNonce(h.nonce),
	);
}

/**
 * Whether a `reply-wait`'s stamped expected target key no longer matches
 * the signing process's current public key. A legacy hold without
 * `targetPublicKey` is never "rotated": its pre-stamping behaviour is
 * retained, for better and for worse.
 */
export function isReplyWaitKeyRotated(hold: RunHold, currentPublicKey: string): boolean {
	return hold.kind === "reply-wait" && hold.targetPublicKey !== undefined && hold.targetPublicKey !== currentPublicKey;
}

/** The first active `reply-wait` whose stamped target key has rotated, if any. */
export function activeStaleReplyWait(state: RunHoldState, currentPublicKey: string, now: number): RunHold | undefined {
	return activeRunHolds(state, now).find((h) => isReplyWaitKeyRotated(h, currentPublicKey));
}

/**
 * The active `reply-wait` a sender would answer whose stamped target key
 * has rotated, or `undefined`. Same matching rule as
 * {@link findActiveReplyWait}, plus the key-rotation leg: a sender whose
 * key rotated must not be sent a directive signed with a key the child
 * will reject, even though the hold still looks active by TTL.
 */
export function staleReplyWaitFor(
	state: RunHoldState,
	input: { target: RunHoldTarget; targetRunId: string; fromPane: string; fromRunId: string; now: number },
	currentPublicKey: string,
): RunHold | undefined {
	return activeRunHolds(state, input.now).find(
		(h) =>
			h.kind === "reply-wait" &&
			h.target === input.target &&
			h.ownerRunId === input.targetRunId &&
			h.targetPane === input.fromPane &&
			h.targetRunId === input.fromRunId &&
			isReplyNonce(h.nonce) &&
			isReplyWaitKeyRotated(h, currentPublicKey),
	);
}

// ---------------------------------------------------------------------------
// The live-watch snapshot: the durable, per-run record of the on_halt
// watch ids live right now. Unlike `run-hold.json`, a missing, unreadable
// or malformed snapshot means "live watches unavailable", never "no
// watches": only a valid snapshot with `watchIds: []` proves the set
// cleared. The parent reads it to tell a live async-wait hold from a
// stale one without sharing the child's process-local registry.
// ---------------------------------------------------------------------------

/** Name of the live-watch snapshot file inside a run directory. */
export const LIVE_WATCH_SNAPSHOT_FILE = "live-watches.json";

/** Path to the live-watch snapshot inside a run directory. */
export function liveWatchSnapshotPath(runDirPath: string): string {
	return join(runDirPath, LIVE_WATCH_SNAPSHOT_FILE);
}

/** A validated `watchIds` list: an array of non-empty, distinct id strings. */
function validLiveWatchIds(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	if (!value.every((id) => typeof id === "string" && id.length > 0)) return undefined;
	if (new Set(value).size !== value.length) return undefined;
	return [...value];
}

/** Validate a parsed snapshot document against `runId`, or `undefined`. */
function parseLiveWatchSnapshot(parsed: unknown, runId: string): string[] | undefined {
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const v = parsed as Record<string, unknown>;
	if (v.version !== 1 || typeof v.runId !== "string" || !COMPATIBLE_RUN_ID_PATTERN.test(v.runId) || v.runId !== runId) return undefined;
	return validLiveWatchIds(v.watchIds);
}

/**
 * Read the live-watch snapshot. Missing, unreadable, malformed, wrong-
 * version or wrong-runId state is `undefined` (unavailable, not empty);
 * only a valid document returns its `watchIds`, `[]` included.
 */
export function readLiveWatchSnapshot(runDirPath: string, runId: string): string[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readRealFile(liveWatchSnapshotPath(runDirPath), dirname(runDirPath)).toString("utf-8"));
	} catch {
		return undefined;
	}
	return parseLiveWatchSnapshot(parsed, runId);
}

let liveWatchTempNonce = randomNonce();
let liveWatchTempSeq = 0;

function nextLiveWatchTempPath(path: string): string {
	liveWatchTempSeq += 1;
	return `${path}.${liveWatchTempNonce}.${liveWatchTempSeq}.tmp`;
}

/**
 * Publish `watchIds` as the run's live-watch snapshot, atomically.
 * The previous snapshot is invalidated before the replacement is
 * written, so a failed write leaves no stale document behind. Returns
 * `false` on any invalid input or fs failure, never writing a partial
 * JSON document.
 */
export function writeLiveWatchSnapshot(runDirPath: string, runId: string, watchIds: readonly string[]): boolean {
	if (!COMPATIBLE_RUN_ID_PATTERN.test(runId)) return false;
	const ids = validLiveWatchIds(watchIds);
	if (ids === undefined) return false;
	const path = liveWatchSnapshotPath(runDirPath);
	try {
		removeRealFile(path, dirname(runDirPath));
	} catch {
		return false;
	}
	const tmp = nextLiveWatchTempPath(path);
	try {
		writeRunArtifact(dirname(tmp), tmp, JSON.stringify({ version: 1, runId, watchIds: ids }));
		try {
			renameSync(tmp, path);
		} catch (err) {
			if (!isEperm(err)) throw err;
			try {
				removeRealFile(path, dirname(runDirPath));
			} catch {
				// Best-effort; the retry below reports the real failure.
			}
			renameSync(tmp, path);
		}
		return true;
	} catch {
		try {
			removeRealFile(tmp, dirname(tmp));
		} catch {
			// Best-effort cleanup; preserve the failure result.
		}
		return false;
	}
}

/** Remove the live-watch snapshot, if present. */
export function removeLiveWatchSnapshot(runDirPath: string): void {
	removeRealFile(liveWatchSnapshotPath(runDirPath), dirname(runDirPath));
}

/** Remove every hold, deleting the marker and the live-watch snapshot. */
export function removeAllRunHolds(runDirPath: string): void {
	withRunHoldLock(runDirPath, () => {
		removeRealFile(runHoldPath(runDirPath), dirname(runDirPath));
		removeRealFile(liveWatchSnapshotPath(runDirPath), dirname(runDirPath));
	});
}

/**
 * The earliest hold whose deadline has passed at `now` (`now >=
 * timeoutAt`), or `undefined` while every hold is still in time.
 *
 * `NaN` fails closed to `undefined`: `NaN < timeoutAt` is false, so without
 * the guard a broken clock would report the earliest hold as expired.
 * `+Infinity` expires every finite hold and `-Infinity` expires none, matching
 * the `now >= timeoutAt` contract.
 */
export function expiredRunHold(state: RunHoldState, now: number): RunHold | undefined {
	if (Number.isNaN(now)) return undefined;
	let earliest: RunHold | undefined;
	for (const hold of state.holds) {
		if (now < hold.timeoutAt) continue;
		if (earliest === undefined || hold.timeoutAt < earliest.timeoutAt) earliest = hold;
	}
	return earliest;
}

// ---------------------------------------------------------------------------
// The reply directive: a parent's answer to a held reply-wait
// ---------------------------------------------------------------------------

/** One parent's reply, released to a child waiting on it. */
/** One parent's reply, released to a child waiting on it (unsigned fields). */
export interface ReplyDirectiveInput {
	targetRunId: string;
	fromRunId: string;
	fromPane: string;
	text: string;
}

/** A signed reply directive: the input plus the hold's nonce and an Ed25519 signature. */
export interface ReplyDirective extends ReplyDirectiveInput {
	nonce: string;
	/** Lowercase hex of the 64-byte Ed25519 signature over {@link replyDirectiveCanonicalPayload}. */
	signature: string;
}

/** Prefix marking a `subagent_tasks` message as a reply directive. */
export const REPLY_DIRECTIVE_PREFIX = "[subagent-reply]";

/**
 * The canonical payload a signature covers: a JSON array (length-prefixed by
 * construction) binding every field except the signature itself, including
 * the hold nonce, so a signature cannot be replayed against a different hold.
 */
export function replyDirectiveCanonicalPayload(d: ReplyDirectiveInput & { nonce: string }): string {
	return JSON.stringify(["subagent-reply:v1", d.targetRunId, d.fromRunId, d.fromPane, d.nonce, d.text]);
}

export function signReplyDirective(privateKey: KeyObject, input: ReplyDirectiveInput & { nonce: string }): ReplyDirective {
	if (!isReplyNonce(input.nonce)) throw new Error("reply directive nonce must be 32 hex chars");
	const signature = cryptoSign(null, Buffer.from(replyDirectiveCanonicalPayload(input), "utf-8"), privateKey).toString("hex");
	return { ...input, signature };
}

export function verifyReplyDirectiveSignature(directive: ReplyDirective, publicKeyHex: string): boolean {
	if (!isReplyNonce(directive.nonce) || typeof directive.signature !== "string" || !/^[0-9a-f]{128}$/.test(directive.signature)) return false;
	const key = ed25519PublicKeyFromHex(publicKeyHex);
	if (!key) return false;
	try {
		return cryptoVerify(null, Buffer.from(replyDirectiveCanonicalPayload(directive), "utf-8"), key, Buffer.from(directive.signature, "hex"));
	} catch {
		return false;
	}
}

/** Verify against the unique key entry for the directive's sender, if any. */
export function verifySignedReplyDirective(directive: ReplyDirective, keys: readonly ReplyKeyEntry[]): boolean {
	const entry = findReplyKey(keys, directive.fromPane, directive.fromRunId);
	return entry !== undefined && verifyReplyDirectiveSignature(directive, entry.publicKey);
}

/**
 * Wrap `text` as a signed directive for an active hold, or `undefined` when
 * the hold carries no usable nonce / does not target this sender. Task 4's
 * `subagent_tasks` message arm calls this only for a `findActiveReplyWait`
 * hit; otherwise it sends plain text.
 */
export function wrapReplyForHold(
	privateKey: KeyObject,
	hold: RunHold,
	waitingRunId: string,
	text: string,
	sender: { pane: string; runId: string },
): string | undefined {
	if (hold.kind !== "reply-wait" || !isReplyNonce(hold.nonce) || hold.ownerRunId !== waitingRunId) return undefined;
	if (hold.targetPane !== sender.pane || hold.targetRunId !== sender.runId) return undefined;
	return formatReplyDirective(signReplyDirective(privateKey, {
		targetRunId: waitingRunId,
		fromRunId: sender.runId,
		fromPane: sender.pane,
		text,
		nonce: hold.nonce,
	}));
}

/** Serialise a signed directive with exactly `{targetRunId, fromRunId, fromPane, text, nonce, signature}`. */
export function formatReplyDirective(d: ReplyDirective): string {
	return `${REPLY_DIRECTIVE_PREFIX} ${JSON.stringify({
		targetRunId: d.targetRunId,
		fromRunId: d.fromRunId,
		fromPane: d.fromPane,
		text: d.text,
		nonce: d.nonce,
		signature: d.signature,
	})}`;
}

/**
 * Parse one signed reply directive, or `undefined` when the text is not one.
 * Strict on prefix, exact 6-key shape, run-id fields, pane, text, nonce and
 * signature: unsigned or malformed directives are ordinary input, never a
 * hold release.
 */
export function parseReplyDirective(text: string): ReplyDirective | undefined {
	const prefix = `${REPLY_DIRECTIVE_PREFIX} `;
	if (!text.startsWith(prefix)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(prefix.length));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const keys = Object.keys(parsed);
	if (keys.length !== 6) return undefined;
	for (const k of ["targetRunId", "fromRunId", "fromPane", "text", "nonce", "signature"]) {
		if (!keys.includes(k)) return undefined;
	}
	const d = parsed as Record<string, unknown>;
	if (typeof d.targetRunId !== "string" || !COMPATIBLE_RUN_ID_PATTERN.test(d.targetRunId)) return undefined;
	if (typeof d.fromRunId !== "string" || !isRunIdOrEmpty(d.fromRunId)) return undefined;
	if (typeof d.fromPane !== "string" || d.fromPane.length === 0) return undefined;
	if (typeof d.text !== "string") return undefined;
	if (!isReplyNonce(d.nonce)) return undefined;
	if (typeof d.signature !== "string" || !/^[0-9a-f]{128}$/.test(d.signature)) return undefined;
	return { targetRunId: d.targetRunId, fromRunId: d.fromRunId, fromPane: d.fromPane, text: d.text, nonce: d.nonce, signature: d.signature };
}


const RUN_CONTROL_FILE_NAMES = new Set([
  "meta.json",
  "launching.json",
  "system-prompt.md",
  "reviewer-task.md",
  "reports.jsonl",
  "run-hold.json",
  "run-hold.json.lock",
  "enforcement-paused.json",
  "live-watches.json",
]);

function hasRunMarker(directory: string): boolean {
  try {
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  } catch {
    return false;
  }
  for (const name of ["meta.json", "launching.json"]) {
    try {
      lstatSync(join(directory, name));
      return true;
    } catch {
      // Try the other launch marker.
    }
  }
  return false;
}

export function isWorkerRunControlPath(runDirPath: string, path: string): boolean {
  const control = join(runDirPath, "worker-diff");
  if (path === control || path.startsWith(`${control}${sep}`)) return true;
  const runsBase = dirname(runDirPath);
  const inRunsBase = basename(runsBase) === "subagent-runs";
  if (inRunsBase && (path === runDirPath || path.startsWith(`${runDirPath}${sep}`))) return true;
  const currentRelative = relative(runDirPath, path);
  if (currentRelative && currentRelative !== ".." && !currentRelative.startsWith(`..${sep}`) && !isAbsolute(currentRelative)) {
    const parts = currentRelative.split(sep);
    if (parts.length === 1 && (RUN_CONTROL_FILE_NAMES.has(parts[0] ?? "") || (parts[0] ?? "").endsWith(".exit"))) return true;
  }
  if (!inRunsBase) return false;
  const rel = relative(runsBase, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  const first = rel.split(sep)[0] ?? "";
  return COMPATIBLE_RUN_ID_PATTERN.test(first) && hasRunMarker(join(runsBase, first));
}

/** Run-local artifacts used to attribute and review worker changes. */
export const WORKER_DIFF_ARTIFACT_PATHS = {
  manifest: "worker-diff/manifest.json",
  bundle: "worker-diff/bundle.diff",
  journalDir: "worker-diff/journal",
  snapshotsDir: "worker-diff/snapshots",
  finalizerLock: "worker-diff/finalizer.lock",
  reviewerTask: "reviewer-task.md",
} as const;

function workerDiffRunDir(runDirPath: string): string {
  if (!isAbsolute(runDirPath) || resolve(runDirPath) !== runDirPath) {
    throw new TypeError("worker diff runDirPath must be absolute and normalized");
  }
  return runDirPath;
}

function workerDiffComponent(value: string, pattern: RegExp, label: string): string {
  if (!pattern.test(value)) throw new TypeError(`invalid worker diff ${label}`);
  return value;
}

export function workerDiffManifestPath(runDirPath: string): string {
  return join(workerDiffRunDir(runDirPath), WORKER_DIFF_ARTIFACT_PATHS.manifest);
}

export function workerDiffBundlePath(runDirPath: string): string {
  return join(workerDiffRunDir(runDirPath), WORKER_DIFF_ARTIFACT_PATHS.bundle);
}

export function workerDiffJournalDir(runDirPath: string): string {
  return join(workerDiffRunDir(runDirPath), WORKER_DIFF_ARTIFACT_PATHS.journalDir);
}

export function workerDiffJournalSegmentPath(runDirPath: string, writerId: string): string {
  const id = workerDiffComponent(writerId, /^[a-f0-9]{32,128}$/, "writerId");
  return join(workerDiffJournalDir(runDirPath), `${id}.jsonl`);
}

export function workerDiffSnapshotsDir(runDirPath: string): string {
  return join(workerDiffRunDir(runDirPath), WORKER_DIFF_ARTIFACT_PATHS.snapshotsDir);
}

export function workerDiffSnapshotDir(runDirPath: string, snapshotId: string): string {
  const id = workerDiffComponent(snapshotId, /^[a-z0-9][a-z0-9-]*$/, "snapshotId");
  return join(workerDiffSnapshotsDir(runDirPath), id);
}

export function workerDiffSnapshotIndexPath(runDirPath: string, snapshotId: string): string {
  return join(workerDiffSnapshotDir(runDirPath, snapshotId), "index.json");
}

export function workerDiffSnapshotObjectPath(runDirPath: string, snapshotId: string, sha256: string): string {
  const hash = workerDiffComponent(sha256, /^[a-f0-9]{64}$/, "sha256");
  return join(workerDiffSnapshotDir(runDirPath, snapshotId), "objects", hash);
}

export function workerDiffFinalizerLockPath(runDirPath: string): string {
  return join(workerDiffRunDir(runDirPath), WORKER_DIFF_ARTIFACT_PATHS.finalizerLock);
}

export function reviewerTaskPath(runDirPath: string): string {
  return join(workerDiffRunDir(runDirPath), WORKER_DIFF_ARTIFACT_PATHS.reviewerTask);
}
