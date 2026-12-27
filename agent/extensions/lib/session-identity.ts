/**
 * Root session identity for herdr ownership.
 *
 * A delegated run belongs to the root pi session that spawned the tree,
 * not to the child process that happened to launch it. The root session
 * id is therefore stamped, process-by-process, into the environment
 * (`PI_SUBAGENT_ROOT_SESSION_ID`) and forwarded to every child pane, and
 * recorded on each new `RunRecord` (`rootSessionId`) so a later probe can
 * tell this root's async work from another session's.
 *
 * Ownership comes only from pi's session context and process-stamped
 * environment — never from model-supplied spawn parameters. This module
 * imports no pi package: the session-id grammar is mirrored from pi's
 * `assertValidSessionId`, and callers pass the already-read session facts
 * in, so the rules stay unit-testable without a live pi.
 *
 * @module lib/session-identity
 */

/** The environment variable carrying the root session id across panes. */
export const ROOT_SESSION_ENV = "PI_SUBAGENT_ROOT_SESSION_ID";

/**
 * pi's `assertValidSessionId` grammar, mirrored exactly: non-empty,
 * alphanumeric at both ends, and only alphanumeric characters, `-`, `_`,
 * and `.` between. A single alphanumeric character is valid.
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** Is `value` a session id pi would mint (see {@link SESSION_ID_PATTERN})? */
export function isSessionId(value: unknown): value is string {
	return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

/** Is this process a herdr child (a nested delegation, not the root)? */
function isNestedProcess(env: NodeJS.ProcessEnv): boolean {
	return Boolean(env.PI_SUBAGENT_RUN_ID);
}

/**
 * The root session id this process should stamp on its records and
 * forward to children.
 *
 * A nested process (`PI_SUBAGENT_RUN_ID` set) uses only a valid inherited
 * `PI_SUBAGENT_ROOT_SESSION_ID` — its own session id and its run id are
 * never substituted for the root's. A root process prefers a valid
 * current session id and uses a valid inherited value only when no
 * usable current id is available.
 */
export function rootSessionIdForProcess(
	env: NodeJS.ProcessEnv,
	currentSessionId?: string,
): string | undefined {
	if (isNestedProcess(env)) {
		const inherited = env[ROOT_SESSION_ENV];
		return isSessionId(inherited) ? inherited : undefined;
	}
	if (isSessionId(currentSessionId)) return currentSessionId;
	const inherited = env[ROOT_SESSION_ENV];
	return isSessionId(inherited) ? inherited : undefined;
}

/** The `session_start` facts this module's sync needs. */
export interface SessionStartIdentityInput {
	env: NodeJS.ProcessEnv;
	reason: "startup" | "reload" | "new" | "resume" | "fork";
	sessionId?: string;
	sessionFile?: string;
	previousSessionFile?: string;
}

/**
 * Bring `env[PI_SUBAGENT_ROOT_SESSION_ID]` in line with a session start.
 *
 * A root process stamps the current valid id on startup, new, resume,
 * and fork, and corrects a missing or different id on reload. A nested
 * process retains its inherited id on startup, reload, and a same-file
 * resume, and stamps the new current id on new, fork, and a
 * different-file resume — a resume with no file evidence for either side
 * retains, since the root cannot be proven to have changed.
 *
 * Invalid or missing current ids leave the environment unchanged: a
 * sync that cannot name a valid session must never evict a good stamp.
 */
export function syncRootSessionForSessionStart(input: SessionStartIdentityInput): void {
	const { env, reason, sessionId } = input;
	if (!isSessionId(sessionId)) return;
	if (!isNestedProcess(env)) {
		env[ROOT_SESSION_ENV] = sessionId;
		return;
	}
	if (reason === "startup" || reason === "reload") return;
	if (reason === "resume") {
		// Retain unless both files are known and different: a resume with no
		// file evidence cannot prove the root changed.
		if (
			input.sessionFile === undefined ||
			input.previousSessionFile === undefined ||
			input.sessionFile === input.previousSessionFile
		)
			return;
	}
	env[ROOT_SESSION_ENV] = sessionId;
}
