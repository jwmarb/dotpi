/**
 * The session environment-tagging grammar (plan 2026-12-13-session-env, task 1):
 * the `pi-session-env` custom entry (the AUTHORITY, appended by pi), the
 * `.session-env.json` sidecar index in the session dir (a CACHE for fast
 * listing), the env filter, the row-token width, and the resume decision.
 * Pure module — no pi package, no TUI.
 *
 * Run from the repo root: `bun test agent/extensions/lib/session-env.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LOCAL_ENV } from "./remote-env.js";
import {
	MAX_SESSION_ENV_FILE_BYTES,
	SESSION_ENV_CUSTOM_TYPE,
	SESSION_ENV_EVENT,
	SESSION_ENV_INDEX_NAME,
	SESSION_ENV_SCHEMA_VERSION,
	SESSION_ENV_TAIL_BYTES,
	decodeSessionEnvTag,
	encodeSessionEnvTag,
	envColumnWanted,
	envOfSessionFile,
	filterSessionsByEnv,
	indexKeyFor,
	parseSessionEnvIndex,
	readSessionEnvIndex,
	recoverTagFromSessionFile,
	resumePlanFor,
	sessionEnvIndexPath,
	writeSessionEnvTag,
	type SessionEnvTag,
} from "./session-env.js";

/**
 * NTFS has no POSIX mode bits: `statSync(f).mode & 0o777` reads 0o666
 * whatever the umask, so the 0600 assertion is only checked off Windows.
 */
const MODES_ENFORCED = process.platform !== "win32";
let dir = "";
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = "";
});

function freshDir(): string {
	dir = mkdtempSync(join(tmpdir(), "pi-session-env-"));
	return dir;
}

const TAG: SessionEnvTag = { env: "dev", host: "dev", at: "2026-12-13T00:00:00.000Z" };
const LEGACY: SessionEnvTag = { env: LOCAL_ENV, at: "2026-12-13T00:00:00.000Z", legacy: true };

/** One `pi-session-env` custom entry as a JSONL line. */
function entryLine(tag: SessionEnvTag): string {
	return JSON.stringify({ type: "custom", customType: SESSION_ENV_CUSTOM_TYPE, data: encodeSessionEnvTag(tag) }) + "\n";
}

describe("the grammar's names", () => {
	test("the constants are the contract", () => {
		expect(SESSION_ENV_CUSTOM_TYPE).toBe("pi-session-env");
		expect(SESSION_ENV_INDEX_NAME).toBe(".session-env.json");
		expect(SESSION_ENV_SCHEMA_VERSION).toBe(1);
		expect(SESSION_ENV_EVENT).toBe("session-env:changed");
		expect(MAX_SESSION_ENV_FILE_BYTES).toBeGreaterThan(0);
		expect(SESSION_ENV_TAIL_BYTES).toBeGreaterThan(0);
	});

	test("sessionEnvIndexPath joins the sidecar name; indexKeyFor is the basename", () => {
		expect(sessionEnvIndexPath("/s")).toBe(join("/s", ".session-env.json"));
		expect(indexKeyFor("/s/2026-01-01T00-00-00_x.jsonl")).toBe("2026-01-01T00-00-00_x.jsonl");
	});
});

describe("encode / decode", () => {
	test("a tag round-trips through the entry data", () => {
		expect(encodeSessionEnvTag(TAG)).toEqual({ env: "dev", host: "dev", at: TAG.at });
		expect(decodeSessionEnvTag(encodeSessionEnvTag(TAG))).toEqual(TAG);
	});

	test("optional fields are omitted when absent and survive when present", () => {
		expect(encodeSessionEnvTag({ env: LOCAL_ENV, at: "t" })).toEqual({ env: LOCAL_ENV, at: "t" });
		expect(decodeSessionEnvTag({ env: LOCAL_ENV, at: "t" })).toEqual({ env: LOCAL_ENV, at: "t" });
		expect(decodeSessionEnvTag({ env: LOCAL_ENV, at: "t", legacy: true })).toEqual({ env: LOCAL_ENV, at: "t", legacy: true });
	});

	test("malformed data decodes to undefined; unknown fields are ignored", () => {
		expect(decodeSessionEnvTag(undefined)).toBeUndefined();
		expect(decodeSessionEnvTag("dev")).toBeUndefined();
		expect(decodeSessionEnvTag([])).toBeUndefined();
		expect(decodeSessionEnvTag({ env: "", at: "t" })).toBeUndefined();
		expect(decodeSessionEnvTag({ env: 5, at: "t" })).toBeUndefined();
		expect(decodeSessionEnvTag({ env: "dev", at: "t", extra: 1 })).toEqual({ env: "dev", at: "t" });
	});
});

