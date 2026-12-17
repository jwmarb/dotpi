/**
 * endpoint — where herdr's control plane lives, decided from evidence (D8).
 *
 * Spike 2 (`docs/pi-web-spikes.md` §Step 2, all three arms PASS on this host)
 * measured the facts this module encodes; `docs/pi-web-herdr-protocol.md` §1
 * is the record. In order of trust:
 *
 *   1. **env.** herdr injects `HERDR_SOCKET_PATH` into every process it launches,
 *      so a daemon spawned from a pi session inherits it. The value is a *bare
 *      name* (`herdr-ctl-…`); on Windows the endpoint is the named pipe
 *      `\\.\pipe\` + that value. A daemon restarted by a scheduler has no env and
 *      falls through.
 *   2. **lock file.** `%APPDATA%\herdr\herdr.sock` (POSIX: `$XDG_CONFIG_HOME`/
 *      `~/.config/herdr/herdr.sock`) is a **lock file** whose body is
 *      `pid:timestamp` — a liveness marker. Its *path* is the same string the env
 *      var carries, so a well-formed body proves this herdr is (or was) here and
 *      the pipe name is derived from the path. A malformed body is no evidence of
 *      an endpoint, and the resolver falls through to the CLI arm.
 *   3. **CLI.** No pipe evidence: `herdr-socket.ts` routes every call through the
 *      CLI verb surface (`herdr agent/pane/tab …`). Measured: `herdr api
 *      <method> <json>` **does not exist** (protocol doc §6) — `api` is
 *      `snapshot` + `schema` only — so the CLI arm is verbs, not generic RPC.
 *
 * The anti-guessing rule this module exists to enforce: **never connect to the
 * `.sock` path directly.** It is a lock file; a direct connect fails
 * `ECONNREFUSED` (measured; the design's `ENOTSOCK` prediction was off, the
 * conclusion stands). `pipeName` is the only connectable thing this module
 * produces, and it always carries the `\\.\pipe\` prefix on Windows.
 *
 * Pure: takes `env`, the lock file's *text*, and the platform as data, so the
 * ladder is pinned by unit tests on any host — a Linux CI can pin the Windows
 * pipe spelling. Reading the file and resolving `$APPDATA` are the caller's job;
 * `lockFilePath` gives them the name to read.
 *
 * @module scripts/pi-web/endpoint
 */

/** The env var herdr injects into processes it launches. */
export const HERDR_SOCKET_PATH_ENV = "HERDR_SOCKET_PATH";

/** The lock file's name inside herdr's config dir. */
export const LOCK_FILE_NAME = "herdr.sock";

/** Windows named-pipe namespace prefix (`docs/pi-web-herdr-protocol.md` §1). */
export const NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";

/** The resolved control endpoint. */
export type HerdrEndpoint =
	/** A connectable named pipe; `source` records which arm produced it. */
	| { kind: "pipe"; pipeName: string; source: "env" | "lock" }
	/** No pipe evidence: every call goes through the CLI verb surface. */
	| { kind: "cli" };

/** The lock file's body: `pid:timestamp`, measured (spike 2 arm (b)). */
const LOCK_BODY = /^(\d+):(\d+)$/;

/** POSIX separator join — this module resolves paths for a *named* platform,
 *  which is not necessarily the one running the resolver. */
const joinPosix = (...parts: string[]): string => parts.filter(Boolean).join("/").replace(/\/+/g, "/");

/** Windows separator join, spelled literally (a win32 host's `path.win32`). */
const joinWin = (...parts: string[]): string => parts.filter(Boolean).join("\\").replace(/\\+/g, "\\");

const isWin = (platform: string): boolean => platform.startsWith("win");

/**
 * The lock file's path for a platform, from env (`APPDATA` on Windows,
 * `XDG_CONFIG_HOME`/`HOME` on POSIX). The caller reads it and hands the *text*
 * to {@link resolveHerdrEndpoint}; this module never touches the filesystem.
 */
export function lockFilePath(
	env: Record<string, string | undefined>,
	platform: string = process.platform,
): string | null {
	if (isWin(platform)) {
		const appdata = env.APPDATA?.trim();
		return appdata ? joinWin(appdata, "herdr", LOCK_FILE_NAME) : null;
	}
	const xdg = env.XDG_CONFIG_HOME?.trim();
	const home = env.HOME?.trim();
	const base = xdg || (home ? joinPosix(home, ".config") : "");
	return base ? joinPosix(base, "herdr", LOCK_FILE_NAME) : null;
}

/**
 * Derive the connectable pipe name from a raw endpoint value.
 *
 * The env var carries a bare name on this host; the lock arm supplies a full
 * path. Both get the `\\.\pipe\` prefix on Windows — and only when it is not
 * already there, so re-resolving a resolved name is idempotent. On POSIX the
 * value *is* the socket path (there is no pipe namespace), returned verbatim.
 */
export function toPipeName(rawValue: string, platform: string = process.platform): string {
	const value = rawValue.trim();
	if (!isWin(platform)) return value;
	return value.startsWith(NAMED_PIPE_PREFIX) ? value : NAMED_PIPE_PREFIX + value;
}

/**
 * Resolve the control endpoint: env → lock file → CLI.
 *
 * @param env - The environment to read (pass `process.env`, or a fixture).
 * @param lockFileText - The *contents* of {@link lockFilePath}, or `null`/undefined
 *        when the file is absent or unreadable. A body that is not
 *        `pid:timestamp` is treated as absent — a lock file we cannot read is
 *        not evidence of an endpoint.
 * @param platform - `process.platform` by default; a parameter so a test on any
 *        host can pin the Windows spelling.
 */
export function resolveHerdrEndpoint(opts: {
	env: Record<string, string | undefined>;
	lockFileText?: string | null;
	platform?: string;
}): HerdrEndpoint {
	const platform = opts.platform ?? process.platform;
	const envPath = opts.env[HERDR_SOCKET_PATH_ENV]?.trim();
	if (envPath) return { kind: "pipe", pipeName: toPipeName(envPath, platform), source: "env" };

	const body = opts.lockFileText?.trim();
	if (body && LOCK_BODY.test(body)) {
		const path = lockFilePath(opts.env, platform);
		// A well-formed lock body without a resolvable lock path means the
		// caller supplied text read from a path this function cannot name —
		// pass the endpoint the text implies via the env arm's caller contract:
		// there is none, so this is the CLI arm. (In practice the daemon reads
		// the path this module names, so the pair always travels together.)
		if (path) return { kind: "pipe", pipeName: toPipeName(path, platform), source: "lock" };
	}
	return { kind: "cli" };
}
