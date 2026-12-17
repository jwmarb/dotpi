/**
 * paths — every path pi-web's daemon owns, under one roof.
 *
 * The daemon's state (pid, heartbeat, token, enrollment codes, config, log) is
 * machine state, so it sits beside the machine state pi itself generates:
 * `<agentDir>/pi-web/`. The directory's *contents* are gitignored and the one
 * tracked file in it is the template, `config.example.json` — the
 * `agent/pi-blackhole/` shape, where the negation has to sit beside a rule that
 * ignores contents rather than the directory, because git never descends into an
 * excluded directory (root `AGENTS.md`).
 *
 * Every accessor is built on `agentDir()` from `lib/layout.ts`, which never
 * throws: a module read at daemon startup cannot be a startup hazard, and the
 * launcher (design D11) imports exactly this one path module, so the launcher's
 * process and the daemon's process can never disagree on where the state lives.
 *
 * Nothing here touches the filesystem. These are names, not facts — a caller
 * that needs to know whether a path exists asks `node:fs` for itself, and the
 * daemon creates the state dir at startup, not a getter as a side effect.
 *
 * @module scripts/pi-web/paths
 */
import { join } from "node:path";

import { agentDir } from "../../agent/extensions/lib/layout.js";

/** The directory's name under the agent dir — the gitignored `agent/pi-web/`. */
export const STATE_DIR_NAME = "pi-web";

/** The one tracked file in the state dir: the template for {@link configFile}. */
export const CONFIG_EXAMPLE_NAME = "config.example.json";

/** pi-web's state dir, `<agentDir>/pi-web`. Name only — this never creates it. */
export function stateDir(): string {
	return join(agentDir(), STATE_DIR_NAME);
}

const inStateDir = (name: string): string => join(stateDir(), name);

/**
 * The running daemon's pid — the single-instance lock (design D11). A live pid
 * here makes a second spawn a silent no-op; a stale one is reclaimed.
 */
export function pidFile(): string {
	return inStateDir("daemon.pid");
}

/**
 * The daemon's heartbeat: its mtime is the liveness proof beside {@link pidFile},
 * so a recycled pid cannot masquerade as a live daemon.
 */
export function heartbeatFile(): string {
	return inStateDir("daemon.heartbeat");
}

/**
 * The long-lived bearer token (design D2). Root-equivalent: it drives pi's bash
 * tool. Written 0600 and atomically, never logged, never in a URL after enrollment.
 */
export function tokenFile(): string {
	return inStateDir("token");
}

/**
 * The outstanding single-use enrollment codes (design D2). Persisted so a daemon
 * restart cannot hand out the same code twice.
 */
export function enrollCodesFile(): string {
	return inStateDir("enroll-codes.json");
}

/**
 * The daemon's config (bind, interfaces, port, projects, grace). Malformed input
 * falls to defaults with one warning — it never throws at startup.
 */
export function configFile(): string {
	return inStateDir("config.json");
}

/** The tracked example config, beside {@link configFile} and tracked by git. */
export function configExampleFile(): string {
	return inStateDir(CONFIG_EXAMPLE_NAME);
}

/**
 * The daemon's log. The token and questionnaire free text are redacted from it:
 * transcripts demonstrably carry `sk-…` keys and passwords, and a secret logged
 * is a secret leaked twice.
 */
export function logFile(): string {
	return inStateDir("pi-web.log");
}
