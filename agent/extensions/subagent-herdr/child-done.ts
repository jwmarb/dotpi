/**
 * The child half of the subagent-herdr completion handshake.
 *
 * Loaded into a delegated child's `pi` with `-e` (see `buildChildArgv`), this
 * is how a child tells its parent that it is finished. The parent no longer
 * holds the child's pipes — herdr owns the process so it can be a TUI — so
 * something inside the child has to close the gap.
 *
 * ## The two signals, and why there are two
 *
 * Both write the same `<session>.exit` sidecar next to the child's session
 * file, so the parent has one thing to check. Its path and contents come from
 * `rundir.ts`, the module this child shares with the parent that reads them:
 * this file is loaded with pi's `-e`, whose loader resolves sibling imports,
 * so the two halves of the handshake can be spelled once instead of twice.
 *
 * 1. **The `subagent_done` tool.** A deliberate declaration: the child decides
 *    it is finished and says so. Always available, because the launcher
 *    injects it into every child's tool allowlist — a child that cannot
 *    report completion cannot finish.
 * 2. **A clean `agent_end`.** A child that simply stops talking is also
 *    finished. Without this, a subagent that answered perfectly but forgot
 *    the tool would be indistinguishable from one that wedged.
 *
 * A failing or aborted turn writes nothing: a sidecar claiming success would
 * override the failure with a lie, and the parent classifies those from the
 * missing sidecar plus the pane's terminal output.
 *
 * ## Neither signal fires without an answer
 *
 * Both are gated on the run having produced an answer the orchestrator can
 * actually read — visible assistant text, judged by `qualifiesAsAnswer` in
 * `rundir.ts` against this run's own `system-prompt.md`, which is the same
 * predicate the parent applies when it extracts the result.
 *
 * This exists because the two signals were trusting the model's word for
 * something it was often wrong about. Of thirty-seven recorded `explorer` runs,
 * nine ended with no answer the parent could find: three had passed the whole
 * report to `subagent_done` as a fabricated argument (the tool declares no
 * parameters, but typebox accepts extra properties, so the call was *valid* and
 * the payload was discarded), two had composed it only inside their reasoning,
 * and one ended its turn with nothing but reasoning — which `endedCleanly`
 * reads as a clean finish. `librarian` did the same thing in five more runs.
 * Every one of them looked like a success from both ends.
 *
 * So:
 *
 * - `subagent_done` without an answer is **refused**, with guidance naming the
 *   three places an answer has actually been stranded, up to
 *   {@link MAX_REFUSED_COMPLETIONS} times — then allowed through, because a
 *   child that can never finish is a worse failure than one that finishes badly.
 * - A clean `agent_end` without an answer gets **one** nudge asking for it,
 *   then completes as before if the next end is still silent.
 * - A response **truncated by the output token limit** (`stopReason: "length"`) is
 *   continued, not finished: nothing in pi's agent loop tells the model to go on
 *   after a length stop, so the child asks it to pick up where it stopped, up to
 *   {@link MAX_CONTINUATIONS} times, and only then completes with whatever the
 *   transcript carries — a run that would otherwise sit idle and never settle.
 *
 * ## What the sidecar deliberately does not contain
 *
 * The answer. The sidecar says *when* a run finished; the child's own session
 * transcript says *what* it concluded, and the parent reads the last assistant
 * message from there. Restating the answer as a tool argument would duplicate
 * it and put a size limit on an answer that the transcript already carries —
 * and, as the three salvaged runs above show, a model that tries it tends to
 * get truncated mid-report.
 *
 * ## Pane self-dismissal
 *
 * After the sidecar is on disk, the child also closes its own herdr pane
 * (`closeOwnPane`, using the `HERDR_PANE_ID` herdr injects into launched
 * agents), so a finished run disappears immediately instead of lingering
 * until herdr's post-exit cleanup. The parent still closes the pane as a
 * backstop when it classifies the run — a close that didn't land there must
 * not leave a ghost pane behind.
 *
 * ## Testability
 *
 * The handshake logic is factored into `createChildDoneHandshake`, which takes
 * an effects interface. The real Node adapter (filesystem writes, detached
 * spawn, herdr pane close) is constructed by the default export; tests supply
 * a recording stub to verify ordering and deduplication without a live
 * process.
 *
 * @module subagent-herdr/child-done
 */
import { execFile, spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

import {
  ANCESTRY_ENV,
  ancestorLabel,
  exitPath,
  type EnforcementPausedEntry,
  formatExitSidecar,
  PANE_NOTICE_PREFIX,
  encodePaneNotice,
  formatPlanPointer,
  planBodyHash,
  type PlanPointer,
  formatNotice,
  formatReportLine,
  listRunCandidates,
  type NoticeKind,
  pendingSpawnsOf,
  type ParentRef,
  printableAgent,
  parseAncestry,
  qualifiesAsAnswer,
  readEnforcementPaused,
  reportsPath,
  requiresResultBlock,
  runDirBasesOf,
  runsDir,
  systemPromptPath,
  makeRunHold,
  parseReplyDirective,
  readRunHold,
  removeRunHold,
  type RunHold,
  type RunHoldKind,
  type RunHoldTarget,
  type ReplyDirective,
  REPLY_KEYS_ENV,
  asyncWaitMatchesWatches,
  activeRunHolds,
  findReplyKey,
  makeReplyNonce,
  parseReplyKeys,
  removeRunHoldOwned,
  upsertRunHold,
  verifyReplyDirectiveSignature,
  visibleTextOf,
  type RunHoldOwner,
  type RunHoldTargetIdentity,
} from "./rundir.js";
import { publishLiveWatchSnapshot } from "./live-watches.js";
import { agentDir, ENV_AGENT_DIR } from "../lib/layout.js";
import { RUN_ID_PATTERN } from "../lib/run-identity.js";
import { registerEnforcementReportHook } from "../lib/enforcements.js";
import { pendingUntaggedWatchIds, pendingWatchIdsForSession } from "../lib/on-halt-watches.js";
import { rootSessionIdForProcess } from "../lib/session-identity.js";
import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openItems, parseTodoState, type TodoItem, type TodoState } from "../lib/todo.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A minimal message shape sufficient for `endedCleanly` and the answer gate.
 *
 * `content` is optional and loosely typed because this module is loaded into
 * the child with pi's `-e` and reads whatever the running pi hands its
 * `agent_end` handler; only the parts the gate inspects are named.
 */
export type MessageLike = {
  role: string;
  stopReason?: string;
  content?: unknown;
};

/**
 * What the gate needs in order to judge a completion attempt.
 *
 * Optional everywhere it is used: a caller that cannot supply it (a test, a
 * future embedder, a pi whose session shape changed) gets the pre-gate
 * behaviour rather than a child that can never finish.
 */
export interface AnswerContext {
  /** The turn's messages, oldest first. */
  messages: readonly MessageLike[];
  /** The child's composed system prompt, for `qualifiesAsAnswer`. */
  systemPrompt: string | undefined;
  /**
   * The child's todo list, replayed from the branch (see `branchTodoState`).
   * Only a card child's gate consults it; absent means "no list", which for
   * a card child is the failure the gate catches.
   */
  cardTodos?: TodoState;
}
/** The side effects the handshake can perform. */
export interface ChildDoneEffects {
  /**
   * Write the `.exit` sidecar. Must remain synchronous: an `await` between the
   * write and `ctx.shutdown()` is a window in which the process can exit with
   * the sidecar unwritten.
   */
  writeExitSidecar(path: string, content: string): boolean;

  /** Append a report line to the run's report log. */
  appendReport(path: string, line: string): void;

  /**
   * Send a notice to the parent's pane. Must preserve detached + ignored-stdio
   * + unref behavior so the delivery survives the child's own process-group kill.
   * The whole {@link NoticeRoute} goes, in the shape it was built in: the
   * parent's hop is `route.pane` + `route.notice`, and `route.fallbacks` — the
   * ancestor hops, nearest first — being empty is the one-level delivery.
   */
  sendNotice(route: NoticeRoute): void;

  /** Fire-and-forget pane close. Never throws. */
  closePane(paneId: string): void;

  /**
   * Ask the model, in-session, for the answer it never wrote.
   *
   * Separate from `sendNotice` because it travels the other way: this is the
   * child prompting *itself* for one more turn, not telling the parent
   * anything.
   */
  sendAnswerNudge(message: string): void;

  /**
   * This run's unfinished launches, read at the moment of the call.
   *
   * A child that delegated work is not finished while any of them is: it is
   * sitting in the turn whose whole purpose is to be woken by their notices.
   * Synchronous because both callers are — the `agent_end` handler and the tool
   * call that would close the pane — and it scans fresh on every call, so a run
   * starts and stops holding itself open between two calls with nothing cached in
   * either. A run with no id of its own reports none, and so does a scan that
   * cannot run: this must never be the reason a child cannot finish.
   */
  pendingSpawns(): readonly { runId: string; agent: string }[];

  /**
   * Broken enforcement rules currently pausing this run, read at the moment of
   * the call. Non-empty defers every completion path (no sidecar, no notice, no
   * pane close, no shutdown) and refuses `subagent_done` without spending the
   * answer gate's refundable budget. Optional so callers/tests that do not know
   * about enforcement rules behave exactly as before.
   */
  pausedRules?: () => readonly EnforcementPausedEntry[];

  /**
   * This run's owned pending `on_halt` watch ids, read at the moment of the
   * call. While any are pending the run is waiting on background work, not
   * finished. Optional so callers/tests that do not know about watches
   * behave exactly as before.
   */
  pendingWatches?: () => readonly string[];

  /**
   * Read this run's active holds. Absent means "no holds": the zero-watch
   * clear is then a legacy no-op and the non-empty path trusts a successful
   * `writeHold`. A present reader that throws is fail-closed ("retry").
   */
  readHolds?(runDir: string): readonly RunHold[];
  /**
   * Upsert a hold in the run's `run-hold.json` marker. `false` on a failed
   * write. Absent with real pending watches is fail-closed ("retry");
   * a present writer that returns `false` or throws is likewise a retry.
   */
  writeHold?(runDir: string, hold: RunHold): boolean;
  /**
   * Clear only holds of `kind` (and `target` when given), preserving other
   * kinds. `owner` restricts removal to that pane/run-id pair. Absent fails
   * open on the zero-watch clear (there is no clear effect to prove); a
   * present clearer that returns `false` or throws is a retry, even if a
   * later read looks clear.
   */
  clearHold?(runDir: string, kind: RunHoldKind, target: RunHoldTarget, owner?: RunHoldOwner, targetIdentity?: RunHoldTargetIdentity): boolean;
}

/** Outcome of the `complete` operation. */
export type ChildDoneOutcome =
  | { kind: "no-session-file" }
  | { kind: "write-failed"; sessionFile: string }
  /** Refused: no visible answer precedes this call. Carries what to tell the model. */
  | { kind: "no-answer"; guidance: string; attemptsLeft?: number; refusalKind?: "answer-refusal" | "card-refusal" }
  | { kind: "completed"; sessionFile: string }
  | { kind: "held"; guidance: string; hold: RunHoldKind };

export { visibleTextOf };

/** Outcome of the `report` operation. */
export type ChildReportOutcome =
  | { kind: "no-run-dir" }
  | { kind: "recorded-no-parent" }
  | { kind: "delivered"; held?: boolean }
  | { kind: "hold-write-failed"; guidance: string };

// ---------------------------------------------------------------------------
// The delivery route: the parent first, then the surviving ancestors
// ---------------------------------------------------------------------------

/** One hop of a notice's delivery route. */
export interface NoticeHop {
  /** The pane the hop is delivered to. */
  pane: string;
  /** The notice text the hop receives (the parent's hop is the bare notice). */
  notice: string;
  /**
   * True only for a hop proven to be the root orchestrator. A root hop whose
   * `agent prompt` reports `agent_not_found` or `agent_not_ready` may fall back
   * to a bounded `pane run` carrying an inert hex-encoded notice — never for a
   * child hop.
   */
  allowPaneFallback?: boolean;
  /** Plan-review hop: when the full notice overflows the encoded budget, a disk-backed pointer may be used instead. */
  planReview?: boolean;
  /** Disk-backed pointer for {@link planReview} hops, aligned to the hold and the report it points at. */
  planPointer?: PlanPointer;
}

/** The full delivery route for one notice. */
export interface NoticeRoute {
  /** The parent's pane — hop 0, always first. */
  pane: string;
  /** The parent's notice: today's exact text. */
  notice: string;
  /** The ancestor hops, nearest first; empty when the parent is alive. */
  fallbacks: NoticeHop[];
  /** True only when hop 0 itself is proven to be the root orchestrator. */
  allowPaneFallback?: boolean;
  /** Plan-review route: when the full notice overflows the encoded budget, a disk-backed pointer may be used instead. */
  planReview?: boolean;
  /** Disk-backed pointer for {@link planReview} routes, aligned to the hold and the report it points at. */
  planPointer?: PlanPointer;
}

/**
 * The delivery route for one notice: the parent's pane with today's exact
 * notice text, plus one annotated hop per ancestor above the parent.
 *
 * `undefined` when `PI_SUBAGENT_PARENT_PANE` is unset — the notice has
 * nowhere to go at all, which callers keep as today's behaviour (a report is
 * recorded undelivered; the other kinds simply skip).
 *
 * The fallbacks are non-empty only when the stamped chain's HEAD is the
 * parent pane with a real run id: a chain that disagrees with the parent pane
 * is ignored, so it cannot redirect delivery (Assumption 1). Each later entry
 * becomes a hop carrying the same notice annotated with the original parent —
 * `ancestry[0]`, even when an intermediate ancestor is also dead — and the
 * ancestor it lands on (`ancestorLabel`).
 */
export function noticeRoute(
  env: NodeJS.ProcessEnv,
  kind: NoticeKind,
  message: string,
): NoticeRoute | undefined {
  const parentPane = env.PI_SUBAGENT_PARENT_PANE;
  if (!parentPane) return undefined;
  const runId = env.PI_SUBAGENT_RUN_ID ?? "unknown";
  const agent = env.PI_SUBAGENT_AGENT ?? "subagent";
  const notice = formatNotice(runId, agent, kind, message);
  const chain = parseAncestry(env[ANCESTRY_ENV]);
  const head = chain[0];
  const fallbacks: NoticeHop[] =
    head && head.pane === parentPane && head.runId !== ""
      ? chain.slice(1).map((entry) => ({
          pane: entry.pane,
          notice: formatNotice(runId, agent, kind, message, {
            parentAgent: head.agent,
            parentRunId: head.runId,
            deliveredTo: ancestorLabel(entry),
          }),
          ...(entry.runId === "" && entry.agent === "" ? { allowPaneFallback: true } : {}),
        }))
      : [];
  return {
    pane: parentPane,
    notice,
    fallbacks,
    ...(head && head.pane === parentPane && head.runId === "" && head.agent === "" ? { allowPaneFallback: true } : {}),
  };
}

/**
 * The delivery route for a notice that must reach the root orchestrator rather
 * than the immediate parent (a broken enforcement rule alert).
 *
 * Same anti-spoofing rule as {@link noticeRoute}: the stamped ancestry chain is
 * trusted only when its head is the parent pane with a real run id. When that
 * holds and the chain carries a root entry (`runId === ""` and `agent === ""`),
 * the notice goes straight to the root pane with no fallbacks. Otherwise — a
 * direct child, a missing/empty ancestry, or a chain whose head disagrees with
 * `PI_SUBAGENT_PARENT_PANE` — it falls back to the parent pane.
 */
