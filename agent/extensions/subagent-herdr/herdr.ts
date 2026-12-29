/**
 * Thin CLI wrapper around the herdr CLI (measured baseline 0.9.0, re-verified on 0.9.3).
 *
 * Every herdr CLI command prints a single JSON document: a `{"id", "result"}`
 * reply on stdout with exit 0 on success, and — measured against 0.9.0 — a
 * `{"id", "error": {"code", ...}}` reply on a non-zero exit, observed on
 * **stderr**, on a clean failure. Both shapes carry the same structured code, so
 * this module parses either stream on either path rather than treating a
 * non-zero exit as opaque (the stdout branch is kept because the split is an
 * observation, not a documented guarantee); losing that code is what made
 * `agent_name_taken` unreadable as "herdr exited 1".
 * It never throws: every entry point resolves a structured value, because a
 * display/management surface must not be able to take down the session that
 * hosts it.
 *
 * Measured behaviours this module relies on (verified against herdr 0.9.0):
 *
 * 1. `tab create --workspace <ws> --cwd <path> --label <t> --no-focus`
 *    returns `result.root_pane.pane_id` (the tab's fresh shell pane) and
 *    `result.tab.tab_id`. Preferred: each child gets its own tab in the
 *    orchestrator's workspace, leaving the orchestrator tab's layout intact.
 *    Always take IDs from responses, never predict them.
 * 2. `agent start <name> --kind pi --pane <id> [-- argv...]` launches `pi`
 *    in a pane that is at its interactive shell prompt and resolves only once
 *    herdr's pi detection reports the agent interactive-ready. Extra
 *    `pi` arguments ride after `--`.
 * 3. `agent prompt <pane> <text>` submits one prompt to the agent; it is
 *    rejected with `agent_blocked` when the agent is already blocked.
 * 4. A pane persists after its process exits, with status `done` and its
 *    scrollback intact, until something closes it. That is what keeps `agent read`
 *    usable as failure evidence after a run has ended, and it is why a *missing*
 *    pane is read as "the child is gone" rather than "herdr hiccuped".
 * 5. `agent send-keys <pane> esc` accepts the canonical key name `esc` and
 *    sends an Escape keypress (measured, herdr 0.9.0); the *consequence* of
 *    that Escape is a pi measurement, not herdr's: pi's bash tool kills its
 *    process tree on abort, so one Escape interrupts both a streaming
 *    response and a running tool call. `agent wait <pane> --until idle
 *    --timeout <MS>` resolves once the agent reports `idle`; the agent states
 *    herdr reports are `idle`, `working`, `blocked`, `done`, and `unknown`.
 *    Note `idle` and `done` both mean "ready for input" — herdr
 *    distinguishes them by server-side seen-state, so a pane that finished
 *    just before the Escape may answer `done` to `--until idle` (callers that
 *    need to tell the two apart reconcile afterwards).
 * 6. A missing pane is reported by one structured code (measured, herdr
 *    0.9.1): `herdr agent get w99:p99` exits 1 and prints
 *    `{"error":{"code":"agent_not_found","message":"agent target w99:p99 not found"},"id":"cli:agent:get"}`
 *    on stderr. **Only that code proves absence** (`probeFromCall`). A
 *    timeout, a spawn/exit failure, a malformed or empty reply, and every
 *    other herdr code say nothing about the pane — they are reachability
 *    failures, and a run must not be classified from one.
 * 7. `agent prompt <pane> <text> --wait --until working` (measured, herdr
 *    0.9.3 `agent prompt --help`): when an accepted submission starts from a
 *    non-working state, herdr requires an observed `working` or `blocked`
 *    state within 5,000 ms, otherwise it returns `agent_prompt_stalled`.
 *    That code is the only structured signal that the submitting Enter was
 *    lost to the TUI (task text sitting in the editor), so `index.ts`
 *    recovers with bounded repeated Enters (`PROMPT_RECOVERY_ATTEMPTS`).
 * 8. `agent prompt <pane> <text>` to a closed or absent pane (measured,
 *    herdr 0.9.3, 2026-10-30): exits 1 and prints on stderr
 *    `{"error":{"code":"agent_not_found","message":"agent target <pane> not found"},"id":"cli:agent:prompt"}` —
 *    the same code `agent get` reports (behaviour 6), for both an absent id
 *    and a once-open-now-closed pane — and for an open pane whose agent
 *    process has exited (measured, herdr 0.9.0, 2026-10-30, observed ~3 s
 *    after the kill): the source read (herdr 0.9.5, `.firecrawl/src/herdr`)
 *    has `is_agent_terminal()` = `agent_name.is_some() ||
 *    effective_agent_label().is_some()`, and our panes are named — the name
 *    clears only once detection sees no agent and a recorded exit
 *    (`state.rs` ~639-641) — so there is a detection lag. `child-done.ts`'s
 *    detached notice
 *    walker uses the prompt itself as the liveness probe: only this code
 *    advances the walk to the next hop; every other refusal stops it, and a
 *    probe that lands inside that lag delivers to the dead hop and stops the
 *    walk (the notice is lost, as for a one-level delivery to a dead parent).
 * 9. `agent prompt <pane> <text> --timeout <MS>` without `--wait` (measured,
 *    herdr 0.9.0, 2026-10-30): exits 2 and prints "--timeout requires --wait"
 *    on stderr — herdr's own timeout only exists on the `--wait` form, so the
 *    non-wait probe `child-done.ts`'s delivery walk uses cannot be bounded
 *    with it; the walk bounds each probe with `timeout(1)` instead (30 s per
 *    hop, falling back to an unbounded probe when `timeout(1)` is absent).
 * 10. A CLI round-trip killed by our own exec timeout (measured, herdr
 *     0.9.3, 2026-10-30, on a hung `agent prompt --wait` call): the process
 *     dies on SIGTERM having printed no reply document — and
 *     `agent_not_found` rides that document (behaviours 6 and 8), so a
 *     killed CLI can never report it. The measurement was on
 *     `agent prompt --wait`, not on `agent get`, the wake path's call:
 *     the kill is ours, not herdr's — any execFile timeout SIGTERMs the
 *     process the same way, reply document or none — so it applies to
 *     every command we probe. `classifyExecFailure` sees a non-zero exit
 *     with no structured code, and `probeFromCall` answers `unreachable`,
 *     never `gone`. That is what makes the wake path's bounded parent
 *     probe (`WAKE_PROBE_TIMEOUT_MS` in `parent-proof.ts`) safe to cut short: its
 *     short bound can only strip a reroute note (the conservative
 *     direction), never prove a pane gone.
 *
 * (`agent wait --until done` was used until the parent stopped blocking on
 * children; `waitAgentWorking` keeps the `--until working` form, which is still
 * needed to prove a task prompt was actually accepted, and `waitAgentIdle`
 * uses the `--until idle` form for the interrupt handshake.)
 *
 * `agent read` is the one oddity: it prints raw terminal text, not a JSON
 * document, so `readAgent` passes stdout through un-parsed.
 *
 * @module subagent-herdr/herdr
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pexecFile = promisify(execFile);

/** Patience for a single CLI round-trip. */
const HERDR_TIMEOUT_MS = 30_000;

