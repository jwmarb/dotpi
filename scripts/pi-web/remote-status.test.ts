/**
 * Tests for scripts/pi-web/remote-status.ts — remote status from the
 * authoritative session-file tag and the merged tunnel states.
 *
 * Undefined recovery (absent tag, read failure, or a tag out of the tail
 * window) is `unknown/unrecoverable`, never a synthesized local status;
 * only an explicit `env: "local"` tag is local. A host with no merged
 * live row is `unknown/host-not-live`, and `down` states stay remote/down.
 *
 * Run from the repo root: `bun test scripts/pi-web/remote-status.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SESSION_ENV_CUSTOM_TYPE, SESSION_ENV_TAIL_BYTES, encodeSessionEnvTag, type SessionEnvTag } from "../../agent/extensions/lib/session-env.js";
import { TUNNEL_STATES_SCHEMA_VERSION, writeStatesFile, type StatesFile, type TunnelHostState } from "../../agent/extensions/lib/tunnel-states.js";
import { remoteStatusFor } from "./remote-status.js";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freshDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-remote-status-"));
	dirs.push(dir);
	return dir;
}

function sessionFile(tag?: SessionEnvTag, padBytes = 0): string {
	const dir = freshDir();
	const file = join(dir, "s.jsonl");
	const lines: string[] = [];
	if (tag) {
		lines.push(JSON.stringify({ type: "custom", customType: SESSION_ENV_CUSTOM_TYPE, data: encodeSessionEnvTag(tag) }));
	}
	if (padBytes > 0) lines.push("x".repeat(padBytes));
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
	return file;
}

function statesDirFor(state: TunnelHostState, env = "local"): string {
	const dir = freshDir();
	const file: StatesFile = {
		schemaVersion: TUNNEL_STATES_SCHEMA_VERSION,
		pid: process.pid, // alive by construction: readMergedTunnelStates trusts live pids
		writtenAt: "2026-12-24T00:00:00.000Z",
		env,
		states: [state],
	};
	writeStatesFile(dir, file);
	return dir;
}

const hostRow = (state: TunnelHostState["state"], extra: Partial<TunnelHostState> = {}): TunnelHostState => ({
	name: "eagle",
	remote: "agent@eagle",
	cwd: "/home/joseph",
	state,
	...extra,
});

describe("remoteStatusFor — remote hosts", () => {
	test("a pi-session-env tag plus a merged ready state returns remote/ready", () => {
		const file = sessionFile({ env: "eagle", host: "eagle", at: "2026-12-24T00:00:00.000Z" });
		const statesDir = statesDirFor(hostRow("ready", { version: "v1" }), "eagle");
		expect(remoteStatusFor(file, statesDir)).toEqual({
			kind: "remote",
			host: "eagle",
			state: "ready",
			cwd: "/home/joseph",
			version: "v1",
			liveSessions: 1,
			here: true,
		});
	});

	test("a down state stays remote/down — never rewritten to local or unknown", () => {
		const file = sessionFile({ env: "eagle", host: "eagle" });
		const statesDir = statesDirFor(hostRow("down", { detail: "tunnel down" }));
		expect(remoteStatusFor(file, statesDir)).toEqual({
			kind: "remote",
			host: "eagle",
			state: "down",
			cwd: "/home/joseph",
			detail: "tunnel down",
			liveSessions: 1,
			here: false,
		});
	});

	test("an unknown host (no merged live row) returns host-not-live", () => {
		const file = sessionFile({ env: "ghost", host: "ghost" });
		const statesDir = statesDirFor(hostRow("ready"));
		expect(remoteStatusFor(file, statesDir)).toEqual({ kind: "unknown", reason: "host-not-live" });
	});
});

describe("remoteStatusFor — undefined recovery is unknown, never local", () => {
	test("an absent tag returns unknown/unrecoverable", () => {
		expect(remoteStatusFor(sessionFile(), freshDir())).toEqual({ kind: "unknown", reason: "unrecoverable" });
	});

	test("a read failure (missing file) returns unknown/unrecoverable", () => {
		expect(remoteStatusFor(join(freshDir(), "missing.jsonl"), freshDir())).toEqual({ kind: "unknown", reason: "unrecoverable" });
	});

	test("a tag older than the tail window returns unknown/unrecoverable", () => {
		const file = sessionFile({ env: "eagle", host: "eagle" }, SESSION_ENV_TAIL_BYTES + 1024);
		expect(remoteStatusFor(file, freshDir())).toEqual({ kind: "unknown", reason: "unrecoverable" });
	});
});

describe("remoteStatusFor — only explicit local is local", () => {
	test("an explicit env:local tag returns local", () => {
		expect(remoteStatusFor(sessionFile({ env: "local", at: "2026-12-24T00:00:00.000Z" }), freshDir())).toEqual({ kind: "local" });
	});

	test("a local tag carrying legacy keeps legacy", () => {
		expect(remoteStatusFor(sessionFile({ env: "local", legacy: true }), freshDir())).toEqual({ kind: "local", legacy: true });
	});
});