export function rootNoticeRoute(
  env: NodeJS.ProcessEnv,
  kind: NoticeKind,
  message: string,
): NoticeRoute | undefined {
  const parentPane = env.PI_SUBAGENT_PARENT_PANE;
  if (!parentPane) return undefined;
  const runId = env.PI_SUBAGENT_RUN_ID ?? "unknown";
  const agent = env.PI_SUBAGENT_AGENT ?? "subagent";
  const notice = formatNotice(runId, agent, kind, message);
  const chain = parseAncestry(env[ANCESTRY_ENV]);
  const head = chain[0];
  if (head && head.pane === parentPane && head.runId === "" && head.agent === "") {
    // The verified parent head IS the root orchestrator.
    return { pane: parentPane, notice, fallbacks: [], allowPaneFallback: true };
  }
  if (head && head.pane === parentPane && head.runId !== "") {
    const above = chain.slice(1);
    // The root orchestrator is the outermost entry; walk from the far end.
    for (let i = above.length - 1; i >= 0; i--) {
      const entry = above[i];
      if (entry.runId === "" && entry.agent === "") {
        return { pane: entry.pane, notice, fallbacks: [], allowPaneFallback: true };
      }
    }
  }
  return { pane: parentPane, notice, fallbacks: [] };
}

/**
 * The detached POSIX-sh walk that delivers a notice down its route.
 *
 * Positional args are `pane, notice, kind` triples, parent first, where `kind`
 * is `root` only for a hop proven to be the root orchestrator. A root hop
 * carries a fourth positional arg, {@link encodePaneNotice}'s inert
 * hex-encoded envelope of the same notice; child hops carry no fourth arg,
 * so a child hop is still consumed with `shift 3`. A root hop whose prompt
 * reports `agent_not_found` or `agent_not_ready` falls back to a bounded
 * carrying only that encoded payload: the hex contains no shell
 * metacharacters and no notice grammar, so it is inert text in the pane,
 * and the parent decodes it through `parseNotice`. Child hops never fall
 * back. Every fallback attempt is bounded by `FALLBACK_BOUND` (GNU `timeout
 * -k 5`), independently of the prompt probe's `PROBE_BOUND`; any nonzero
 * result — `pane_not_found`, timeout, or CLI usage
 * error — exits `1`. The fallback still races the occupant: `pane run`
 * types into whatever shell now occupies the pane, so a pane whose agent
 * died and was replaced between the prompt and the fallback can still
 * receive the encoded payload.
 *
 * herdr for the prompt; the prompt's own refusal is the liveness probe —
 * no separate `paneExists` call, because a probe-then-send pair is two round
 * child's synchronous close/shutdown window (Assumption 2). The walk's refusal
 * semantics:
 * - A hop that is gone (herdr's measured not-found code, `agent_not_found` —
 *   see `herdr.ts` behaviour 8) is skipped; the first accepting hop ends the
 *   walk.
 * - `agent_not_ready` (herdr 0.9.5: the pane's foreground runtime no longer
 *   matches the registered agent — measured live on the ssh-backed root pane,
 *   where `pane process-info` still shows the pi-bolt group leader) is retried
 *   twice with a one-second delay between attempts
 *   (`PI_SUBAGENT_WALK_RETRY_DELAY` overrides the delay, validated to 0–30 s).
 *   When the retries are
 *   exhausted a root hop takes the occupant-checked pane run fallback above; a
 *   child hop stops the walk. An uncertain probe says nothing about the
 *   parent, and a notice is worth losing to a live pane that merely hiccuped
 *   (Assumption 3).
 * - Any other refusal (timeout, crash, any other code) stops the walk.
 *
 * Every probe in the walk is bounded, because the walk was the repo's only
 * unbounded *multi-hop* herdr call: a hung herdr CLI at hop 0 means the reroute
 * never happens — dead in its own target scenario — and the detached, unref'd
 * `sh` leaks with no parent left to reap it. (The one-level delivery — a child
 * with no ancestry — is a separate single unbounded call, pre-existing and out
 * of scope here.) The prompt probe uses any available `timeout(1)` at 30 s —
 * GNU `timeout` additionally carries `-k 5`, so a TERM-ignoring child cannot
 * outlive the bound; a non-GNU timeout is best-effort only. That is the same
 * patience the repo gives any single herdr CLI round trip (`HERDR_TIMEOUT_MS`
 * in `herdr.ts`). herdr's own `--timeout` cannot carry it: measured on 0.9.0,
 * `agent prompt --timeout <MS>` refuses without `--wait` ("--timeout requires
 * --wait", exit 2 — herdr.ts behaviour 9), and the walk's probe is the
 * non-wait form. With no `timeout(1)` at all the prompt probe runs unbounded
 * (the pre-bound behaviour); a killed or silent probe yields no error document,
 * so it stops the walk like any other reachability failure. The root pane-run
 * fallback never relies on that best-effort bound: it requires a GNU timeout
 *   with `-k 5` and `jq`, and fails closed otherwise. An invalid
 *   `PI_SUBAGENT_WALK_TIMEOUT` keeps the probe at the 30 s default and disables
 *   only the fallback.
 */
export const NOTICE_WALK_SCRIPT = `PROBE_BOUND=""
FALLBACK_BOUND=""
RETRY_DELAY=1
case "\${PI_SUBAGENT_WALK_RETRY_DELAY:-}" in
  *[!0-9]*|"") ;;
  *) RETRY_DELAY="\${PI_SUBAGENT_WALK_RETRY_DELAY}" ;;
esac
# Normalize zero padding without arithmetic on untrusted text: strip leading
# zeros one at a time, keeping a single "0".
while [ "\${RETRY_DELAY#0}" != "$RETRY_DELAY" ] && [ "\${#RETRY_DELAY}" -gt 1 ]; do
  RETRY_DELAY=\${RETRY_DELAY#0}
done
case "$RETRY_DELAY" in
  3[1-9]|[4-9][0-9]|???*) RETRY_DELAY=30 ;;
esac
# An invalid walk timeout keeps the probe at the 30 s default and disables only
# the fallback; an unset or empty value means the 30 s default for both.
PROBE_TIMEOUT=30
FALLBACK_TIMEOUT=
case "\${PI_SUBAGENT_WALK_TIMEOUT:-30}" in
  *[!0-9]*) ;;
  0*) ;;
  *) PROBE_TIMEOUT="\${PI_SUBAGENT_WALK_TIMEOUT:-30}"; FALLBACK_TIMEOUT="$PROBE_TIMEOUT" ;;
esac
if command -v timeout >/dev/null 2>&1; then
  timeout_version=$(timeout --version 2>/dev/null)
  case "$timeout_version" in
    *"GNU coreutils"*)
      PROBE_BOUND="timeout -k 5 $PROBE_TIMEOUT"
      if [ -n "$FALLBACK_TIMEOUT" ]; then
        FALLBACK_BOUND="timeout -k 5 $FALLBACK_TIMEOUT"
      fi
      ;;
    *)
      PROBE_BOUND="timeout $PROBE_TIMEOUT"
      ;;
  esac
fi
while [ "$#" -ge 3 ]; do
  tries=0
  while :; do
    restore_xtrace=
    case $- in *x*) restore_xtrace=1; set +x ;; esac
    err=$( { $PROBE_BOUND herdr agent prompt "$1" "$2"; } 2>&1 ) && exit 0
    [ -z "$restore_xtrace" ] || set -x
    case "$err" in
      '{"error"'*'"code":"agent_not_found"'*| '{"id"'*'"code":"agent_not_found"'*) break ;;
      '{"error"'*'"code":"agent_not_ready"'*| '{"id"'*'"code":"agent_not_ready"'*)
        tries=$((tries + 1))
        if [ "$tries" -lt 3 ]; then
          sleep "$RETRY_DELAY" || break
          continue
        fi
        break ;;
      *) exit 1 ;;
    esac
  done
  if [ "$3" = "root" ]; then
    if [ "$#" -ge 4 ]; then
      case "$4" in
        "${PANE_NOTICE_PREFIX}"*)
          payload=\${4#"${PANE_NOTICE_PREFIX}"}
          case "$payload" in
            *[!0-9a-f]*|"") exit 1 ;;
          esac
          [ $(( \${#payload} % 2 )) -eq 0 ] || exit 1
          if [ -n "$FALLBACK_BOUND" ] && command -v jq >/dev/null 2>&1; then
            restore_xtrace=
            case $- in *x*) restore_xtrace=1; set +x ;; esac
            info=$( { $FALLBACK_BOUND herdr pane process-info --pane "$1"; } 2>&1 ) || exit 1
            [ -z "$restore_xtrace" ] || set -x
            leader=$(printf '%s' "$info" | jq -r '
              if (.result | type) != "object" or .result.type != "pane_process_info" or (.result.process_info | type) != "object" or (.result.process_info.foreground_processes | type) != "array" then "bad"
              else
                (.result.process_info.foreground_process_group_id // -1) as $pgid
                | [.result.process_info.foreground_processes[]?
                    | select((.pid | type) == "number" and (.name | type) == "string" and .pid == $pgid and (.name == "pi" or .name == "pi-bolt"))]
                | length
              end
            ' 2>/dev/null) || exit 1
            case "$leader" in
              1) $FALLBACK_BOUND herdr pane run "$1" "$4" && exit 0 ;;
            esac
          fi
          exit 1 ;;
      esac
    fi
    exit 1
  fi
  case "$err" in
    '{"error"'*'"code":"agent_not_found"'*| '{"id"'*'"code":"agent_not_found"'*) shift 3 ;;
    *) exit 1 ;;
  esac
done
exit 1
`;

/**
 * The argv that runs {@link NOTICE_WALK_SCRIPT} for one route.
 *
 * `sh -c` with the script as a positional string and the hops as positional
 * args: the notice text (quotes, `$`, newlines — the report body) is never
 * interpolated into the script, so it rides the argv byte-for-byte. A root
 * hop appends {@link encodePaneNotice}'s inert encoded envelope as a fourth
 * arg for its `pane run` fallback; child hops stay triples.
 */
const NOTICE_WALK_BUDGETS: Partial<Record<NodeJS.Platform, number>> = { darwin: 512, linux: 2048, win32: 4096 };

/** Encoded cost of one fourth arg: doubled UTF-8 bytes plus the envelope prefix and quoting. */
function encodedCost(payload: string): number {
  return 2 * Buffer.byteLength(payload, "utf8") + 20; // envelope prefix (18) plus two quotes
}

/** The fourth arg for one root hop within the remaining route-wide budget, if any. */
function hopFourthArg(notice: string, hop: { planReview?: boolean; planPointer?: PlanPointer }, remaining: number | undefined): { arg?: string; used: number } {
  if (remaining === undefined) return { used: 0 };
  const fullCost = encodedCost(notice);
  if (fullCost <= remaining) return { arg: encodePaneNotice(notice), used: fullCost };
  if (hop.planReview && hop.planPointer) {
    const formatted = formatPlanPointer(hop.planPointer);
    if (formatted !== undefined) {
      const pointerCost = encodedCost(formatted);
      if (pointerCost <= remaining) return { arg: encodePaneNotice(formatted), used: pointerCost };
    }
  }
  return { used: 0 };
}

export function noticeWalkArgv(route: NoticeRoute, platform: NodeJS.Platform = process.platform): string[] {
  let remaining = NOTICE_WALK_BUDGETS[platform];
  const hopArgv = (pane: string, notice: string, root: boolean, hop: { planReview?: boolean; planPointer?: PlanPointer }): string[] => {
    if (!root) return [pane, notice, "child"];
    const fourth = hopFourthArg(notice, hop, remaining);
    remaining = remaining === undefined ? undefined : remaining - fourth.used;
    return fourth.arg ? [pane, notice, "root", fourth.arg] : [pane, notice, "root"];
  };
  return [
    "-c",
    NOTICE_WALK_SCRIPT,
    "subagent-notice",
    ...hopArgv(route.pane, route.notice, route.allowPaneFallback === true, route),
    ...route.fallbacks.flatMap((h) => hopArgv(h.pane, h.notice, h.allowPaneFallback === true, h)),
  ];
}
/** Conservative per-argument and total argv byte caps for spawnable commands. */
const SPAWN_ARGV_BYTE_CAP: Partial<Record<NodeJS.Platform, number>> = { linux: 100_000, darwin: 100_000, win32: 30_000 };

/**
 * Whether every argument of a spawn fits the platform's command-line limits.
 * Linux rejects a single argument above 131071 bytes and Windows caps the
 * CreateProcess command line at 32767 characters; unknown platforms keep the
 * historical behaviour rather than guessing.
 */
