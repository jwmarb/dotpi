/**
 * subagent-herdr — delegation tools backed by herdr.
 *
 * Registers the two tools the orchestrator prompt (dynamic-prompt.ts) already
 * advertises:
 *
 * - `subagent` — delegate a task to one of the agents in
 *   `agent/agents/*.md`. Each spawn opens a **new herdr tab in this
 *   workspace** (`herdr tab create`, one fresh shell pane per tab, labelled
 *   `<agent> <runId>`), a native `pi` TUI in it (`herdr agent start
 *   --kind pi` with the agent's system prompt, tools, and model), and the
 *   task delivered as the child's first prompt (`herdr agent prompt`). The
 *   tool returns a task id (`sub-a3f1b2c3`), not a result.
 * - `subagent_tasks` — `status` / `result` / `list` / `cancel` / `message` / `interrupt` for
 *   those tasks.
 *
 * ## Why there is no `wait`
 *
 * There deliberately is not one. A blocking wait ran *inside a tool call*, so
 * the orchestrator's turn stayed open for as long as the child ran — and while
 * a turn is open the orchestrator is streaming, which means a child's report
 * (`herdr agent prompt` into the parent's pane) could only queue as a follow-up
 * and stayed invisible until the blocking call returned. The orchestrator was
 * therefore structurally incapable of reading a message before the child it
 * came from had already died.
 *
 * The inversion: the orchestrator **ends its turn** after delegating. A child's
 * report or completion arrives as input to an *idle* session, which pi starts a
 * fresh turn for. The orchestrator sleeps between events instead of blocking
 * through them, and a mid-run message is actionable while the child is still
 * alive to act on the reply.
 *
 * ## Completion handshake
 *
 * The child is loaded with `child-done.ts` (`-e`), which writes a
 * `<session>.exit` sidecar next to its session file when the run finishes
 * cleanly (the `subagent_done` tool, or a clean turn end), sends a `done`
 * notice to this pane, and then shuts the child down. The parent classifies a
 * run from the sidecar when a notice arrives (or when asked directly):
 *
 * - sidecar present → **done**; the answer is the last *visible* assistant
 *   text at or before the `subagent_done` call, with `qualifiesAsAnswer`
 *   (`rundir.ts`) deciding whether it is an answer at all, and two salvage
 *   paths behind that (the done call's arguments, then an earlier message).
 *   The child closes its own pane the moment it finishes; the parent closes it
 *   again as a backstop.
 *   The child will not *reach* completion without a visible answer: the
 *   `subagent_done` gate refuses a bounded number of such calls, and a clean
 *   turn end with nothing visible is nudged once for one. Both halves judge
 *   this with the same shared predicate, against the run's `system-prompt.md`.
 * - sidecar absent  → **failed**; the pane is kept open with its scrollback
 *   as evidence (herdr destroys scrollback when a pane is closed).
 *
 * Panes persist after the process exits in herdr 0.9.0 (measured), so the
 * failed pane stays readable until the user closes it.
 *
 * ## Waking the orchestrator
 *
 * Notices are typed into this pane by the child, so they arrive as ordinary
 * *input* — which is why this extension hooks `input`: it recognises the notice
 * grammar (`rundir.ts` owns it), swallows the raw text, and re-injects a
 * composed briefing carrying the run's state and, for a finished run, its
 * answer. A sole `done` notice flushes immediately (no other owned running
 * record), while fan-out notices coalesce into one turn via a sliding
 * 300 ms window, and a flush-time registry sweep folds in any sibling that
 * has already finished (sidecar on disk) even if its notice has not arrived
 * yet —
 * so a fan-out that finishes together wakes the orchestrator once, not once
 * per child. A later notice for an already-briefed completion is swallowed.
 * `steeringMode: "all"` in settings.json ensures that if two briefings ever
 * queue simultaneously they drain into one response.
 *
 * The briefing is delivered as **steering**, not as a follow-up. An idle
 * orchestrator is woken either way, but a *busy* one — still chaining tool calls
 * after delegating — only ever drains the follow-up queue once that chain is
 * finished, so a finished child stayed invisible for the rest of the turn no
 * matter how long it ran. Steering is drained every turn, so the result
 * interrupts the loop at the next safe boundary instead of waiting behind the
 * work it may well invalidate.
 *
 * ## Health checks
 *
 * A child that stalls (the child-side watchdog's one-shot `stalled` notice)
 * or ends without a readable answer (`extractRunResult` → `answered: false`)
 * is diagnosed before its report reaches the orchestrator: this extension
 * spawns a read-only `healthcheck` child whose task (`buildHealthCheckTask`,
 * lib.ts) names the target run, its run directory, its original task, and
 * what triggered the check.
 *
 * - At most one *running* health check per target (a duplicate stall reuses
 *   the in-flight record), and a health check is never health-checked.
 * - An unanswered target's no-answer block is held back while its health
 *   check runs; the health check's completion delivers both blocks in one
 *   briefing. A health check that cannot launch renders the no-answer block
 *   immediately, exactly as this feature's absence would.
 * - `healthCheckOf` is persisted in meta.json (`hasRunId` admits the record on
 *   its run id alone; a non-string `healthCheckOf` is ignored, not fatal).
 *
 * The ordinary completion path is untouched: the `.exit` sidecar still
 * classifies a run, and the answer gate still decides what counts as an
 * answer — the health check is a diagnosis layered on top, not a second
 * completion mechanism.
 *
 * ## State
 *
 * Runs are recorded in `<agentDir>/subagent-runs/<runId>/` (gitignored): the
 * child's session file, its sidecar, `system-prompt.md`, and `meta.json`
 * (the registry). The in-memory registry is rebuilt from `meta.json` at
 * load, so a restarted orchestrator can still `list` / `result` old runs.
 *
 * That layout — every path, and the shape of every file — belongs to
 * `rundir.ts`, which the child imports too. A run directory's path is derived
 * from its run id, so `meta.json` does not store one.
 *
 * Do not rename this directory's entry point: pi discovers
 * `extensions/<dir>/index.ts` as an extension that must default-export a
 * factory; `child-done.ts` is a plain factory loaded explicitly with `-e`
 * and must stay out of discovery.
 *
 * @module subagent-herdr
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { hasTrustRequiringProjectResources, ProjectTrustStore, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { LINEAGE_ENV as SHARED_LINEAGE_ENV } from "../lib/agents.js";

// The channel name is a contract with the kanban extension, so it lives in
// the shared `lib/` and not in either sibling (see `lib/todo.ts`).
import { RUN_TODOS_EVENT } from "../lib/todo.js";

import {
  admitSpawn,
  appendCardBrief,
  appendSkillCatalogue,
  buildChildArgv,
  buildChildEnv,
  childReplyKeys,
  buildHealthCheckTask,
  childApproveFlag,
  childAncestry,
  childTrustDecisionSaved,
  childNameRejection,
  discoverSkills,
  extractRunResult,
  herdrAgentName,
  makeRunId,
  normalizeChildCwd,
  parseLineage,
  projectLayerNotices,
  readReports,
  rootsForRun,
  type HealthCheckTrigger,
  selectSkills,
  type SkillEntry,
  skillEntriesFromPi,
  type SpawnOrigin,
} from "./lib.js";
// The router model id, owned by the extension that registers it.
import { FALLBACK_MODEL_REF, parseChainItem } from "../model-fallback/lib.js";
import {
  type AgentInfo,
  delegationRoster,
} from "../lib/agents.js";
import { agentDir } from "../lib/layout.js";
import {
  enforcementRoots,
  registerEnforcementResumeHook,
  renderEnforcementsSection,
  syncAllSkills,
  type EnforcementResumeReport,
  type EnforcementResumeRequest,
} from "../lib/enforcements.js";
import { projectRoots, type ResourceRoots, TrustRequiringSnapshot } from "../lib/project-layer.js";
import { isRemoteResourceMode } from "../lib/remote-resource-view.js";
import { CARD_ID_PATTERN, COMPATIBLE_RUN_ID_PATTERN, RUN_ID_PATTERN } from "../lib/run-identity.js";
import { rootSessionIdForProcess, syncRootSessionForSessionStart } from "../lib/session-identity.js";
import {
  beginSessionAsyncLaunch,
  endSessionAsyncLaunch,
  invalidateSessionAsyncRun,
} from "../lib/session-async.js";
import { ENV_VAR, LOCAL_ENV } from "../lib/remote-env.js";
import { hostNames } from "../lib/remote-tunnel.js";
import {
  ancestorLabel,
  isRunStatus,
  launchedBy,
  listRunCandidates,
  metaPath,
  launchingPath,
  pendingSpawnsOf,
  readExitSidecarAt,
  readEnforcementPaused,
  processReplyKeyPair,
  readRunHold,
  readLiveWatchSnapshot,
  removeEnforcementPauseByPath,
  readRunRecordFromDisk,
  type Notice,
  parseIncomingNotice,
  readPlanPointerReport,
  type RunRecord,
  type RunIdBearing,
  runDir,
  runDirBasesOf,
  runsDir,
  systemPromptPath,
  writeRealFileAtomic,
  writeRunArtifact,
  removeAllRunHolds,
} from "./rundir.js";
import {
  closePane,
  createChildPane,
  paneLabel,
  probeAgent,
  promptAgent,
  readAgent,
  renamePane,
  runInPane,
  sendKeys,
  sendPrompt,
  startAgent,
  waitAgentIdle,
  waitAgentWorking,
} from "./herdr.js";
import { piShimDir, prependPathCommand, runningCompiled } from "../lib/runtime.js";
import {
  createRunLifecycle,
  type PaneObservation,
  type RunLifecycle,
  type RunObservation,
} from "./run-lifecycle.js";
import { createRunHoldPolicy, type RunHoldPolicy } from "./run-hold-policy.js";
import {
  createReleaseLedger,
  foreignRunningRecord,
  healthCheckOfId,
  isOwnedBy,
  ownsRunningRecord,
  LIVENESS_BACKSTOP_MS,
  ownerPaneOf,
  undeliverableClause,
} from "./release-ledger.js";
import { createParentProof } from "./parent-proof.js";
import { settleOrphans, settleStuckRecords, STUCK_SIDECAR_MIN_AGE_MS } from "./settle-stuck.js";
import { createBriefing, formatResultHeader, startedAtOf } from "./briefing.js";
import { createEvidenceReader, evidenceStamp } from "./run-evidence.js";
import { createPromptReadiness, type PromptReadinessFactory } from "./prompt-readiness.js";
import { createRootHerdrReporter, type RootReporterHost } from "./root-reporter.js";
import { captureWorkerBaseline, writeWorkerBaselineError } from "./worker-capture.js";
import { finalizeWorkerDiff } from "./worker-diff.js";
import { reviewerTaskPath } from "./rundir.js";
import type { AuthorizedWorkerBundle } from "./worker-artifacts.js";
import { authorizeWorkerRunIds, planReviewerDelivery, renderReviewerTask, REVIEWER_UNTRUSTED_DATA_NOTICE } from "./worker-review.js";

// The terminal result cache moved to the release ledger; re-exported so its
// importers keep their path.
export { createTerminalResultCache, type TerminalResultCache } from "./release-ledger.js";

// The running-parent proof moved to parent-proof.ts with the constants the
// wake path pins; they are re-exported so their importers keep this path.
export { PARENT_PROOF_TTL_MS, WAKE_PROBE_TIMEOUT_MS } from "./parent-proof.js";

// ---------------------------------------------------------------------------
// Run registry
// ---------------------------------------------------------------------------

/** Where every run's session, sidecar and metadata live (gitignored). */
const RUNS_DIR = runsDir(agentDir());

/**
 * The run dir of a run adopted from a directory that is not this process's
 * own (see {@link adoptRunFromDisk}). A run adopted under a different runs
 * dir keeps its transcript, sidecar and meta there — every read and write for
 * that run must go there, not where this process's dir says they should.
 *
 * No production path can populate this today (one agent dir means every base is
 * the process's own, so `dir !== dirFor` never holds); it stays, with its tests,
 * for a future foreign-base caller.
 */
const adoptedRunDirs = new Map<string, string>();

/**
 * This run's directory, derived from its id rather than stored on the record.
 * A run this process spawned lives under its own agent dir; a run adopted
 * from another runs dir is answered from `adoptedRunDirs`, where its files
 * actually are.
 */
const dirFor = (runId: string): string => adoptedRunDirs.get(runId) ?? runDir(agentDir(), runId);

/**
 * The one run-hold policy for this process: every hold decision — evidence,
 * lifecycle, ledger, expiry, cleanup, plan-pointer, message and approve —
 * goes through this binding over `rundir.ts`'s hold primitives.
 */
const holdPolicy: RunHoldPolicy = createRunHoldPolicy({
  runDirOf: dirFor,
  readHoldState: readRunHold,
  readLiveWatches: (dir, runId) => readLiveWatchSnapshot(dir, runId),
  removeAllHolds: removeAllRunHolds,
  isOwned: (rec) => isOwnedBy(rec, process.env.HERDR_PANE_ID),
  now: () => Date.now(),
});

/**
 * This process's ephemeral reply-signing keypair. The private key is held
 * only in RAM here and never serialised; children receive only this
 * process's public key, via `childReplyKeys` in `buildChildEnv`, so a
 * child can verify a reply signed by this process — and a `subagent_tasks`
 * message to a reply-wait target can be signed with the private key.
 *
 * Cached process-wide on `globalThis` (see `processReplyKeyPair`) so an
 * in-process extension reload keeps the same key; a real process restart
 * mints a new one, which is what makes pre-restart `targetPublicKey`
 * stamps stale.
 */
const replyKeyPair = processReplyKeyPair();

/**
 * The shared completion-evidence READ (`run-evidence.ts`): the one answer to
 * "is this run's work already on disk?", bound to this process's dir reads, its
 * candidate scan and its clock, and consumed by the `subagent_tasks` display arms
 * and the reroute proof alike. Its memo is per-process state, like the registry,
 * and it reads without ever settling — settling stays the lifecycle's.
 */

const evidence = createEvidenceReader({
  // Validated sidecar proof (finite `at`): a torn or malformed `.exit`
  // must not read as finished here any more than in the lifecycle.
  hasExitSidecar: (dir, runId) => readExitSidecarAt(dir, runId) !== undefined,
  // The fourth input: a run whose `enforcement-paused.json` marker is active
  // is waiting for the orchestrator to fix the broken rule, so its clean
  // waiting-turn answer is not completion. Read off disk through the dir the
  // caller resolved (adoption-aware), the same source as the lifecycle's effect.
  isEnforcementPaused: (dir) => readEnforcementPaused(dir).paused.length > 0,
  // The fifth input: a run with an active `run-hold.json` entry is waiting
  // on its owner, so its clean waiting-turn answer is not completion. The
  // one `holdPolicy` binding (any entry counts, including one past its `timeoutAt`).
  isHeld: (dir: string) => holdPolicy.hasAnyHold(dir),
  evidenceStamp,
  extractRunResult,
  // Through a thunk: the candidate scan is declared below with the writers that
  // invalidate it, and module init must not touch it (TDZ).
  allRunCandidates: () => allRunCandidates(),
  now: () => Date.now(),
});

