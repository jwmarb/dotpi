/**
 * Tests for scripts/pi-web/endpoint.ts — the endpoint ladder (D8, spike 2).
 *
 * The ladder is pure data in / data out, so every arm is pinned on any host:
 * the Windows pipe spelling is asserted as a *string*, not produced by the
 * host's path module — which is the point of passing `platform` in.
 *
 * Table pinned here, straight from `docs/pi-web-herdr-protocol.md` §1 + §6:
 *
 *   - env wins over the lock file (source: "env");
 *   - a `pid:timestamp` lock body derives the pipe from the lock file's PATH
 *     (source: "lock") — the body itself is a liveness marker, never a name;
 *   - a malformed body, an absent file, an unset env → the CLI arm;
 *   - the `.sock` path is never handed out bare: on Windows every pipe name
 *     carries the `\\.\pipe\` prefix, exactly once.
 *
 * Run from the repo root: `bun test scripts/pi-web/endpoint.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
	HERDR_SOCKET_PATH_ENV,
	LOCK_FILE_NAME,
	NAMED_PIPE_PREFIX,
	lockFilePath,
	resolveHerdrEndpoint,
	toPipeName,
} from "./endpoint.js";

/** The env pair a Windows host has: APPDATA set, HOME irrelevant to the lock arm. */
const WIN_ENV = { APPDATA: "C:\\Users\\diept\\AppData\\Roaming" };
/** The env pair a POSIX host has. */
const POSIX_ENV = { HOME: "/home/joseph" };

describe("resolveHerdrEndpoint — the env arm", () => {
	test("HERDR_SOCKET_PATH wins, prefixed once, on Windows", () => {
		const ep = resolveHerdrEndpoint({
			env: { ...WIN_ENV, [HERDR_SOCKET_PATH_ENV]: "herdr-ctl-9f3a" },
			lockFileText: "1234:5678", // present, and still not consulted
			platform: "win32",
		});
		expect(ep).toEqual({ kind: "pipe", pipeName: "\\\\.\\pipe\\herdr-ctl-9f3a", source: "env" });
	});

	test("POSIX: the env value is the socket path verbatim (no pipe namespace)", () => {
		const ep = resolveHerdrEndpoint({ env: { [HERDR_SOCKET_PATH_ENV]: "/run/user/1000/herdr.sock" }, platform: "linux" });
		expect(ep).toEqual({ kind: "pipe", pipeName: "/run/user/1000/herdr.sock", source: "env" });
	});

	test("an empty or whitespace env value is absent, not an empty pipe", () => {
		for (const value of ["", "   ", undefined]) {
			const ep = resolveHerdrEndpoint({ env: { [HERDR_SOCKET_PATH_ENV]: value }, platform: "win32" });
			expect(ep.kind).toBe("cli");
		}
	});
});

describe("resolveHerdrEndpoint — the lock arm", () => {
	test("a pid:timestamp body derives the pipe from the lock file's PATH", () => {
		const ep = resolveHerdrEndpoint({ env: WIN_ENV, lockFileText: "4242:1765000000", platform: "win32" });
		expect(ep).toEqual({
			kind: "pipe",
			pipeName: `\\\\.\\pipe\\${WIN_ENV.APPDATA}\\herdr\\${LOCK_FILE_NAME}`,
			source: "lock",
		});
		// The pipe never IS the bare .sock path (the anti-goal spike 2 arm (c)
		// measured: connecting to it directly gives ECONNREFUSED).
		expect(ep.kind === "pipe" && ep.pipeName).not.toBe(`${WIN_ENV.APPDATA}\\herdr\\herdr.sock`);
	});

	test("the body is trimmed: a trailing newline is a write detail, not malformation", () => {
		const ep = resolveHerdrEndpoint({ env: WIN_ENV, lockFileText: "4242:1765000000\n", platform: "win32" });
		expect(ep.kind === "pipe" && ep.source).toBe("lock");
	});

	test("a body that is not pid:timestamp is no evidence → CLI", () => {
		for (const text of ["garbage", "4242", "4242:", "", "pid:timestamp", "42:1:2"]) {
			const ep = resolveHerdrEndpoint({ env: WIN_ENV, lockFileText: text, platform: "win32" });
			expect(ep.kind, `body ${JSON.stringify(text)} must fall to cli`).toBe("cli");
		}
	});

	test("an absent/unreadable lock file (null) is the CLI arm", () => {
		expect(resolveHerdrEndpoint({ env: WIN_ENV, lockFileText: null, platform: "win32" }).kind).toBe("cli");
		expect(resolveHerdrEndpoint({ env: WIN_ENV, platform: "win32" }).kind).toBe("cli");
	});

	test("a well-formed body with no resolvable lock path is the CLI arm", () => {
		// No APPDATA on win32 → the path cannot be named → the text proves nothing
		// connectable. Conservative direction: CLI, never a half-named pipe.
		expect(resolveHerdrEndpoint({ env: {}, lockFileText: "4242:1", platform: "win32" }).kind).toBe("cli");
	});
});

describe("lockFilePath", () => {
	test("win32 → %APPDATA%\\herdr\\herdr.sock", () => {
		expect(lockFilePath(WIN_ENV, "win32")).toBe("C:\\Users\\diept\\AppData\\Roaming\\herdr\\herdr.sock");
	});

	test("linux/darwin → XDG_CONFIG_HOME, else ~/.config", () => {
		expect(lockFilePath({ XDG_CONFIG_HOME: "/custom/cfg" }, "linux")).toBe("/custom/cfg/herdr/herdr.sock");
		expect(lockFilePath(POSIX_ENV, "linux")).toBe("/home/joseph/.config/herdr/herdr.sock");
		expect(lockFilePath({ XDG_CONFIG_HOME: "/x", HOME: "/h" }, "darwin")).toBe("/x/herdr/herdr.sock");
		expect(lockFilePath({}, "linux")).toBeNull();
	});

	test("the env arm's value and the lock arm's path are the same string on this host", () => {
		// Spike 2 measured arms (a) and (b) returning the *same* snapshot: the env
		// var carries the lock file's path. Pin that relation for the win32 shape.
		const appdata = "C:\\Users\\diept\\AppData\\Roaming";
		const fromLock = resolveHerdrEndpoint({ env: { APPDATA: appdata }, lockFileText: "1:2", platform: "win32" });
		const fromEnv = resolveHerdrEndpoint({ env: { APPDATA: appdata, [HERDR_SOCKET_PATH_ENV]: lockFilePath({ APPDATA: appdata }, "win32")! }, platform: "win32" });
		expect(fromLock).toEqual(fromEnv.kind === "pipe" ? { kind: "pipe", pipeName: fromEnv.pipeName, source: "lock" } : fromLock);
		expect(fromLock.kind === "pipe" && fromLock.pipeName).toBe(fromEnv.kind === "pipe" ? fromEnv.pipeName : "");
	});
});

describe("toPipeName", () => {
	test("prefixes once, on Windows; idempotent on re-resolution", () => {
		const once = toPipeName("herdr-ctl-x", "win32");
		expect(once).toBe(NAMED_PIPE_PREFIX + "herdr-ctl-x");
		expect(toPipeName(once, "win32")).toBe(once);
	});

	test("POSIX and darwin pass the value through", () => {
		expect(toPipeName("/tmp/herdr.sock", "linux")).toBe("/tmp/herdr.sock");
		expect(toPipeName("/tmp/herdr.sock", "darwin")).toBe("/tmp/herdr.sock");
	});
});