export function argvSpawnable(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
  program = "",
): boolean {
  const cap = SPAWN_ARGV_BYTE_CAP[platform];
  if (cap === undefined) return true;
  const windows = platform === "win32";
  // CreateProcessW's 32767-character command line is the program plus one
  // space and one quoted argument per argv entry, plus the terminating NUL.
  // Node/Bun's default Windows quoting can double quotes and backslashes, so
  // budget the escaped form of the program and every argument, not raw bytes.
  let total = windows ? 2 * Buffer.byteLength(program, "utf8") + 2 + argv.length + 1 : 0;
  if (total > cap) return false;
  for (const arg of argv) {
    const bytes = Buffer.byteLength(arg, "utf8");
    total += windows ? 2 * bytes + 2 : bytes;
    if (total > cap) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// The card gate: a child that was delegated a kanban card owes the board a list
// ---------------------------------------------------------------------------

/**
 * The card id this child was delegated, when the parent passed one.
 *
 * One truthiness check for the whole file: an empty string (a malformed
 * `PI_KANBAN_CARD`) is "no card" — it gates nothing, registers no ask tool,
 * and prints in no prose.
 */
function cardOf(env: NodeJS.ProcessEnv): string | undefined {
  const card = env.PI_KANBAN_CARD;
  return card && card.length > 0 ? card : undefined;
}

/** The open items, named for the guidance prose: up to 8, then a count. */
function openItemsClause(open: readonly TodoItem[]): string {
  const shown = open.slice(0, 8).map((i) => `${i.id} (${i.text})`).join("; ");
  const more = open.length > 8 ? ` … and ${open.length - 8} more` : "";
  return shown + more;
}

/** The settlement demand for an unsettled (non-empty) list, shared by every card message. */
function cardOpenClause(card: string, open: readonly TodoItem[]): string {
  return `Kanban card ${card} is not accounted for: ${openItemsClause(open)} are still open. Complete each (with a note naming how it was checked), \`block\` it with a note if it waits on something, or \`drop\` it if it is not needed.`;
}

/**
 * The card gate's view of the child's list: whether it is empty, and which
 * items are still the child's to settle.
 *
 * `blocked` is not open: it is a declared waiting state with a note, and the
 * board surfaces it separately. `undefined` (the child never built a list)
 * is `empty` — for a card child that is exactly the failure the gate exists
 * to catch: the list the child keeps *is* the card.
 */
export function cardAccounting(state: TodoState | undefined): { empty: boolean; open: TodoItem[] } {
  if (!state || state.items.length === 0) return { empty: true, open: [] };
  return { empty: false, open: openItems(state) };
}

/**
 * The card half of the one `agent_end` nudge, appended to the answer nudge
 * when a card child stops talking without an answer.
 */
export function cardNudgeTail(card: string, accounting: { empty: boolean; open: readonly TodoItem[] }): string {
  const clause = accounting.empty
    ? `You are working kanban card ${card}, and your todo list is empty: your first action is a \`todo\` \`add\` of one item per step of card ${card}, before any other work.`
    : cardOpenClause(card, accounting.open);
  return `\n\n${clause}`;
}

/**
 * What the child is told when it stops with a qualifying answer but an
 * unsettled card list: the answer is fine, the list is not, and the run
 * cannot finish until the list is settled.
 */
export function cardOnlyNudge(card: string, accounting: { empty: boolean; open: readonly TodoItem[] }): string {
  const clause = accounting.empty
    ? `Your todo list is empty: your first action is a \`todo\` \`add\` of one item per step of card ${card}, before any other work.`
    : cardOpenClause(card, accounting.open);
  return [
    `Your run has an answer the orchestrator can read, but kanban card ${card} is not settled, so the run cannot finish yet.`,
    ``,
    clause,
    ``,
    `Then call \`subagent_done\`.`,
  ].join("\n");
}

/**
 * The card half of a refused `subagent_done`. `left`/`max` mirror the answer
 * gate's bound — the card gate shares that budget rather than consuming a
 * second one.
 *
 * The opening is accurate on its own, because the refusal is what the model
 * reads: when only the card list blocks (a qualifying answer exists), this
 * is the *whole* guidance, and an answer-negating opening would be a lie.
 */
export function cardDoneRefusal(
  card: string,
  accounting: { empty: boolean; open: readonly TodoItem[] },
  left: number,
  max: number,
): string {
  const clause = accounting.empty
    ? `Your first action is a \`todo\` \`add\` of one item per step of card ${card}: build the list before any other work, and finish every item before you close the run.`
    : cardOpenClause(card, accounting.open);
  return [
    `Your run has an answer the orchestrator can read, but kanban card ${card} is not settled, so completion was refused.`,
    ``,
    `Card ${card}: ${clause}`,
    ``,
    `This refusal counts against the same ${max}-refusal budget as a missing answer (${left} left after this one).`,
    ``,
    `Settle the list first, then call \`subagent_done\` again.`,
  ].join("\n");
}

/**
 * The card clause of a refusal that already carries the answer guidance:
 * the card detail and the shared budget, without the standalone opening
 * (the answer guidance's opening is the refusal's own there) and without
 * repeating the settle-then-`subagent_done` remedy — the card branch of
 * `answerGuidance` already carries it, once.
 */
function cardRefusalClause(
  card: string,
  accounting: { empty: boolean; open: readonly TodoItem[] },
  left: number,
  max: number,
): string {
  const clause = accounting.empty
    ? `Your first action is a \`todo\` \`add\` of one item per step of card ${card}: build the list before any other work, and finish every item before you close the run.`
    : cardOpenClause(card, accounting.open);
  return `\n\nCard ${card}: ${clause} This refusal counts against the same ${max}-refusal budget as a missing answer (${left} left after this one).`;
}
/**
 * How many times a card child may ask the orchestrator for guidance about its
 * card before the tool stops delivering. Mirrors the {@link MAX_REFUSED_COMPLETIONS}
 * discipline: bounded, and the refusal is visible (`isError`) rather than a
 * silently dropped wake-up.
 */
export const MAX_ASKS_PER_RUN = 3;

/**
 * The ask tool's whole decision, made pure: budget first, send second.
 *
 * The budget is spent only by an ask that actually posted: a `no-run-dir`
 * ask is a launch misconfiguration, and burning one of the three on it
 * would leave a live child with less guidance than it was promised. The
 * send is a thunk so the budget-spent refusal never touches the wire.
 */
export function askExecute(
  asks: number,
  send: () => ChildReportOutcome,
): { text: string; isError: boolean; asksAfter: number } {
  if (asks >= MAX_ASKS_PER_RUN) {
    return {
      isError: true,
      asksAfter: asks,
      text: `The ask budget for this run is spent (${MAX_ASKS_PER_RUN} asks). Decide from the card and the report log, or finish the run with an explanation of what is unresolved.`,
    };
  }
  const outcome = send();
  switch (outcome.kind) {
    case "no-run-dir":
      return {
        text: "Error: PI_SUBAGENT_RUN_DIR is not set; the ask cannot be recorded.",
        isError: false,
        asksAfter: asks,
      };
    case "delivered":
      return { text: "Ask sent to the orchestrator.", isError: false, asksAfter: asks + 1 };
    case "recorded-no-parent":
      return {
        text: "Ask recorded; no parent pane is known, so the orchestrator will see it on its next task check.",
        isError: false,
        asksAfter: asks + 1,
      };
    case "hold-write-failed":
      return {
        text: `Error: the ask could not be recorded as a hold: ${outcome.guidance}`,
        isError: true,
        asksAfter: asks,
      };
    default: {
      // Exhaustive by construction: a fourth outcome variant must fail tsc
      // here, not silently ride the "recorded" text and spend budget.
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Did this turn end cleanly enough to count as completion?
 *
 * Clean means the last assistant message stopped of its own accord. `error`
 * and `aborted` must *not* auto-complete, and a turn whose last message is
 * not from the assistant has not answered anything yet.
 *
 * @param messages - The turn's messages, oldest first.
 */
export function endedCleanly(messages: readonly MessageLike[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") return false;
    return m.stopReason === "stop";
  }
  return false;
}

/** The last assistant message in the turn, if any. */
function lastAssistantOf(messages: readonly MessageLike[]): MessageLike | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") return messages[i];
  }
  return undefined;
}
/**
 * Did this run produce an answer the orchestrator can use?
 *
 * Scans assistant messages newest-first and asks `qualifiesAsAnswer` (the rule
 * shared with the parent, in `rundir.ts`). An earlier message counts: a model
 * that answered properly and then took another turn to tidy up has honoured
 * the handshake, just not in its final message.
 */
export function hasQualifyingAnswer(ctx: AnswerContext): boolean {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i];
    if (m.role !== "assistant") continue;
    if (qualifiesAsAnswer(visibleTextOf(m), ctx.systemPrompt)) return true;
  }
  return false;
}

/**
 * How many times a child may call `subagent_done` without an answer before the
 * gate gives up and lets it finish anyway.
 *
 * Two refusals, then acceptance. The bound exists because the alternative
 * failure is worse than the one being fixed: a model that cannot or will not
 * produce the expected shape would otherwise be told "no" forever, burning
 * tokens in a loop and never releasing its pane. A run that finishes with a
 * poor answer is still a run the parent can read, diagnose and re-delegate.
 */
export const MAX_REFUSED_COMPLETIONS = 2;

/**
 * What the child is told when its completion is refused.
 *
 * Names the three places an answer has actually been stranded, because a
 * generic "write your answer" does not correct a model that believes it just
 * did — it wrote one, into its reasoning or into a tool argument.
 *
 * The remedy is a visible answer and a clean turn end, not another
 * `subagent_done` call: ending the turn with the answer visible completes
 * the run for a non-card child, and the parent recovers that answer after
 * the refusal. For a card child with an unsettled list a *first* clean
 * turn end is nudged back instead — the nudge is one-shot, so a later
 * clean end finishes whatever the list state — and the child is told to
 * settle the list and call `subagent_done` again rather than rely on
 * that first clean end.
 */
export function answerGuidance(requiresResult: boolean, attemptsLeft: number, cardId?: string): string {
  const shape = requiresResult
    ? "a single `<result>…</result>` element containing your complete write-up"
    : "your complete answer";
  return [
    `Your run has no answer the orchestrator can read, so completion was refused.`,
    ``,
    `Write ${shape} as a normal assistant message — plain visible output, now, in this turn.`,
    `It must NOT be in your reasoning (the orchestrator never sees that) and NOT in a tool argument`,
    `(\`subagent_done\` takes no arguments and discards anything passed to it).`,
    ``,
    cardId !== undefined
      ? `Then END YOUR TURN with that answer visible. A clean turn end completes a non-card run with a visible answer — but a first clean turn end while kanban card ${cardId} is unsettled does not complete this run: you are nudged back, so settle the list and call \`subagent_done\` again.`
      : `Then END YOUR TURN. A clean turn end with a visible answer completes your run — no second \`subagent_done\` call is needed.`,
    attemptsLeft > 0
      ? `If you call it without an answer again, it will be refused ${attemptsLeft} more time(s) and then allowed through — at which point the orchestrator receives nothing.`
      : `This is your last refusal: the next call will be allowed through even without an answer, and the orchestrator will receive nothing.`,
  ].join("\n");
}

/** What the child is asked when it stops talking without an answer. */
/**
 * The refusal for a child whose own launches are still running.
 *
 * Identifiers only, and never the answer format: the run is being told to WAIT,
 * not to re-emit, and a line instructing it to produce its result block would
 * push it toward finishing the very turn it is supposed to end. The ids come from
 * disk, which a model can write, so the agent names arrive already reduced to
 * what a name is allowed to look like ({@link printableAgent}); run ids are
 * pattern-checked by the scanner that found them.
 *
 * No refusal count: this refusal is a waiting state, not a misbehaviour, and it
 * is unbounded — it never spends the answer gate's budget, so the guidance never
 * promises that the N-th call will get through.
 */
/**
 * The refusal for a child paused on broken enforcement rules.
 *
 * Like the pending-spawn refusal it is a waiting state, not a misbehaviour:
 * unbounded, no refusal count, and it never asks the child to re-emit an
 * answer. It names each broken rule id and tells the child to stop acting,
 * write a brief status note, and end its turn so the orchestrator can fix the
 * rule(s) and wake it.
 */
export function pausedRulesGuidance(
  paused: readonly EnforcementPausedEntry[],
): string {
  const ids = [...new Set(paused.map((p) => p.ruleId))];
  return [
    `Enforcement rule(s) are broken and have paused your run: ${ids.join(", ")}.`,
    "",
    "Do not retry the blocked command and do not call any more tools. Do not call `subagent_done`: your run is paused, not finished.",
    "Write a brief status note as a normal assistant message explaining that you are paused waiting for the orchestrator to fix the broken rule(s), then END YOUR TURN.",
    "The orchestrator will fix, disable, or remove the broken rule(s) and wake you when it is safe to continue.",
  ].join("\n");
}

export function pendingSpawnsGuidance(
  pending: readonly { runId: string; agent: string }[],
): string {
  const list = pending.map((p) => `${p.runId} (${p.agent})`).join(", ");
  return [
    `Runs you launched are unfinished: ${list}.`,
    "",
    "You are not finished while they are. Do not call subagent_done again yet: write what you have so far as a normal assistant message, then END YOUR TURN. Their notices will wake you, and you can act on their verdicts and report the result then.",
    "Ending your turn now is SAFE: while a run you launched is unfinished, your run is not closed and your pane stays open, until they finish or the wait's 75-minute bound runs out. Waiting idle is the correct behaviour, not a stall.",
    "Do not wait for them by calling tools: no subagent_tasks status checks, no sleep, no echo to pass the time. Their notice reaches you either way (steered in at the next boundary if you are mid-turn, or as a fresh turn once you are idle), so polling gains you nothing and keeps your pane busy doing it.",
    "While they are unfinished, subagent_done is refused every time — end your turn now, and let their notices wake you.",
  ].join("\n");
}

export function nudgeMessage(requiresResult: boolean): string {
  return [
    `You stopped without leaving an answer the orchestrator can read.`,
    ``,
    requiresResult
      ? `Write your complete write-up now as a normal assistant message, inside a single \`<result>…</result>\` element.`
      : `Write your complete answer now as a normal assistant message.`,
    `Reasoning is not visible to the orchestrator, so an answer composed there does not count.`,
    ``,
    `Then call \`subagent_done\`.`,
  ].join("\n");
}

/**
 * How many times a child may be asked to continue a response that the output
 * token limit cut off mid-message, before the run is allowed to finish.
 *
 * The bound exists for the same reason as {@link MAX_REFUSED_COMPLETIONS}: a
 * model that keeps hitting the limit (a report longer than its output budget)
 * would otherwise be continued forever. Three extra full output budgets is
 * plenty to finish a report; a run that ends after them finishes with what the
 * transcript carries, which the parent labels salvage rather than a clean
 * answer.
 */
export const MAX_CONTINUATIONS = 3;

/** What the child is told when its response was truncated by the output token limit. */
export function continuationMessage(requiresResult: boolean): string {
  const contract = requiresResult
    ? `Continue and finish the report. Your visible answer must contain one complete \`<result>…</result>\` element in a single message — if the previous one was cut off, re-emit the whole report inside it.`
    : `Continue from exactly where you stopped, without repeating what you have already written. Your visible answer is your final assistant message.`;
  return [
    `Your previous response was truncated before completion: the model reached its output token limit mid-message.`,
    ``,
    contract,
    ``,
    `Then call \`subagent_done\`.`,
  ].join("\n");
}

/**
 * The newest complete visible `<result>…</result>` body in `messages`,
 * or `undefined` when the agent is not the planner or no complete block
 * exists. Only visible assistant text counts: a plan in reasoning never
 * reaches the orchestrator. The last complete block in the newest message
 * carrying one wins, so a revised plan supersedes an earlier draft.
 */
function planReviewBody(
  env: NodeJS.ProcessEnv,
  messages: readonly MessageLike[],
): string | undefined {
  if (env.PI_SUBAGENT_AGENT !== "planner") return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const text = visibleTextOf(m);
    const matches = [...text.matchAll(/<result>([\s\S]*?)<\/result>/g)];
    const last = matches[matches.length - 1];
    if (last) {
      const body = last[1]?.trim();
      if (body) return body;
    }
  }
  return undefined;
}

/**
 * The verified ancestry head, only when it agrees with
 * `PI_SUBAGENT_PARENT_PANE`. A chain whose head disagrees is ignored, so it
 * cannot redirect a hold or authorise a reply.
 */
function verifiedParentHead(env: NodeJS.ProcessEnv) {
  const parentPane = env.PI_SUBAGENT_PARENT_PANE;
  if (!parentPane) return undefined;
  const head = parseAncestry(env[ANCESTRY_ENV])[0];
  return head && head.pane === parentPane ? head : undefined;
}

/** The verified root entry (run-less, agent-less) in the ancestry chain, if any. */
function verifiedRootEntry(env: NodeJS.ProcessEnv) {
  const head = verifiedParentHead(env);
  if (!head) return undefined;
  if (head.runId === "" && head.agent === "") return head;
  return parseAncestry(env[ANCESTRY_ENV]).slice(1).find((e) => e.runId === "" && e.agent === "");
}

/** The root's run id (`""`) when the verified chain carries a root entry. */
function rootTargetRunId(env: NodeJS.ProcessEnv): string | undefined {
  return verifiedRootEntry(env) ? "" : undefined;
}

/** Delivery route to the verified root only; `undefined` when the root is not verified (never falls back to the parent). */
function verifiedRootRoute(env: NodeJS.ProcessEnv, kind: NoticeKind, message: string): NoticeRoute | undefined {
  const entry = verifiedRootEntry(env);
  if (!entry) return undefined;
  const runId = env.PI_SUBAGENT_RUN_ID ?? "unknown";
  const agent = env.PI_SUBAGENT_AGENT ?? "subagent";
  return { pane: entry.pane, notice: formatNotice(runId, agent, kind, message), fallbacks: [], allowPaneFallback: true };
}

/** Build a bounded hold for this child, or `undefined` without an owner pane. Reply-waits mint a fresh nonce. */
function buildHold(
  env: NodeJS.ProcessEnv,
  kind: RunHoldKind,
  target: RunHoldTarget,
  targetPane: string,
  targetRunId?: string,
  now: number = Date.now(),
  watchIds?: readonly string[],
): RunHold | undefined {
  const ownerPane = env.HERDR_PANE_ID;
  if (!ownerPane) return undefined;
  const input: Omit<RunHold, "timeoutAt"> = { kind, createdAt: now, ownerPane, target, targetPane };
  const runId = env.PI_SUBAGENT_RUN_ID;
  if (runId && RUN_ID_PATTERN.test(runId)) input.ownerRunId = runId;
  if (targetRunId !== undefined) input.targetRunId = targetRunId;
  if (kind === "plan-review") input.nonce = makeReplyNonce();
  if (kind === "reply-wait") {
    // Stamp the target public key the child expects from its launch
    // `PI_SUBAGENT_REPLY_KEYS` env (the existing key-selection helper, keyed
    // by the verified target pane/run id). A reply-wait with no matching
    // env key is unreleasable by construction, so fail closed here rather
    // than writing a hold the parent cannot safely answer. The stamp is
    // advisory only; verification stays anchored in this env.
    if (targetRunId === undefined) return undefined;
    input.nonce = makeReplyNonce();
    const expected = findReplyKey(parseReplyKeys(env[REPLY_KEYS_ENV]), targetPane, targetRunId);
    if (!expected) return undefined;
    input.targetPublicKey = expected.publicKey;
  }
  if (kind === "async-wait") {
    if (!watchIds || watchIds.length === 0) return undefined;
    input.watchIds = watchIds;
  }
  return makeRunHold(input);
}

