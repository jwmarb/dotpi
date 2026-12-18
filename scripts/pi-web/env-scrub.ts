/**
 * env-scrub — the daemon's startup environment, minus everything pane-scoped (D8).
 *
 * A daemon spawned from a pi session (design D11's launcher) inherits that
 * session's whole environment, and two classes of it are actively harmful:
 *
 *   - **pane-scoped identity.** `HERDR_PANE_ID` / `HERDR_TAB_ID` /
 *     `HERDR_WORKSPACE_ID` make a process *a pane's child* in herdr's eyes. The
 *     daemon is not: it serves every pane, outlives panes, and must not be swept
 *     with one. `HERDR_SOCKET_PATH` is the deliberate exception — it is not
 *     identity, it is the **endpoint** (design D8), and stripping it would
 *     strangle the socket arm on the very spawn path that has it.
 *   - **provider keys and session secrets.** `LITELLM_API_KEY`, `GITHUB_TOKEN`,
 *     the other provider vars, and every `PI_*` subagent var are the parent
 *     session's credentials and wiring. The daemon binds a port on a mesh
 *     interface; a leaked environment there is a leaked fleet.
 *
 * What survives is the run-time floor: the endpoint, the system locators
 * (`PATH`, `HOME`/`USERPROFILE`, `APPDATA`, `TEMP`/`TMP`, and the platform
 * essentials a spawn needs to spawn anything at all), and nothing else.
 *
 * **The names-only rule.** `stripped` carries *names*, never values, and this
 * module is the only place the scrub decision is written down. The daemon logs
 * `stripped` verbatim; a secret logged is a secret leaked twice (root
 * `AGENTS.md`: no secret logging — transcripts demonstrably carry `sk-…` keys,
 * and this env demonstrably carries provider keys).
 *
 * Precedence is explicit: KEEP beats every strip rule. `HERDR_SOCKET_PATH` is
 * the rule that proves the order matters — it is a `HERDR_*` variable and the
 * single most important survivor.
 *
 * Pure: takes an env record, returns two. No fs, no `process.env` read — the
 * daemon calls it with `process.env` at the top of `main()` and reassigns its
 * own environment from `kept`.
 *
 * @module scripts/pi-web/env-scrub
 */

/** The result of a scrub: the new env, and the NAMES it removed. */
export interface ScrubResult {
	/** The environment the daemon runs with — values included. */
	kept: Record<string, string>;
	/** The names removed, sorted: safe to log, and the daemon must log them. */
	stripped: string[];
}

/**
 * Kept unconditionally — the run-time floor (D8). The first entry is the
 * endpoint; the rest is what a Windows/bun process needs to find files, the
 * shell, and its own temp space.
 */
export const KEEP_ENV = [
	// The endpoint (design D8): the one HERDR_* var that survives, by KEEP precedence.
	// The endpoint (design D8): the one HERDR_* var that survives, by KEEP precedence.
	"HERDR_SOCKET_PATH",
	// The daemon's own operator knob, not pi's wiring: `log()` mirrors to stderr
	// when this is "1", and the scrub runs BEFORE that first log line, so a var
	// left to the `PI_` strip rule would make the documented flag unreachable.
	// (Measured: a daemon run with PI_WEB_DEBUG=1 logged nothing to stderr.)
	"PI_WEB_DEBUG",
	"PATH",
	"HOME",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
	"TMPDIR",
	"SystemRoot",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"SHELL",
	"USER",
	"USERNAME",
	"LOGNAME",
	"HOSTNAME",
	"LANG",
	"LC_ALL",
	"TZ",
	"DISPLAY",
	"XDG_RUNTIME_DIR",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
] as const;

/**
 * Stripped by exact name: the three pane-identity vars, and the provider keys /
 * session wiring the parent session owns. The provider list is the task's floor
 * plus the shape it names — `*_API_KEY` and friends vary by deployment, so the
 * prefix rules below carry the rest.
 */
export const STRIP_EXACT = [
	"HERDR_PANE_ID",
	"HERDR_TAB_ID",
	"HERDR_WORKSPACE_ID",
	"LITELLM_API_KEY",
	"LITELLM_BASE_URL",
	"GITHUB_TOKEN",
	"FIRECRAWL_API_URL",
	"FIRECRAWL_API_KEY",
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
] as const;

/** Stripped by prefix: every pi subagent var (`PI_SUBAGENT_*`, `PI_KANBAN_*`, …). */
export const STRIP_PREFIXES = ["PI_"] as const;

/**
 * Any other `HERDR_*` variable is pane-scoped herdr bookkeeping (the endpoint is
 * the sole survivor, by {@link KEEP_ENV}'s precedence). Generalising past the
 * three named vars is deliberate: herdr's injected set is not a published
 * surface, and a new pane-scoped var appearing must not acquire the daemon.
 */
export const STRIP_PREFIXES_HERDR = ["HERDR_"] as const;

const KEEP_SET = new Set(KEEP_ENV.map((k) => k.toUpperCase()));

/** Case-insensitive KEEP check on Windows (env keys are case-insensitive there). */
const isKept = (key: string): boolean => KEEP_SET.has(key.toUpperCase());

const hasPrefix = (key: string, prefixes: readonly string[]): boolean =>
	prefixes.some((p) => key.startsWith(p));

/** One key's decision: true = strip. Exported so the rules are pinned directly. */
export function shouldStrip(key: string): boolean {
	if (isKept(key)) return false; // KEEP wins: HERDR_SOCKET_PATH is a HERDR_* var
	if ((STRIP_EXACT as readonly string[]).includes(key)) return true;
	return hasPrefix(key, STRIP_PREFIXES) || hasPrefix(key, STRIP_PREFIXES_HERDR);
}

/**
 * Split an environment into what the daemon keeps and the **names** it strips.
 *
 * Values of stripped keys never appear in the result, so the `stripped` list is
 * log-safe by construction, not by convention. `kept` drops undefined-valued
 * keys entirely (a `undefined` in an env record is an absent key).
 */
export function scrubDaemonEnv(env: Record<string, string | undefined>): ScrubResult {
	const kept: Record<string, string> = {};
	const stripped: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (shouldStrip(key)) stripped.push(key);
		else kept[key] = value;
	}
	stripped.sort((a, b) => a.localeCompare(b));
	return { kept, stripped };
}