/** Directory of this extension, so `child-done.ts` can be passed to a child by absolute path. */
const SELF_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Bounded launch recovery for a stalled first prompt. When the submitting
 * Enter is lost to the TUI (the text sits in the editor and herdr answers
 * `agent_prompt_stalled`), re-send the Enter and observe the state, up to
 * {@link PROMPT_RECOVERY_ATTEMPTS} times. Each observation waits
 * {@link PROMPT_RECOVERY_WAIT_MS} — three 5 s observations keep the existing
 * 15 s maximum recovery budget while allowing repeated Enter delivery, and a
 * launch that cannot start still fails (pane kept as evidence).
 */
const PROMPT_RECOVERY_ATTEMPTS = 3;
const PROMPT_RECOVERY_WAIT_MS = 5_000;

/**
 * Bounded patience for the interrupt handshake: how long to wait for a pane to
 * report `idle` after an Escape.
 *
 * This is the one deliberate blocking wait in this module, and it is allowed
 * because it is part of an *explicit* `subagent_tasks` operation the user asked
 * for — not a completion wait, not a poll loop. Ending the turn is still how the
 * orchestrator waits for subagents to *finish*; this only bounds the moment an
 * interrupt takes effect.
 */
const INTERRUPT_IDLE_TIMEOUT_MS = 30_000;

/**
 * Tools that can open a skill file. An agent whose allowlist has none of these
 * gets the catalogue as a map only, with the "delegate it" wording instead of
 * paths it cannot read (`--tools` is an allowlist, so an undeclared reader is
 * genuinely absent). `read_skill` is the intended route; a plain `read` works.
 */
const READING_TOOLS = new Set(["read", "read_skill"]);

/**
 * Env var carrying this process's delegation ancestry: the agent names from the
 * human's orchestrator down to and including this one, comma-separated.
 *
 * Absent means the human's orchestrator, which may spawn anything. A child is
 * launched with this set by its *parent*, so no model can forge its own
 * ancestry — which is what makes {@link lineageRejection} trustworthy.
 *
 * This replaced a numeric depth cap. A number had to be tuned (and was wrong
 * once — a cap of 1 silently refused the orchestrator's own child), and it
 * bounded the tree without expressing the actual rule. The lineage encodes the
 * rule directly: no agent may appear twice in its own ancestry, so every
 * generation must introduce a new agent and a finite roster ends the chain by
 * itself. `librarian → librarian` is impossible by construction rather than by
 * arithmetic.
 */
const LINEAGE_ENV = SHARED_LINEAGE_ENV;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const runs = new Map<string, RunRecord>();

/**
 * Run ids `spawnRun` is launching right now: registered in `runs`, pane not yet
 * attached. The lifecycle's `isLaunching` reads it so a sweep or query in the
 * launch window observes the run instead of failing it as `no-pane`.
 * Process-local and never persisted: after a restart nothing is in flight, so a
 * paneless record left by a crash mid-spawn still settles.
 */
const launchingRunIds = new Set<string>();
/** Per-run abort controllers for in-flight launches, used to wake readiness waits on cancel. */
const launchingAbortControllers = new Map<string, AbortController>();

/**
 * pi's resolved skill catalogue for this session, captured from the most recent
 * `before_agent_start`.
 *
 * A child's catalogue must cover installed packages and project-local skills, not
 * just `agent/skills/` — and it must respect the human's resource filters. pi has
 * already done both by the time it builds the orchestrator's prompt, so the list
 * is taken from there rather than re-derived from `settings.json` (which would be
 * a second parser of a format pi owns, the mistake `AGENTS.md` warns about).
 *
 * Undefined until the first turn starts, which `spawnRun` falls back around. A
 * spawn can only happen inside a tool call, so in practice it is always set.
 */
let piSkillCatalogue: SkillEntry[] | undefined;

/**
 * The on-disk candidate list behind {@link allRunCandidates}, or `undefined`
 * when the next question has to re-scan. One scan is a `readdir` plus a small
 * `JSON.parse` per run dir (measured 4-6 ms over the 650-dir corpus), which is
 * cheap once and wasteful eight times in a sweep.
 *
 * The window is closed by anything that can change what a scan would find,
 * rather than by a clock: a memo left open across a local mutation is how a
 * *missed* pending spawn happens, and a missed pending spawn is the exact bug
 * this predicate exists to prevent. Note what is NOT memoized — the `.exit`
 * sidecar, which `pendingSpawnsOf` reads fresh every call, so a spawn that
 * finishes while a memo is open still stops holding its parent open. Only the
 * record set is cached, and the fields it caches (`parentRunId`, `ownerPane`,
 * `startedAt`) are stamped once at spawn and never rewritten.
 */
let runCandidateScan: { rec: RunRecord; dir: string }[] | undefined;

/** Closes {@link runCandidateScan}. Every writer of a run dir calls it. */
const invalidateRunScan = (): void => {
  runCandidateScan = undefined;
};

function saveMeta(rec: RunRecord): void {
  try {
    writeRunArtifact(dirFor(rec.runId), metaPath(dirFor(rec.runId)), JSON.stringify(rec, null, 2));
  } catch {
    // Losing the meta file degrades a run to "unknown after restart"; the
    // session transcript on disk is unaffected, so this never blocks work.
  }
  // Any meta write can change what a candidate scan would return — a status the
  // spawns block prints, a record that settles — so the memo closes on every
  // writer rather than on a clock.
  invalidateRunScan();
  // A meta write can also stamp or transition this run's root ownership,
  // so the session probe's cached classification must be re-read too.
  invalidateSessionAsyncRun(rec.runId);
}

/**
 * Persist the early launch marker for `rec` in `dir`, so another process
 * sees the in-flight spawn before its first `meta.json`. Best-effort like
 * {@link saveMeta}: losing it only falls back to the spawning process's
 * in-memory `launchingRunIds` overlay, never blocks the launch.
 */
function writeLaunchMarker(rec: RunRecord, dir: string): void {
  try {
    writeRunArtifact(dir, launchingPath(dir), JSON.stringify(rec, null, 2));
  } catch {
    // See saveMeta: the in-memory registry still covers this process.
  }
  invalidateRunScan();
}

/**
 * Remove the early launch marker for a run dir whose launch has settled.
 * `meta.json` is authoritative from that point, so a leftover marker is
 * harmless (the scan prefers it), but removing it keeps the run dir to
 * one source of truth. Best-effort.
 */
function removeLaunchMarker(dir: string): void {
  try {
    rmSync(launchingPath(dir), { force: true });
  } catch {
    // A stale marker beside a readable meta.json is never surfaced.
  }
  invalidateRunScan();
}

/**
 * Rebuilds the in-memory registry from `meta.json` files. A record that says
 * `running` may be stale (the parent restarted, or the child died silently);
 * it is reclassified lazily by the next `status` / `wait` / `result` call,
 * not at load — probing herdr at extension load would slow every pi start.
 * The trust gate is `readRunRecordFromDisk`'s (pattern + id/dir identity), not
 * spelled here, and the base is `[RUNS_DIR]` because `runDirBases()` is declared
 * below the load call.
 */
function loadRegistry(): void {
  // Launch markers are excluded: a spawn still launching in another process
  // must not enter this registry as a paneless record before its owner
  // settles it (pending-spawn scans read markers separately).
  for (const { rec } of listRunCandidates([RUNS_DIR], { includeLaunchMarkers: false })) runs.set(rec.runId, rec);
}

loadRegistry();

/**
 * The bases a run this process may never have spawned can live in: this
 * process's own runs dir. The two deliberate exceptions to own-dir reads in
 * `../lib/layout.ts` — `adoptRunFromDisk`'s rescue retry and the ledger's
 * `parentRunIsFinished` parent lookup — both read through this.
 */
const runDirBases = (): string[] => runDirBasesOf(RUNS_DIR);

/** Parent-side recovery is journal-only: it never takes a fresh cwd diff. */
function recoverWorkerDiff(rec: RunRecord): void {
  if (rec.agent !== "worker" || rec.status !== "done") return;
  try {
    finalizeWorkerDiff({ runDir: dirFor(rec.runId), runId: rec.runId, runDirBases: runDirBases() });
  } catch {
    // Recovery is best-effort and must never block the terminal transition.
  }
}

/**
 * Every run record on disk under {@link runDirBases}, with its directory,
 * plus this process's in-flight launches, which have no `meta.json` yet.
 *
 * The candidate set of the pending-spawn question, the spawns block, and the
 * orphan settle. Records this process never spawned are included on purpose —
 * the dir is global — and one found outside {@link dirFor}'s answer is recorded
 * in `adoptedRunDirs` on the way past, the same way {@link adoptRunFromDisk}
 * records it, so a later transcript or sidecar read for that run looks in the
 * directory it was actually enumerated from.
 *
 * The scan itself includes early launch markers, so another process's
 * in-flight spawn is visible before its first `meta.json` (see
 * `listRunCandidates`). This process's launches are also appended from
 * the in-memory registry as a fallback if a marker write was lost:
 * `spawnRun` registers a record and marks it launching long before its
 * first `saveMeta`. The append reads the live `launchingRunIds` set, not
 * the memo, so it cannot go stale; `pendingSpawnsOf` then applies its own
 * sidecar/terminal/defer rules to the in-memory record as it would to a
 * scanned one.
 */
const allRunCandidates = (): { rec: RunRecord; dir: string }[] => {
  const scanned = (runCandidateScan ??= listRunCandidates(runDirBases()));
  for (const { rec, dir } of scanned) {
    if (dir !== dirFor(rec.runId) && !adoptedRunDirs.has(rec.runId)) adoptedRunDirs.set(rec.runId, dir);
  }
  if (launchingRunIds.size === 0) return scanned;
  const seen = new Set(scanned.map(({ rec }) => rec.runId));
  const out: { rec: RunRecord; dir: string }[] = [...scanned];
  for (const runId of launchingRunIds) {
    if (seen.has(runId)) continue;
    const rec = runs.get(runId);
    if (rec) out.push({ rec, dir: dirFor(runId) });
  }
  return out;
};

/**
 * The claimed parent's record and the run dir it lives in, from {@link runDirBases} —
 * the first base that has it. Reads the record *without* registering it (no
 * `runs.set`, no `adoptedRunDirs` entry): a reroute marker's `parentRunId` is
 * model text, not a notice addressed to this pane, so it must not enter the
 * registry where `subagent_tasks list` would surface it and `cancel`/
 * `interrupt` could address it. The local `join(base, runId)` is the dir the
 * evidence reads need, standing in for `dirFor` without the mapping.
 */
const findRunRecordInAnyBase = (runId: string): { rec: RunRecord; dir: string } | undefined => {
  for (const base of runDirBases()) {
    const rec = readRunRecordFromDisk(base, runId);
    if (rec) return { rec, dir: join(base, runId) };
  }
  return undefined;
};

/**
 * Registers a run from its on-disk run dir — the rescue path for a notice
 * that arrives after a parent restart, when the meta file was lost but the
 * run dir (and its session transcript) survived.
 *
 * The meta.json's runId must match the dir name: that identity is what the
 * run dir layout assumes. The pane is not probed here — liveness
 * classification is the same lazy job `loadRegistry` leaves to the next
 * `status` / `wait` / `result` call.
 *
 * The id gate lives in `readRunRecordFromDisk` (the reader derives the dir
 * from the id and validates it), so a model-supplied `../x` never reaches the
 * filesystem through this path. `RUNS_DIR` is this process's own dir and the
 * only base scanned; a record found in it is recorded in `adoptedRunDirs` when
 * it is not where `dirFor` would look, so `dirFor` keeps its transcript,
 * sidecar and meta reads where they actually are.
 */
function adoptRunFromDisk(runId: string): RunRecord | undefined {
  const existing = runs.get(runId);
  if (existing) {
    recoverWorkerDiff(existing);
    return existing;
  }
  for (const base of runDirBases()) {
    const rec = readRunRecordFromDisk(base, runId);
    if (!rec) continue;
    runs.set(runId, rec);
    const dir = join(base, runId);
    if (dir !== dirFor(runId)) {
      adoptedRunDirs.set(runId, dir);
      // The memo's entry for this id carries the other dir; drop the whole scan
      // rather than patch one entry.
      invalidateRunScan();
    }
    recoverWorkerDiff(rec);

    return rec;
  }
  return undefined;
}

/**
 * The one production run lifecycle: every owned-run reconciliation, launch
 * failure, cancellation and sweep goes through it (see `run-lifecycle.ts`).
 */
const lifecycle: RunLifecycle = createRunLifecycle({
  probe: probeAgent,
  close: (paneId) => closePane(paneId),
  extract: extractRunResult,
  hasSidecar: (dir, runId) => readExitSidecarAt(dir, runId) !== undefined,
  // The timestamp proof for the sidecar-first arm: only a readable
  // sidecar with a finite `at` settles, and `finishedAt` takes that `at`.
  sidecarAt: readExitSidecarAt,
  evidenceStamp,
  saveMeta,
  finalizeWorkerDiff: recoverWorkerDiff,
  runDirOf: dirFor,
  now: Date.now,
  delay: sleep,
  isLaunching: (runId) => launchingRunIds.has(runId),
  // The third input to the completion predicate: a run with unfinished launches
  // of its own is not finished, however clean its last turn ended. Read off disk
  // (every run dir under both bases), which is why it is an effect — the
  // lifecycle must not learn to enumerate the registry itself.
  hasPendingSpawns: (rec) => pendingSpawnsOf(rec, allRunCandidates(), Date.now()).length > 0,
  // The fourth input to the completion predicate: a run whose
  // `enforcement-paused.json` marker is active is waiting for the orchestrator
  // to fix the broken rule, so a clean waiting-turn answer is not completion.
  // Read off disk through `dirFor` (adoption-aware), which is why it is an
  // effect — the lifecycle must not learn to read run dirs itself.
  isEnforcementPaused: (rec) => readEnforcementPaused(dirFor(rec.runId)).paused.length > 0,
  // The fifth input to the completion predicate and the terminal hold
  // clear: the one `holdPolicy` binding (any entry counts, including one
  // past its `timeoutAt`; expiry-driven cancellation is below).
  holdPolicy,
});

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