/** Extra patience layered on top of a caller-supplied herdr-side timeout. */
const EXEC_SLACK_MS = 15_000;

export interface HerdrCall {
  /** False when the CLI failed, timed out, or answered with an error payload. */
  ok: boolean;
  /**
   * The parsed reply document, when one was a JSON object — from stdout on
   * success, or from whichever stream carried the error payload on failure
   * (herdr prints refusals on stderr). Only meaningful when `ok`.
   */
  data: Record<string, unknown> | null;
  /** The `code` of a `{"error": {...}}` payload, or the spawn/exit failure. */
  error: string | null;
  /** Raw stderr, when any. */
  stderr: string;
  /** Raw stdout, verbatim — preserved when stdout is not a JSON document (e.g. `pane read` plain text). */
  stdout: string;
  /** Whether `execFile` resolved (exit 0) rather than rejected. Set on every path `herdr()`/`classifyExecFailure` produce; hand-built fixtures may omit it, in which case callers fall back to `ok`. For `pane read`, an exit-0 process whose stdout happens to look like a JSON/error document is terminal text, not a refusal — only a rejected process is a genuine CLI failure. */
  exitOk?: boolean;
}

/**
 * Extracts a herdr `{"error": {"code"}}` document from one captured stream.
 *
 * Exported for tests: this is the seam where a genuine crash (OOM, SIGKILL,
 * ENOENT — none of which produce JSON) must stay distinguishable from a
 * structured refusal, and getting that wrong would hide real failures.
 *
 * Used on the failure path, where the document arrives on stderr with a
 * non-zero exit; returns undefined for anything that is not such a document,
 * so ordinary diagnostics are never mistaken for a structured refusal.
 */