/**
 * Whether a signed directive is authentically from the identity the hold waits
 * on. Fail-closed on every leg: verified ancestry, hold target/owner/nonce,
 * TTL, a unique stamped public key matching that ancestry entry, and a valid
 * Ed25519 signature over the canonical payload. The stamped key is read
 * only from this child's launch `PI_SUBAGENT_REPLY_KEYS` env — never from
 * the mutable hold file, whose `targetPublicKey` is advisory only. Self-asserted pane/run ids
 * alone authorise nothing.
 */
function replySenderAuthorized(
  env: NodeJS.ProcessEnv,
  directive: ReplyDirective,
  hold: RunHold,
  now: number,
): boolean {
  const ownerPane = env.HERDR_PANE_ID;
  const runId = env.PI_SUBAGENT_RUN_ID;
  if (!ownerPane || !runId || !RUN_ID_PATTERN.test(runId)) return false;
  if (hold.ownerPane !== ownerPane || hold.ownerRunId !== runId) return false;
  // A NaN clock fails closed, as in `activeRunHolds`/`expiredRunHold`: `NaN >= timeoutAt` is false, so without this a broken clock would pass the TTL leg.
  if (Number.isNaN(now)) return false;
  if (now >= hold.timeoutAt) return false;
  if (!hold.nonce || directive.nonce !== hold.nonce) return false;
  let expectedAgent: string;
  if (hold.target === "parent") {
    const head = verifiedParentHead(env);
    if (!head || head.runId === "" || head.pane !== hold.targetPane || head.runId !== hold.targetRunId) return false;
    if (directive.fromPane !== hold.targetPane || directive.fromRunId !== hold.targetRunId) return false;
    expectedAgent = head.agent;
  } else {
    const root = verifiedRootEntry(env);
    if (!root || root.pane !== hold.targetPane || hold.targetRunId !== "") return false;
    if (directive.fromPane !== root.pane || directive.fromRunId !== "") return false;
    expectedAgent = "";
  }
  const key = findReplyKey(parseReplyKeys(env[REPLY_KEYS_ENV]), directive.fromPane, directive.fromRunId);
  if (!key || key.agent !== expectedAgent) return false;
  return verifyReplyDirectiveSignature(directive, key.publicKey);
}


// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create the child-done handshake with injected effects.
 *
 * Holds the deduplication and gate state: `signalled` (the sidecar is written
 * at most once), the count of refused completions, the count of spent
 * truncation continuations, and whether the one agent-end nudge has been spent.
 * The methods encode the exact ordering:
 * sidecar write → notice → pane close → shutdown.
 *
 * ## The answer gate
 *
 * Completion is refused while the run has produced no answer the orchestrator
 * can read, up to {@link MAX_REFUSED_COMPLETIONS} times. A refusal performs
 * *no* side effects — no sidecar above all — because the sidecar is precisely
 * what makes the parent classify a run as `done` and read its (missing) answer.
 *
 * The gate is skipped entirely when the caller supplies no {@link AnswerContext}:
 * refusing a caller that cannot prove it answered would make the run
 * unfinishable, which is a worse failure than the one being prevented.
 *
 * ## The card gate
 *
 * A child that was delegated a kanban card (`PI_KANBAN_CARD`) is refused the
 * same way while its list is empty (it never built it from the card) or items
 * are still open. The card gate shares the answer gate's refusal counter: one
 * bad `subagent_done` consumes one refusal, whatever it got wrong.
 *
 * @param effects The side effects to perform.
 * @param env The process environment (for `HERDR_PANE_ID`, `HERDR_ENV`, `PI_SUBAGENT_ANCESTRY`,
 *   `PI_SUBAGENT_PARENT_PANE`, `PI_SUBAGENT_RUN_ID`, `PI_SUBAGENT_AGENT`,
 *   `PI_KANBAN_CARD`).
 */