interface SpawnParams {
  agent: string;
  task: string;
  cwd?: string;
  model?: string;
  /**
   * The kanban card id this delegation does, when the caller passed one.
   * The child is told it (env + system-prompt block) and its todo list is the
   * card; the board reads that list live from the child's session file.
   */
  card?: string;
  /**
   * An explicit per-launch remote environment for the child (`local` or a
   * configured host name). Omitted, the child inherits this process's
   * published environment; an explicit value is per-launch only and never
   * moves this process's environment.
   */
  environment?: string;
  /**
   * Completed worker run ids whose diff bundles a reviewer quality pass should
   * review. Valid only for agent `reviewer`; omitted keeps the legacy file-list
   * fallback. Process-stamped caller identity authorizes the bundles.
   */
  workerRunIds?: readonly string[];
  /**
   * Who is asking: a model's tool delegation, or the extension's own health
   * check of `targetRunId`. Internal — it is not part of the public `subagent`
   * schema, and only the system origin relaxes `callable_by`.
   */
  origin: SpawnOrigin;
}

export interface SpawnOutcome {
  ok: boolean;
  rec?: RunRecord;
  error?: string;
}

/** What one launch attempt needs from the world, so a test can supply its own. */
export interface Launcher {
  createChildPane: typeof createChildPane;
  renamePane: typeof renamePane;
  startAgent: typeof startAgent;
  closePane: typeof closePane;
  /**
   * Readies the pane's shell before `startAgent` types `pi` into it. Optional:
   * stubs omit it. The real one makes a compiled pi (Pi-Bolt) launch *itself*
   * as the child (see {@link prepareChildShell}).
   */
  preparePane?: (paneId: string) => Promise<void>;
  /**
   * Creates a per-attempt event-driven prompt readiness controller. Optional:
   * test stubs may omit it and retain their existing behavior.
   */
  createPromptReadiness?: PromptReadinessFactory;
}

/**
 * Under a compiled pi (Pi-Bolt), `herdr agent start --kind pi` would type a
 * bare `pi` that the pane's rc files resolve to the node install, so the child
 * would silently run a different pi. Put a `pi` symlink to this executable
 * first on the pane shell's PATH. Exported in the shell rather than passed as
 * `--env PATH=`, which `~/.bashrc` re-prepends over. A no-op otherwise.
 */
async function prepareChildShell(paneId: string): Promise<void> {
  if (!runningCompiled()) return;
  const dir = piShimDir();
  const ran = dir ? await runInPane(paneId, prependPathCommand(dir)) : { ok: false, error: "no private shim dir" };
  // Not fatal (the child still starts, as the PATH's pi), but it is the exact
  // silent mis-launch this exists to prevent, so say so.
  if (!ran.ok) console.warn(`subagent-herdr: child may run a non-Pi-Bolt pi (shim: ${ran.error ?? "herdr refused"})`);
}

const realLauncher: Launcher = {
  createChildPane,
  renamePane,
  startAgent,
  closePane,
  preparePane: prepareChildShell,
  createPromptReadiness,
};

/** Outcome of the one launch attempt. */
export interface AttemptOutcome {
  ok: boolean;
  paneId?: string;
  tabId?: string;
  /** Set when the attempt failed; the reason to record and to report. */
  error?: string;
}

/**
 * Opens a pane and tries to get a pi child interactive on the fallback router.
 *
 * The child always launches on `fallback/auto` with its chain in the env, so
 * there is no physical-model launch path. A failure here is a *launch*
 * failure — pi exited before its TUI came up, which herdr reports as "did not
 * become interactive". With a non-empty chain the router registers, so pi
 * starts: it exits at startup only when the router does *not* register (the
 * chain-less case `spawnRun` refuses up front), which is why a dead model
 * never reaches this path — an unservable chain fails at the first request.
 *
 * The pane is kept on a genuine failure: herdr destroys scrollback with the
 * pane, and the failure is the one a human needs to read. A *name* refusal is
 * the exception — herdr never ran pi, so there is no scrollback to keep and the
 * pane is always closed.
 *
 * Exported (with `Launcher`) so a test can supply its own world: the name-
 * refusal handling below is the logic that keeps a name refusal from being
 * read as a dead model, and a stub launcher is the only way to pin it without
 * a live herdr.
 */
export async function launchAttempt(
  agent: AgentInfo,
  rec: RunRecord,
  dir: string,
  promptPath: string,
  launcher: Launcher = realLauncher,
  fallbackChain: readonly string[],
  signal?: AbortSignal,
  rootSessionId?: string,
): Promise<AttemptOutcome> {
  // The child's pane env: its run identity, and — the key to child →
  // orchestrator messaging — this orchestrator's own pane id, which herdr
  // injects into our process as HERDR_PANE_ID.
  //
  // The child's lineage is ours plus the child: our own comes from the env our
  // parent stamped, so ancestry is accumulated by processes rather than trusted
  // from a model.
  const env = buildChildEnv(
    rec,
    process.env.HERDR_PANE_ID,
    dir,
    [...parseLineage(process.env[LINEAGE_ENV]), rec.agent],
    fallbackChain,
    rec.card,
    childAncestry(process.env),
    rootSessionId,
    childReplyKeys(process.env, replyKeyPair.publicKey),
    typeof rec.environment === "string" ? rec.environment : undefined,
  );
  const label = `${agent.name} ${rec.runId}`;
  const pane = await launcher.createChildPane(rec.cwd, label, env);
  if (!pane) {
    return {
      ok: false,
      error:
        "Could not open a herdr tab: is the herdr server running? Check `herdr status`. Subagents need herdr to spawn their agent tabs.",
    };
  }
  await launcher.renamePane(pane.paneId, label);
  await launcher.preparePane?.(pane.paneId);

  // The child always launches on the router: `fallback/auto` names the router,
  // and the chain in the env tells it what to route between (and applies any
  // pinned thinking level at route time). There is no physical-model path, so
  // the `--model` flag is the constant `buildChildArgv` pushes on its own.
  const argv = buildChildArgv({
    childDonePath: join(SELF_DIR, "child-done.ts"),
    runDir: dir,
    runId: rec.runId,
    tools: agent.tools,
    systemPromptPath: promptPath,
    card: rec.card,
    projectApprove: childApproveFlag({
      childCwd: rec.cwd,
      projectDir: rec.projectDir,
      // Mirrors `rootsForRun`: a record that does not say it was trusted was
      // not; presence of `projectDir` is not a trust grant.
      projectTrusted: rec.projectTrusted === true,
      // The child inherits this process's agent dir (`buildChildEnv` forwards
      // PI_CODING_AGENT_DIR when set), so its trust store is the one `agentDir()`
      // names. `get` walks to the nearest ancestor entry; `null` is "no saved
      // decision".
      childTrustRequired: hasTrustRequiringProjectResources(rec.cwd),
      // A throwing lookup counts as "no saved decision" (`childTrustDecisionSaved`
      // fails closed): a malformed trust.json or a contended store lock must never
      // hand a foreign child silent trust, and pi's own trust resolution has no
      // fallback for a store that throws here.
      childTrustSaved: childTrustDecisionSaved(() => new ProjectTrustStore(agentDir()).get(rec.cwd)),
    }),
  });
  // Registered under a *run-scoped* name: herdr agent names are globally
  // unique, so the bare `agent.name` let one live child lock out every sibling
  // (see herdrAgentName). The label above stays human-readable.
  let readiness: ReturnType<PromptReadinessFactory> | undefined;
  try {
    readiness = launcher.createPromptReadiness?.(pane.paneId);
    if (readiness) {
      const attached = await readiness.attach(signal);
      if (!attached.ok) {
        return {
          ok: false,
          paneId: pane.paneId,
          tabId: pane.tabId,
          error: attached.error,
        };
      }
    }

    const started = await launcher.startAgent(herdrAgentName(agent.name, rec.runId), pane.paneId, argv);
    if (started.ok) {
      if (readiness) {
        const ready = await readiness.wait(signal);
        if (ready.status === "aborted") {
          return {
            ok: false,
            paneId: pane.paneId,
            tabId: pane.tabId,
            error: `Launch of pane ${pane.paneId} was aborted while waiting for prompt readiness.`,
          };
        }
        if (ready.status === "timeout") {
          return {
            ok: false,
            paneId: pane.paneId,
            tabId: pane.tabId,
            error: `pi in pane ${pane.paneId} did not become ready for prompts on ${FALLBACK_MODEL_REF} (see that pane's output).`,
          };
        }
      }
      return { ok: true, paneId: pane.paneId, tabId: pane.tabId };
    }

    // Name rejections are not launch failures: herdr refused before pi ever ran,
    // and the pane holds nothing but a shell prompt (no scrollback to preserve,
    // hence the unconditional close). Reported without a pane id so the refusal
    // is not read as a dead model.
    //
    // The two codes get different remedies on purpose: they are distinct failures
    // and `herdr agent list` is a dead end for a malformed name. Collapsing them
    // into one message would repeat, one level up, the flattening this whole
    // change exists to undo.
    const scoped = herdrAgentName(agent.name, rec.runId);
    if (started.error === "agent_name_taken") {
      await launcher.closePane(pane.paneId);
      return {
        ok: false,
        error:
          `herdr already has a live agent named "${scoped}" (agent_name_taken), so this child could not register. ` +
          `Names are unique among live agents; run \`herdr agent list\` to see what holds it.`,
      };
    }
    if (started.error === "invalid_agent_name") {
      await launcher.closePane(pane.paneId);
      return {
        ok: false,
        error:
          `herdr rejected the name "${scoped}" as malformed (invalid_agent_name). A name must match ` +
          `[a-z][a-z0-9_-]{0,31} — at most 32 characters including the "-${rec.runId}" suffix (9). ` +
          `Rename the agent definition's \`name\` field.`,
      };
    }

    return {
      ok: false,
      paneId: pane.paneId,
      tabId: pane.tabId,
      error: `pi in pane ${pane.paneId} did not become interactive on ${FALLBACK_MODEL_REF}${
        started.error ? ` (herdr said: ${started.error})` : ""
      } (see that pane's output).`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      paneId: pane.paneId,
      tabId: pane.tabId,
      error: `Launch failed for pane ${pane.paneId}: ${message}`,
    };
  } finally {
    if (readiness) {
      try {
        await readiness.close();
      } catch {
        // Cleanup failures must never mask the launch outcome or create an uncaught rejection.
      }
    }
  }
}

/**
 * Spawns one herdr agent for a subagent definition: a new tab in this
 * workspace (one fresh shell pane, native `pi` child), task prompt.
 *
 * The child launches once, on `fallback/auto` with its chain
 * (`childFallbackChain`) in the env — there is no per-model launch loop, because
 * a launch failure names the router, not one of the chain's models, and hopping
 * is the running child's job. A declaration with no syntactically usable
 * reference is refused up front, before any run dir, registry entry, or pane.
 *
 * With a non-empty chain the router registers, so pi starts and accepts the
 * prompt; a chain the router cannot *serve* (an entry it cannot resolve) fails
 * at the first request, not at the launch. Pi exits at startup only when the
 * router does not register — the chain-less case the up-front refusal covers.
 * The prompt half of the attempt therefore guards a lost keypress (herdr typed
 * the task but the turn never started), not a dead model.
 *
 * The pane is kept on a genuine failure: herdr destroys scrollback with the
 * pane, and the failure is what a human needs to read. A *name* refusal is the
 * exception — herdr never ran pi, so the pane is closed and no pane id is
 * reported (closing the tab's only pane closes the tab).
 *
 * A child that accepted its task and then died has written part of a
 * transcript and burned tokens; re-running it is a decision for the caller,
 * not a reflex here.
 */
const MAX_RUN_ID_ATTEMPTS = 8;

