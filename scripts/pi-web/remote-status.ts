/**
 * remote-status — a session's remote status from the existing policy seams.
 *
 * The authoritative tag is `recoverTagFromSessionFile` (the last
 * `pi-session-env` entry in the session file's tail); the tunnel state is
 * `readMergedTunnelStates`. Undefined recovery — absent tag, read failure,
 * or a tag older than the tail window, which the caller cannot tell apart —
 * is `unknown/unrecoverable`, never a synthesized local status: only an
 * explicit `env: "local"` tag is local. A tagged host with no merged live
 * row is `unknown/host-not-live`; a merged `down` state stays remote/down.
 *
 * @module scripts/pi-web/remote-status
 */
import { LOCAL_ENV } from "../../agent/extensions/lib/remote-env.js";
import { recoverTagFromSessionFile } from "../../agent/extensions/lib/session-env.js";
import { readMergedTunnelStates, tunnelStatesDir, type TunnelStateName } from "../../agent/extensions/lib/tunnel-states.js";

export type RemoteStatus =
	| { kind: "local"; legacy?: boolean }
	| { kind: "remote"; host: string; state: TunnelStateName; cwd?: string; detail?: string; version?: string; liveSessions: number; here: boolean }
	| { kind: "unknown"; reason: "unrecoverable" | "host-not-live" };

export function remoteStatusFor(sessionPath: string, statesDir?: string): RemoteStatus {
	const tag = recoverTagFromSessionFile(sessionPath);
	if (!tag) return { kind: "unknown", reason: "unrecoverable" };
	if (tag.env === LOCAL_ENV) {
		return tag.legacy ? { kind: "local", legacy: true } : { kind: "local" };
	}
	const host = tag.host ?? tag.env;
	if (!host) return { kind: "unknown", reason: "unrecoverable" };
	const merged = readMergedTunnelStates(statesDir ?? tunnelStatesDir()).find((row) => row.name === host);
	if (!merged) return { kind: "unknown", reason: "host-not-live" };
	return {
		kind: "remote",
		host,
		state: merged.state,
		...(merged.cwd === undefined ? {} : { cwd: merged.cwd }),
		...(merged.detail === undefined ? {} : { detail: merged.detail }),
		...(merged.version === undefined ? {} : { version: merged.version }),
		liveSessions: merged.liveSessions,
		here: merged.here,
	};
}