export function errorPayload(
  raw: string | undefined,
): { code: string; data: Record<string, unknown> } | undefined {
  if (!raw?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const data = parsed as Record<string, unknown>;
  const err = data.error;
  // Arrays excluded deliberately: `{"error": []}` would otherwise yield the
  // placeholder code and read as a structured refusal it is not.
  if (typeof err !== "object" || err === null || Array.isArray(err)) return undefined;
  const e = err as Record<string, unknown>;
  return { code: String(e.code ?? e.message ?? "herdr_error"), data };
}

/**
 * Turns a failed `execFile` into a {@link HerdrCall}, recovering herdr's own
 * error code when one is there to recover.
 *
 * Measured (herdr 0.9.0): a clean refusal exits **non-zero** and prints its
 * `{"error": {"code"}}` document on **stderr**, not stdout. This branch used to
 * be treated as opaque, which threw the code away and reported only
 * "herdr exited 1" — how an `agent_name_taken` ended up looking like a launch
 * timeout for five runs. So both streams are checked before giving up.
 *
 * Pure and exported so the recovery is pinned by tests: the bug was not in
 * parsing a payload but in *not looking* for one on the stream that carries it.
 *
 * @param e - The rejection from `execFile` (shape duck-typed; never trusted).
 */
export function classifyExecFailure(e: unknown): HerdrCall {
  const ex = e as { code?: number | string; message?: string; stderr?: string; stdout?: string };
  const payload = errorPayload(ex.stdout) ?? errorPayload(ex.stderr);
  if (payload) return { ok: false, data: payload.data, error: payload.code, stderr: ex.stderr ?? "", stdout: ex.stdout ?? "", exitOk: false };
  return {
    ok: false,
    data: null,
    error: ex.code ? `herdr exited ${ex.code}` : ex.message ?? String(e),
    stderr: ex.stderr ?? "",
    exitOk: false,
    stdout: ex.stdout ?? "",
  };
}

/**
 * Runs `herdr <args...>` and parses its single JSON document. Never throws.
 *
 * @param args - CLI arguments, no shell involved (tasks are long and full of
 *        quotes; a shell in the middle is a quoting accident waiting to happen).
 * @param timeoutMs - Kill the CLI process after this long (default 30 s).
 * @param signal - Abort the CLI process when this fires (e.g. transport close).
 */
export async function herdr(args: string[], timeoutMs = HERDR_TIMEOUT_MS, signal?: AbortSignal): Promise<HerdrCall> {
  let stdout: string;
  let stderr: string;
  try {
    const out = await pexecFile("herdr", args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf-8",
      signal,
    });
    stdout = out.stdout;
    stderr = out.stderr;
  } catch (e) {
    if (signal?.aborted) {
      const ex = e as { stderr?: string; stdout?: string };
      return { ok: false, data: null, error: "aborted", stderr: ex.stderr ?? "", stdout: ex.stdout ?? "", exitOk: false };
    }
    return classifyExecFailure(e);
  }

  let data: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed === "object" && parsed !== null) data = parsed as Record<string, unknown>;
  } catch {
    // Not a JSON document (e.g. `agent read`'s raw text): `data` stays null
    // and callers that need the raw text use readAgent.
  }

  const err = data && typeof data.error === "object" && data.error !== null ? (data.error as Record<string, unknown>) : null;
  return {
    ok: err === null,
    data,
    error: err ? String(err.code ?? err.message ?? "herdr_error") : null,
    stderr,
    stdout,
    exitOk: true,
  };
}