async function spawnRun(params: SpawnParams, baseCwd: string, roots: ResourceRoots, fallbackSessionId?: string): Promise<SpawnOutcome> {
  // Allocate the run id and open the session-async launch overlay before
  // the first await and before any meta.json write, so a probe counts
  // this run from the moment the launch begins. The overlay is retired
  // in the finally below, on every exit — admission refusals included.
  const rootSessionId = rootSessionIdForProcess(process.env, fallbackSessionId);
  // Authorize reviewer bundle requests before allocating a run id or opening
  // the session-async launch overlay: an invalid or unauthorized workerRunIds
  // request spends no launch state at all.
  const callerRunId =
    typeof process.env.PI_SUBAGENT_RUN_ID === "string" && COMPATIBLE_RUN_ID_PATTERN.test(process.env.PI_SUBAGENT_RUN_ID)
      ? process.env.PI_SUBAGENT_RUN_ID
      : undefined;
  const workerAuthorization = authorizeWorkerRunIds({
    agent: params.agent,
    ...(params.workerRunIds === undefined ? {} : { workerRunIds: params.workerRunIds }),
    callerRootSessionId: rootSessionId ?? "",
    ...(callerRunId === undefined ? {} : { callerRunId }),
    runDirBases: params.workerRunIds === undefined ? [] : runDirBases(),
  });
  if (!workerAuthorization.ok) return { ok: false, error: workerAuthorization.error };
  const reviewerBundles = workerAuthorization.mode === "bundles" ? workerAuthorization.bundles : undefined;
  let runId = makeRunId();
  const startedAt = Date.now();
  let sessionAsyncLaunch = beginSessionAsyncLaunch({
    runId,
    rootSessionId,
    dir: dirFor(runId),
    startedAt,
  });
  try {
    // This process's ancestry, written by whoever spawned us. Drives both the
    // cycle check and `callable_by`, and is the one input here a model cannot
    // influence.
    const lineage = parseLineage(process.env[LINEAGE_ENV]);
    // The health-check path hands us `target.cwd` straight from a hostile /
    // truncated meta.json (`loadRegistry` validates only the runId), so a
    // non-string baseCwd is possible: the trust probes below
    // (`hasTrustRequiringProjectResources`, `join`) would throw on it. Bogus
    // cwds are now refused by `admitSpawn` before any pane; `baseCwdSafe` stays
    // only as the stamping guard.
    const baseCwdSafe = typeof baseCwd === "string" && baseCwd ? baseCwd : undefined;
    // Resolve against the ordered roots the caller computed — the project layer
    // first, when it is active — plus every skill's agents. Unlike the prompt
    // inventory this does not gate on the loaded set: spawning happens with no
    // session context, and a skill loaded mid-session would otherwise be invisible
    // here and fail a delegation the agent was just told to make.
    const roster = await delegationRoster({ roots, lineage });

    // Refuse before spending anything: no run dir, no registry entry, no pane.
    const admission = admitSpawn(
      {
        agent: params.agent,
        task: params.task,
        // A relative model-chosen cwd is resolved against the parent's cwd
        // (never the herdr server's) before admission, so the record, the
        // pane, and the trust flag all see one absolute path.
        cwd:
          typeof params.cwd === "string"
            ? normalizeChildCwd(params.cwd, baseCwd, homedir())
            : params.cwd ?? baseCwd,
        model: params.model,
        origin: params.origin,
        environment: params.environment,
      },
      roster.all,
      lineage,
      hostNames(),
      process.env[ENV_VAR] ?? LOCAL_ENV,
    );
    if (!admission.ok) return { ok: false, error: admission.error };
    const { agent, chain } = admission;


    // Validate the name herdr will actually receive, not the definition name:
    // scoping costs 9 characters, so a legal bare name can still exceed herdr's
    // 32-char ceiling once scoped. Checking the bare string let that through to
    // fail late, after a pane had been opened and closed.
    const nameProblem = childNameRejection(agent.name, runId);
    if (nameProblem) return { ok: false, error: nameProblem };

    // The project's `.pi` dir the record tracks, whenever the admission project
    // carried trust-requiring resources: `resourceRoots` sets it when the layer
    // was loaded, and the fallback keeps it tracked when the layer was NOT, so
    // an untrusted child still gets its `--no-approve` (`childApproveFlag`
    // derives from the pair). Presence is not the trust state — that is
    // `projectTrusted`; legacy records lack both and load as profile-only.
    const trustRequired = baseCwdSafe !== undefined && hasTrustRequiringProjectResources(baseCwdSafe);
    const trackedProjectDir = roots.projectDir ?? (trustRequired ? join(baseCwdSafe!, ".pi") : undefined);

    let dir: string | undefined;
    mkdirSync(runsDir(agentDir()), { recursive: true });
    for (let attempt = 0; attempt < MAX_RUN_ID_ATTEMPTS; attempt++) {
      if (!RUN_ID_PATTERN.test(runId)) {
        return { ok: false, error: `makeRunId returned an invalid current run id: ${runId}` };
      }
      const candidateDir = runDir(agentDir(), runId);
      const known = runs.has(runId) || launchingRunIds.has(runId) || adoptedRunDirs.has(runId);
      if (!known) {
        try {
          mkdirSync(candidateDir, { recursive: false });
          dir = candidateDir;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      if (attempt + 1 >= MAX_RUN_ID_ATTEMPTS) {
        return { ok: false, error: `Could not allocate a unique run id after ${MAX_RUN_ID_ATTEMPTS} attempts.` };
      }
      const previousLaunch = sessionAsyncLaunch;
      runId = makeRunId();
      sessionAsyncLaunch = beginSessionAsyncLaunch({
        runId,
        rootSessionId,
        dir: runDir(agentDir(), runId),
        startedAt,
      });
      endSessionAsyncLaunch(previousLaunch);
    }
    if (dir === undefined) return { ok: false, error: "Could not allocate a run directory." };

    const rec: RunRecord = {
      runId,
      agent: agent.name,
      task: admission.task,
      cwd: admission.cwd,
      ...(trackedProjectDir !== undefined
        ? { projectDir: trackedProjectDir, projectTrusted: roots.projectDir !== undefined }
        : {}),
      // The parsed head ref, for diagnostics only: the child runs on the router,
      // and which physical model answers is up to it.
      model: parseChainItem(chain[0]!)!.ref,
      status: "running",
      startedAt,
      // The chain handed to the router, recorded so a reader of a finished run
      // can see what the child could hop between.
      fallbackChain: [...chain],
      ...(admission.healthCheckOf ? { healthCheckOf: admission.healthCheckOf } : {}),
      // The spawning parent's pane, stamped before the record is registered:
      // only this pane's process may autonomously sweep the run (see
      // isOwnedBy). Absent when the process has no pane of its own.
      ...(process.env.HERDR_PANE_ID ? { ownerPane: process.env.HERDR_PANE_ID } : {}),
      // This process's own run id, when it has one: the parent relation
      // `pendingSpawnsOf` selects on. Process-stamped like the pane above and the
      // ancestry chain (never model-supplied), and gated on the run-id pattern for
      // the same reason `loadRegistry` gates on it — the value comes from this
      // process's env, and an env a parent could not have set is not a parent.
      ...(process.env.PI_SUBAGENT_RUN_ID && COMPATIBLE_RUN_ID_PATTERN.test(process.env.PI_SUBAGENT_RUN_ID)
        ? { parentRunId: process.env.PI_SUBAGENT_RUN_ID }
        : {}),
      // The card this run does, when the parent passed one (see SpawnParams).
      ...(params.card !== undefined ? { card: params.card } : {}),
      // The root session that owns this run's async work: process-stamped
      // identity, never a model-supplied parameter. `fallbackSessionId` is
      // the caller's current session id when it has one (the tool path);
      // nested processes ignore it and keep the inherited root.
      ...(rootSessionId !== undefined ? { rootSessionId } : {}),
      // The admitted environment, stamped on every new record (including
      // `local`): launchAttempt passes it through, and a health check
      // inherits it from the target's record.
      environment: admission.environment,
    };
    // Register in-memory now, not only on disk: subagent_tasks resolves ids
    // from this map, and a fresh spawn must be statusable — and cancellable —
    // within the same process before its pane exists (the disk registry is what
    // a *restarted* parent rebuilds). The launch marker goes in first and comes
    // out only once the launch has settled, so no sweep in between reads the
    // pane-less record as evidence.
    const launchAbort = new AbortController();
    launchingRunIds.add(rec.runId);
    launchingAbortControllers.set(rec.runId, launchAbort);
    runs.set(rec.runId, rec);
    writeLaunchMarker(rec, dir);
    try {
      if (rec.agent === "worker") {
        try {
          await captureWorkerBaseline({
            runDir: dir,
            runId,
            task: admission.task,
            cwd: admission.cwd,
            environment: admission.environment,
          });
        } catch (error) {
          // Persist the failure before meta.json exists; the worker still launches
          // with an explicitly incomplete bundle.
          await writeWorkerBaselineError({ runDir: dir, runId, cwd: admission.cwd, error });
        }
      }
      return await launchRegisteredRun(agent, rec, dir, admission.task, chain, launchAbort.signal, rootSessionId, reviewerBundles);
    } finally {
      launchingRunIds.delete(rec.runId);
      launchingAbortControllers.delete(rec.runId);
      removeLaunchMarker(dir);
    }
  } finally {
    endSessionAsyncLaunch(sessionAsyncLaunch);
  }
}

/**
 * The launch half of {@link spawnRun}, for a record already registered and
 * marked as launching: system prompt, pane, pi, task prompt.
 *
 * A terminal transition during the launch wins. The only one possible is a
 * `subagent_tasks` cancel (sweeps and reads leave an in-flight launch alone),
 * and it finds no pane to close — so after every await this checks the record
 * again, and a superseded launch closes whatever pane it got, records nothing,
 * and reports an error. Never `launchFailed` (which rejects a non-running
 * record), never a stale `saveMeta` over the cancellation, never `ok`.
 */
async function launchRegisteredRun(
  agent: AgentInfo,
  rec: RunRecord,
  dir: string,
  task: string,
  chain: readonly string[],
  signal?: AbortSignal,
  rootSessionId?: string,
  workerBundles?: readonly AuthorizedWorkerBundle[],
): Promise<SpawnOutcome> {
  // A closure, not an inline comparison: TypeScript keeps `rec.status`
  // narrowed across awaits, and the cancel that changes it happens elsewhere.
  const superseded = (): boolean => rec.status !== "running";
  const abandon = async (paneId: string | undefined): Promise<SpawnOutcome> => {
    // The run is already terminal and durable; this pane belongs to no one.
    if (paneId) await closePane(paneId);
    return {
      ok: false,
      error: `Run ${rec.runId} was ${rec.status} while it was launching${
        paneId ? `; its pane ${paneId} was closed` : ""
      }.`,
    };
  };

  // The roots this record was admitted under, re-derived for the launch:
  // `rootsForRun` is the one re-derivation — a record that tracked a project
  // dir gets the granted dir's roots, trusted exactly when `projectTrusted`
  // says it was; a record without one falls back to its admission
  // cwd profile-only. `rec.cwd` is the admission cwd — the same one the
  // child pane opens in.
  const roots = rootsForRun(rec, agentDir());

  // The child's system prompt. Its body is the agent definition verbatim, plus
  // a skills catalogue when the agent declared one: pi builds `## Available
  // Skills` for the orchestrator only, so a subagent cannot otherwise know a
  // skill exists. A card run additionally gets the `## Assigned Kanban Card`
  // block: the child sees no board, so the card and its rules cross in the
  // prompt. Discovery failing costs the catalogue, never the launch.
  const promptPath = systemPromptPath(dir);
  let promptBody = agent.promptBody;
  const canRead = !agent.tools || agent.tools.length === 0 ||
    agent.tools.some((t) => READING_TOOLS.has(t));
  if (agent.skills && agent.skills.length > 0) {
    // pi's own resolved list covers packages and project scope and has the
    // human's resource filters already applied; scanning `agent/skills/` is the
    // fallback for the case where no turn has started yet.
    const available = piSkillCatalogue ?? (await discoverSkills(roots.skillsDirs));
    const selected = selectSkills(agent.skills, available);
    promptBody = appendSkillCatalogue(promptBody, selected, canRead);
  }
  // Active enforcement rules cross into every child's prompt regardless of the
  // agent's `skills:` allowlist; a discovery/validation failure costs the section,
  // never the launch. Rule-authored text is `<result>`-escaped for children.
  try {
    const eCwd = roots.projectDir ? dirname(roots.projectDir) : rec.cwd;
    const eRoots = enforcementRoots({
      profileDir: agentDir(),
      cwd: eCwd,
      projectTrusted: roots.projectDir !== undefined,
    });
    const rules = await syncAllSkills(eRoots);
    const section = renderEnforcementsSection(rules, { forChild: true, canRead });
    if (section) promptBody = `${promptBody.trimEnd()}\n\n${section.trim()}\n`;
  } catch {
    // Never block launch over enforcement skill discovery/rendering.
  }
  // The card id came off disk (a revival re-renders the prompt): the spawn
  // site validated it, this reader guards too — a malformed id would write a
  // prompt promising a card the child's env never carries (inert gate).
  const cardId = typeof rec.card === "string" && CARD_ID_PATTERN.test(rec.card) ? rec.card : undefined;
  if (cardId) promptBody = appendCardBrief(promptBody, cardId);
  let deliveryTask = task;
  let reviewerSystemPromptAppend: Buffer | undefined;
  if (superseded()) return abandon(undefined);
  try {
    if (workerBundles && workerBundles.length > 0) {
      const rendered = renderReviewerTask({ task, reviewerRunId: rec.runId, bundles: workerBundles });
      const renderedWithNotice = Buffer.concat([
        Buffer.from(`${REVIEWER_UNTRUSTED_DATA_NOTICE}\n\n`, "utf8"),
        rendered,
      ]);
      const plan = planReviewerDelivery({ renderedTask: renderedWithNotice });
      deliveryTask = plan.task;
      if (plan.mode === "system-prompt") reviewerSystemPromptAppend = plan.systemPromptAppend;
    }
    if (reviewerSystemPromptAppend) {
      writeRealFileAtomic(dir, reviewerTaskPath(dir), reviewerSystemPromptAppend);
    }
    writeRunArtifact(
      dir,
      promptPath,
      reviewerSystemPromptAppend
        ? Buffer.concat([
            Buffer.from(promptBody, "utf8"),
            Buffer.from("\n\n", "utf8"),
            reviewerSystemPromptAppend,
          ])
        : promptBody,
    );
  } catch {
    // A launch failure like any other, recorded through the lifecycle: left
    // `running` with no pane, the next sweep would fail it as `no-pane` and
    // health-check a run that never started. Synchronous since the check above.
    const error = `Could not write the child's system prompt or reviewer task for ${promptPath}.`;
    lifecycle.launchFailed(rec, { model: FALLBACK_MODEL_REF, error });
    return { ok: false, error };
  }

  // One attempt: open the pane, get pi interactive on the router, and get the
  // task accepted. The prompt half is a guard against a lost keypress, not a
  // model check: with a non-empty chain the router registers and pi starts,
  // so an unservable chain fails at the first request, after the prompt is in.
  let attempt: AttemptOutcome;
  try {
    attempt = await launchAttempt(agent, rec, dir, promptPath, realLauncher, chain, signal, rootSessionId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const paneId =
      typeof (err as { paneId?: unknown } | null)?.paneId === "string"
        ? (err as { paneId: string }).paneId
        : undefined;
    const tabId =
      typeof (err as { tabId?: unknown } | null)?.tabId === "string"
        ? (err as { tabId: string }).tabId
        : undefined;
    attempt = {
      ok: false,
      ...(paneId ? { paneId } : {}),
      ...(tabId ? { tabId } : {}),
      error: message,
    };
  }
  if (signal?.aborted) {
    await lifecycle.cancel(rec);
    return abandon(attempt.paneId);
  }
  // Cancelled mid-launch: the cancel closed nothing, so a pane opened since —
  // even a failed attempt's, normally kept as evidence — is closed here.
  if (superseded()) return abandon(attempt.paneId);
  if (!attempt.ok) {
    // Link the record to the kept pane so a reader of meta.json can find the
    // failure's scrollback; a name refusal closed its pane, so it reports none.
    // The attempt ran on the router, so the record names it, not the head ref.
    lifecycle.launchFailed(
      rec,
      { model: FALLBACK_MODEL_REF, error: attempt.error ?? "unknown launch failure" },
      attempt.paneId ? { paneId: attempt.paneId, tabId: attempt.tabId } : undefined,
    );
    return { ok: false, error: attempt.error ?? "The child could not be launched." };
  }

  // Deliver the task and verify the turn actually started (see promptAgent in
  // herdr.ts for why the plain form is not enough).
  const prompted = await promptAgent(attempt.paneId!, deliveryTask);
  let turnStarted = prompted.ok;
  if (!turnStarted) {
    // herdr typed the text but the turn never started — the submitting Enter
    // was lost to the TUI, with the task text sitting in the editor. Re-send
    // the Enter and observe, bounded: a single recovery Enter can itself be
    // lost or consumed by a transient TUI state (measured: 5 runs stalled
    // exactly this way), so retry up to PROMPT_RECOVERY_ATTEMPTS times. Success
    // exits immediately; a launch that cannot start still fails below with the
    // pane kept as evidence.
    // The observation watches `working` only (herdr's stall criterion also
    // accepts `blocked`); a turn that reaches `blocked` without ever reporting
    // `working` fails the launch — a pre-existing edge of `waitAgentWorking`,
    // not of this loop.
    for (let i = 0; i < PROMPT_RECOVERY_ATTEMPTS && !turnStarted; i++) {
      await sendKeys(attempt.paneId!, "enter");
      if (superseded()) return abandon(attempt.paneId);
      turnStarted = await waitAgentWorking(attempt.paneId!, PROMPT_RECOVERY_WAIT_MS);
      if (superseded()) return abandon(attempt.paneId);
    }
  }
  if (superseded()) return abandon(attempt.paneId);
  if (!turnStarted) {
    const error = `task prompt not accepted in pane ${attempt.paneId} (herdr said: ${prompted.error ?? "unknown"})`;
    // The pane is kept, so link the record to it like the launch-failure path.
    lifecycle.launchFailed(rec, { model: FALLBACK_MODEL_REF, error }, { paneId: attempt.paneId!, tabId: attempt.tabId });
    return { ok: false, error };
  }

  // Synchronous from the check above to the return: nothing can cancel the
  // run between the status guard and publishing its pane.
  rec.paneId = attempt.paneId;
  rec.tabId = attempt.tabId;
  saveMeta(rec);
  return { ok: true, rec };
}

/**
 * Spawns the health-check run that diagnoses a target: the release ledger's
 * `spawnHealthCheck` collaborator.
 *
 * A health check is a child like any other — same spawn path, same tools,
 * same wake — with two differences: it is spawned by this module rather than
 * by a model, and its record carries `healthCheckOf`, the target run it
 * exists to diagnose. The `healthcheck` definition's declared model and
 * fallback chain are used as-is.
 *
 * Policy-free by design: the recursion guard (a health check is never
 * health-checked), the reuse of a running check, and the synchronous
 * in-flight marker all live in `release-ledger.ts`, which calls this only
 * once it has decided a spawn is due.
 */
async function spawnHealthCheckRun(
  target: RunRecord,
  trigger: HealthCheckTrigger,
): Promise<SpawnOutcome> {
  return spawnRun(
    {
      agent: "healthcheck",
      cwd: target.cwd,
      task: buildHealthCheckTask(target, dirFor(target.runId), trigger),
      origin: { kind: "system-health-check", targetRunId: target.runId },
      // The target's environment, when stamped: a diagnosis runs where the
      // run it diagnoses ran, not in whatever environment this process
      // happens to publish. Legacy targets (no string) inherit as usual.
      ...(typeof target.environment === "string" ? { environment: target.environment } : {}),
    },
    target.cwd,
    // A health check inherits the TRUST GRANT of the run it diagnoses — the
    // dir the grant was made for, never trust for the model-chosen cwd:
    // `rootsForRun` re-derives the target's roots from its record, so a
    // cross-cwd check gets the GRANTED dir's project roots, not roots for
    // the target's own cwd — and with a different `.pi`, the strongest flag
    // is `--no-approve`.
    rootsForRun(target, agentDir()),
  );
}

/**
 * How a pane observation reads in `status`/`result` output: the herdr state for
 * a live pane, a named reachability failure for an unreachable herdr,
 * `launching` for a spawn still attaching its pane, and null for a gone (or
 * never-probed) pane. Unreachable is never shown as gone — absence was not
 * proven.
 */
function paneStateLabel(pane: PaneObservation): string | null {
  if (pane.kind === "state") return pane.status;
  if (pane.kind === "unreachable") return `unreachable (${pane.error ?? "unknown"})`;
  if (pane.kind === "launching") return "launching";
  return null;
}

// ---------------------------------------------------------------------------
// Briefings (the text a notice becomes) — every renderer lives in briefing.ts
// ---------------------------------------------------------------------------

/**
 * The briefing blocks bound to this process: answers and reports read from the
 * run dir through `dirFor`, the candidate memo the spawns block insists on
 * re-scanning, and the two herdr pane reads the pane diagnostic guards with.
 * The factory does no work at construction, so this is only closures — and the
 * ledger's declared `renderer: ReleaseRenderer` is what proves this object
 * still is a renderer, with no forwarding literal to keep in step here.
 */
const briefing = createBriefing({
  extractResult: (rec) => extractRunResult(dirFor(rec.runId), rec.runId),
  reports: (rec) => readReports(dirFor(rec.runId)),
  runCandidates: allRunCandidates,
  invalidateRunScan,
  paneLabel,
  readAgent,
});

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI): void {
  // This process's herdr pane, captured once at factory time: ownership is
  // stamped at spawn and compared at sweep time, and the env is the one fact
  // a restarted process can trust to identify itself. `undefined` (no herdr
  // pane) owns nothing — autonomous sweeps are a no-op, queries are not.
  const ownerPane = process.env.HERDR_PANE_ID;
  // The label the delivery walker stamps on a notice it delivers to THIS
  // process — `orchestrator` for the root, `agent runId` for a nested child.
  // The ledger compares it against a reroute marker's `deliveredTo` before
  // the note prints the marker as measured provenance; a process with no pane
  // has no label, and receives no herdr prompt in the first place.
  const selfLabel = process.env.HERDR_PANE_ID
    ? ancestorLabel({
        pane: process.env.HERDR_PANE_ID,
        runId: process.env.PI_SUBAGENT_RUN_ID ?? "",
        agent: process.env.PI_SUBAGENT_AGENT ?? "",
      })
    : undefined;


  // The trust gate's second half, frozen per session: pi decides
  // `isProjectTrusted()` once at startup, but `hasTrustRequiringProjectResources`
  // is a live disk walk — in an agents-only repo the model's own
  // `.pi/settings.json` would flip the gate mid-session with no prompt
  // (proven live). The snapshot re-probes only when `session_start` resets
  // it, so both halves are judged at the moment pi judged trust. The
  // CHILD-side probes (`childTrustRequired`, the spawn stamp) stay live: a
  // child decides trust fresh at its own startup.
  const trustSnapshot = new TrustRequiringSnapshot(hasTrustRequiringProjectResources);

  // -------------------------------------------------------------------------
  // Skill catalogue capture
  // -------------------------------------------------------------------------

  /**
   * Takes pi's resolved skill list for this turn, so a spawned child can be
   * given a catalogue that includes package and project-local skills.
   *
   * Read-only: this handler returns nothing, so it cannot perturb the
   * orchestrator's own prompt. A malformed list costs the catalogue (the spawn
   * path falls back to scanning `agent/skills/`), never the turn.
   */
  pi.on("before_agent_start", (event) => {
    try {
      const skills = event.systemPromptOptions?.skills;
      if (Array.isArray(skills)) piSkillCatalogue = skillEntriesFromPi(skills);
    } catch {
      // Leave the previous catalogue (or undefined) in place.
    }
  });

  // A project `.pi/agents/` the trust gate keeps unloaded is otherwise silent
  // (the user writes agents, sees no effect, no error), and a shadowed fleet
  // name is otherwise visible only as a changed From cell. Both say themselves
  // here, once per fresh parent session. A fleet child skips it: its cwd is the
  // parent's admission cwd and the parent already saw the notice.
  pi.on("session_start", async (event, ctx) => {
    // Root session identity first, before the child early return: nested
    // processes sync too (retaining or re-stamping the inherited root).
    // Guarded so a legacy test context without a session manager cannot
    // break session start; an unusable session id leaves the env alone.
    try {
      syncRootSessionForSessionStart({
        env: process.env,
        reason: event.reason,
        sessionId: typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined,
        sessionFile: typeof ctx.sessionManager?.getSessionFile === "function" ? ctx.sessionManager.getSessionFile() : undefined,
        previousSessionFile: event.previousSessionFile,
      });
    } catch {
      // Session identity never breaks a session start.
    }
    // pi re-decides project trust on EVERY reason, so the frozen snapshot of
    // the trust gate's second half re-probes with it (factory scope above).
    trustSnapshot.reset();
    if (process.env.PI_SUBAGENT_RUN_ID) return;
    if (event.reason !== "startup" && event.reason !== "new") return;
    try {
      const trusted = ctx.isProjectTrusted();
      // Task 6: in remote mode the local project's `.pi/agents` is host A,
      // never the virtual view — do not read it, and do not probe its
      // trust-requiring resources either (`trustSnapshot.get` walks host
      // A's disk). The notice stays silent; trust is judged locally only.
      const remote = isRemoteResourceMode();
      const trustRequired = remote ? false : trustSnapshot.get(ctx.cwd);
      let hasProjectAgentFiles = false;
      if (!remote) {
        try {
          hasProjectAgentFiles = readdirSync(join(ctx.cwd, ".pi", "agents")).some((n) => n.endsWith(".md"));
        } catch {
          // No project agents dir: nothing to notice.
        }
      }
      const roots = projectRoots({
        profileDir: agentDir(),
        cwd: ctx.cwd,
        isProjectTrusted: trusted,
        hasTrustRequiringResources: trustRequired,
        remote,
      });
      const { shadowed } = await delegationRoster({
        roots,
        lineage: parseLineage(process.env[LINEAGE_ENV]),
      });
      for (const msg of projectLayerNotices({
        hasProjectAgentFiles,
        projectTrusted: trusted && trustRequired,
        isProjectTrusted: trusted,
        hasTrustRequiring: trustRequired,
        shadowed,
      })) {
        if (ctx.hasUI) ctx.ui.notify(msg, "warning");
        else console.error(msg);
      }
    } catch {
      // A notice is never worth a failed session start.
    }
  });

  // The root-only herdr reporter, after the session-identity handler above
  // and before the liveness backstop below: the root pane reports itself as
  // agent `pi` (source `herdr:pi`) without enabling Pi-Bolt's `pi-bolt`
  // built-in reporter. Delegated children register nothing.
  createRootHerdrReporter(pi as unknown as RootReporterHost).register();

  // -------------------------------------------------------------------------
  // subagent
  // -------------------------------------------------------------------------

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Delegate a task to a specialized agent (see Available Agents). Spawns a new herdr tab in this workspace running that agent as a pi child with its own system prompt, tools, and model. Returns a task id, not a result — the task keeps running in the background.",
    promptSnippet:
      "Delegate a self-contained task to a specialized agent; it runs in its own herdr tab and wakes you with a message when it reports or finishes.",
    promptGuidelines: [
      "Pick the agent whose role matches the task; the task text must be self-contained — the child sees no conversation history.",
      "You get a task id back, not the answer. There is no blocking wait: end your turn, and the subagent wakes you with a message carrying its result.",
      "Do not poll, spin, or stall after delegating — and do not ask the user to wait. Ending your turn is how you wait.",
      "You can spawn several subagents in one turn; they run concurrently in their own tabs and their completions are batched into one wake-up.",
      "Pass `card` on every delegation that answers to a board card (the `k`-id from `/kanban`), then `link` the returned run id to that card — the child sees the card, builds its todo list from it, and the board shows that list live.",
      "Pass `environment` (`local` or a configured host name) only when the child should run in a different environment than yours: it is per-launch only and never moves your environment. Omit it to inherit yours. A health check inherits its target's environment.",
      "Pass `workerRunIds` on a `reviewer` quality pass to attach the complete diff bundles of those completed worker runs; it is valid only for `reviewer`, and omitting it keeps the legacy file-list fallback."
    ],
    parameters: Type.Object({
      agent: Type.String({ description: "Name of the agent to delegate to (see Available Agents)" }),
      task: Type.String({
        description:
          "The task, self-contained: the child has no access to this conversation. Include every path, constraint, and definition it needs.",
      }),
      cwd: Type.Optional(Type.String({ description: "Working directory for the child (default: the orchestrator's cwd)" })),
      model: Type.Optional(Type.String({ description: "Model override for the child: `provider/id` or `provider/id|level` (level: off|minimal|low|medium|high|xhigh|max; a pi-style `ref:level` is translated when the ref is plain). `fallback/auto` is not accepted — the router cannot route to itself. Default: the agent's declared model." })),
      card: Type.Optional(Type.String({ description: "Kanban card id (`k3`) this delegation does. Advisory: the shape is validated only — a card the board lacks yields a run the board cannot match — and `card` does NOT link the run to the card; the delegator must also `kanban op link` it. The child is told the id and must build its todo list from the card before any work; the board shows that list live. Refused if not a well-formed card id." })),
      environment: Type.Optional(Type.String({ description: "Per-launch remote environment for the child: `local` or a configured host name. Omitted, the child inherits this process's current environment. An explicit value applies to this launch only and never moves this process's environment." })),
      workerRunIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Completed worker run ids whose diff bundles a reviewer quality pass should review. Valid only for agent `reviewer`; omitted keeps the legacy file-list fallback." }))
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // Only the public schema's fields cross: `origin` is internal and a system
      // origin relaxes the `callable_by` guard, so a model must not be able to
      // smuggle one in as an extra property. Never spread `params`.
      const { agent, task, cwd, model, card, environment, workerRunIds } = params;
      if (card !== undefined && !CARD_ID_PATTERN.test(card)) {
        return {
          content: [
            {
              type: "text",
              text: `Error: card "${card}" is not a kanban card id: the shape is k + a positive integer, no leading zero (k3). Pass the card's id from the board, or omit card.`,
            },
          ],
          details: { ok: false },
        };
      }
      let fallbackSessionId: string | undefined;
      try {
        fallbackSessionId = ctx.sessionManager?.getSessionId();
      } catch {
        // A legacy test context without a session manager: env identity only.
        fallbackSessionId = undefined;
      }
      const out = await spawnRun(
        { agent, task, cwd, model, card, environment, workerRunIds, origin: { kind: "tool-delegation" } },
        ctx.cwd,
        projectRoots({
          profileDir: agentDir(),
          cwd: ctx.cwd,
          isProjectTrusted: ctx.isProjectTrusted(),
          hasTrustRequiringResources: trustSnapshot.get(ctx.cwd),
        }),
        fallbackSessionId,
      );
      if (!out.ok || !out.rec) {
        return {
          content: [{ type: "text", text: `Error: ${out.error}` }],
          details: { ok: false },
        };
      }
      const rec = out.rec;
      return {
        content: [
          {
            type: "text",
            text:
              `Delegated to ${rec.agent}: task ${rec.runId}${rec.card ? ` card ${rec.card}` : ""} is running in tab ${rec.tabId} (pane ${rec.paneId}) of this workspace. ` +
              `Do NOT wait for it — there is no blocking wait. Finish this turn (do any other work you have first). ` +
              `${rec.agent} will wake you with a new message when it reports something or finishes, and you continue from there.` +
              (typeof rec.environment === "string" && rec.environment !== LOCAL_ENV ? ` Child environment: ${rec.environment}.` : ""),
          },
        ],
        details: { ok: true, task: rec.runId, agent: rec.agent, tabId: rec.tabId, paneId: rec.paneId },
      };
    },
  });

  // -------------------------------------------------------------------------
  // subagent_tasks
  // -------------------------------------------------------------------------

  pi.registerTool({
    name: "subagent_tasks",
    label: "Subagent Tasks",
    description:
      "Inspect and steer delegated subagent tasks: status (are they still running), result (read a finished task's answer and its reports), list (all tasks), message (queue an instruction for a running subagent without aborting its current work), interrupt (stop a running subagent's current work with Escape, wait for the pane to report idle within a bounded wait, and replace it with a new prompt), cancel (kill a subagent's pane and stop it), approve (directly close an idle planner whose plan-review hold is active, without another planner turn). None of these wait for a subagent to finish: subagents wake you with a message when they report or finish. A subagent that stalls, or ends without a usable answer, is diagnosed automatically by a read-only health-check agent whose report you receive as a briefing.",
    promptSnippet:
      "Check, re-read, message, list, interrupt, cancel, or approve delegated subagent tasks by their task ids (sub-<4-or-8 hex>).",
    promptGuidelines: [
      "There is no blocking wait, by design. After delegating, end your turn — the subagent wakes you with a new message when it reports or finishes, and that message carries its answer.",
      "Use \"result\" to read a finished task's answer (and any mid-run reports), \"status\" for a quick is-it-still-running check, \"list\" to see everything, and \"cancel\" to stop a running task (kills its pane)",
      "Use \"message\" to answer a subagent's question or redirect it while it is still running — that is the point of being woken by a report rather than at the end.",
      "Never poll: do not call status in a loop and do not spin on a task waiting for it to finish. Ending your turn is how you wait.",
      "Use \"interrupt\" to stop a running subagent's current work (an Escape, which cuts off both streaming and a running tool call) and replace it with a new prompt — the prompt is sent only once the pane reports idle, within a bounded wait. Unlike \"message\" it interrupts; unlike \"cancel\" it leaves the pane alive to do the replacement work.",
      "Health checks run on their own: a subagent that stalls, or ends without a usable answer, is diagnosed by a read-only health-check agent before its report reaches you. Its report names the target's status, what happened, findings/work so far, and a recommendation — act on it by choosing: wait, interrupt with a corrective prompt, cancel, or spawn a fresh subagent whose self-contained task carries the recovered findings.",
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("status"),
        Type.Literal("result"),
        Type.Literal("list"),
        Type.Literal("cancel"),
        Type.Literal("message"),
        Type.Literal("approve"),
        Type.Literal("interrupt"),
      ]),
      ids: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Task ids (sub-<4-or-8 hex>); required for status/result/cancel/message/interrupt/approve, ignored for list",
        }),
      ),
      text: Type.Optional(
        Type.String({
          description:
            "The prompt to deliver for action \"message\" or after action \"interrupt\" reaches idle",
        }),
      ),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      return dispatchTasks(params.action, params.ids ?? [], params.text, ownerPane, { enqueueNotice });
    },
  });

  // -------------------------------------------------------------------------
  // The wake path: a child's notice arrives here as ordinary input
  // ---------------------------------------------------------------------------

  // The policy — coalescing, dedup, health-check pairing, ownership, the
  // liveness tick — is the ledger's (release-ledger.ts). The factory keeps
  // only what the ledger must not touch: the timers, the clock, and pi.
  const ledger = createReleaseLedger({
    records: () => [...runs.values()],
    lifecycle,
    ownerPane,
    selfLabel,
    // The reroute-lineage proof and its memo policy live in `createParentProof`
    // (parent-proof.ts). The effects bind it to this process: the registry copy,
    // its ownership, the run dirs, the bounded pane probe, the evidence read and
    // the clock the TTL is measured on.
    parentRunIsFinished: createParentProof({
      registryRecord: (id) => runs.get(id),
      isOwned: (rec) => isOwnedBy(rec, ownerPane),
      dirFor,
      findOnDisk: findRunRecordInAnyBase,
      probe: probeAgent,
      completionEvidence: evidence.completionEvidence,
      now: () => Date.now(),
    }),
    spawnHealthCheck: spawnHealthCheckRun,
    extractRunResult: (rec) => extractRunResult(dirFor(rec.runId), rec.runId),
    // The foreign stale-running `done` verdict's five `completionSignal`
    // inputs, bound to the same disk reads as the lifecycle and evidence
    // reader above.
    hasExitSidecar: (rec) => readExitSidecarAt(dirFor(rec.runId), rec.runId) !== undefined,
    hasPendingSpawns: (rec) => pendingSpawnsOf(rec, allRunCandidates(), Date.now()).length > 0,
    isEnforcementPaused: (rec) => readEnforcementPaused(dirFor(rec.runId)).paused.length > 0,
    // The hold reads: the one `holdPolicy` binding.
    holdPolicy,
    inferredFromClause: evidence.inferredFromClause,
    renderer: briefing,
  });
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
  const seenPlanPointers = new Set<string>();
  const MAX_SEEN_PLAN_POINTERS = 1024;
  let livenessTimer: ReturnType<typeof setInterval> | undefined;
  let livenessTickInFlight = false;

  /**
   * Delivers a composed briefing.
   *
   * `sendUserMessage` rather than a returned transform, because by the time the
   * window closes the original input event has long since been answered with
   * `handled`. When the orchestrator is idle this starts a turn — which is the
   * entire mechanism: the orchestrator ended its turn after delegating, and this
   * is what wakes it back up.
   *
   * Wrapped, and for the reason ralph-loop documents: `sendUserMessage` calls
   * `assertActive()` synchronously and throws once the runtime is invalidated
   * (`/reload`, a new session, a session switch). An uncaught throw from a timer
   * callback reaches pi's `uncaughtException` handler and exits the process — a
   * subagent finishing must never be able to kill the orchestrator.
   */
  const deliver = (text: string): void => {
    try {
      // deliverAs "steer", not "followUp" — and the distinction is the whole
      // reason a finished child used to be invisible until the orchestrator was
      // completely done. pi's agent loop drains the two queues from
      // structurally different places (`agent-loop.js`, measured against
      // pi-agent-core 0.99.2):
      //
      //   inner loop, every turn:  pendingMessages = getSteeringMessages()
      //   outer loop, after the inner `while` exits:  getFollowUpMessages()
      //
      // The inner loop runs `while (hasMoreToolCalls || pendingMessages.length)`.
      // So a follow-up is only collected once the orchestrator has stopped
      // calling tools altogether — i.e. when its turn is already over. An
      // orchestrator that delegates and then keeps working (reads a file, greps,
      // spawns a sibling) pauses for each tool result *inside* that inner loop,
      // where the follow-up queue is never consulted, so the briefing sat there
      // until the turn ended on its own. That is the bug: not a late wake, a
      // structurally unreachable one.
      //
      // Steering is drained after the current assistant message's tool results
      // are already in context and before the next LLM call, so it cuts into the
      // tool-call chain at the first safe boundary without ever splitting a
      // tool_call/tool_result pair. Cutting in is the point — a subagent's result
      // is new information that should redirect the loop, not wait politely
      // behind the work it invalidates.
      //
      // This does not change the idle path at all: `deliverAs` is only consulted
      // when `isStreaming` is true (`agent-session.js` `prompt()`), and when the
      // session is idle this still starts a fresh turn exactly as before.
      //
      // `steeringMode` is set to "all" in agent/settings.json, so if two
      // briefings ever land in the steering queue simultaneously (e.g. the
      // second flush fires while the orchestrator is still responding to the
      // first), both drain into the same next turn as one consolidated response.
      //
      // `expandPromptTemplates` is deliberately omitted rather than passed as
      // false: false is already the default. The briefing always starts with "[",
      // so it could never be taken for a slash command anyway.
      pi.sendUserMessage(text, { deliverAs: "steer" });
    } catch {
      // The runtime went away under us. The run's state is on disk either way,
      // so the next `status`/`result` still reports it correctly.
    }
  };

  /**
   * (Re-)arms the one coalesce timer for a deadline the ledger returned.
   *
   * Every caller that can make the ledger enqueue — the input hook, the
   * liveness tick, the `cancel` dispatch — passes its returned deadline
   * through here, so the window is re-armed the same way whatever produced the
   * notice. `undefined` (shutdown, or a tick that enqueued nothing) leaves the
   * current timer alone. Never a wait and never a poll: one timer, one flush.
   */
  const armFlush = (deadline: number | undefined): void => {
    if (deadline === undefined) return;
    if (coalesceTimer) clearTimeout(coalesceTimer);
    coalesceTimer = setTimeout(() => {
      coalesceTimer = undefined;
      // The timer was armed for exactly this deadline, so the batch is due —
      // even when the timer fires a millisecond early by the clock.
      ledger
        .flush(Math.max(Date.now(), deadline))
        .then((text) => {
          if (text) deliver(text);
          // A child's todo list may have moved since the board last read it
          // (the flush coalesces on a deadline, and the tick enqueues its own
          // notices): ask the kanban board to re-read the runs. No-op when no
          // board is listening.
          pi.events?.emit(RUN_TODOS_EVENT, undefined);
        })
        .catch(() => {
          // A flush that rejected outright has nothing to deliver; the run
          // state is on disk, and the next notice or tick re-drives it.
        });
    }, Math.max(0, deadline - Date.now()));
  };

  /** Buffers a notice through the ledger and arms the flush it calls for. */
  const enqueueNotice = (notice: Notice): void => armFlush(ledger.enqueue(notice, Date.now()));

  /**
   * The registry's copy of a scanned record when there is one, so a settlement
   * moves the object every later `saveMeta` writes from. A scan returns fresh
   * parses; settling only those would leave `runs` saying `running`, and the
   * next write of that copy would put it back on disk.
   */
  const liveCopyOf = (rec: RunRecord): RunRecord => runs.get(rec.runId) ?? rec;

  /**
   * Records this process must leave to its own sweep: the ones it owns. Their
   * settlement has to come from the ledger, because the ledger is what turns a
   * settlement into a briefing — settling one here would finish it silently.
   */
  const ownedHere = (rec: RunRecord): boolean => isOwnedBy(rec, ownerPane);

  /**
   * Expire this process's own held runs whose deadline has passed. A hold
   * timeout is a cancellation with a diagnostic — it never auto-approves a
   * plan. A reply-wait whose stamped `targetPublicKey` no longer matches
   * this process's current key (the parent restarted) is cancelled just as
   * immediately, without waiting for its TTL: a reply signed with the new
   * key would be rejected by the child, so the hold is already dead. Only
   * owned, still-running records are touched; foreign held runs are left
   * to their owner, untouched. The key-rotation leg is scoped by
   * `holdPolicy.evaluateExpiry` to holds that actually target this process
   * (`targetPane`/`targetRunId` are this pane and run id), so a
   * grandchild's wait on an ancestor — stamped with the ancestor's key,
   * which this process will never match — is never cancelled here. And
   * cancelling a whole run for a rotated hold happens only when that hold
   * is the run's only live reply-wait: another live reply-wait may still
   * be answered, so the run survives until that wait resolves or expires.
   */
  const expireOwnedHolds = async (now: number): Promise<void> => {
    for (const rec of [...runs.values()]) {
      if (!isOwnedBy(rec, ownerPane) || rec.status !== "running") continue;
      const sender = { pane: ownerPane ?? "", runId: process.env.PI_SUBAGENT_RUN_ID ?? "" };
      const decision = holdPolicy.evaluateExpiry(rec, sender, replyKeyPair.publicKey, now);
      if (decision.kind !== "cancel") continue;
      await lifecycle.cancel(rec, { cause: decision.cause, diagnostic: decision.diagnostic });
    }
  };

  /**
   * Cancel this process's own held runs at session shutdown. Foreign held
   * runs and their markers are left untouched.
   */
  const cleanupOwnedHeldRuns = async (cause: "owner-shutdown" = "owner-shutdown"): Promise<void> => {
    for (const rec of [...runs.values()]) {
      if (!isOwnedBy(rec, ownerPane) || rec.status !== "running") continue;
      if (!holdPolicy.isHeld(rec)) continue;
      await lifecycle.cancel(rec, { cause, diagnostic: "owner session shut down while held" });
      if (isOwnedBy(rec, ownerPane)) {
        // `clearOnTerminal` is owned-only and swallows clear failures, so a
        // lock timeout leaves the marker for a later retry instead of
        // aborting the remaining owned runs.
        holdPolicy.clearOnTerminal(rec);
      }
    }
  };


  /** One liveness tick through the ledger, arming the flush its notices call for. */
  const runLivenessTick = async (): Promise<void> => {
    // The interval fires every 60 s, but a tick can legitimately run longer: the
    // orphan settle probes herdr serially, one 30 s timeout per distinct owner
    // pane, before `ledger.tick` runs. While the previous tick is in flight the
    // tick is skipped — overlapping ticks would repeat the whole scan-and-probe
    // set, compounding round-trips exactly when herdr is slow. The next
    // interval re-drives everything this one was left behind; the settle is
    // idempotent, so nothing is lost to the skip.
    if (livenessTickInFlight) return;
    livenessTickInFlight = true;
    try {
      // The scan memo opens for one tick's worth of reads and no longer: every
      // sweep, query and render below shares one directory scan, and the next tick
      // re-reads the record set whatever another process wrote to it.
      // Expired holds first: a timeout must win over the ledger sweep below,
      // which would otherwise settle a held run from its clean answer.
      try {
        await expireOwnedHolds(Date.now());
      } catch {
        // The next tick re-drives expiry; a failed cancel must not abort the tick.
      }

      invalidateRunScan();
      // Orphans first, so the sweep below reads a registry they no longer pollute:
      // finished, ownerless records nobody else will ever settle. The root only —
      // a child's tick exists to reconcile its own launches, and the rule that made
      // giving it one safe is that it touches nothing it does not own.
      if (!process.env.PI_SUBAGENT_RUN_ID) {
        try {
          await settleOrphans(allRunCandidates(), {
            lifecycle,
            sidecarAt: readExitSidecarAt,
            hasSidecar: (dir, runId) => readExitSidecarAt(dir, runId) !== undefined,
            resolve: liveCopyOf,
            skip: ownedHere,
            findParent: (rec) => {
              const id = typeof rec.parentRunId === "string" ? rec.parentRunId : undefined;
              if (id === undefined) return undefined;
              const parent = runs.get(id) ?? findRunRecordInAnyBase(id)?.rec;
              // A parent whose status is not one of ours is unknown, and an unknown
              // parent does not prove anything is finished.
              return parent && isRunStatus(parent.status) ? parent : undefined;
            },
            probeOwnerPane: (paneId) => probeAgent(paneId),
          });
        } catch {
          // A settle that threw leaves every record where it was; the next tick
          // looks again.
        }
      }
      armFlush(await ledger.tick(Date.now()));
      // The tick is the board's other heartbeat: even with no notices queued, a
      // child's todo list may have moved, so ask the kanban board to re-read the
      // runs. No-op when no board is listening.
      pi.events?.emit(RUN_TODOS_EVENT, undefined);
    } finally {
      livenessTickInFlight = false;
    }
  };

  /**
   * Recognises a child's notice in this session's input and swallows it.
   *
   * The child delivers by typing into this pane (`herdr agent prompt`), so its
   * notice is indistinguishable from a human's message *except* by its grammar,
   * which `rundir.ts` owns. Matching text is answered `handled` — the raw notice
   * never reaches the model — and a composed briefing is sent once the coalesce
   * window closes.
   *
   * Everything else returns `continue` untouched: this hook sees every keystroke
   * the user submits, and eating one would be a far worse bug than a late wake.
   */
  pi.on("input", (event) => {
    const incoming = parseIncomingNotice(event.text);
    if (incoming.kind === "not-a-notice") return { action: "continue" as const };
    if (incoming.kind === "invalid-plan-pointer") return { action: "handled" as const };
    if (incoming.kind === "notice") {
      const notice = incoming.notice;
      if (COMPATIBLE_RUN_ID_PATTERN.test(notice.runId)) adoptRunFromDisk(notice.runId);
      enqueueNotice(notice);
      return { action: "handled" as const };
    }
    // A plan pointer: resolve it against this process's own hold and the run's
    // report log, then enqueue the ordinary report notice for the full body.
    // Anything that does not check out is still consumed — the raw pointer
    // must never reach the model — but enqueues nothing.
    const pointer = incoming.pointer;
    const pointerKey = `${pointer.runId}:${pointer.nonce}:${pointer.at}:${pointer.hash}`;
    if (seenPlanPointers.has(pointerKey)) return { action: "handled" as const };
    const rec = adoptRunFromDisk(pointer.runId);
    if (!rec || rec.agent !== "planner") return { action: "handled" as const };
    const dir = dirFor(pointer.runId);
    if (!holdPolicy.matchesPlanPointerHold(dir, pointer, rec.paneId, process.env.HERDR_PANE_ID)) return { action: "handled" as const };
    const report = readPlanPointerReport(dir, pointer);
    if (!report) return { action: "handled" as const };
    if (seenPlanPointers.size >= MAX_SEEN_PLAN_POINTERS) {
      const oldest = seenPlanPointers.values().next().value;
      if (oldest !== undefined) seenPlanPointers.delete(oldest);
    }
    seenPlanPointers.add(pointerKey);
    enqueueNotice({
      runId: pointer.runId,
      agent: rec.agent,
      kind: "report",
      text: report.message.trim(),
      ...(pointer.reroute ? { reroute: pointer.reroute } : {}),
    });
    return { action: "handled" as const };
  });

  // A session that goes away mid-window must not fire a timer into a dead
  // runtime; the notices are on disk (reports.jsonl, the sidecar) regardless.
  // The handles are cleared first, then the ledger drops its batch and turns
  // every later call (an in-flight tick or flush finishing) into a no-op.
  pi.on("session_shutdown", async () => {
    if (coalesceTimer) clearTimeout(coalesceTimer);
    coalesceTimer = undefined;
    if (livenessTimer) clearInterval(livenessTimer);
    livenessTimer = undefined;
    ledger.shutdown();
    try {
      await cleanupOwnedHeldRuns("owner-shutdown");
    } catch {
      // Shutdown cleanup is best-effort: the ledger is already shut down.
    }
  });

  // The liveness backstop: one bounded reconciliation tick per interval. A live
  // child costs one status probe and nothing else; a dead child is classified
  // from its sidecar and woken through the ordinary coalesced path. `unref` keeps
  // a session whose only remaining activity is a quiet fleet from holding the
  // process open.
  //
  // A child used to be excluded outright, and for good reason: it loads this
  // module too and shares the on-disk registry, so an unguarded child tick
  // reconciles records it does not own — closing siblings' panes (destroying
  // scrollback evidence), overwriting their `meta.json`, injecting their briefings
  // into the child's own session. That is still true, and ownership is still what
  // answers it: `ledger.tick` sweeps `records().filter(isOwned)` and `isOwned` is
  // {@link isOwnedBy} against this process's pane, so a tick can only ever touch
  // records whose `ownerPane` is this pane — a child's own spawns, never a
  // sibling's and never the child's own record (its parent stamped that one).
  //
  // What changed is that a delegating child now *needs* a tick. Its spawns are the
  // records it may be waiting on, they live in its registry and nowhere else, and
  // a grader whose pane died stays `running` on disk until somebody settles it —
  // which, since the deferral, is what holds the child's own completion open
  // (up to `DEFER_MAX_MS`). So the interval is registered everywhere and the gate
  // moved inside the callback: a child ticks only while it owns a running record,
  // which for a child means "while one of my launches is unreconciled". A child
  // that has spawned nothing never sweeps anything.
  const childRunId = process.env.PI_SUBAGENT_RUN_ID;

  if (!childRunId) {
    // The orchestrator owns resume: a fixed/disabled/removed rule triggers a fresh
    // disk scan of every running record (including foreign grandchildren), trims
    // or clears each pause marker, and only then wakes the child's pane. A
    // foreign record is never settled or closed here.
    registerEnforcementResumeHook(async (req: EnforcementResumeRequest): Promise<EnforcementResumeReport> => {
      const report: EnforcementResumeReport = { resumed: [], stillPaused: [], failed: [] };
      const candidates = listRunCandidates(runDirBasesOf(runsDir(agentDir())));
      const wakeText = `Enforcement rule "${req.ruleId}" was ${req.action}. You are no longer paused — resume the interrupted command or task.`;
      for (const { rec, dir } of candidates) {
        if (rec.status !== "running") continue;
        try {
          const removed = removeEnforcementPauseByPath(dir, req.canonicalPath);
          if (!removed.matched) continue;
          if (!removed.cleared) {
            report.stillPaused.push({
              runId: rec.runId,
              remaining: removed.remaining.map((e) => e.ruleId),
            });
            continue;
          }
          // The marker is already deleted before the prompt is delivered, so a
          // child reacting immediately never observes a paused state.
          if (!rec.paneId) {
            report.failed.push({ runId: rec.runId, error: "no pane recorded" });
            continue;
          }
          const sent = await sendPrompt(rec.paneId, wakeText);
          if (sent.ok) report.resumed.push(rec.runId);
          else report.failed.push({ runId: rec.runId, error: sent.error ?? "delivery failed" });
        } catch (err) {
          report.failed.push({ runId: rec.runId, error: String(err) });
        }
      }
      return report;
    });
  }

  // The one-time cleanup: every `running` record a sidecar proves finished, whose
  // owner is not this process and has had `STUCK_SIDECAR_MIN_AGE_MS` to settle it,
  // is settled `done` at the sidecar's own time.
  // These are the records a dead owner left behind (a worker that exited before
  // its graders, a session that went away); nothing else would ever settle them.
  // Idempotent — a settled record is not `running` — so running it on every root
  // start is the migration. Fire-and-forget: a slow disk must not hold up the
  // factory, and the lifecycle's per-run queue orders it against any sweep.
  if (!childRunId) {
    // Scoped to THIS process's live agent dir — not `allRunCandidates()`, which
    // scans the import-time `RUNS_DIR` constant. That constant is the real
    // `~/.pi/agent/subagent-runs` whenever a module instance was imported with
    // `PI_CODING_AGENT_DIR` unset (the suites import this way), and a settle is
    // a WRITE: scanning it from a factory pointed at a temp dir would rewrite
    // live records from a test run. In production the two coincide, so nothing
    // real is missed.
    //
    // The pass writes through `dirFor` (and its `adoptedRunDirs`), so a scan
    // that reads from another dir must record the adoption, the same way
    // `allRunCandidates` does. Without it, `saveMeta` would write to
    // `runDir(agentDir(), id)` — the other dir — and die silently in its
    // catch, after the in-memory copy is already `done`.
    const stuck = listRunCandidates([runsDir(agentDir())]);
    for (const { rec, dir } of stuck) {
      if (dir !== dirFor(rec.runId) && !adoptedRunDirs.has(rec.runId)) adoptedRunDirs.set(rec.runId, dir);
    }
    for (const { rec } of stuck) {
      if (rec.agent === "worker" && rec.status === "done") recoverWorkerDiff(rec);
    }
    void settleStuckRecords(stuck, {
      lifecycle,
      sidecarAt: readExitSidecarAt,
      resolve: liveCopyOf,
      skip: ownedHere,
      abandonedBefore: Date.now() - STUCK_SIDECAR_MIN_AGE_MS,
    })
      .then((settled) => {
        // A settled record's status changed under the cached scan; drop the
        // cache so the next read (a `status` action, the ledger's rescan) sees
        // `done` rather than the stale `running`.
        if (settled.length > 0) invalidateRunScan();
      })
      .catch(() => {});
  }

  livenessTimer = setInterval(() => {
    if (childRunId && !ownsRunningRecord([...runs.values()], ownerPane)) return;
    void runLivenessTick().catch(() => {});
  }, LIVENESS_BACKSTOP_MS);
  livenessTimer.unref?.();
}