export function createChildDoneHandshake(
  effects: ChildDoneEffects,
  env: NodeJS.ProcessEnv,
  options?: { now?: () => number },
): {
  complete(
    sessionFile: string | undefined,
    shutdown: () => void,
    answer?: AnswerContext,
  ): ChildDoneOutcome;
  report(
    message: string,
    runDir: string | undefined,
    opts?: { directToRoot?: boolean; to?: RunHoldTarget; wait?: boolean },
  ): ChildReportOutcome;
  onAgentEnd(
    messages: readonly MessageLike[],
    sessionFile: string | undefined,
    shutdown: () => void,
    systemPrompt?: string,
    cardTodos?: TodoState,
  ): void;
  onAgentBeforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): AgentBeforeSettleEventResult | undefined;
  onInput(text: string, deliver?: (text: string) => boolean): { handled: false } | { handled: true; text: string };
} {
  /** Written at most once: a second sidecar would tell the parent nothing new. */
  let signalled = false;
  /** Completion attempts refused so far, capped by `MAX_REFUSED_COMPLETIONS`. */
  let refusedCompletions = 0;
  /** Spent at most once per run: an ignored nudge must not loop the session. */
  let nudged = false;
  /**
   * Truncation continuations sent so far, capped by `MAX_CONTINUATIONS`: a
   * response cut off by the output token limit is continued, not finished,
   * while the bound lasts and no qualifying answer exists yet.
   */
  let continuations = 0;
  /** The last plan body submitted for review, to suppress duplicate notices. */
  let lastPlanText: string | undefined;
  let planHoldFailedNudged = false;
  /** Failed `agent_before_settle` continuations for an undurable async-wait sync, bounded by `MAX_CONTINUATIONS`. */
  let asyncWaitContinuations = 0;
  type DeferredEndArgs = { messages: readonly MessageLike[]; sessionFile: string | undefined; shutdown: () => void; systemPrompt?: string; cardTodos?: TodoState };
  /** Turn-scoped snapshot of an `onAgentEnd` deferred only by a zero-watch clear retry or a watch-scan failure, for `onAgentBeforeSettle` to resume. */
  let deferredEnd: DeferredEndArgs | undefined;
  /** While set, nudges from a settle re-entry are buffered for the boundary instead of sent directly. */
  let nudgeBuffer: string[] | undefined;
  /**
   * Reply-wait holds whose authorized reply has already been delivered to
   * the model, keyed by the full hold identity (see `replyWaitKey`). A
   * delivery that lands but whose on-disk clear fails must not re-hold the
   * run until the hold's TTL expires: the reply has arrived, so waiting on
   * it again is waiting on nothing. The marker stays TTL-bounded on disk;
   * this memo only stops it from wedging this handshake.
   */
  const deliveredReplyWaits = new Set<string>();
  const nowFn = options?.now ?? Date.now;

  function emitNudge(message: string): void {
    if (nudgeBuffer) nudgeBuffer.push(message);
    else effects.sendAnswerNudge(message);
  }

  function heldOutcome(): Extract<ChildDoneOutcome, { kind: "held" }> {
    return {
      kind: "held",
      hold: "plan-review",
      guidance:
        "Your plan has been submitted for orchestrator review and your run is held. Do not call subagent_done again with the same plan and do not close this session: the orchestrator will approve it, request a revision, or time the hold out. Write a revised plan as a new visible <result> block when asked, and end your turn.",
    };
  }

  /**
   * Identity of a reply-wait hold for the delivered memo: nonce plus target
   * and ownership, so two holds that share a nonce but wait on different
   * senders (or owners) never mask each other.
   */
  function replyWaitKey(hold: RunHold): string {
    return [hold.kind, hold.nonce ?? "", hold.target, hold.targetPane, hold.targetRunId ?? "", hold.ownerPane, hold.ownerRunId ?? ""].join("\u0000");
  }

  /**
   * Whether this run is waiting on a reply. Re-checked against the injected
   * clock rather than trusted as "active": a marker carrying a stale
   * `timeoutAt` must not hold the run past its bound. A `NaN` clock makes
   * every `now < timeoutAt` comparison false, so no hold is provable — the
   * same fail-closed reading `activeRunHolds` gives a broken clock. A read
   * that throws, or a missing run dir / effect, likewise proves no hold
   * and must not wedge the run, as a failed spawn scan must not. A hold
   * whose reply was already delivered (`onInput`) is skipped even if its
   * on-disk clear failed, for the reason in `deliveredReplyWaits`.
   */
  function hasActiveReplyWait(): boolean {
    const runDir = env.PI_SUBAGENT_RUN_DIR;
    const readHolds = effects.readHolds;
    if (!runDir || !readHolds) return false;
  const now = nowFn();
  try {
    return readHolds(runDir).some((h) => h.kind === "reply-wait" && now < h.timeoutAt && !deliveredReplyWaits.has(replyWaitKey(h)));
  } catch {
    return false;
  }
  }

  /** This run's owned pending `on_halt` watch ids, at the moment of the call.
   * `[]` when no provider is installed (legacy), `undefined` when the provider
   * throws — a failed scan is not proof that no watches exist. */
  function pendingWatchesNow(): readonly string[] | undefined {
    if (!effects.pendingWatches) return [];
    try {
      return effects.pendingWatches();
    } catch {
      return undefined;
    }
  }

  /** The owner run id `buildHold` stamps for this run, exactly (absence included). */
  function stampedOwnerRunId(): string | undefined {
    const runId = env.PI_SUBAGENT_RUN_ID;
    return runId && RUN_ID_PATTERN.test(runId) ? runId : undefined;
  }

  /** Whether `h` is this run's exact plan-review hold: full tuple, including exact run-id absence. */
  function isOwnedPlanReviewHold(h: RunHold, routePane: string, now: number): boolean {
    return h.kind === "plan-review" && now < h.timeoutAt && h.ownerPane === env.HERDR_PANE_ID && h.ownerRunId === stampedOwnerRunId() && h.target === "orchestrator" && h.targetPane === routePane && h.targetRunId === rootTargetRunId(env);
  }

  /** Whether an in-time plan-review hold with the complete exact identity exists. Read errors prove no duplicate. */
  function hasActiveOwnedPlanReviewHold(routePane: string): boolean {
    const runDir = env.PI_SUBAGENT_RUN_DIR;
    if (!runDir || !effects.readHolds) return false;
    try {
      return effects.readHolds(runDir).some((h) => isOwnedPlanReviewHold(h, routePane, nowFn()));
    } catch {
      return false;
    }
  }


  const asyncWaitGuidance =
    "You still have pending on_halt watches, so your run is held on them. Do not call subagent_done again and do not close this session: the watch wake will start a fresh turn, and the hold times out on its own. End your turn.";

  function asyncWaitHeldOutcome(): Extract<ChildDoneOutcome, { kind: "held" }> {
    return { kind: "held", hold: "async-wait", guidance: asyncWaitGuidance };
  }

  function asyncSyncFailedOutcome(): Extract<ChildDoneOutcome, { kind: "held" }> {
    return {
      kind: "held",
      hold: "async-wait",
      guidance:
        "The async-wait marker could not be durably updated, so your run is not finished. Do not call subagent_done again and do not close this session: end your turn and the marker will be retried on the next turn. The hold times out on its own if the marker stays unwritable.",
    };
  }

  /**
   * The exact owner/target identity `buildHold` stamps for this run's
   * async-wait hold, or `undefined` when no owner pane exists. Run ids are
   * compared exactly, including absence, mirroring `removeRunHold`'s owner
   * semantics; a non-run-id env value is never stamped, so it is never
   * demanded either.
   */
  function asyncWaitIdentity():
    | { ownerPane: string; ownerRunId?: string; target: "parent"; targetPane: string; targetRunId?: string }
    | undefined {
    const ownerPane = env.HERDR_PANE_ID;
    if (!ownerPane) return undefined;
    const runId = env.PI_SUBAGENT_RUN_ID;
    const stamped = runId && RUN_ID_PATTERN.test(runId) ? runId : undefined;
    // `ownerRunId` follows buildHold's pattern rule; `targetRunId` mirrors
    // buildHold's verbatim pass of the env run id (undefined when unset).
    return { ownerPane, ...(stamped !== undefined ? { ownerRunId: stamped } : {}), target: "parent", targetPane: ownerPane, ...(runId !== undefined ? { targetRunId: runId } : {}) };
  }

  function isOwnedAsyncWait(h: RunHold, identity: NonNullable<ReturnType<typeof asyncWaitIdentity>>): boolean {
    return (
      h.kind === "async-wait" &&
      h.ownerPane === identity.ownerPane &&
      h.ownerRunId === identity.ownerRunId &&
      h.target === identity.target &&
      h.targetPane === identity.targetPane &&
      h.targetRunId === identity.targetRunId
    );
  }

  /**
   * Whether a durable (in-time) owned async-wait or plan-review hold exists on disk.
   * An async-wait hold is durable only when its stamped `watchIds` exactly
   * match the current live watch set: a stale hold whose watches cleared or
   * changed, or whose live set is unknown (`undefined`), must not mask an
   * undurable sync. The plan-review disjunct is unchanged.
   */
  function hasDurableOwnedHold(watches: readonly string[] | undefined): boolean {
    const runDir = env.PI_SUBAGENT_RUN_DIR;
    const identity = asyncWaitIdentity();
    if (!runDir || !effects.readHolds || !identity) return false;
    try {
      const now = nowFn();
      const rootPane = verifiedRootEntry(env)?.pane;
      return effects.readHolds(runDir).some(
        (h) =>
          now < h.timeoutAt &&
          ((h.kind === "async-wait" && isOwnedAsyncWait(h, identity) && asyncWaitMatchesWatches(h, watches)) ||
            (rootPane !== undefined && isOwnedPlanReviewHold(h, rootPane, now))),
      );
    } catch {
      return false;
    }
  }
  /**
   * Keep the durable async-wait marker in step with the live watch set.
   * While watches are pending, the owned hold must carry the exact current
   * `watchIds`; when they clear, only this owner's hold comes down. Present
   * effects are fail-closed: a throwing read, a `false`/throwing write or
   * clear, or a post-write/post-clear state that does not match is `retry`,
   * never a presumed success — and a `false` clear is a retry even when a
   * later read looks clear. Absent effects fail open only on the legacy
   * zero-watch clear: with no `readHolds` there is no marker to sync, and
   * with no `clearHold` there is no clear to prove, so the clear is
   * `cleared`; a missing `writeHold` with real pending watches stays
   * `retry`. Foreign same-kind holds are never read as ours and never
   * rewritten or cleared.
   */
  function syncAsyncWaitHold(watches: readonly string[]): "held" | "cleared" | "retry" {
    const runDir = env.PI_SUBAGENT_RUN_DIR;
    const identity = asyncWaitIdentity();
    if (!runDir || !identity) return watches.length > 0 ? "retry" : "cleared";
    if (watches.length > 0) {
      if (effects.readHolds) {
        let existing: RunHold | undefined;
        try {
          existing = effects.readHolds(runDir).find((h) => isOwnedAsyncWait(h, identity));
        } catch {
          return "retry";
        }
        if (existing && nowFn() < existing.timeoutAt && existing.watchIds !== undefined && existing.watchIds.length === watches.length && existing.watchIds.every((id, i) => id === watches[i])) {
          asyncWaitContinuations = 0;
          return "held";
        }
      }
      if (!effects.writeHold) return "retry";
      const hold = buildHold(env, "async-wait", "parent", identity.targetPane, env.PI_SUBAGENT_RUN_ID, nowFn(), watches);
      if (!hold) return "retry";
      let written = false;
      try {
        written = effects.writeHold(runDir, hold);
      } catch {
        written = false;
      }
      if (!written) return "retry";
      if (!effects.readHolds) {
        asyncWaitContinuations = 0;
        return "held";
      }
      try {
        const verified = effects.readHolds(runDir).find((h) => isOwnedAsyncWait(h, identity));
        if (verified && nowFn() < verified.timeoutAt && verified.watchIds !== undefined && verified.watchIds.length === watches.length && verified.watchIds.every((id, i) => id === watches[i])) {
          asyncWaitContinuations = 0;
          return "held";
        }
      } catch {
        return "retry";
      }
      return "retry";
    }
    if (!effects.readHolds) {
      asyncWaitContinuations = 0;
      return "cleared";
    }
    let hasOwned = false;
    try {
      hasOwned = effects.readHolds(runDir).some((h) => isOwnedAsyncWait(h, identity));
    } catch {
      return "retry";
    }
    if (!hasOwned) {
      asyncWaitContinuations = 0;
      return "cleared";
    }
    if (!effects.clearHold) {
      asyncWaitContinuations = 0;
      return "cleared";
    }
    const owner: RunHoldOwner = { ownerPane: identity.ownerPane, ...(identity.ownerRunId !== undefined ? { ownerRunId: identity.ownerRunId } : {}) };
    let clearedHold = false;
    try {
      clearedHold = effects.clearHold(runDir, "async-wait", "parent", owner, { targetPane: identity.targetPane, ...(identity.targetRunId !== undefined ? { targetRunId: identity.targetRunId } : {}) });
    } catch {
      return "retry";
    }
    if (!clearedHold) return "retry";
    try {
      if (effects.readHolds(runDir).some((h) => isOwnedAsyncWait(h, identity))) return "retry";
    } catch {
      return "retry";
    }
    asyncWaitContinuations = 0;
    return "cleared";
  }

  function replyWaitHeldOutcome(): Extract<ChildDoneOutcome, { kind: "held" }> {
    return {
      kind: "held",
      hold: "reply-wait",
      guidance:
        "You are waiting for a reply to a report you sent, so your run is held. Do not call subagent_done again and do not close this session: an authorized reply will wake you, and the hold times out on its own if no reply comes. End your turn.",
    };
  }

  /**
   * Submit a planner's plan for review, or `undefined` when this run has
   * no plan to hold. A held plan writes the marker before appending and
   * notifying, never writes the `.exit` sidecar, and never closes the pane.
   * A plan that cannot be durably held fails closed as `held` — never as
   * ordinary completion — so a missing route or failed write cannot finish
   * a planner that was never reviewed.
   */
  function holdPlanFailure(guidance: string): Extract<ChildDoneOutcome, { kind: "held" }> {
    return { kind: "held", hold: "plan-review", guidance };
  }

  /** Attempt a plan hold; `durable` only when a marker was written (or a duplicate of one already written). */
  function attemptHoldPlan(messages: readonly MessageLike[]): { outcome: ChildDoneOutcome | undefined; durable: boolean } {
    const plan = planReviewBody(env, messages);
    if (plan === undefined) return { outcome: undefined, durable: false };
    const runDir = env.PI_SUBAGENT_RUN_DIR;
    // Resolve the verified root route before duplicate suppression: the
    // suppression tuple is keyed on the route pane, and a missing route
    // must fail closed rather than masquerade as a duplicate.
    const route = verifiedRootRoute(env, "report", plan);
    if (route && plan === lastPlanText && hasActiveOwnedPlanReviewHold(route.pane)) return { outcome: heldOutcome(), durable: true };
    const writeHold = effects.writeHold;
    const submittedAt = nowFn();
    const hold = route && runDir && writeHold ? buildHold(env, "plan-review", "orchestrator", route.pane, rootTargetRunId(env), submittedAt) : undefined;
    if (!route || !hold || !runDir || !writeHold) {
      return {
        outcome: holdPlanFailure("Your plan was found, but no verified orchestrator route is available, so it was not sent for review and your run is not finished. End your turn and resubmit the same plan on the next turn; do not call subagent_done."),
        durable: false,
      };
    }
    let written = false;
    try {
      written = writeHold(runDir, hold);
    } catch {
      written = false;
    }
    if (!written) {
      return {
        outcome: holdPlanFailure("Your plan was found, but the plan-review hold could not be written, so it was not sent for review and your run is not finished. End your turn and resubmit the same plan on the next turn; do not call subagent_done."),
        durable: false,
      };
    }
    lastPlanText = plan;
    route.planReview = true;
    let appended = false;
    try {
      effects.appendReport(reportsPath(runDir), formatReportLine(plan, submittedAt));
      appended = true;
    } catch {
      // fall through: delivery still happens, without a pointer
    }
    if (appended && typeof env.PI_SUBAGENT_RUN_ID === "string" && RUN_ID_PATTERN.test(env.PI_SUBAGENT_RUN_ID) && hold.nonce) {
      const pointer: PlanPointer = { runId: env.PI_SUBAGENT_RUN_ID, nonce: hold.nonce, at: submittedAt, hash: planBodyHash(plan) };
      if (formatPlanPointer(pointer) !== undefined) {
        route.planReview = true;
        route.planPointer = pointer;
      }
    }
    effects.sendNotice(route);
    return { outcome: heldOutcome(), durable: true };
  }

  function onInput(text: string, deliver?: (text: string) => boolean): { handled: false } | { handled: true; text: string } {
    const directive = parseReplyDirective(text);
    if (!directive) return { handled: false };
    const runId = env.PI_SUBAGENT_RUN_ID;
    if (!runId || !RUN_ID_PATTERN.test(runId) || directive.targetRunId !== runId) return { handled: false };
    const runDir = env.PI_SUBAGENT_RUN_DIR;
    if (!runDir) return { handled: false };
    // A hand-written marker can carry several reply-wait entries, so do not
    // trust the first: evaluate every reply-wait hold against this directive
    // (nonce binding makes at most one authorise) and release only the match.
    const now = nowFn();
    let hold: RunHold | undefined;
    try {
      for (const candidate of (effects.readHolds?.(runDir) ?? []).filter((h) => h.kind === "reply-wait")) {
        if (replySenderAuthorized(env, directive, candidate, now)) {
          hold = candidate;
          break;
        }
      }
    } catch {
      return { handled: false };
    }
    if (!hold) return { handled: false };
    // Delivery precedes clearing: a failed steer leaves the hold in place
    // (pi then delivers the text as ordinary input); the hold is removed
    // only after the reply has been delivered. Once delivery has succeeded,
    // the input is handled even if clearing fails or throws: returning
    // unhandled would make pi deliver the raw signed envelope a second time
    // on top of the steer. A failed clear leaves the hold on disk (it is
    // still TTL-bounded), but must never cause a duplicate delivery.
    let delivered = false;
    if (deliver) {
      try {
        if (!deliver(text)) return { handled: false };
      } catch {
        return { handled: false };
      }
      delivered = true;
      // Memoize before clearing: if the clear below fails or throws, the
      // hold stays on disk but must no longer hold the run (see
      // `hasActiveReplyWait`). A failed delivery returns above and memoizes
      // nothing, so the hold stays in place for the ordinary-input retry.
      deliveredReplyWaits.add(replyWaitKey(hold));
    }
    const owner: RunHoldOwner = { ownerPane: env.HERDR_PANE_ID!, ownerRunId: runId };
    let cleared = false;
    try {
      cleared = effects.clearHold?.(runDir, "reply-wait", hold.target, owner, { targetPane: hold.targetPane, ...(hold.targetRunId !== undefined ? { targetRunId: hold.targetRunId } : {}) }) ?? false;
    } catch {
      cleared = false;
    }
    return delivered || cleared ? { handled: true, text } : { handled: false };
  }

  function complete(
    sessionFile: string | undefined,
    shutdown: () => void,
    answer?: AnswerContext,
  ): ChildDoneOutcome {
    if (!sessionFile) return { kind: "no-session-file" };

    // The gate. Only ever consulted before the first durable signal: once the
    // sidecar is on disk the run *is* finished, and re-judging it would refuse
    // a second call that is merely redundant.
    //
    // A card child owes the board a list, not just an answer: an empty list
    // (the child never built it from its card) and open items are refused the
    // same way a missing answer is — through this same counter, so one bad
    // call consumes one refusal, not two.
    // The same rule as `agent_end`, but a waiting state, not a misbehaviour: the
    // refusal must not spend the answer gate's budget. A worker that calls
    // `subagent_done` once per grader wake is doing exactly what it was told, and
    // a shared budget spent here would let that final sign-off through with no
    // qualifying answer. So the pending refusal is unbounded: while a launch of
    // this run is unfinished, the pane simply does not close.
    if (!signalled) {
      // Broken enforcement rules pause the child before anything else: like
      // pending spawns this is a waiting state, not a misbehaviour, so the
      // refusal is unbounded and never spends the answer gate's budget.
      const paused = effects.pausedRules?.() ?? [];
      if (paused.length > 0) {
        return { kind: "no-answer", guidance: pausedRulesGuidance(paused) };
      }
      // Only when the scan can change the outcome: once the sidecar is on disk
      // a redundant call is not re-judged — it falls through to the finish path
      // (notice, pane close, shutdown), so its pending list would be discarded.
      const pending = effects.pendingSpawns();
      if (pending.length > 0) {
        // `no-answer` is the outcome the tool renders as guidance plus an error
        // flag. This child did answer; it is the guidance text that says so.
        return { kind: "no-answer", guidance: pendingSpawnsGuidance(pending) };
      }
      // A reply-wait hold is a waiting state like pending spawns: unbounded,
      // and it never spends the answer gate's budget. Checked before the
      // plan hold so a child already waiting on a reply does not submit a
      // plan on top of it, and before the answer gate so a call with no
      // answer context cannot slip past it to the sidecar.
      // Pending on_halt watches hold the run like pending spawns: unbounded,
      // no sidecar/notice/nudge, and no answer-budget spend. The durable
      // async-wait marker is synced here; when the watches clear, the
      // plan-review hold must be durable before the marker comes down.
      const watches = pendingWatchesNow();
      if (watches === undefined) return asyncSyncFailedOutcome();
      if (watches.length > 0) {
        return syncAsyncWaitHold(watches) === "retry" ? asyncSyncFailedOutcome() : asyncWaitHeldOutcome();
      }
      if (hasActiveReplyWait()) return replyWaitHeldOutcome();
      if (answer) {
        const attempt = attemptHoldPlan(answer.messages);
        if (attempt.outcome) {
          if (attempt.durable && syncAsyncWaitHold([]) === "retry") return asyncSyncFailedOutcome();
          return attempt.outcome;
        }
        if (syncAsyncWaitHold([]) === "retry") return asyncSyncFailedOutcome();
      } else if (syncAsyncWaitHold([]) === "retry") {
        return asyncSyncFailedOutcome();
      }
    }

    const card = cardOf(env);
    const acct = card !== undefined && answer ? cardAccounting(answer.cardTodos) : undefined;
    const cardBlocking = acct !== undefined && (acct.empty || acct.open.length > 0);
    if (
      !signalled &&
      answer &&
      refusedCompletions < MAX_REFUSED_COMPLETIONS &&
      (!hasQualifyingAnswer(answer) || cardBlocking)
    ) {
      refusedCompletions++;
      const left = MAX_REFUSED_COMPLETIONS - refusedCompletions;
      const answered = hasQualifyingAnswer(answer);
      // When only the card list blocks, the refusal is the card refusal alone:
      // the answer guidance's opening ("no answer") and closing ("receives
      // nothing") are both lies in that case, and an instruction to re-emit the
      // answer would strand the report the model already wrote.
      const cardOnly = answered && cardBlocking && card !== undefined && acct !== undefined;
      const guidance =
        cardOnly
          ? cardDoneRefusal(card, acct, left, MAX_REFUSED_COMPLETIONS)
          : answerGuidance(
              requiresResultBlock(answer.systemPrompt),
              left,
              cardBlocking && card !== undefined ? card : undefined,
            ) +
            (cardBlocking && card !== undefined && acct
              ? cardRefusalClause(card, acct, left, MAX_REFUSED_COMPLETIONS)
              : "");
      // A card-only refusal carries no `attemptsLeft`: the parent keys its
      // post-refusal widening on `kind: "answer-refusal"` plus this count,
      // and a card-only refusal must never widen past a qualifying answer.
      // Its budget count still rides in the guidance text itself.
      return {
        kind: "no-answer",
        guidance,
        ...(cardOnly ? {} : { attemptsLeft: left }),
        refusalKind: cardOnly ? ("card-refusal" as const) : ("answer-refusal" as const),
      };
    }

    const written = signalled || effects.writeExitSidecar(
      exitPath(sessionFile),
      formatExitSidecar(),
    );
    // Only a sidecar that is on disk is a durable signal. If the write fails the
    // run is NOT signalled: `onAgentEnd` must re-attempt it on the next turn, and
    // a later `subagent_done` must not skip both gates and close the pane with no
    // sidecar on disk. The sidecar *is* the done classification — losing it is
    // not the same as having written it.
    if (written) signalled = true;

    if (!written) return { kind: "write-failed", sessionFile };

    const route = noticeRoute(env, "done", "");
    if (route) {
      effects.sendNotice(route);
    }
    closePane();
    shutdown();
    return { kind: "completed", sessionFile };
  }

  function report(
    message: string,
    runDir: string | undefined,
    opts?: { directToRoot?: boolean; to?: RunHoldTarget; wait?: boolean },
  ): ChildReportOutcome {
    if (!runDir) return { kind: "no-run-dir" };
    const target: RunHoldTarget = opts?.to ?? (opts?.directToRoot ? "orchestrator" : "parent");
    const route = target === "orchestrator"
      ? rootNoticeRoute(env, "report", message)
      : noticeRoute(env, "report", message);
    if (opts?.wait) {
      // The marker is written before anything is appended or sent, so a
      // failed write reports loudly and nothing is sent as if held. The
      // target identity must be derived from verified ancestry: a wait
      // whose target cannot be proven would be unreleasable, so it fails
      // closed instead of stamping a fallback pane as the target.
      const head = verifiedParentHead(env);
      const targetRunId = target === "orchestrator" ? rootTargetRunId(env) : head && head.runId !== "" ? head.runId : undefined;
      const writeHold = effects.writeHold;
      const hold = route && targetRunId !== undefined && writeHold ? buildHold(env, "reply-wait", target, route.pane, targetRunId, nowFn()) : undefined;
      let written = false;
      if (hold && writeHold) {
        try {
          written = writeHold(runDir, hold);
        } catch {
          written = false;
        }
      }
      if (!written) {
        return {
          kind: "hold-write-failed",
          guidance: targetRunId === undefined
            ? `Your reply-wait hold could not be written because no verified ${target} target is available, so the report was not sent as a waiting report. Resend it without \`wait\` or retry; do not assume a reply is coming.`
            : !env.HERDR_PANE_ID
              ? "Your reply-wait hold could not be written because this child has no HERDR_PANE_ID pane identity, so the report was not sent as a waiting report. Resend it without `wait` or retry; do not assume a reply is coming."
            : hold === undefined && route && writeHold
              ? `Your reply-wait hold could not be written because no matching reply key for the ${target} target was available in this child's environment, so the report was not sent as a waiting report. Resend it without \`wait\` or retry; do not assume a reply is coming.`
              : "Your reply-wait hold could not be written, so the report was not sent as a waiting report. Resend it without `wait` or retry; do not assume a reply is coming.",
        };
      }
    }
    try {
      effects.appendReport(reportsPath(runDir), formatReportLine(message));
    } catch {
      // fall through: delivery still happens
    }
    if (!route) return { kind: "recorded-no-parent" };
    effects.sendNotice(route);
    return { kind: "delivered", ...(opts?.wait ? { held: true } : {}) };
  }

  function onAgentEnd(
    messages: readonly MessageLike[],
    sessionFile: string | undefined,
    shutdown: () => void,
    systemPrompt?: string,
    cardTodos?: TodoState,
  ): void {
    deferredEnd = undefined;
    if (signalled) return;
    if (!sessionFile) return;

    // A child paused on broken enforcement rules is WAITING for the
    // orchestrator to fix/disable/remove them: no sidecar, no notice, no
    // nudge, no close, no shutdown — the same deferral as pending spawns.
    if ((effects.pausedRules?.() ?? []).length > 0) return;

    // A child waiting on a reply to a report it sent is WAITING, not
    // finished: no sidecar, no notice, no nudge, no close, no shutdown.
    // The authorized reply (or the hold's timeout) is what releases it;
    // finishing here would close the pane before the reply could arrive.
    if (hasActiveReplyWait()) return;

    // A child that ends a turn while its own launches are out is WAITING, not
    // finished — and this is precisely the moment its own agent file tells it to
    // reach: graders launched, a `<result>` written to say the pass is pending,
    // turn ended so their notices can wake it. Nothing below may fire. The
    // sidecar is the load-bearing one to skip: the sidecar *is* the done
    // classification, so writing one here would let every reader of a `done` pane
    // settle the run anyway and close the pane out from under verdicts that have
    // not been written yet. So: no sidecar, no notice, no nudge, no close, no
    // shutdown. The pane stays open and idle, and the notices its spawns deliver
    // start a fresh turn in it the same way they do at the root.
    //
    // `DEFER_MAX_MS` bounds how long that can hold, and it lives inside the
    // predicate this effect calls rather than in a timer here — this module runs
    // no clocks. The truncation arm below is deliberately not reached either: a
    // response cut off mid-answer while spawns are pending waits for the wake that
    // is already coming, because a nudge stacked on top of it is noise and the
    // continuation slot is worth more on the run's last turn.
    if (effects.pendingSpawns().length > 0) return;
    // Pending on_halt watches hold the clean end like pending spawns: no
    // sidecar, no notice, no nudge, no close, no shutdown. The durable
    // async-wait marker is synced here; when the watches clear, the
    // plan-review hold must be durable before the marker comes down.
    const watches = pendingWatchesNow();
    if (watches === undefined) {
      deferredEnd = { messages, sessionFile, shutdown, systemPrompt, cardTodos };
      return;
    }
    if (watches.length > 0) {
      syncAsyncWaitHold(watches);
      return;
    }
    // A planner ending a turn with a complete <result> plan submits it for
    // review instead of finishing: same hold path as subagent_done, no nudge.
    const planAttempt = attemptHoldPlan(messages);
    if (planAttempt.outcome?.kind === "held") {
      // The plan-review hold is durable first; only then may the async-wait
      // marker come down, so the parent never sees an unheld clean answer.
      if (planAttempt.durable) syncAsyncWaitHold([]);
      if (!planAttempt.durable && !planHoldFailedNudged) {
        planHoldFailedNudged = true;
        emitNudge(planAttempt.outcome.guidance);
      }
      return;
    }
    if (planAttempt.outcome) return;
    // Watches cleared and no plan: the async-wait marker must come down
    // durably before the nudge/finish path below. A retry suppresses both:
    // `agent_before_settle` retries the sync, and a persistent failure
    // shuts down without a success sidecar instead of finishing clean.
    if (syncAsyncWaitHold([]) === "retry") {
      deferredEnd = { messages, sessionFile, shutdown, systemPrompt, cardTodos };
      return;
    }
    // A card child owes the board a settled list: an empty list (never built
    // from the card) and open items are a first-class reason to continue the
    // run, like a missing answer — one follow-up turn through the same
    // one-shot nudge slot, no sidecar from the nudge path, and the next clean
    // end finishes the run whatever the list state.
    const card = cardOf(env);
    const acct = card !== undefined ? cardAccounting(cardTodos) : undefined;
    const cardUnsettled = acct !== undefined && (acct.empty || acct.open.length > 0);

    // A response cut off by the output token limit is not a finish: the model
    // stopped mid-answer because its output budget ran out, and nothing in pi's
    // agent loop tells it to go on — the run would sit idle in its pane. For a
    // result-contract child truncated mid-`<result>` it is worse than idle: the
    // parent's completion predicate demands a clean, unsalvaged answer, so the
    // run could never settle. Ask the model to continue, bounded by
    // MAX_CONTINUATIONS; when the bound is spent (or an answer already exists)
    // finish the run the same way a clean end does, so the parent reads
    // whatever the transcript carries and labels a short answer as salvage.
    const answered = hasQualifyingAnswer({ messages, systemPrompt });
    const lastAssistant = lastAssistantOf(messages);
    if (lastAssistant?.stopReason === "length") {
      if (continuations < MAX_CONTINUATIONS && !answered) {
        continuations++;
        // A truncated `!answered` run is also a card run when its list has
        // open items: the one continuation turn carries both. A settled list
        // gets no tail — `openItemsClause([])` returns "", so appending would
        // read "…:  are still open" and spend the one-shot nudge on nothing.
        emitNudge(
          continuationMessage(requiresResultBlock(systemPrompt)) +
            (cardUnsettled && card !== undefined && acct ? cardNudgeTail(card, acct) : ""),
        );
        return;
      }
      // `cardOnlyNudge` opens "Your run has an answer the orchestrator can
      // read" — true only when `answered`. A truncation with no answer must
      // not spend the one-shot `nudged` slot on a lie: that slot is what
      // recovers a stranded report at the clean-end path.
      if (!nudged && answered && cardUnsettled && card !== undefined && acct) {
        nudged = true;
        emitNudge(cardOnlyNudge(card, acct));
        return;
      }
      finishRun(sessionFile, shutdown);
      return;
    }

    if (!endedCleanly(messages)) return;

    // A clean end with nothing visible to report (or, for a card child, an
    // unsettled list): ask once, then let it go.
    //
    // `endedCleanly` is satisfied by a `stopReason: "stop"` message that
    // carries only reasoning, which is how sub-9bad finished — the parent dutifully
    // recorded a successful run whose answer existed nowhere. One nudge turns
    // that into a second turn in which the model can write what it already
    // worked out; an ignored nudge must not loop the session, so it is spent
    // once and the next clean end completes as before.
    if (!nudged && (!answered || cardUnsettled)) {
      nudged = true;
      if (answered && card !== undefined && acct) {
        // The answer is fine; the card list is the only thing blocking.
        emitNudge(cardOnlyNudge(card, acct));
      } else {
        let nudge = nudgeMessage(requiresResultBlock(systemPrompt));
        // A card child that stops without an answer and has open items is,
        // for the board, a card that stopped without a list: the same one
        // nudge carries both. A settled list gets no tail (empty clause).
        if (cardUnsettled && card !== undefined && acct) {
          nudge += cardNudgeTail(card, acct);
        }
        emitNudge(nudge);
      }
      return;
    }

    finishRun(sessionFile, shutdown);
  }
  /**
   * Settle boundary after `agent_end` deferred a clean end on an undurable
   * async-wait sync. Retries the sync against the live watch set: a durable
   * held or cleared marker settles normally; a retry with no durable owned
   * hold continues with one bounded guidance turn so the marker can be
   * retried. After `MAX_CONTINUATIONS` failed continuations the session
   * shuts down without a success sidecar — a persistent marker failure is
   * never converted into a clean completion.
   */
  function onAgentBeforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): AgentBeforeSettleEventResult | undefined {
    if (event.outcome !== "completed") {
      deferredEnd = undefined;
      return undefined;
    }
    if (signalled) return undefined;
    const watches = pendingWatchesNow();
    /** Bounded continuation for an undurable sync/scan: at the cap, shut down without a success sidecar. */
    const boundedContinuation = (): AgentBeforeSettleEventResult | undefined => {
      deferredEnd = undefined;
      if (asyncWaitContinuations >= MAX_CONTINUATIONS) {
        ctx.shutdown();
        return undefined;
      }
      asyncWaitContinuations++;
      return {
        entries: [
          ...event.entries,
          { type: "custom_message" as const, customType: "subagent-async-wait", content: watches !== undefined && watches.length > 0 ? asyncWaitGuidance : asyncSyncFailedOutcome().guidance, display: true },
        ],
        continue: true,
      };
    };
    const snapshot = deferredEnd;
    if (snapshot) {
      deferredEnd = undefined;
      if (watches !== undefined && watches.length > 0) {
        if (syncAsyncWaitHold(watches) !== "retry") return undefined;
        if (hasDurableOwnedHold(watches)) return undefined;
        return boundedContinuation();
      }
      if (watches !== undefined && syncAsyncWaitHold([]) === "cleared") {
        const nudges: string[] = [];
        const previousBuffer = nudgeBuffer;
        nudgeBuffer = nudges;
        try {
          onAgentEnd(snapshot.messages, snapshot.sessionFile, snapshot.shutdown, snapshot.systemPrompt, snapshot.cardTodos);
        } finally {
          nudgeBuffer = previousBuffer;
        }
        if (nudges.length > 0) {
          deferredEnd = undefined;
          return {
            entries: [...event.entries, ...nudges.map((content) => ({ type: "custom_message" as const, customType: "subagent-async-wait", content, display: true }))],
            continue: true,
          };
        }
        if (signalled || hasDurableOwnedHold(watches)) return undefined;
        if (deferredEnd !== undefined) {
          // Re-entry hit the same clear retry: bounded like any sync failure.
          return boundedContinuation();
        }
        return undefined;
      }
      // Zero-watch clear retry (or a failed watch scan): fall through to the bounded path.
      if (hasDurableOwnedHold(watches)) return undefined;
      return boundedContinuation();
    }
    if (watches === undefined) {
      if (hasDurableOwnedHold(watches)) return undefined;
      return boundedContinuation();
    }
    if (syncAsyncWaitHold(watches) !== "retry") return undefined;
    if (hasDurableOwnedHold(watches)) return undefined;
    return boundedContinuation();
  }

  /**
   * The one finish path: sidecar → notice → pane close → shutdown.
   *
   * Shared by the clean-end and truncated-end completions so the ordering —
   * and the `signalled` dedup that makes the sidecar at-most-once — is
   * spelled exactly once.
   */
  function finishRun(sessionFile: string, shutdown: () => void): void {
    deferredEnd = undefined;
    signalled = effects.writeExitSidecar(
      exitPath(sessionFile),
      formatExitSidecar(),
    );
    if (signalled) {
      const route = noticeRoute(env, "done", "");
      if (route) {
        effects.sendNotice(route);
      }
      closePane();
      shutdown();
    }
  }

  function closePane(): void {
    const paneId = env.HERDR_PANE_ID;
    if (env.HERDR_ENV !== "1" || !paneId) return;
    effects.closePane(paneId);
  }
  return { complete, report, onAgentEnd, onAgentBeforeSettle, onInput };
}

