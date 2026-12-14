import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	backfillSessionEnvIndex,
	envTokenCell,
	FIRST_MESSAGE_MAX_CHARS,
	formatSessionDate,
	normalizePreview,
	sessionsTitleText,
	tagLiveSessionEnv,
	truncatePreview,
} from "../sessions.js";
import { remoteConfig, setTunnelDepsForTesting } from "./remote-tunnel.js";
import { readSessionEnvIndex, SESSION_ENV_CUSTOM_TYPE, writeSessionEnvTag } from "./session-env.js";
import { LOCAL_ENV } from "./remote-env.js";

describe("normalizePreview", () => {
	test("strips control characters and collapses whitespace", () => {
		expect(normalizePreview("line1\nline2\ttab\x01ctrl  double")).toBe(
			"line1 line2 tab ctrl double",
		);
	});

	test("returns empty string for all-control input", () => {
		expect(normalizePreview("\n\t\x01\x00")).toBe("");
	});

	test("trims leading and trailing whitespace", () => {
		expect(normalizePreview("  hello  ")).toBe("hello");
	});
});

describe("truncatePreview", () => {
	test("leaves short text unchanged", () => {
		expect(truncatePreview("short")).toBe("short");
	});

	test("keeps text at exactly the cap unchanged", () => {
		const text = "a".repeat(FIRST_MESSAGE_MAX_CHARS);
		expect(truncatePreview(text)).toBe(text);
	});

	test("truncates text over the cap and appends an ellipsis", () => {
		const text = "a".repeat(FIRST_MESSAGE_MAX_CHARS + 1);
		const out = truncatePreview(text);
		expect(out.length).toBe(FIRST_MESSAGE_MAX_CHARS + 1); // cap + "…"
		expect(out.endsWith("…")).toBe(true);
		expect(out.slice(0, FIRST_MESSAGE_MAX_CHARS)).toBe("a".repeat(FIRST_MESSAGE_MAX_CHARS));
	});
});

describe("formatSessionDate", () => {
	test("formats the current year without a year suffix", () => {
		const year = new Date().getFullYear();
		expect(formatSessionDate(new Date(year, 8, 21, 9, 5))).toBe("Sep 21 09:05");
	});

	test("formats other years with a two-digit year suffix", () => {
		expect(formatSessionDate(new Date(2025, 3, 14, 8, 7))).toBe("Apr 14 '25 08:07");
	});

	test("pads single-digit days", () => {
		const year = new Date().getFullYear();
		expect(formatSessionDate(new Date(year, 0, 5, 3, 2))).toBe("Jan 05 03:02");
	});
});

// ---------------------------------------------------------------------------
// tagLiveSessionEnv — the environment tag's writer (plan 2026-12-13-session-env, task 2)
// ---------------------------------------------------------------------------