// ---------------------------------------------------------------------------
// subagent_tasks dispatch (top-level so it can live outside the factory)
// ---------------------------------------------------------------------------

/**
 * The effects one interrupt needs, so the seam is testable without a live
 * herdr. `read` is the lifecycle's own (it classifies a finished pane from
 * its sidecar before an Escape is ever sent).
 */
export interface InterruptEffects {
  sendKeys: typeof sendKeys;
  waitAgentIdle: typeof waitAgentIdle;
  sendPrompt: typeof sendPrompt;
  /** Bring the record up to date (the lifecycle's `read`). */
  read: (rec: RunRecord) => Promise<RunObservation>;
}

/**
 * The effects the dispatch needs from factory scope. `cancel` is the one
 * action with a wake side effect — a cancelled health check enqueues its done
 * notice, the release that carries the deferred target's block through the
 * ordinary coalesced path — and `enqueueNotice` is factory-scoped, so the
 * seam is threaded the way `interruptRun` takes its `InterruptEffects`.
 */
export interface DispatchEffects {
  enqueueNotice: (notice: Notice) => void;
}

/**
 * Interrupts one run: read (reconcile), send Escape, wait (bounded) for the pane to
 * report idle, then deliver the replacement prompt — and only then.
 *
 * The order is load-bearing. Reconcile first, because an Escape typed into a
 * pane whose child already finished goes nowhere and a run that is `done`
 * must be reported as `done`, not "interrupted". Escape before the idle wait,
 * because the wait is what makes the prompt safe: pi's bash tool kills its
 * process tree on abort, so once the pane reports `idle`, no streaming response
 * or tool call is mid-flight and the replacement prompt lands on a ready
 * prompt. (herdr's `idle` and `done` both mean "ready for input" and are
 * distinguished by seen-state — a pane that finished just before the Escape
 * may answer the wait with `done` instead of `idle`; the post-timeout
 * reconcile below is what catches that case.) If the pane does not report idle within
 * `timeoutMs`, the record is reconciled once more — a run that finished while
 * we waited is reported by its real status, and a run that is genuinely stuck
 * is reported as an idle timeout — and in *neither* case is the replacement
 * prompt sent, so an interrupted child never sees two prompts racing.
 *
 * Never throws: every failure resolves into the structured result.
 *
 * @param rec - The run to interrupt.
 * @param text - The replacement prompt; must be non-empty.
 * @param timeoutMs - Bounded patience for the idle handshake.
 * @param effects - The herdr calls (injected for tests).
 */
