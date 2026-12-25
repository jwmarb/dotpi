/**
 * The guarded remote-exec/home helper (Task 3).
 *
 * `remoteExecCwd` is the fail-closed guard: the session's local cwd must
 * map remotely for `remoteCwd` to count as a remote cwd. A `local`
 * decision (the agent-dir / project-`.pi` local exception) or an `error`
 * decision throws — a home lookup must never silently run on this machine.
 *
 * `execRemoteHome` verifies the remote cwd through that guard first, then
 * returns a cached absolute POSIX home without executing, or falls back to
 * `printf '%s' "$HOME"` through the supplied `RemoteOps`. The exec's `cwd`
 * is `"."` — the gate maps it to the tunnel's current remote cwd; a remote
 * POSIX absolute path as `cwd` would fail the gate ("outside the roots
 * this session can reach"), so absolute paths belong only inside the
 * command. Nonzero/timeout/abort results and missing, non-absolute, or
 * multiline output are rejected — the local `$HOME` is never substituted.
 *
 * @module extensions/pi-remote/remote-exec
 */
import { mapPath, type RemoteConfig } from "../lib/remote-config.js";
import type { RemoteOps } from "../lib/remote-protocol.js";

/** The `$HOME` fallback's bound: a hung remote must not hang the caller. */
const HOME_EXEC_TIMEOUT_SEC = 20;

/** Per-stream collection cap (PATH_MAX-ish): a chatty remote cannot grow the heap. */
const HOME_OUTPUT_CAP_BYTES = 4096;

/** A valid remote home: a single line starting with `/` (absolute POSIX). */
function isValidRemoteHome(value: string): boolean {
	return value.startsWith("/") && !/[\r\n]/.test(value);
}

/**
 * Verify `remoteCwd` is a valid remote mapping for `host`.
 *
 * @param config - The session's remote config.
 * @param host - The host name, as keyed in `config.hosts`.
 * @param remoteCwd - The claimed remote cwd.
 * @returns `remoteCwd`, unchanged, when `mapPath` says the session's local
 *   cwd maps remotely into it.
 * @throws {Error} When `host` is unknown, when `mapPath` says the local
 *   cwd is a local exception, or when `mapPath` reports an error (its
 *   message, verbatim), or when `remoteCwd` is not an absolute POSIX path
 *   (must start with `/`) or contains NUL, CR, or LF.
 */
export function remoteExecCwd(config: RemoteConfig, host: string, remoteCwd: string): string {
	const hostConfig = config.hosts[host];
	if (!hostConfig) {
		throw new Error(`remoteExecCwd: unknown host "${host}" — configured hosts: ${Object.keys(config.hosts).join(", ")}`);
	}
	const decision = mapPath(config, hostConfig, config.localCwd, remoteCwd);
	if (decision.kind === "remote") {
		if (/[\0\r\n]/.test(remoteCwd)) {
			throw new Error(
				`remoteExecCwd: host "${host}": remote cwd ${JSON.stringify(remoteCwd)} contains NUL, CR, or LF — refusing to treat it as a remote cwd`,
			);
		}
		if (!remoteCwd.startsWith("/")) {
			throw new Error(
				`remoteExecCwd: host "${host}": remote cwd ${JSON.stringify(remoteCwd)} is not an absolute POSIX path (must start with "/") — refusing to treat it as a remote cwd`,
			);
		}
		return remoteCwd;
	}
	if (decision.kind === "local") {
		throw new Error(
			`remoteExecCwd: host "${host}": local cwd ${JSON.stringify(config.localCwd)} is a local exception (agent dir / project .pi), not a remote mapping — refusing to treat ${JSON.stringify(remoteCwd)} as a remote cwd`,
		);
	}
	throw new Error(decision.message);
}

/** A bounded byte collector: bytes past the cap are dropped, never retained. */
function cappedCollector(): { append: (b: Buffer) => void; text: () => string } {
	const chunks: Buffer[] = [];
	let length = 0;
	return {
		append: (b: Buffer) => {
			if (length >= HOME_OUTPUT_CAP_BYTES) return;
			const take = b.subarray(0, HOME_OUTPUT_CAP_BYTES - length);
			chunks.push(Buffer.from(take));
			length += take.length;
		},
		text: () => Buffer.concat(chunks).toString("utf8"),
	};
}

/**
 * The remote home for `host`, from the cache or a remote `$HOME` lookup.
 *
 * The remote cwd is verified through `remoteExecCwd` before anything
 * else, so a local-exception or error decision throws without executing
 * and without honouring a cached home.
 *
 * @param config - The session's remote config.
 * @param host - The host name, as keyed in `config.hosts`.
 * @param ops - The host's `RemoteOps` (its `exec` is the single policy
 *   gate that maps `cwd`).
 * @param remoteCwd - The tunnel's current remote cwd, verified by the guard.
 * @param cachedHome - A previously learned home, when available.
 * @param signal - Optional abort signal, forwarded to `ops.exec`.
 * @returns A single-line absolute POSIX home path.
 * @throws {Error} When the guard fails, when the exec times out, aborts,
 *   or exits nonzero, or when its output is missing, non-absolute, or
 *   multiline.
 */
export async function execRemoteHome(
	config: RemoteConfig,
	host: string,
	ops: RemoteOps,
	remoteCwd: string,
	cachedHome: string | undefined,
	signal?: AbortSignal,
): Promise<string> {
	remoteExecCwd(config, host, remoteCwd);
	if (cachedHome !== undefined && isValidRemoteHome(cachedHome)) return cachedHome;
	if (signal?.aborted) throw new Error(`execRemoteHome: host "${host}": aborted before the $HOME lookup`);
	const stdout = cappedCollector();
	const stderr = cappedCollector();
	const result = await ops.exec({
		command: `printf '%s' "$HOME"`,
		// `"."` — the gate maps it to the tunnel's current remote cwd.
		// A remote POSIX absolute path here would fail the gate.
		cwd: ".",
		timeoutSec: HOME_EXEC_TIMEOUT_SEC,
		...(signal !== undefined ? { signal } : {}),
		onData: (b) => stdout.append(b),
		onStderr: (b) => stderr.append(b),
	});
	if (signal?.aborted || result.aborted) throw new Error(`execRemoteHome: host "${host}": $HOME lookup aborted`);
	if (result.timedOut) throw new Error(`execRemoteHome: host "${host}": $HOME lookup timed out after ${HOME_EXEC_TIMEOUT_SEC}s`);
	if (result.signal !== null) throw new Error(`execRemoteHome: host "${host}": $HOME lookup killed by signal ${result.signal}`);
	if (result.exitCode !== 0) {
		const detail = stderr.text();
		throw new Error(`execRemoteHome: host "${host}": $HOME lookup exited with exit code ${result.exitCode}${detail ? `: ${detail}` : ""}`);
	}
	const home = stdout.text();
	if (!isValidRemoteHome(home)) {
		const reason = home === "" ? "missing" : !home.startsWith("/") ? "non-absolute" : "multiline";
		throw new Error(`execRemoteHome: host "${host}": invalid $HOME output (${reason}): ${JSON.stringify(home)}`);
	}
	return home;
}