// ---------------------------------------------------------------------------
// Child watchdog: one-shot stall detection, independent of the handshake
// ---------------------------------------------------------------------------

/**
 * How long an assistant stream may go without a `message_update` before the
 * child reports it as stalled.
 *
 * Measured from the LAST update, not from the stream's start: a live stream
 * emits `message_update` continuously, and xhigh thinking is routine here — a
 * thinking-heavy stream can go minutes with no visible text — so a phase that
 * reaches this age since its last update has stopped producing output rather
 * than merely moved slowly.
 *
 * Known limitation: the idle phase — the stretch between a stream's end and
 * the next stream's or tool's start — is unwatched, so a child wedged there
 * (e.g. inside a provider call that emits no events) is not detected.
 *
 * pi emits `message_update` for assistant streaming only; a non-assistant
 * `message_update` is ignored by the watchdog.
 */
export const STREAMING_STALL_MS = 5 * 60_000;

/**
 * How long one top-level tool call may go without activity before the child
 * reports it as stalled.
 *
 * Activity is the tool's own start/end/update events; a nested (codemode)
 * sub-call's start, end, or update refreshes the PARENT's entry, because work
 * inside the child is work of the outer tool.
 *
 * Known limitation: a tool that hangs before its first event (a start that
 * never arrives) never opens an entry, so it is unwatched.
 */
export const TOOL_STALL_MS = 10 * 60_000;

/** The watchdog's tick cadence: how often it re-examines the active phases. */
export const WATCHDOG_TICK_MS = 30_000;

/**
 * The child's active activity phase. The streaming half is a single slot —
 * assistant messages are sequential — but the tool half is a map keyed by
 * toolCallId (see {@link ToolEntry}), because pi runs tool calls in parallel
 * batches and codemode nests sub-calls inside them: a single slot would let
 * any sibling's or nested child's end clear a hung tool's phase, and the hung
 * tool would run unwatched.
 */
type WatchdogPhase =
  | { kind: "idle" }
  | { kind: "streaming"; startedAt: number; lastActivityAt: number; warned: boolean };

/** One top-level tool call under watch. */
interface ToolEntry {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  lastActivityAt: number;
  /** One-shot: at most one stall notice per tool call. */
  warned: boolean;
}

/**
 * The watchdog's character count of a message: `text` + `thinking` +
 * JSON-stringified tool-call `arguments`.
 *
 * Deliberately wider than the handshake's `visibleTextOf` (text parts only —
 * thinking is excluded there because reasoning never reaches the orchestrator,
 * which is the point of the gate). A stall notice, by contrast, should read as
 * "produced N" when the child was in fact producing: a silently reasoning
 * model's thinking is production, and partial tool-call arguments are
 * production. The two counters answer different questions, so they must not
 * be merged. The count is untrimmed by design (diverges deliberately from
 * `visibleTextOf`, which trims): a stall notice should reflect raw production.
 */
function watchdogCharsOf(message: MessageLike): number {
  const content = message.content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown; thinking?: unknown; arguments?: unknown };
    if (p.type === "text" && typeof p.text === "string") {
      chars += p.text.length;
    } else if (p.type === "thinking" && typeof p.thinking === "string") {
      chars += p.thinking.length;
    } else if (p.type === "toolCall" && p.arguments != null) {
      // Partial while streaming: the args object is built up across
      // `toolcall_delta` frames, so the latest snapshot's args are the
      // production so far.
      chars += JSON.stringify(p.arguments).length;
    }
  }
  return chars;
}

/** The side effects the watchdog can perform. */
export interface ChildWatchdogEffects {
  /** The current time in ms, injected so tests drive the clock. */
  now(): number;
  /**
   * Deliver a notice to the parent pane. Must preserve detached + ignored-stdio
   * + unref behavior so the delivery survives the child's own process-group kill.
   * The whole {@link NoticeRoute} goes, in the shape it was built in: the
   * parent's hop is `route.pane` + `route.notice`, and `route.fallbacks` — the
   * ancestor hops, nearest first — being empty is the one-level delivery.
   */
  sendNotice(route: NoticeRoute): void;
}