describe("parseSessionEnvIndex — load-safe, never throws", () => {
	const empty = { version: SESSION_ENV_SCHEMA_VERSION, sessions: {} };

	test("garbage, empty text and non-objects are empty", () => {
		expect(parseSessionEnvIndex("not json")).toEqual(empty);
		expect(parseSessionEnvIndex("")).toEqual(empty);
		expect(parseSessionEnvIndex("[]")).toEqual(empty);
		expect(parseSessionEnvIndex("null")).toEqual(empty);
		expect(parseSessionEnvIndex('"dev"')).toEqual(empty);
	});

	test("an unknown schema version is empty", () => {
		expect(parseSessionEnvIndex(JSON.stringify({ version: 2, sessions: {} }))).toEqual(empty);
		expect(parseSessionEnvIndex(JSON.stringify({ version: 0, sessions: {} }))).toEqual(empty);
		expect(parseSessionEnvIndex(JSON.stringify({ sessions: {} }))).toEqual(empty);
	});

	test("a valid index parses; invalid rows are dropped, valid ones kept", () => {
		const text = JSON.stringify({
			version: 1,
			sessions: {
				"a.jsonl": { env: "dev", at: "t" },
				"b.jsonl": { env: LOCAL_ENV, at: "t", legacy: true },
				"bad.jsonl": { env: "" },
			},
		});
		expect(parseSessionEnvIndex(text)).toEqual({
			version: 1,
			sessions: {
				"a.jsonl": { env: "dev", at: "t" },
				"b.jsonl": { env: LOCAL_ENV, at: "t", legacy: true },
			},
		});
	});

	test("a non-object sessions field is empty", () => {
		expect(parseSessionEnvIndex(JSON.stringify({ version: 1, sessions: [] }))).toEqual(empty);
		expect(parseSessionEnvIndex(JSON.stringify({ version: 1 }))).toEqual(empty);
	});
});

describe("readSessionEnvIndex", () => {
	test("a missing file is empty; a valid file parses", () => {
		const d = freshDir();
		expect(readSessionEnvIndex(d)).toEqual({ version: SESSION_ENV_SCHEMA_VERSION, sessions: {} });
		writeFileSync(sessionEnvIndexPath(d), JSON.stringify({ version: 1, sessions: { "a.jsonl": { env: "dev", at: "t" } } }));
		expect(readSessionEnvIndex(d).sessions["a.jsonl"]).toEqual({ env: "dev", at: "t" });
	});

	test("an oversize file is refused, not parsed", () => {
		const d = freshDir();
		writeFileSync(sessionEnvIndexPath(d), "x".repeat(MAX_SESSION_ENV_FILE_BYTES + 1));
		expect(readSessionEnvIndex(d)).toEqual({ version: SESSION_ENV_SCHEMA_VERSION, sessions: {} });
	});
});

describe("writeSessionEnvTag", () => {
	test("writes the index atomically at mode 0600 with no tmp litter", () => {
		const d = freshDir();
		writeSessionEnvTag(d, "a.jsonl", TAG, ["a.jsonl"]);
		writeSessionEnvTag(d, "b.jsonl", LEGACY, ["a.jsonl", "b.jsonl"]);
		const file = sessionEnvIndexPath(d);
		expect(existsSync(file)).toBe(true);
	// NTFS: `mode & 0o777` is 0o666 regardless of the write's mode bits.
	if (MODES_ENFORCED) expect(statSync(file).mode & 0o777).toBe(0o600);
		const index = readSessionEnvIndex(d);
		expect(index.sessions["a.jsonl"]).toEqual(TAG);
		expect(index.sessions["b.jsonl"]).toEqual(LEGACY);
		expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
	});

	test("prunes dead keys via liveKeys; the row being written is never its own dead key", () => {
		const d = freshDir();
		writeSessionEnvTag(d, "a.jsonl", TAG, ["a.jsonl"]);
		writeSessionEnvTag(d, "b.jsonl", LEGACY, ["a.jsonl", "b.jsonl"]);
		// liveKeys omits a and b: they are pruned, c (being written) survives.
		writeSessionEnvTag(d, "c.jsonl", TAG, []);
		const pruned = readSessionEnvIndex(d);
		expect(pruned.sessions["c.jsonl"]).toEqual(TAG);
		expect(pruned.sessions["a.jsonl"]).toBeUndefined();
		expect(pruned.sessions["b.jsonl"]).toBeUndefined();
	});

	test("a write failure does not throw — the sidecar is a cache", () => {
		expect(() => writeSessionEnvTag(join(freshDir(), "no", "such", "dir"), "a.jsonl", TAG, ["a.jsonl"])).not.toThrow();
	});
});

describe("envOfSessionFile", () => {
	test("the index row when present, else legacy local", () => {
		const tags = { "a.jsonl": TAG };
		expect(envOfSessionFile("/s/a.jsonl", tags)).toEqual(TAG);
		expect(envOfSessionFile("/s/missing.jsonl", tags)).toEqual({ env: LOCAL_ENV, legacy: true });
	});
});