/** Reads a nested string out of a herdr reply; ids come from responses, never predictions. */
function pick(obj: unknown, path: string[]): string | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "string" ? cur : undefined;
}

/**
 * Identifies the workspace containing the calling pane (the orchestrator's),
 * or null when herdr is absent/refuses.
 */
async function currentWorkspaceId(): Promise<string | null> {
  const r = await herdr(["pane", "current"]);
  if (!r.ok || !r.data) return null;
  return pick(r.data, ["result", "pane", "workspace_id"]) ?? null;
}

/**
 * Splits the current pane (the orchestrator's) and returns the new pane's
 * identity, or null when herdr is absent/refuses.
 *
 * @param env - Extra env for the launched pane process (herdr injects it into
 *        the shell; the pi child inherits it). How the child learns its run id
 *        and the orchestrator's pane id.
 */
export async function splitPane(cwd: string, env?: Record<string, string>): Promise<{ paneId: string; tabId: string } | null> {
  const args = ["pane", "split", "--current", "--direction", "right", "--cwd", cwd];
  for (const [key, value] of Object.entries(env ?? {})) args.push("--env", `${key}=${value}`);
  const r = await herdr(args);
  if (!r.ok || !r.data) return null;
  const paneId = pick(r.data, ["result", "pane", "pane_id"]);
  const tabId = pick(r.data, ["result", "pane", "tab_id"]);
  return paneId && tabId ? { paneId, tabId } : null;
}

/**
 * Spawns a child pane as a **separate tab in the orchestrator's workspace**
 * (one fresh shell pane per tab) and returns the pane/tab identity, or null
 * when herdr is absent/refuses. Falls back to splitting the current pane
 * when the workspace is unknown or `tab create` is unavailable (older herdr).
 * Closing the tab's only pane closes the tab, so the existing `closePane`
 * cleanup path is unchanged.
 *
 * @param label - Tab/pane label for herdr's sidebar (e.g. `librarian sub-1234`).
 * @param env - Extra env for the launched process (herdr injects it into the
 *        shell; the pi child inherits it). How the child learns its run id
 *        and the orchestrator's pane id.
 */
export async function createChildPane(
  cwd: string,
  label: string,
  env?: Record<string, string>,
): Promise<{ paneId: string; tabId: string } | null> {
  const workspaceId = await currentWorkspaceId();
  if (workspaceId) {
    const args = ["tab", "create", "--workspace", workspaceId, "--cwd", cwd, "--label", label, "--no-focus"];
    for (const [key, value] of Object.entries(env ?? {})) args.push("--env", `${key}=${value}`);
    const r = await herdr(args);
    if (r.ok && r.data) {
      const paneId = pick(r.data, ["result", "root_pane", "pane_id"]);
      const tabId = pick(r.data, ["result", "tab", "tab_id"]);
      if (paneId && tabId) return { paneId, tabId };
    }
    // `tab create` missing (pre-0.9 herdr) or a changed reply shape: fall
    // back to the legacy split of the current pane.
  }
  return splitPane(cwd, env);
}

/** Cosmetic: labels the pane in herdr's sidebar. Never a failure path. */
export async function renamePane(paneId: string, label: string): Promise<boolean> {
  const r = await herdr(["pane", "rename", paneId, label]);
  return r.ok;
}

/**
 * Starts `pi` in an existing pane with the given argv (everything after
 * herdr's `--`). `ok` is true only when herdr's pi detection reports the agent
 * interactive-ready.
 *
 * `error` carries herdr's own code, because the interesting failures here are
 * *not* "pi never came up": `agent_name_taken` (the name is held by another
 * live pane) and `invalid_agent_name` are both instant rejections that used to
 * be flattened into "did not become interactive" and then retried against every
 * candidate model of the old launch loop — turning one clear, actionable code
 * into the appearance of a fleet-wide model outage. Callers surface the code
 * instead of guessing.
 */