export async function interruptRun(
  rec: RunRecord,
  text: string,
  timeoutMs: number,
  effects: InterruptEffects,
): Promise<{
  interrupted: boolean;
  delivered: boolean;
  status: RunRecord["status"];
  error?: string;
}> {
  if (!text.trim()) {
    return {
      interrupted: false,
      delivered: false,
      status: rec.status,
      error: "no replacement prompt: \"text\" must be non-empty for an interrupt",
    };
  }

  // Reconcile before touching the pane: a run that already finished (sidecar on
  // disk, pane gone) must be reported by its real status, not interrupted.
  await effects.read(rec);
  if (rec.status !== "running" || !rec.paneId) {
    return { interrupted: false, delivered: false, status: rec.status };
  }

  const escaped = await effects.sendKeys(rec.paneId, "esc");
  if (!escaped) {
    return {
      interrupted: false,
      delivered: false,
      status: rec.status,
      error: "escape key not delivered",
    };
  }

  // The bounded interrupt handshake — part of this explicit operation, not a
  // completion wait (see INTERRUPT_IDLE_TIMEOUT_MS).
  const idle = await effects.waitAgentIdle(rec.paneId, timeoutMs);
  if (!idle) {
    // The run may have finished while we waited; one reconcile tells us.
    await effects.read(rec);
    if (rec.status !== "running") {
      return { interrupted: true, delivered: false, status: rec.status };
    }
    return {
      interrupted: true,
      delivered: false,
      status: "running",
      error: `idle timeout: pane did not report idle within ${timeoutMs}ms`,
    };
  }

  const sent = await effects.sendPrompt(rec.paneId, text);
  if (sent.ok) {
    // A child that finished between the idle wait and the prompt would be
    // reported stale as "running"; one more reconcile catches that case.
    // Failure-tolerant: a reconcile that throws keeps the pre-prompt status.
    try {
      await effects.read(rec);
    } catch {
      // Keep the pre-prompt status.
    }
  }
  return {
    interrupted: true,
    delivered: sent.ok,
    status: rec.status,
    ...(sent.ok ? {} : { error: sent.error ?? "unknown" }),
  };
}

