/**
 * Root session identity: the `PI_SUBAGENT_ROOT_SESSION_ID` stamp that lets a
 * herdr record name the root pi session that owns its async work.
 *
 * The identity grammar mirrors pi's `assertValidSessionId` exactly. The
 * SessionManager tests below use a real `SessionManager` (in a temp dir) so
 * the `/new` / `/fork` / reopen claims are about pi's actual behaviour, not
 * about this module's opinion of it.
 *
 * Run from the repo root: `bun test agent/extensions/lib/session-identity.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";

import {
	isSessionId,
	ROOT_SESSION_ENV,
	rootSessionIdForProcess,
	syncRootSessionForSessionStart,
} from "./session-identity.js";

let dir = "";
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = "";
});

function freshDir(): string {
	dir = mkdtempSync(join(tmpdir(), "pi-session-identity-"));
	return dir;
}

describe("the identity grammar", () => {
	test("the env var name is the contract", () => {
		expect(ROOT_SESSION_ENV).toBe("PI_SUBAGENT_ROOT_SESSION_ID");
	});

	test("isSessionId accepts pi's session id shape", () => {
		expect(isSessionId("a")).toBe(true);
		expect(isSessionId("abc123")).toBe(true);
		expect(isSessionId("0192f0c8-7a1b-4c2d-9e3f-0123456789ab")).toBe(true);
		expect(isSessionId("a.b_c-d9")).toBe(true);
		expect(isSessionId("AB")).toBe(true);
	});

	test("isSessionId rejects anything pi would reject", () => {
		expect(isSessionId("")).toBe(false);
		expect(isSessionId("-abc")).toBe(false);
		expect(isSessionId("abc-")).toBe(false);
		expect(isSessionId(".abc")).toBe(false);
		expect(isSessionId("a..")).toBe(false);
		expect(isSessionId("a b")).toBe(false);
		expect(isSessionId("a/b")).toBe(false);
		expect(isSessionId("a:b")).toBe(false);
		expect(isSessionId(42)).toBe(false);
		expect(isSessionId(null)).toBe(false);
		expect(isSessionId(undefined)).toBe(false);
		expect(isSessionId({})).toBe(false);
	});
});

describe("rootSessionIdForProcess", () => {
	test("a root process prefers a valid current session id over the inherited value", () => {
		const env = { [ROOT_SESSION_ENV]: "inherited-root" } as NodeJS.ProcessEnv;
		expect(rootSessionIdForProcess(env, "current-root")).toBe("current-root");
	});

	test("a root process uses the inherited value only when no current id is available", () => {
		const env = { [ROOT_SESSION_ENV]: "inherited-root" } as NodeJS.ProcessEnv;
		expect(rootSessionIdForProcess(env)).toBe("inherited-root");
		expect(rootSessionIdForProcess(env, undefined)).toBe("inherited-root");
	});

	test("a root process falls back to the inherited value when the current id is unusable", () => {
		const env = { [ROOT_SESSION_ENV]: "inherited-root" } as NodeJS.ProcessEnv;
		expect(rootSessionIdForProcess(env, "bad id!")).toBe("inherited-root");
		expect(rootSessionIdForProcess(env, "")).toBe("inherited-root");
	});

	test("a root process yields nothing when neither current nor inherited id is valid", () => {
		expect(rootSessionIdForProcess({} as NodeJS.ProcessEnv, "bad id!")).toBeUndefined();
		expect(
			rootSessionIdForProcess({ [ROOT_SESSION_ENV]: "bad id!" } as NodeJS.ProcessEnv, "also bad!"),
		).toBeUndefined();
		expect(rootSessionIdForProcess({} as NodeJS.ProcessEnv)).toBeUndefined();
	});

	test("a nested process uses only a valid inherited root id", () => {
		const env = {
			PI_SUBAGENT_RUN_ID: "sub-1a2b",
			[ROOT_SESSION_ENV]: "root-aaa",
		} as NodeJS.ProcessEnv;
		// The child's own session id is not the root's, whatever it is.
		expect(rootSessionIdForProcess(env, "child-session")).toBe("root-aaa");
		expect(rootSessionIdForProcess(env, "sub-1a2b")).toBe("root-aaa");
	});

	test("a nested process never substitutes its own run id or session id", () => {
		const env = { PI_SUBAGENT_RUN_ID: "sub-1a2b" } as NodeJS.ProcessEnv;
		expect(rootSessionIdForProcess(env, "child-session")).toBeUndefined();
		const malformed = {
			PI_SUBAGENT_RUN_ID: "sub-1a2b",
			[ROOT_SESSION_ENV]: "bad id!",
		} as NodeJS.ProcessEnv;
		expect(rootSessionIdForProcess(malformed, "child-session")).toBeUndefined();
	});

	test("an empty PI_SUBAGENT_RUN_ID is a root process", () => {
		const env = {
			PI_SUBAGENT_RUN_ID: "",
			[ROOT_SESSION_ENV]: "inherited-root",
		} as NodeJS.ProcessEnv;
		expect(rootSessionIdForProcess(env, "current-root")).toBe("current-root");
	});
});

describe("syncRootSessionForSessionStart", () => {
	const rootEnv = (seed: Record<string, string> = {}): NodeJS.ProcessEnv => seed as NodeJS.ProcessEnv;
	const nestedEnv = (seed: Record<string, string> = {}): NodeJS.ProcessEnv =>
		({ PI_SUBAGENT_RUN_ID: "sub-1a2b", ...seed }) as NodeJS.ProcessEnv;

	test("a root process stamps the current id on startup, new, resume, and fork", () => {
		for (const reason of ["startup", "new", "resume", "fork"] as const) {
			const env = rootEnv({ [ROOT_SESSION_ENV]: "stale-root" });
			syncRootSessionForSessionStart({ env, reason, sessionId: "root-1" });
			expect(env[ROOT_SESSION_ENV]).toBe("root-1");
		}
	});

	test("a root process corrects a missing or different id on reload", () => {
		const missing = rootEnv();
		syncRootSessionForSessionStart({ env: missing, reason: "reload", sessionId: "root-1" });
		expect(missing[ROOT_SESSION_ENV]).toBe("root-1");

		const different = rootEnv({ [ROOT_SESSION_ENV]: "old-root" });
		syncRootSessionForSessionStart({ env: different, reason: "reload", sessionId: "root-1" });
		expect(different[ROOT_SESSION_ENV]).toBe("root-1");
	});

	test("a root process with an invalid or missing current id leaves the env unchanged", () => {
		for (const sessionId of [undefined, "", "bad id!"] as const) {
			const env = rootEnv({ [ROOT_SESSION_ENV]: "kept-root" });
			syncRootSessionForSessionStart({ env, reason: "new", sessionId });
			expect(env[ROOT_SESSION_ENV]).toBe("kept-root");
		}
	});

	test("a nested process retains the inherited id on startup and reload", () => {
		for (const reason of ["startup", "reload"] as const) {
			const env = nestedEnv({ [ROOT_SESSION_ENV]: "root-aaa" });
			syncRootSessionForSessionStart({ env, reason, sessionId: "child-session" });
			expect(env[ROOT_SESSION_ENV]).toBe("root-aaa");
		}
	});

	test("a nested process retains the inherited id on a same-file resume", () => {
		const env = nestedEnv({ [ROOT_SESSION_ENV]: "root-aaa" });
		syncRootSessionForSessionStart({
			env,
			reason: "resume",
			sessionId: "child-session",
			sessionFile: "/sessions/same.jsonl",
			previousSessionFile: "/sessions/same.jsonl",
		});
		expect(env[ROOT_SESSION_ENV]).toBe("root-aaa");
	});

	test("a nested process stamps the new current id on a different-file resume, new, and fork", () => {
		const resumed = nestedEnv({ [ROOT_SESSION_ENV]: "root-aaa" });
		syncRootSessionForSessionStart({
			env: resumed,
			reason: "resume",
			sessionId: "new-root",
			sessionFile: "/sessions/new.jsonl",
			previousSessionFile: "/sessions/old.jsonl",
		});
		expect(resumed[ROOT_SESSION_ENV]).toBe("new-root");

		for (const reason of ["new", "fork"] as const) {
			const env = nestedEnv({ [ROOT_SESSION_ENV]: "root-aaa" });
			syncRootSessionForSessionStart({ env, reason, sessionId: "new-root" });
			expect(env[ROOT_SESSION_ENV]).toBe("new-root");
		}
	});

	test("a nested process without file evidence on resume retains the inherited id", () => {
		const env = nestedEnv({ [ROOT_SESSION_ENV]: "root-aaa" });
		syncRootSessionForSessionStart({ env, reason: "resume", sessionId: "child-session" });
		expect(env[ROOT_SESSION_ENV]).toBe("root-aaa");
	});

	test("a nested process with no inherited id does not stamp its own on startup", () => {
		const env = nestedEnv();
		syncRootSessionForSessionStart({ env, reason: "startup", sessionId: "child-session" });
		expect(env[ROOT_SESSION_ENV]).toBeUndefined();
	});

	test("a nested process with an invalid current id leaves the env unchanged on new", () => {
		const env = nestedEnv({ [ROOT_SESSION_ENV]: "root-aaa" });
		syncRootSessionForSessionStart({ env, reason: "new", sessionId: "bad id!" });
		expect(env[ROOT_SESSION_ENV]).toBe("root-aaa");
	});
});

describe("pi SessionManager id behaviour (real)", () => {
	test("/new mints a different id and file; reopening the same file preserves its id", () => {
		const base = freshDir();
		const project = join(base, "proj");
		const sessionDir = join(base, "sessions");
		const sm = SessionManager.create(project, sessionDir);
		sm.appendMessage({ role: "user", content: "first session", timestamp: Date.now() });
		const firstId = sm.getSessionId();
		const firstFile = sm.getSessionFile();
		expect(firstId).toBeTruthy();
		expect(firstFile).toBeTruthy();

		sm.newSession();
		expect(sm.getSessionId()).not.toBe(firstId);
		expect(sm.getSessionFile()).not.toBe(firstFile);

		const reopened = SessionManager.open(firstFile!);
		expect(reopened.getSessionId()).toBe(firstId);
		expect(reopened.getSessionFile()).toBe(firstFile);
	});

	test("/fork (createBranchedSession) mints a different id and file", () => {
		const base = freshDir();
		const project = join(base, "proj");
		const sessionDir = join(base, "sessions");
		const sm = SessionManager.create(project, sessionDir);
		sm.appendMessage({ role: "user", content: "branch me", timestamp: Date.now() });
		const leafId = sm.getLeafId();
		expect(leafId).toBeTruthy();
		const firstId = sm.getSessionId();
		const firstFile = sm.getSessionFile();

		const branchedFile = sm.createBranchedSession(leafId!);
		expect(sm.getSessionId()).not.toBe(firstId);
		expect(branchedFile).toBeDefined();
		expect(branchedFile).not.toBe(firstFile);
	});
});