export async function startAgent(
  name: string,
  paneId: string,
  argv: string[],
  timeoutMs = 60_000,
): Promise<{ ok: boolean; error: string | null }> {
  const args = ["agent", "start", name, "--kind", "pi", "--pane", paneId, "--timeout", String(timeoutMs)];
  if (argv.length > 0) args.push("--", ...argv);
  const r = await herdr(args, timeoutMs + EXEC_SLACK_MS);
  return { ok: r.ok, error: r.error };
}

/**
 * Patience for the post-prompt "turn started" observation window. herdr
 * 0.9.3 reports `agent_prompt_stalled` after its own 5 s accepted-submission
 * window, so the requested 15 s timeout mostly covers the CLI round-trip;
 * the caller (`index.ts`) layers the bounded Enter-retry recovery on top of
 * a stall.
 */
const PROMPT_START_TIMEOUT_MS = 15_000;

/**
 * Submits the task prompt and waits for the turn to start (agent `working`).
 *
 * The plain form (no `--wait`) only proves herdr typed the text; it does not
 * prove the TUI accepted it. Measured race: with a slow TUI startup the Enter
 * that submits the prompt can be lost, leaving the task text sitting in the
 * editor and the run idle forever. `--wait --until working` makes herdr
 * itself detect that (it answers `agent_prompt_stalled`), so the caller can
 * recover with bounded repeated Enters (`PROMPT_RECOVERY_ATTEMPTS` in `index.ts`).
 *
 * @returns ok=true when the turn is running; on failure, `error` carries the
 *          herdr error code (e.g. `agent_prompt_stalled`, `timeout`).
 */
export async function promptAgent(
  paneId: string,
  text: string,
): Promise<{ ok: boolean; error: string | null }> {
  const r = await herdr(
    ["agent", "prompt", paneId, text, "--wait", "--until", "working", "--timeout", String(PROMPT_START_TIMEOUT_MS)],
    PROMPT_START_TIMEOUT_MS + EXEC_SLACK_MS,
  );
  return { ok: r.ok, error: r.error };
}

/**
 * Fires a prompt at a pane without waiting for any state change — the shape
 * for *mid-run* messages to a subagent (a child that is already working
 * queues the input; `--wait --until working` would be a no-op or a stall).
 */
export async function sendPrompt(paneId: string, text: string): Promise<{ ok: boolean; error: string | null }> {
  const r = await herdr(["agent", "prompt", paneId, text]);
  return { ok: r.ok, error: r.error };
}

/** Sends literal key presses to a pane (e.g. a recovery Enter). */
export async function sendKeys(paneId: string, ...keys: string[]): Promise<boolean> {
  const r = await herdr(["agent", "send-keys", paneId, ...keys]);
  return r.ok;
}

/**
 * Waits until herdr reports a given agent state. The shared heart of
 * {@link waitAgentWorking} and {@link waitAgentIdle}: one command, one result
 * parse, and the module-wide "never throw; a false is the failure" contract.
 *
 * @returns true only when the reply's `agent_status` is exactly `state`; false
 *          on timeout, missing pane, malformed reply, any other state, or any
 *          CLI error.
 */
/**
 * argv for a state wait. Pure and exported so the `--until <state>` form both
 * state-waits share is pinned by a test rather than by a live herdr — the same
 * precedent as `splitArgs`: a regression in the argv would otherwise break the
 * launch recovery path with every test still green.
 */
export function waitArgs(paneId: string, state: "working" | "idle", timeoutMs: number): string[] {
  return ["agent", "wait", paneId, "--until", state, "--timeout", String(timeoutMs)];
}