async function dispatchTasks(
  action: "status" | "result" | "list" | "cancel" | "message" | "interrupt" | "approve",
  ids: string[],
  text: string | undefined,
  ownerPane: string | undefined,
  effects: DispatchEffects,
): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
  if (action === "list") return listRuns();

  if (ids.length === 0) {
    return {
      content: [{ type: "text", text: `Error: action "${action}" needs at least one task id (see action "list").` }],
      details: { ok: false },
    };
  }

  // A run lost to a parent restart may still exist on disk (run dir and
  // transcript); the ids here came from a notice, so they are worth a read.
  for (const id of ids) if (COMPATIBLE_RUN_ID_PATTERN.test(id)) adoptRunFromDisk(id);
  const unknown = ids.filter((id) => !runs.has(id));
  const recs = ids.map((id) => runs.get(id)).filter((r): r is RunRecord => !!r);
  const unknownNote = unknown.length > 0 ? `Unknown task ids: ${unknown.join(", ")}.\n` : "";

  switch (action) {
    case "status": {
      const lines: string[] = [];
      const details: Record<string, unknown> = {};
      for (const rec of recs) {
        // Read first: a status that reports `running` for a child that
        // already exited is the one answer this action must never give.
        // A read mutates (a finish may close the pane and saves meta), and
        // the herdr probe is a round-trip, so it runs only for records this
        // pane owns; a foreign or legacy record reports its on-disk state
        // untouched. The displayed herdr state comes from that same probe.
        const owned = isOwnedBy(rec, ownerPane);
        const observation = owned ? await lifecycle.read(rec) : undefined;
        if (foreignRunningRecord(rec, ownerPane)) {
          // A foreign (or legacy) record is never settled by this pane —
          // settling is a write, and the write is the owner's — so
          // `running` is its on-disk state, not a live probe. The run may
          // have finished since its owner stopped settling it (a record
          // adopted from disk by a grandchild's rerouted notice is exactly
          // that), so answer from the completion evidence already on disk:
          // display-only, no transition, no meta write, no pane close; the
          // `result` arm below nests the same evidence test.
          const verdict = await evidence.completionEvidence(dirFor(rec.runId), rec.runId, rec.paneId);
          if (verdict.finished) {
            lines.push(`${rec.runId} (${rec.agent}): done (${evidence.inferredFromClause(verdict.from)})`);
            details[rec.runId] = {
              status: "done",
              herdr: null,
              owned: false,
              inferredFrom: verdict.from,
            };
            continue;
          }
        }
        const live = observation && rec.status === "running" ? paneStateLabel(observation.pane) : null;
        lines.push(`${rec.runId} (${rec.agent}): ${rec.status}${live ? ` [herdr: ${live}]` : ""}`);
        details[rec.runId] = { status: rec.status, herdr: live, owned };
      }
      return { content: [{ type: "text", text: unknownNote + lines.join("\n") }], details };
    }

    case "message": {
      if (!text || !text.trim()) {
        return {
          content: [{ type: "text", text: 'Error: action "message" needs a non-empty "text".' }],
          details: { ok: false },
        };
      }
      const lines: string[] = [];
      const details: Record<string, unknown> = {};
      for (const rec of recs) {
        const blocked = undeliverableClause(rec, launchingRunIds);
        // `blocked === undefined` already means "running with a pane recorded"
        // (`undeliverableClause`'s contract), but that is not something the type
        // checker can see through the helper, so the pane is read once here.
        const paneId = rec.paneId;
        if (blocked !== undefined || paneId === undefined) {
          lines.push(`${rec.runId} (${rec.agent}): ${blocked ?? "no pane recorded"} — message not delivered`);
          details[rec.runId] = { delivered: false, status: rec.status };
          continue;
        }
        // Only a reply-wait this sender is actually waiting on is released,
        // and only as a signed directive: `holdPolicy.prepareReplyMessage`
        // matches the hold's target, waiting run, sender pane/run id and TTL,
        // and signs with this process's private key. Any other message —
        // plan-review feedback, no hold, a wait targeted at someone else —
        // goes out byte-identical.
        const sender = { pane: ownerPane ?? "", runId: process.env.PI_SUBAGENT_RUN_ID ?? "" };
        // A matching reply-wait whose stamped `targetPublicKey` predates a
        // parent restart would be answered with a signature the child
        // rejects, so refuse before sending anything: `delivered: false`
        // with an explicit key-rotated reason. An owned stale hold is
        // cancelled immediately through the normal lifecycle path only
        // when it is the run's sole live reply-wait: another live
        // reply-wait may still be answered, so the run is left running
        // and the message is refused instead. A foreign one is left
        // completely untouched and the caller is told the recovery
        // action instead. Legacy holds without a stamp keep the
        // behaviour below.
        const now = Date.now();
        const decision = holdPolicy.prepareReplyMessage(
          rec,
          sender,
          { publicKey: replyKeyPair.publicKey, privateKey: replyKeyPair.privateKey },
          text,
          now,
        );
        if (decision.kind === "key-rotated") {
          if (isOwnedBy(rec, ownerPane) && decision.soleLiveReplyWait) {
            let cancelled = false;
            try {
              const observation = await lifecycle.cancel(rec, {
                cause: "reply-key-rotated",
                diagnostic: "reply wait key rotated: the parent restarted with a new reply-signing key and the hold's stamped target public key no longer matches; cancelled instead of waiting for the reply-wait timeout",
              });
              cancelled = observation.transition?.to === "cancelled";
            } catch {
              // The refusal below still stands; the liveness sweep retries the cancel.
            }
            lines.push(`${rec.runId} (${rec.agent}): message not delivered — reply-wait key rotated after a parent restart (key-rotated); ${cancelled ? "this run was cancelled" : "cancellation of this run could not be completed and will be retried on the next liveness tick"}`);
          } else if (isOwnedBy(rec, ownerPane)) {
            lines.push(`${rec.runId} (${rec.agent}): message not delivered — reply-wait key rotated after a parent restart (key-rotated); another live reply-wait remains, so this run was left running`);
          } else {
            lines.push(`${rec.runId} (${rec.agent}): message not delivered — reply-wait key rotated after a parent restart (key-rotated); the hold belongs to another session and was left untouched — recovery: ask the owning session to re-issue the reply, or have the child re-send its report so it can be re-held under the current key`);
          }
          details[rec.runId] = { delivered: false, status: rec.status, error: "key-rotated" };
          continue;
        }
        const deliveryText = decision.kind === "signed" ? decision.text : text;
        const sent = await sendPrompt(paneId, deliveryText);
        lines.push(
          sent.ok
            ? `${rec.runId} (${rec.agent}): message delivered to pane ${rec.paneId}`
            : `${rec.runId} (${rec.agent}): delivery failed (${sent.error ?? "unknown"})`,
        );
        details[rec.runId] = { delivered: sent.ok, status: rec.status };
      }
      return { content: [{ type: "text", text: unknownNote + lines.join("\n") }], details };
    }

    case "result": {
      const out: string[] = [];
      const details: Record<string, unknown> = {};
      for (const rec of recs) {
        // A result asked for right after a child finished must not answer "still
        // running" just because no notice has been processed yet. A read
        // mutates (a finish may close the pane and saves meta), so it runs only
        // for records this pane owns; a foreign or legacy record reports its
        // on-disk state without probing herdr on this arm (a foreign terminal
        // record may still be read via the result block's pane diagnostic;
        // reads do not mutate).
        const owned = isOwnedBy(rec, ownerPane);
        const observation = owned ? await lifecycle.read(rec) : undefined;
        if (rec.status === "running") {
          if (foreignRunningRecord(rec, ownerPane)) {
            // A foreign (or legacy) record is never settled by this pane —
            // settling is a write (the transition, the meta save, the pane
            // close), and the write is the owner's — so `running` is its
            // on-disk state. The run may have finished since its owner
            // stopped settling it (a record adopted from disk by a
            // grandchild's rerouted notice is exactly that), so answer from
            // the completion evidence already on disk, display-only: the
            // record is not touched, so the owning pane's process stays the
            // one to settle it. The label says the status is inferred.
            const verdict = await evidence.completionEvidence(dirFor(rec.runId), rec.runId, rec.paneId);
            if (verdict.finished) {
              const note = `completed (${evidence.inferredFromClause(verdict.from)})`;
              await briefing.renderResultBlock(rec, out, verdict.result, note);
              details[rec.runId] = { status: "done", owned: false, inferredFrom: verdict.from };
              continue;
            }
          }
          const live = observation ? paneStateLabel(observation.pane) : null;
          // A foreign or legacy record was not probed: the marker keeps its
          // "still running" legible as unverified on-disk state, not a live
          // probe. Legacy (no `ownerPane`) and foreign (someone else's pane)
          // are named distinctly.
          out.push(
            `${formatResultHeader(rec)}\nstill running` +
              (live
                ? ` [herdr: ${live}]`
                : owned
                  ? " [pane gone]"
                  : ` [not probed: ${ownerPaneOf(rec) === undefined ? "no owner recorded" : "owned by another session"}]`),
          );
          // Mid-run reports are the only thing a running task has to show; they
          // are why asking early is still worth something.
          await briefing.pushReports(rec, out);
          details[rec.runId] = { status: "running" };
          continue;
        }
        await briefing.renderResultBlock(rec, out, observation ? await observation.result() : undefined);
        details[rec.runId] = { status: rec.status };
      }
      return { content: [{ type: "text", text: unknownNote + out.join("\n\n") }], details };
    }

    case "cancel": {
      const out: string[] = [];
      const details: Record<string, unknown> = {};
      for (const rec of recs) {
        if (!isOwnedBy(rec, ownerPane)) {
          out.push(`${rec.runId} (${rec.agent}): not owned by this pane — cancel refused`);
          details[rec.runId] = { status: rec.status };
          continue;
        }
        // The lifecycle persists the cancellation before it closes the pane
        // (closing is destructive and can hang or fail; the cancel must stay
        // durable either way). A non-running record does not transition.
        const cancelPending = lifecycle.cancel(rec);
        launchingAbortControllers.get(rec.runId)?.abort();
        const observation = await cancelPending;
        if (observation.transition?.to === "cancelled") {
          // A cancelled health check releases its deferred target: its done
          // notice is what carries the release through the ordinary
          // coalesced path, exactly as the liveness tick enqueues one for a
          // finished check. A non-health-check run enqueues nothing — the
          // orchestrator already knows it cancelled.
          if (healthCheckOfId(rec)) {
            effects.enqueueNotice({ runId: rec.runId, agent: rec.agent, kind: "done", text: "" });
          }
        }
        out.push(`${rec.runId} (${rec.agent}): ${rec.status}`);
        details[rec.runId] = { status: rec.status };
      }
      return { content: [{ type: "text", text: unknownNote + out.join("\n") }], details };
    }

    case "interrupt": {
      const out: string[] = [];
      const details: Record<string, unknown> = {};
      if (!text || !text.trim()) {
        return {
          content: [{ type: "text", text: 'Error: action "interrupt" needs a non-empty "text".' }],
          details: { ok: false },
        };
      }
      for (const rec of recs) {
        if (!isOwnedBy(rec, ownerPane)) {
          out.push(`${rec.runId} (${rec.agent}): interrupt not sent — not owned by this pane`);
          details[rec.runId] = { interrupted: false, delivered: false, status: rec.status, error: "not owned by this pane" };
          continue;
        }
        const r = await interruptRun(rec, text ?? "", INTERRUPT_IDLE_TIMEOUT_MS, {
          sendKeys,
          waitAgentIdle,
          sendPrompt,
          read: lifecycle.read,
        });
        if (!r.interrupted) {
          const why = r.error ?? undeliverableClause(rec, launchingRunIds, r.status) ?? "unknown";
          out.push(`${rec.runId} (${rec.agent}): interrupt not sent — ${why}`);
        } else if (r.delivered) {
          out.push(`${rec.runId} (${rec.agent}): interrupted; replacement prompt delivered to pane ${rec.paneId}`);
        } else if (r.status !== "running") {
          out.push(`${rec.runId} (${rec.agent}): run ${r.status} while interrupting — no prompt sent`);
        } else {
          out.push(`${rec.runId} (${rec.agent}): interrupted, but no prompt sent (${r.error ?? "unknown"})`);
        }
        details[rec.runId] = {
          interrupted: r.interrupted,
          delivered: r.delivered,
          status: r.status,
          ...(r.error ? { error: r.error } : {}),
        };
      }
      return { content: [{ type: "text", text: unknownNote + out.join("\n") }], details };
    }
    case "approve": {
      const out: string[] = [];
      const details: Record<string, unknown> = {};
      for (const rec of recs) {
        const refuse = (why: string): void => {
          out.push(`${rec.runId} (${rec.agent}): approve refused — ${why}`);
          details[rec.runId] = { approved: false, status: rec.status };
        };
        // Every guard is re-evaluated by `lifecycle.approve` inside its
        // serialized transition — after the pane probe, with no `await`
        // between the last evaluation and the transition — so a hold
        // expiring, a reply-wait or a pending spawn appearing, or a
        // concurrent cancel during the probe cannot slip past. The
        // guard reads fresh state on every call; the pending-spawn
        // scan is forced fresh too, so a spawn written to disk during
        // the probe is seen.
        const observation = await lifecycle.approve(rec, (candidate) => {
          if (!isOwnedBy(candidate, ownerPane)) return "not owned by this pane";
          if (candidate.status !== "running") return `run is ${candidate.status}, not running`;
          if (!candidate.paneId) return "no pane recorded";
          const refusal = holdPolicy.approveHoldRefusal(candidate);
          if (refusal) return refusal;
          invalidateRunScan();
          if (pendingSpawnsOf(candidate, allRunCandidates(), Date.now()).length > 0) return "pending spawns exist";
          return undefined;
        });
        if (observation.transition?.from === "running" && observation.transition.to === "done") {
          out.push(`${rec.runId} (${rec.agent}): approved — planner closed without a new turn`);
          details[rec.runId] = { approved: true, status: observation.run.status };
        } else {
          refuse(observation.refusal ?? `run is ${rec.status}, not running`);
        }
      }
      return { content: [{ type: "text", text: unknownNote + out.join("\n") }], details };
    }

  }
}