/**
 * Create the child-side stall watchdog with injected effects.
 *
 * Independent of {@link createChildDoneHandshake}: it observes streaming and
 * tool phases and, once a phase overruns its threshold, sends exactly one
 * `stalled` notice to the parent. The parent is the one that spawns the
 * health-check; the child only signals. Each fresh phase gets a fresh one-shot
 * allowance, so a phase that is restarted is re-warnable, but a phase that
 * merely continues does not re-warn.
 *
 * The character count in a streaming stall notice is computed lazily, inside
 * `check()`, from the LATEST `message_update` snapshot (pi emits a fresh
 * shallow copy per update, reusing the content array): text, thinking, and
 * JSON-stringified tool-call arguments, so a silently reasoning stream does
 * not read as "produced nothing". Storing the reference — not a running
 * count — keeps each update O(1); the count is read once per tick, not once
 * per token delta.
 *
 * @param effects The side effects to perform (clock + detached notice).
 * @param env The process environment (for `PI_SUBAGENT_ANCESTRY`, `PI_SUBAGENT_RUN_ID`,
 *   `PI_SUBAGENT_AGENT`, `PI_SUBAGENT_PARENT_PANE`).
 */
export function createChildWatchdog(
  effects: ChildWatchdogEffects,
  env: NodeJS.ProcessEnv,
): {
  onMessageStart(message: MessageLike): void;
  onMessageUpdate(message: MessageLike): void;
  onMessageEnd(message: MessageLike): void;
  onToolExecutionStart(toolCallId: string, toolName: string, parentToolCallId?: string): void;
  onToolExecutionEnd(toolCallId?: string, parentToolCallId?: string): void;
  onToolExecutionUpdate(toolCallId?: string, parentToolCallId?: string): void;
  onAgentEnd(): void;
  check(): void;
} {
  let phase: WatchdogPhase = { kind: "idle" };
  /** Every top-level tool call in flight, keyed by toolCallId. */
  const toolEntries = new Map<string, ToolEntry>();
  /** Latest `message_update` snapshot of the active stream; the char count is derived from it, lazily, at check time. */
  let latestMessage: MessageLike | null = null;

  /**
   * Resolve a tool entry by walking ancestors: trim at the last `/` repeatedly
   * until a key hits the map. Top-level ids have no `/`; nested (codemode) ids
   * are `<parentId>/<n>` chains, and the walk is unbounded: it trims to any depth.
   */
  function resolveEntry(id: string): ToolEntry | undefined {
    let key = id;
    for (;;) {
      const entry = toolEntries.get(key);
      if (entry) return entry;
      const slash = key.lastIndexOf("/");
      if (slash === -1) return undefined;
      key = key.slice(0, slash);
    }
  }

  function onMessageStart(message: MessageLike): void {
    // Only an assistant message starts a fresh streaming phase; a user or
    // toolResult message_start is not the child talking.
    if (message.role !== "assistant") return;
    const at = effects.now();
    phase = { kind: "streaming", startedAt: at, lastActivityAt: at, warned: false };
    latestMessage = message;
  }

  function onMessageUpdate(message: MessageLike): void {
    if (phase.kind !== "streaming") return;
    // Each update carries the current full message (pi's agent-loop.js emits
    // `{...partialMessage}` per update, a fresh shallow copy reusing the content
    // array), so the latest one is everything the stream has produced so far.
    // Store the reference, not a count: pi updates on every token delta, and
    // scanning the content on each one would be O(n) per delta, quadratic over
    // a stream — the count is read once per tick, inside check().
    phase.lastActivityAt = effects.now();
    latestMessage = message;
  }

  function onMessageEnd(message: MessageLike): void {
    // Symmetry with onMessageStart: only the assistant's own message end
    // closes its phase; a user or toolResult end says nothing about it.
    if (message.role !== "assistant") return;
    if (phase.kind !== "streaming") return;
    phase = { kind: "idle" };
    latestMessage = null;
  }

  function onToolExecutionStart(toolCallId: string, toolName: string, parentToolCallId?: string): void {
    if (parentToolCallId !== undefined) {
      // A nested (codemode) sub-call's start is activity of the outer tool:
      // refresh the parent's clock so a busy codemode (e.g. 40 sequential reads
      // over 20 min) does not false-stall the parent entry.
      const entry = resolveEntry(parentToolCallId);
      if (entry) entry.lastActivityAt = effects.now();
      return;
    }
    // Only a TOP-LEVEL tool call gets an entry.
    // Upsert: a start for an id already in the map restarts its clock.
    const at = effects.now();
    toolEntries.set(toolCallId, {
      toolCallId,
      toolName,
      startedAt: at,
      lastActivityAt: at,
      warned: false,
    });
  }

  function onToolExecutionEnd(toolCallId?: string, parentToolCallId?: string): void {
    if (parentToolCallId !== undefined) {
      // A nested (codemode) sub-call's end is activity of the outer tool:
      // refresh the parent's clock. Identity-blind clearing is exactly what
      // let a sibling's end clear a hung tool's entry, so a nested end must
      // not delete the parent.
      const entry = resolveEntry(parentToolCallId);
      if (entry) entry.lastActivityAt = effects.now();
      return;
    }
    if (toolCallId === undefined) return;
    toolEntries.delete(toolCallId);
  }

  function onToolExecutionUpdate(toolCallId?: string, parentToolCallId?: string): void {
    // Activity inside a nested child is activity of the outer tool, so a
    // nested update (parentToolCallId = P) refreshes the ancestor entry P;
    // a top-level update refreshes its own entry. An update whose entry is
    // already gone (its end arrived first) is a no-op.
    const id = parentToolCallId ?? toolCallId;
    if (id === undefined) return;
    const entry = resolveEntry(id);
    if (!entry) return;
    entry.lastActivityAt = effects.now();
  }

  function onAgentEnd(): void {
    // A turn boundary: clear whatever the previous turn left behind. A
    // non-truncation throw mid-batch can leave an orphaned start with no
    // matching end, which would otherwise wedge an entry and false-stall the
    // next turn; a stream that ends without message_end is the same shape on
    // the streaming half. agent_end is the one ending path every outcome
    // (clean, aborted, error) emits, so it is the place to reset both.
    phase = { kind: "idle" };
    toolEntries.clear();
    latestMessage = null;
  }

  function check(): void {
    const now = effects.now();
    if (phase.kind === "streaming" && !phase.warned) {
      if (now - phase.lastActivityAt >= STREAMING_STALL_MS) {
        phase.warned = true;
        const chars = latestMessage ? watchdogCharsOf(latestMessage) : 0;
        sendStalled(`phase=streaming elapsedMs=${now - phase.startedAt} charsGenerated=${chars}`);
      }
    }
    // One notice per tool call, and the OLDEST stalled one first: a batch
    // with several wedged siblings warns them in start order, one per tick.
    let stalled: ToolEntry | undefined;
    for (const entry of toolEntries.values()) {
      if (entry.warned || now - entry.lastActivityAt < TOOL_STALL_MS) continue;
      if (!stalled || entry.startedAt < stalled.startedAt) stalled = entry;
    }
    if (stalled) {
      stalled.warned = true;
      sendStalled(`phase=tool elapsedMs=${now - stalled.startedAt} tool=${stalled.toolName}`);
    }
  }

  function sendStalled(text: string): void {
    const route = noticeRoute(env, "stalled", text);
    // No route (no parent pane): the notice has nowhere to go. A stall signal
    // that cannot be delivered is a no-op, not a reason to throw from the
    // watchdog tick.
    if (!route) return;
    effects.sendNotice(route);
  }

  return {
    onMessageStart,
    onMessageUpdate,
    onMessageEnd,
    onToolExecutionStart,
    onToolExecutionEnd,
    onToolExecutionUpdate,
    onAgentEnd,
    check,
  };
}

// ---------------------------------------------------------------------------
// Real Node adapter
// ---------------------------------------------------------------------------

/**
 * The scan behind {@link ChildDoneEffects.pendingSpawns}, over an arbitrary
 * environment and clock.
 *
 * Exported because the rules that decide the answer — the run-id gate, which
 * bases get scanned, what a hostile `agent` field may print as — are the child's
 * whole contribution to the deferral, and they are worth pinning without a child
 * process. The bases default to the ones this process would spawn into, from the
 * function the parent enumerates with ({@link runDirBasesOf}), so one caller can
 * never see a subtree the other cannot; the predicate is the parent's own, so
 * "is this child waiting?" means one thing in both processes.
 */
/**
 * The `on_halt` watch ids this process owns, behind
 * {@link ChildDoneEffects.pendingWatches}. A valid inherited root session
 * id owns exactly its own watches; a missing or invalid root id falls back
 * to the untagged watches only — never to `pendingWatchIds()`, which would
 * pull in foreign owners. Registry errors propagate: an unprovable scan
 * must not be laundered into "no watches".
 */
export function pendingWatchesOfEnv(env: NodeJS.ProcessEnv): readonly string[] {
  const rootSessionId = rootSessionIdForProcess(env);
  return rootSessionId ? pendingWatchIdsForSession(rootSessionId) : pendingUntaggedWatchIds();
}

export function pendingSpawnsOfEnv(
  env: NodeJS.ProcessEnv,
  now: number,
  bases = runDirBasesOf(runsDir(agentDir())),
): readonly { runId: string; agent: string }[] {
  const runId = env.PI_SUBAGENT_RUN_ID;
  // Nothing on disk can have been stamped with an id this process does not have,
  // and an id that is not an id is an env someone else set.
  if (!runId || !RUN_ID_PATTERN.test(runId)) return [];
  const parent: ParentRef = { runId, paneId: env.HERDR_PANE_ID };
  return pendingSpawnsOf(parent, listRunCandidates(bases), now).map((r) => ({
    runId: r.runId,
    agent: printableAgent(r.agent),
  }));
}