async function waitForAgentState(paneId: string, state: "working" | "idle", timeoutMs: number): Promise<boolean> {
  const r = await herdr(
    waitArgs(paneId, state, timeoutMs),
    timeoutMs + EXEC_SLACK_MS,
  );
  if (!r.ok || !r.data) return false;
  return pick(r.data, ["result", "agent", "agent_status"]) === state;
}

/** True once the agent reaches `working`; false on timeout, missing pane, or any other state. */
export async function waitAgentWorking(paneId: string, timeoutMs: number): Promise<boolean> {
  return waitForAgentState(paneId, "working", timeoutMs);
}

/** True once the agent reaches `idle`; false on timeout, missing pane, `done`, or any CLI error. */
export async function waitAgentIdle(paneId: string, timeoutMs: number): Promise<boolean> {
  return waitForAgentState(paneId, "idle", timeoutMs);
}

/** The agent states herdr reports for a pane. */
export type AgentState = "idle" | "working" | "blocked" | "done" | "unknown";

const AGENT_STATES: readonly AgentState[] = ["idle", "working", "blocked", "done", "unknown"];

/**
 * What one `agent get` round-trip proved about a pane.
 *
 * Three-way on purpose: `gone` (herdr said `agent_not_found` — the pane is not
 * there) and `unreachable` (herdr could not be asked, or answered something
 * else) used to collapse into one `null`, so a herdr hiccup read as a dead
 * child and a still-working run was classified `failed`.
 */
export type AgentProbe =
  | { kind: "gone" }
  | { kind: "unreachable"; error: string | null }
  | { kind: "state"; status: AgentState; name: string | undefined };

/**
 * Classifies one `agent get` reply. Pure and exported so the absence rule is
 * pinned by tests: `gone` only on `agent_not_found` (measured behaviour 6),
 * `unreachable` for every other failure or malformed reply, and an unknown
 * `agent_status` on a successful reply normalised to `"unknown"`.
 */
export function probeFromCall(call: HerdrCall): AgentProbe {
  if (call.error === "agent_not_found") return { kind: "gone" };
  if (!call.ok || !call.data) {
    return { kind: "unreachable", error: call.error ?? "no reply from herdr" };
  }
  const result = call.data.result;
  const agent =
    typeof result === "object" && result !== null
      ? (result as { agent?: unknown }).agent
      : undefined;
  if (typeof agent !== "object" || agent === null) {
    return { kind: "unreachable", error: "malformed agent get reply" };
  }
  const a = agent as { agent_status?: unknown; name?: unknown };
  const status = AGENT_STATES.includes(a.agent_status as AgentState)
    ? (a.agent_status as AgentState)
    : "unknown";
  return { kind: "state", status, name: typeof a.name === "string" ? a.name : undefined };
}

/**
 * One-shot three-way state probe (see {@link AgentProbe}). Never throws.
 *
 * @param timeoutMs - Patience for the round-trip (default: the module-wide
 *        {@link HERDR_TIMEOUT_MS}). The wake path's reroute predicate passes
 *        a short bound, so a hung herdr cannot stall the serialized flush —
 *        a timeout answers `unreachable` (behaviour 10), which its caller
 *        reads as "not gone", the conservative direction.
 */
export async function probeAgent(paneId: string, timeoutMs = HERDR_TIMEOUT_MS): Promise<AgentProbe> {
  return probeFromCall(await herdr(["agent", "get", paneId], timeoutMs));
}

/**
 * Raw terminal text from a pane (works after the process exited — herdr keeps
 * the pane until it is closed). Null when herdr refuses.
 */
export async function readAgent(paneId: string, lines = 40): Promise<string | null> {
  let stdout: string;
  try {
    const out = await pexecFile("herdr", ["agent", "read", paneId, "--lines", String(lines), "--format", "text"], {
      timeout: HERDR_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf-8",
    });
    stdout = out.stdout;
  } catch {
    return null;
  }
  return stdout.trim() ? stdout : null;
}

/**
 * Closes a pane (killing its process). Idempotent enough: a second close just fails cleanly.
 *
 * @param timeoutMs - Patience for the CLI round-trip. A shutdown path passes a
 *        short one, so a wedged herdr cannot hold pi's exit for 30 s.
 */