async function listRuns(): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
  // One `Date.now()` per sort call: `startedAtOf` falls back to `now` for a
  // record missing `startedAt`, and probing the clock inside the comparator
  // would let the two operands of one comparison disagree.
  const now = Date.now();
  const all = [...runs.values()].sort((a, b) => startedAtOf(b, now) - startedAtOf(a, now));
  if (all.length === 0) {
    return { content: [{ type: "text", text: "No subagent tasks recorded." }], details: { tasks: [] } };
  }
  const running = all.filter((r) => r.status === "running").length;
  const lines = all.map((rec) => {
    const age = Math.max(0, Math.round(((rec.finishedAt ?? Date.now()) - startedAtOf(rec)) / 1000));
    return `${rec.runId} (${rec.agent}): ${rec.status} [${age}s]${rec.tabId ? ` tab ${rec.tabId}` : ""}${rec.paneId ? ` pane ${rec.paneId}` : ""}${rec.card ? ` card ${rec.card}` : ""}`;
  });
  return {
    content: [{ type: "text", text: `${all.length} task(s), ${running} running.\n${lines.join("\n")}` }],
    details: {
      tasks: all.map((r) => ({
        task: r.runId,
        agent: r.agent,
        status: r.status,
        tabId: r.tabId,
        paneId: r.paneId,
        ...(healthCheckOfId(r) ? { healthCheckOf: healthCheckOfId(r) } : {}),
        ...(r.card ? { card: r.card } : {}),
      })),
    },
  };
}