describe("tagLiveSessionEnv", () => {
	let root = "";
	let savedAgentDir: string | undefined;
	let savedRemoteCwd: string | undefined;
	let savedRemoteEnv: string | undefined;

	afterEach(() => {
		setTunnelDepsForTesting(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
		else process.env.PI_REMOTE_CWD = savedRemoteCwd;
		if (savedRemoteEnv === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = savedRemoteEnv;
		if (root) rmSync(root, { recursive: true, force: true });
		root = "";
	});

	/**
	 * Isolate the config: PI_CODING_AGENT_DIR points at a temp agent dir (the
	 * global settings come from there, never the real install) and the tunnel
	 * deps' cwd at a temp project. `settings` is the agent dir's settings.json.
	 */
	function isolate(settings: Record<string, unknown> | undefined): { sessionDir: string } {
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		savedRemoteCwd = process.env.PI_REMOTE_CWD;
		savedRemoteEnv = process.env.PI_REMOTE_ENV;
		delete process.env.PI_REMOTE_CWD;
		delete process.env.PI_REMOTE_ENV;
		root = mkdtempSync(join(tmpdir(), "pi-sessions-tag-"));
		const agentDir = join(root, "agent");
		const project = join(root, "proj");
		const sessionDir = join(root, "sessions");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		if (settings !== undefined) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		setTunnelDepsForTesting({ cwd: project });
		return { sessionDir };
	}

	/** A fake extension context over a session dir; `appended` records the entry calls. */
	function fakeCtx(
		sessionDir: string,
		sessionFile: string | undefined,
		appended: Array<{ customType: string; data: unknown }>,
		withAppend = true,
	): ExtensionContext {
		const sm: Record<string, unknown> = {
			getSessionFile: () => sessionFile,
			getSessionDir: () => sessionDir,
		};
		if (withAppend) {
			sm.appendCustomEntry = (customType: string, data: unknown): string => {
				appended.push({ customType, data });
				return "entry-id";
			};
		}
		return { sessionManager: sm } as unknown as ExtensionContext;
	}

	test("INERT without a remoteAgent config: no entry, no sidecar", () => {
		const { sessionDir } = isolate(undefined); // no settings key at all
		expect(remoteConfig()).toBeUndefined();
		const appended: Array<{ customType: string; data: unknown }> = [];
		tagLiveSessionEnv(fakeCtx(sessionDir, join(sessionDir, "s.jsonl"), appended), "local", undefined);
		expect(appended).toEqual([]);
		expect(readSessionEnvIndex(sessionDir).sessions).toEqual({});
	});

	test("configured: appends the pi-session-env entry and writes the sidecar row", () => {
		const { sessionDir } = isolate({ remoteAgent: ["u@dev"] });
		expect(remoteConfig()).toBeDefined();
		const appended: Array<{ customType: string; data: unknown }> = [];
		tagLiveSessionEnv(fakeCtx(sessionDir, join(sessionDir, "s.jsonl"), appended), "dev", "dev");
		expect(appended).toHaveLength(1);
		expect(appended[0]!.customType).toBe("pi-session-env");
		expect(appended[0]!.data).toEqual({ env: "dev", host: "dev", at: expect.any(String) });
		expect(readSessionEnvIndex(sessionDir).sessions["s.jsonl"]).toEqual({ env: "dev", host: "dev", at: expect.any(String) });
	});

	test("the typeof guard: a session manager without appendCustomEntry does not throw, the row is still written", () => {
		const { sessionDir } = isolate({ remoteAgent: ["u@dev"] });
		expect(() => tagLiveSessionEnv(fakeCtx(sessionDir, join(sessionDir, "s.jsonl"), [], false), "dev", undefined)).not.toThrow();
		expect(readSessionEnvIndex(sessionDir).sessions["s.jsonl"]).toEqual({ env: "dev", at: expect.any(String) });
	});

	test("a session with no file yet (never chatted) writes no row — the entry lands with the first message", () => {
		const { sessionDir } = isolate({ remoteAgent: ["u@dev"] });
		const appended: Array<{ customType: string; data: unknown }> = [];
		// getSessionFile() undefined: the --no-session / never-persisted shape.
		tagLiveSessionEnv(fakeCtx(sessionDir, undefined, appended), "dev", "dev");
		// The entry is still appended (it buffers; it lands with the first message).
		expect(appended).toHaveLength(1);
		// But no row: there is no key to cache.
		expect(readSessionEnvIndex(sessionDir).sessions).toEqual({});
	});
});

describe("envTokenCell", () => {
	test("the row token is the environment's name", () => {
		expect(envTokenCell({ env: LOCAL_ENV, at: "t" })).toBe("local");
		expect(envTokenCell({ env: "dev", host: "dev", at: "t" })).toBe("dev");
		// A legacy session is local — the token reads local, like a tagged one.
		expect(envTokenCell({ env: LOCAL_ENV, at: "t", legacy: true })).toBe("local");
	});
});

describe("sessionsTitleText", () => {
	test("no environment context: byte-identical to the pre-feature title", () => {
		expect(sessionsTitleText(3, 3, LOCAL_ENV, false, false, false)).toBe("Sessions (3)");
		expect(sessionsTitleText(2, 5, LOCAL_ENV, false, false, true)).toBe("Sessions (2/5)");
	});
	test("an environment context names the scope — the current environment, or all", () => {
		expect(sessionsTitleText(3, 5, LOCAL_ENV, false, true, false)).toBe("Sessions — local (3/5)");
		expect(sessionsTitleText(3, 5, "dev", false, true, false)).toBe("Sessions — dev (3/5)");
		expect(sessionsTitleText(5, 5, "dev", true, true, false)).toBe("Sessions — all (5)");
		expect(sessionsTitleText(2, 5, "dev", true, true, true)).toBe("Sessions — all (2/5)");
	});
});

describe("backfillSessionEnvIndex", () => {
	let dir = "";
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = "";
	});

	test("recovers a tagged session's entry; an untagged file is legacy local", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-sessions-backfill-"));
		const entry = JSON.stringify({ type: "custom", customType: SESSION_ENV_CUSTOM_TYPE, data: { env: "dev", at: "t" } }) + "\n";
		const tagged = join(dir, "tagged.jsonl");
		writeFileSync(tagged, JSON.stringify({ type: "message" }) + "\n" + entry);
		const untagged = join(dir, "untagged.jsonl");
		writeFileSync(untagged, JSON.stringify({ type: "message" }) + "\n");
		backfillSessionEnvIndex(dir, [{ path: tagged }, { path: untagged }]);
		const index = readSessionEnvIndex(dir);
		expect(index.sessions["tagged.jsonl"]).toEqual({ env: "dev", at: "t" });
		expect(index.sessions["untagged.jsonl"]).toEqual({ env: LOCAL_ENV, legacy: true });
	});

	test("an existing row is left alone — the backfill only fills misses", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-sessions-backfill-"));
		writeSessionEnvTag(dir, "a.jsonl", { env: "prod", at: "old" }, ["a.jsonl"]);
		const file = join(dir, "a.jsonl");
		writeFileSync(file, JSON.stringify({ type: "custom", customType: SESSION_ENV_CUSTOM_TYPE, data: { env: "dev", at: "new" } }) + "\n");
		backfillSessionEnvIndex(dir, [{ path: file }]);
		expect(readSessionEnvIndex(dir).sessions["a.jsonl"]).toEqual({ env: "prod", at: "old" });
	});
});