export async function closePane(paneId: string, timeoutMs = HERDR_TIMEOUT_MS): Promise<boolean> {
  const r = await herdr(["pane", "close", paneId], timeoutMs);
  return r.ok;
}

// ---------------------------------------------------------------------------
// Generic pane primitives (used by the kanban extension's side pane)
// ---------------------------------------------------------------------------

export type PaneDirection = "right" | "down";

/**
 * argv for splitting an EXPLICIT pane — never `--current`, which resolves to
 * whatever pane herdr thinks is calling and is wrong from a detached process.
 * `ratio` is the fraction the ORIGINAL pane keeps (measured, herdr 0.9.0:
 * `--ratio 0.3` on a 251-col pane left it 75 cols).
 */
export function splitArgs(ownerPaneId: string, direction: PaneDirection, ratio: number, cwd: string): string[] {
  return [
    "pane", "split", "--pane", ownerPaneId,
    "--direction", direction,
    "--ratio", String(ratio),
    "--cwd", cwd,
    "--no-focus",
  ];
}

/** Splits `ownerPaneId` without stealing focus; resolves the new pane id, or null. */
export async function splitPaneOf(
  ownerPaneId: string,
  direction: PaneDirection,
  ratio: number,
  cwd: string,
): Promise<string | null> {
  const r = await herdr(splitArgs(ownerPaneId, direction, ratio, cwd));
  if (!r.ok || !r.data) return null;
  return pick(r.data, ["result", "pane", "pane_id"]) ?? null;
}

/**
 * Whether a pane exists: true, false (herdr answered `pane_not_found`), or null
 * (herdr could not be asked). The three-way answer is load-bearing — treating a
 * hiccup as "gone" would split a second pane beside a live one.
 */
export async function paneExists(paneId: string): Promise<boolean | null> {
  const r = await herdr(["pane", "get", paneId]);
  if (r.ok && r.data) return pick(r.data, ["result", "pane", "pane_id"]) === paneId ? true : null;
  return r.error === "pane_not_found" ? false : null;
}

/**
 * A pane's label (`pane rename`), or undefined when it has none, is gone, or
 * herdr could not be asked. Pane ids are workspace-local counters, so before
 * closing a pane remembered from earlier, check it still carries the label we gave it.
 */
export async function paneLabel(paneId: string, timeoutMs = HERDR_TIMEOUT_MS): Promise<string | undefined> {
  const r = await herdr(["pane", "get", paneId], timeoutMs);
  if (!r.ok || !r.data || pick(r.data, ["result", "pane", "pane_id"]) !== paneId) return undefined;
  return pick(r.data, ["result", "pane", "label"]);
}

export interface PaneRect {
  width: number;
  height: number;
}

/**
 * The size of `paneId` from a `pane layout` reply. Pure, so the reply shape is
 * pinned by a test rather than by a live herdr.
 */
export function paneRectFrom(reply: unknown, paneId: string): PaneRect | null {
  const panes = (reply as { result?: { layout?: { panes?: unknown } } } | null)?.result?.layout?.panes;
  if (!Array.isArray(panes)) return null;
  for (const p of panes) {
    const entry = p as { pane_id?: unknown; rect?: { width?: unknown; height?: unknown } };
    if (entry.pane_id !== paneId) continue;
    const { width, height } = entry.rect ?? {};
    if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) return { width, height };
    return null;
  }
  return null;
}

/** The current size of a pane, or null when herdr refuses or the reply is unexpected. */
export async function paneRect(paneId: string): Promise<PaneRect | null> {
  const r = await herdr(["pane", "layout", "--pane", paneId]);
  return r.ok && r.data ? paneRectFrom(r.data, paneId) : null;
}

/** Types `command` + Enter into the pane's shell (`herdr pane run`). */
export async function runInPane(paneId: string, command: string): Promise<{ ok: boolean; error: string | null }> {
  const r = await herdr(["pane", "run", paneId, command]);
  return { ok: r.ok, error: r.error };
}