export function createNodeEffects(
  sendNudge: (message: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): ChildDoneEffects {
  return {
    writeExitSidecar(path, content) {
      try {
        writeFileSync(path, content);
        return true;
      } catch {
        return false;
      }
    },

    appendReport(path, line) {
      appendFileSync(path, line);
    },

    sendNotice(route) {
      // `spawn` rather than `execFile`, detached and unref'd, because the `done`
      // notice races its own sender's death: `closePane()` kills this child's
      // *process group*, and a delivery still in flight would go with it — the
      // orchestrator would then sleep until a human poked it, which is the bug
      // this channel exists to fix. `detached` puts the delivery in its own
      // process group so it survives that kill; `unref` plus ignored stdio
      // means it holds neither the event loop nor a pipe to a process that is
      // about to exit.
      //
      // A fallback-aware delivery rides the same detached process: one `sh`
      // that walks the hops in order, so the detach property holds for every
      // hop, and the walk's prompt is its own liveness probe.
      // Node and Bun reject U+0000 anywhere in argv, and report/plan text is
      // model-derived: sanitize before any spawn or the notice is lost with a
      // synchronous throw. Pointer hashes still match because they are computed
      // over the original, unsanitized report.
      if (route.notice.includes("\0") || route.fallbacks.some((h) => h.notice.includes("\0"))) {
        const nulSafe = (text: string) => text.replaceAll("\0", "\uFFFD");
        route = {
          ...route,
          notice: nulSafe(route.notice),
          fallbacks: route.fallbacks.map((h) => ({ ...h, notice: nulSafe(h.notice) })),
        };
      }

      let deliveryNotice = route.notice;
      const spawnDirect = () => {
        const directArgv = ["agent", "prompt", route.pane, deliveryNotice];
        // The direct path carries the same raw notice as the walker: never spawn
        // an argv the platform cannot accept, and never repeat it blindly from
        // the asynchronous sh error callback.
        if (!argvSpawnable(directArgv, process.platform, "herdr")) {
          console.error("[subagent-herdr] direct notice argv exceeds the platform spawn limit; dropping the direct notice");
          return;
        }
        try {
          const direct = spawn("herdr", directArgv, {
            detached: true,
            stdio: "ignore",
          });
          direct.on("error", (error) => {
            console.error("[subagent-herdr] direct notice spawn failed asynchronously", error);
          });
          direct.unref();
        } catch (error) {
          console.error("[subagent-herdr] direct notice spawn failed", error);
        }
      };
      if (route.fallbacks.length > 0 || route.allowPaneFallback) {
        let argv = noticeWalkArgv(route);
        if (!argvSpawnable(argv, process.platform, "sh")) {
          // The raw notice rides argv in every hop; the plan pointer only
          // replaced the optional fourth arg. When the raw argv is not
          // spawnable, a plan-review route can still deliver: send the compact
          // encoded pointer as the notice itself, on both the prompt path and
          // the pane-run fallback, so the parent resolves the full report from
          // disk. Without a pointer there is no small payload to send.
          const formatted =
            route.allowPaneFallback === true && route.planReview && route.planPointer ? formatPlanPointer(route.planPointer) : undefined;
          if (formatted === undefined) {
            console.error("[subagent-herdr] walker notice argv exceeds the platform spawn limit and no plan pointer is available");
          } else {
            const pointerNotice = encodePaneNotice(formatted);
            argv = ["-c", NOTICE_WALK_SCRIPT, "subagent-notice", route.pane, pointerNotice, "root", pointerNotice];
            // The direct fallback must use the same compact payload: with an
            // oversized raw notice and no shell, sending the raw argv would
            // fail again and lose the plan even though the pointer is available.
            deliveryNotice = pointerNotice;
          }
        }
        if (argvSpawnable(argv, process.platform, "sh")) {
          try {
            const child = spawn("sh", argv, {
              detached: true,
              stdio: "ignore",
            });
            child.on("error", () => {
              // No shell on this host (Windows without Git Bash, a minimal POSIX
              // image): the walk cannot start, so still attempt the direct prompt
              // rather than dropping the notice. Without a shell there is no walker
              // to observe agent_not_found/agent_not_ready or reroute, so this is
              // the original best-effort single-hop delivery to the immediate
              // parent — exactly the behaviour before the walker existed.
              spawnDirect();
            });
            child.unref();
            return;
          } catch (error) {
            console.error("[subagent-herdr] walker spawn failed", error);
          }
        }
      }
      spawnDirect();
    },

    closePane(paneId) {
      execFile("herdr", ["pane", "close", paneId], { timeout: 5000 }, () => {});
    },

    sendAnswerNudge(message) {
      sendNudge(message);
    },
    pendingSpawns() {
      return pendingSpawnsOfEnv(env, Date.now());
    },
    pendingWatches() {
      const watches = pendingWatchesOfEnv(env);
      // Publish the just-read set durably: a failed publication throws,
      // so `pendingWatchesNow` reports the scan as unknown and the run
      // fails closed instead of settling on an unpublished watch set.
      if (!publishLiveWatchSnapshot(env, watches, env[ENV_AGENT_DIR])) {
        throw new Error("live watch snapshot publication failed");
      }
      return watches;
    },
    pausedRules() {
      const runDir = env.PI_SUBAGENT_RUN_DIR;
      return runDir ? readEnforcementPaused(runDir).paused : [];
    },
    readHolds(runDir) {
      return activeRunHolds(readRunHold(runDir), Date.now());
    },
    writeHold(runDir, hold) {
      try {
        upsertRunHold(runDir, hold);
        return true;
      } catch {
        return false;
      }
    },
    clearHold(runDir, kind, target, owner, targetIdentity) {
      try {
        return owner ? removeRunHoldOwned(runDir, kind, target, owner, targetIdentity) : removeRunHold(runDir, kind, target, undefined, targetIdentity);
      } catch {
        return false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Pi extension wiring
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  /**
   * The nudge is delivered as a follow-up, not steering.
   *
   * It is sent from an `agent_end` handler, i.e. after the run is over, so
   * there is no tool-call loop left to cut into — the distinction that makes
   * `steer` load-bearing for the *parent's* wake briefing does not apply here.
   * pi starts a fresh run for messages queued by an `agent_end` handler
   * (`agent-session.js` `_handlePostAgentRun`), which is exactly the extra turn
   * the nudge needs. Wrapped because `sendUserMessage` asserts an active
   * session and must never take down the child it is trying to rescue.
   *
   * `expandPromptTemplates` is deliberately not passed: `sendUserMessage`
   * hardcodes it to `false` in the 0.75.4 types this scope compiles against and
   * defaults it to `false` in the 1.0.4 pi that runs, so naming it would buy
   * nothing and fail the typecheck on the older tree.
   */
  const sendNudge = (message: string): void => {
    try {
      pi.sendUserMessage(message, { deliverAs: "followUp" });
    } catch {
      // The child then completes on its next clean end, one nudge having been
      // spent. Losing the extra turn costs an answer; throwing here would cost
      // the whole run.
    }
  };

  const effects = createNodeEffects(sendNudge, process.env);
  const handshake = createChildDoneHandshake(effects, process.env);

  // Broken-rule alerts from the enforcements extension reuse the handshake's
  // report path (including its directToRoot routing for grandchildren).
  registerEnforcementReportHook(
    (message, opts) =>
      handshake.report(message, process.env.PI_SUBAGENT_RUN_DIR, opts).kind === "delivered",
  );

  /**
   * The prompt this child was launched with, read once.
   *
   * The run directory's `system-prompt.md` is what `spawnRun` wrote and what
   * the parent reads back when it extracts the answer, so both halves judge
   * the same bytes. `ctx.getSystemPrompt()` would describe the *composed*
   * prompt instead, which pi assembles differently at each end.
   */
  const readSystemPrompt = (): string | undefined => {
    const runDir = process.env.PI_SUBAGENT_RUN_DIR;
    if (!runDir) return undefined;
    try {
      return readFileSync(systemPromptPath(runDir), "utf-8");
    } catch {
      return undefined;
    }
  };

  /**
   * The visible messages of the current branch, for the gate.
   *
   * Safe to read inside a tool's `execute`: the assistant message carrying
   * this very `subagent_done` call is already persisted. pi's agent loop awaits
   * `message_end` for the assistant message (`agent-loop.js`
   * `streamAssistantResponse`) before it runs `executeToolCalls`, and
   * `agent-session.js` appends to the session on that event with listeners
   * awaited sequentially (`agent.js` `processEvents`). So the branch here
   * already includes the filler line the model wrote instead of its answer —
   * which is the whole thing the gate has to be able to see.
   */
  const branchMessages = (ctx: { sessionManager: { getBranch(): unknown[] } }): MessageLike[] => {
    try {
      return ctx.sessionManager
        .getBranch()
        .map((entry) => (entry as { message?: MessageLike }).message)
        .filter((m): m is MessageLike => !!m && typeof m.role === "string");
    } catch {
      return [];
    }
  };

  /**
   * The child's todo state, replayed from the current branch — the newest
   * `todo` tool result's `details.state`, validated by the shared
   * `parseTodoState` (`lib/todo.ts`) — the same rule the kanban board's
   * reader applies (`todo.ts`'s own rebuild is looser).
   *
   * The same replay rule as the todo extension's `reconstruct`: the last
   * snapshot wins, malformed ones SKIPPED — the same "skip, keep walking"
   * rule {@link ../kanban/runs.ts} applies, so one fact has one rule and the
   * board and the gate can never disagree about which snapshot is current.
   * `undefined` only when the branch carries no valid `todo` result at all.
   */
  const branchTodoState = (ctx: { sessionManager: { getBranch(): unknown[] } }): TodoState | undefined => {
    try {
      // The branch is oldest-first: keep the LAST valid snapshot, skipping
      // malformed ones (the board's rule in `kanban/runs.ts`) — one fact, one
      // rule, so a torn write never reads as "no list" for the gate while the
      // board shows progress.
      let best: TodoState | undefined;
      for (const entry of ctx.sessionManager.getBranch()) {
        if ((entry as { type?: unknown }).type !== "message") continue;
        const msg = (entry as { message?: unknown }).message as
          | { role?: unknown; toolName?: unknown; details?: unknown }
          | undefined;
        if (msg?.role !== "toolResult" || msg?.toolName !== "todo") continue;
        const parsed = parseTodoState((msg.details as { state?: unknown } | undefined)?.state);
        if (parsed) best = parsed;
      }
      return best;
    } catch {
      return undefined;
    }
  };

  pi.registerTool({
    name: "subagent_done",
    label: "Subagent Done",
    description:
      "Declare this subagent finished and close its session. Call this once, as your final action, immediately after a normal assistant message that states your complete answer. The orchestrator reads that message from the transcript — this tool takes no arguments and discards anything passed to it. A call made before you have written a visible answer is refused.",
    promptSnippet:
      "Declare this subagent finished and shut down. Your last visible message is your answer.",
    promptGuidelines: [
      "Write your complete answer as a normal assistant message FIRST, then call subagent_done as the very last thing you do.",
      "Your answer must be visible assistant text. Reasoning does not reach the orchestrator, so an answer composed only in your thinking is lost — this is the single most common way a run ends up reporting nothing.",
      "subagent_done takes no arguments. Do not pass your answer (as `message` or any other field): such a call looks valid and the payload is discarded, so the orchestrator receives whatever filler you wrote instead.",
      "If your prompt says only what is inside `<result>` reaches the orchestrator, then your visible answer must contain one complete `<result>…</result>` element.",
      "Calling subagent_done without a visible answer is refused and tells you what to fix; it is only refused a bounded number of times, after which the run finishes with nothing to report.",
      "If you cannot complete the task, still say why in a visible message and then call subagent_done: a run that never reports is left to time out, which tells the orchestrator far less than an explanation.",
      "If you are the planner, a complete visible `<result>` plan is submitted for orchestrator review and held instead of finishing: do not call subagent_done again with the same plan, and end your turn so the approval or revision can arrive."
    ],
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const sessionFile = ctx.sessionManager.getSessionFile();
      // The list is the card's, and only a card child's gate consults it — so
      // only a card child pays for the branch replay.
      const card = cardOf(process.env);
      const outcome = handshake.complete(sessionFile, () => ctx.shutdown(), {
        messages: branchMessages(ctx),
        systemPrompt: readSystemPrompt(),
        cardTodos: card !== undefined ? branchTodoState(ctx) : undefined,
      });

      switch (outcome.kind) {
        case "no-session-file":
          return {
            content: [
              {
                type: "text",
                text: "Error: this session has no session file, so completion cannot be reported. The run was probably started without --session-dir/--session-id.",
              },
            ],
            details: {},
          };
        case "write-failed":
          return {
            content: [
              {
                type: "text",
                text: `Error: could not write the completion marker beside ${outcome.sessionFile}. Not shutting down, because the orchestrator would read that as a run that died mid-task. Report your answer in a final message instead.`,
              },
            ],
            details: {},
          };
        case "no-answer":
          return {
            // `isError` so the model reads this as a failed call to correct,
            // not as a result to acknowledge and move on from.
            isError: true,
            content: [{ type: "text", text: outcome.guidance }],
            details:
              outcome.refusalKind !== undefined
                ? {
                    kind: outcome.refusalKind,
                    ...(outcome.attemptsLeft !== undefined ? { attemptsLeft: outcome.attemptsLeft } : {}),
                  }
                : {},
          };
        case "held":
          return {
            // `isError` so the model reads this as a held call to wait on,
            // not as a success to acknowledge and close on — and so the
            // parent's extractor treats it as a refusal boundary: a held
            // call defers for future input, and the answer written after
            // the reply must be able to supersede whatever preceded it.
            isError: true,
            content: [{ type: "text", text: outcome.guidance }],
            details: { kind: "held", hold: outcome.hold },
          };
        case "completed":
          return {
            content: [{ type: "text", text: "Reported completion; closing this session." }],
            details: {},
          };
      }
    },
  });

  pi.registerTool({
    name: "subagent_report",
    label: "Subagent Report",
    description:
      "Send a message to the orchestrator while your run is in progress: a status update, a blocker, or a finding it should act on now. The orchestrator receives it shortly and it is also recorded in your run's report log. Do NOT use it for your final answer — your last message is the answer.",
    promptSnippet:
      "Send a mid-run message (status, blocker, finding) to the orchestrator while you keep working.",
    promptGuidelines: [
      "Use subagent_report for mid-run communication only: a status checkpoint, a blocker you cannot resolve, a decision you need the orchestrator to make, or a finding it should know about before your run ends.",
      "A report does not block your run — keep working after sending one; the orchestrator may reply, and the reply arrives here as a normal message in this session.",
      "Your final answer is your final message, not a report. Never restate your answer in a report.",
      "By default a report goes to your parent and does not wait. Set `to: \"orchestrator\"` to address the root orchestrator directly, and set `wait: true` only when you need a reply before proceeding: a waiting report records a bounded reply-wait hold, and only an authorised reply from that target releases it.",
      "A direct child of the root orchestrator (no intermediate parent) must use `to: \"orchestrator\"` for waits: `to: \"parent\"` with `wait: true` has no verified non-root parent target, so the hold cannot be written and the report is not sent as a waiting report."
    ],
    parameters: Type.Object({
      message: Type.String({ description: "The message to send to the orchestrator" }),
      to: Type.Optional(Type.Union([Type.Literal("parent"), Type.Literal("orchestrator")], { description: "Who the report is addressed to; defaults to \"parent\"" })),
      wait: Type.Optional(Type.Boolean({ description: "When true, record a bounded reply-wait hold until an authorised reply from `to` arrives" })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const runDir = process.env.PI_SUBAGENT_RUN_DIR;
      const outcome = handshake.report(params.message, runDir, { to: params.to, wait: params.wait });

      switch (outcome.kind) {
        case "no-run-dir":
          return {
            content: [{ type: "text", text: "Error: PI_SUBAGENT_RUN_DIR is not set; the report cannot be recorded." }],
            details: {},
          };
        case "recorded-no-parent":
          return {
            content: [
              { type: "text", text: "Report recorded; no parent pane is known, so the orchestrator will pick it up on its next task check." },
            ],
            details: {},
          };
        case "delivered":
          return {
            content: [{ type: "text", text: outcome.held ? "Report sent; waiting for an authorised reply before proceeding." : "Report sent to the orchestrator." }],
            details: {},
          };
        case "hold-write-failed":
          return {
            isError: true,
            content: [{ type: "text", text: outcome.guidance }],
            details: {},
          };
      }
    },
  });

  // Card children only: the board is the contract, and a card child that
  // cannot progress because the card is ambiguous is stuck in a pane the
  // orchestrator is not watching. One bounded channel to ask for guidance;
  // delivery is `handshake.report`, so the ask is recorded in the run's
  // report log like any other mid-run message.
  if (cardOf(process.env) !== undefined) {
    let asks = 0;
    pi.registerTool({
      name: "subagent_ask",
      label: "Ask Orchestrator",
      description:
        "Ask the orchestrator for guidance about your kanban card: an ambiguity you cannot resolve, a missing input, a decision the card leaves open. The orchestrator receives it shortly and may answer in this session. Bounded per run.",
      promptSnippet: "Ask the orchestrator for guidance about your card (card runs only).",
      promptGuidelines: [
        "Use subagent_ask when the card is ambiguous or an input is missing and you cannot proceed without the orchestrator's answer.",
        "An ask is not a status update (that is subagent_report) and not your final answer (that is your last message).",
        `You may ask at most ${MAX_ASKS_PER_RUN} times per run; after that the tool reports the budget is spent.`,
      ],
      parameters: Type.Object({
        question: Type.String({ description: "The question about your card" }),
      }),
      async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
        const runDir = process.env.PI_SUBAGENT_RUN_DIR;
        const r = askExecute(asks, () => handshake.report(`[ask] ${params.question}`, runDir));
        asks = r.asksAfter;
        return {
          ...(r.isError ? { isError: true } : {}),
          content: [{ type: "text", text: r.text }],
          details: {},
        };
      },
    });
  }

  // A reply directive for a reply-wait this run placed: only an
  // authorised directive is handled here (its hold is cleared and the
  // original text is steered in so the model sees the reply). Everything
  // else — plain input, malformed directives, wrong senders — is left
  // untouched for pi to deliver as ordinary input.
  pi.on("input", (event) => {
    // `onInput` steers first and clears the hold only after delivery;
    // a failed steer leaves the hold in place and pi delivers as input.
    const input = handshake.onInput(event.text, (text) => {
      try {
        pi.sendUserMessage(text, { deliverAs: "steer" });
        return true;
      } catch {
        return false;
      }
    });
    return input.handled ? { action: "handled" as const } : { action: "continue" as const };
  });

  pi.on("agent_end", (event, ctx) => {
    // Same rule as the tool: the branch replay is for card children only.
    const card = cardOf(process.env);
    handshake.onAgentEnd(
      event.messages as MessageLike[],
      ctx.sessionManager.getSessionFile(),
      () => ctx.shutdown(),
      readSystemPrompt(),
      card !== undefined ? branchTodoState(ctx) : undefined,
    );
  });

  // Settle boundary: retry an undurable async-wait sync after `agent_end`
  // deferred, continuing with bounded guidance instead of finishing clean.
  pi.on("agent_before_settle", (event, ctx) => handshake.onAgentBeforeSettle(event, ctx));
  // Child-side stall watchdog: independent of the handshake. It observes
  // streaming/tool phases and sends one `stalled` notice when a phase overruns
  // its threshold; the parent then decides whether to spawn a health check.
  const watchdog = createChildWatchdog(
    {
      now: () => Date.now(),
      sendNotice: effects.sendNotice,
    },
    process.env,
  );

  pi.on("message_start", (event) => {
    watchdog.onMessageStart(event.message as MessageLike);
  });
  pi.on("message_update", (event) => {
    watchdog.onMessageUpdate(event.message as MessageLike);
  });
  pi.on("message_end", (event) => {
    watchdog.onMessageEnd(event.message as MessageLike);
  });
  pi.on("tool_execution_start", (event) => {
    // 0.75.4's ToolExecution*Event predates `parentToolCallId`; the running
    // pi carries it, so read it off the event structurally. A nested (codemode)
    // sub-call sets it and must not touch the map of top-level entries.
    const parentToolCallId = (event as { parentToolCallId?: string }).parentToolCallId;
    watchdog.onToolExecutionStart(event.toolCallId, event.toolName, parentToolCallId);
  });
  pi.on("tool_execution_update", (event) => {
    // A nested sub-call's update carries its parent's id; activity inside the
    // child is activity of the outer tool, so it refreshes the parent's entry.
    const parentToolCallId = (event as { parentToolCallId?: string }).parentToolCallId;
    watchdog.onToolExecutionUpdate(event.toolCallId, parentToolCallId);
  });
  pi.on("tool_execution_end", (event) => {
    // A nested sub-call's end carries its parent's id and must not delete the
    // parent's entry; only a top-level end deletes its own.
    const parentToolCallId = (event as { parentToolCallId?: string }).parentToolCallId;
    watchdog.onToolExecutionEnd(event.toolCallId, parentToolCallId);
  });
  pi.on("agent_end", () => {
    // A turn boundary clears whatever the previous turn left behind: an
    // orphaned start (a throw mid-batch) would otherwise wedge an entry and
    // false-stall the next turn.
    watchdog.onAgentEnd();
  });

  // One tick, unref'd so it never holds the child's event loop open, and cleared
  // on shutdown. A tick is a bounded phase re-check, not a wait. The body is
  // wrapped because a synchronous throw in a timer callback is uncaught and
  // would kill the child; a lost tick costs one 30-second delay, not the run.
  const watchdogTimer = setInterval(() => {
    try {
      watchdog.check();
    } catch {
      // The next tick re-examines the same phases; nothing is lost by dropping
      // one.
    }
  }, WATCHDOG_TICK_MS);
  watchdogTimer.unref();
  pi.on("session_shutdown", () => {
    clearInterval(watchdogTimer);
  });
}