describe("recoverTagFromSessionFile", () => {
	test("the last pi-session-env entry in the tail wins (last touch)", () => {
		const d = freshDir();
		const file = join(d, "s.jsonl");
		writeFileSync(file, entryLine({ env: "dev", at: "t1" }) + entryLine({ env: "prod", at: "t2" }));
		expect(recoverTagFromSessionFile(file)).toEqual({ env: "prod", at: "t2" });
	});

	test("foreign entries and corrupt lines are skipped, not fatal", () => {
		const d = freshDir();
		const file = join(d, "s.jsonl");
		writeFileSync(
			file,
			JSON.stringify({ type: "message" }) + "\n" +
				JSON.stringify({ type: "custom", customType: "other", data: { env: "x", at: "t" } }) + "\n" +
				"{broken\n" +
				entryLine({ env: "dev", at: "t3" }),
		);
		expect(recoverTagFromSessionFile(file)).toEqual({ env: "dev", at: "t3" });
	});

	test("no entry, and a missing file, are undefined", () => {
		const d = freshDir();
		const file = join(d, "s.jsonl");
		writeFileSync(file, JSON.stringify({ type: "message" }) + "\n");
		expect(recoverTagFromSessionFile(file)).toBeUndefined();
		expect(recoverTagFromSessionFile(join(d, "nope.jsonl"))).toBeUndefined();
	});

	test("reads only the tail: a tag before the window is not recovered", () => {
		const d = freshDir();
		const file = join(d, "s.jsonl");
		// Pad past the window, then the tag: the tag is inside the window.
		const pad = "x".repeat(SESSION_ENV_TAIL_BYTES + 1000) + "\n";
		writeFileSync(file, pad + entryLine({ env: "dev", at: "t" }));
		expect(recoverTagFromSessionFile(file)).toEqual({ env: "dev", at: "t" });
		// The tag only before the window: not recovered.
		writeFileSync(file, entryLine({ env: "dev", at: "old" }) + pad);
		expect(recoverTagFromSessionFile(file)).toBeUndefined();
	});
});

describe("filterSessionsByEnv", () => {
	test("keeps the environment's sessions; a missing row is legacy local", () => {
		const sessions = [{ path: "/s/local.jsonl" }, { path: "/s/dev.jsonl" }, { path: "/s/untagged.jsonl" }];
		const tags = { "local.jsonl": { env: LOCAL_ENV, at: "t" }, "dev.jsonl": { env: "dev", at: "t" } };
		expect(filterSessionsByEnv(sessions, tags, LOCAL_ENV).map((s) => s.path)).toEqual([
			"/s/local.jsonl",
			"/s/untagged.jsonl",
		]);
		expect(filterSessionsByEnv(sessions, tags, "dev").map((s) => s.path)).toEqual(["/s/dev.jsonl"]);
	});
});

describe("envColumnWanted", () => {
	test("false when every tag is local, true when any is not", () => {
		expect(envColumnWanted({})).toBe(false);
		expect(envColumnWanted({ "a.jsonl": { env: LOCAL_ENV, at: "t", legacy: true } })).toBe(false);
		expect(envColumnWanted({ "a.jsonl": { env: "dev", at: "t" } })).toBe(true);
	});
});

describe("resumePlanFor", () => {
	test("the same environment resumes in place", () => {
		expect(resumePlanFor({ env: "dev", at: "t" }, "dev", [LOCAL_ENV, "dev", "prod"])).toEqual({ action: "resume" });
		expect(resumePlanFor(undefined, LOCAL_ENV, [LOCAL_ENV, "dev", "prod"])).toEqual({ action: "resume" });
	});

	test("a known environment different from the current one switches then resumes", () => {
		expect(resumePlanFor({ env: "dev", at: "t" }, LOCAL_ENV, [LOCAL_ENV, "dev", "prod"])).toEqual({
			action: "switch-then-resume",
			env: "dev",
		});
	});

	test("no tag with a remote current environment switches then resumes to local", () => {
		expect(resumePlanFor(undefined, "dev", [LOCAL_ENV, "dev", "prod"])).toEqual({
			action: "switch-then-resume",
			env: LOCAL_ENV,
		});
	});

	test("an unknown environment asks; no config makes every tag unknown", () => {
		expect(resumePlanFor({ env: "ghost", at: "t" }, LOCAL_ENV, [LOCAL_ENV, "dev"])).toEqual({
			action: "ask",
			env: "ghost",
		});
		expect(resumePlanFor({ env: "dev", at: "t" }, LOCAL_ENV, [])).toEqual({ action: "ask", env: "dev" });
		// But a missing tag is still local — the unconfigured install resumes as today.
		expect(resumePlanFor(undefined, LOCAL_ENV, [])).toEqual({ action: "resume" });
	});
});