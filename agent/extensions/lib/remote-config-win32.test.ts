/**
 * win32 `resolveLsPath` regression suite — isolated on purpose.
 *
 * `mock.module` is process-wide in bun, so this file mocks `node:path`'s
 * default export to `path.win32` and `process.platform` to `win32` before
 * dynamically importing `remote-config.ts`, then restores both after the
 * suite. Run it separately:
 *
 *     bun test agent/extensions/lib/remote-config-win32.test.ts
 *
 * The config fixture uses the same values as `remote-config.test.ts`
 * (localCwd `/home/joe/pi`, agent dir `/home/joe/.pi/agent`), constructed
 * literally so `path.join` under the win32 mock cannot rewrite them.
 */
import { afterAll, describe, expect, mock, test } from "bun:test";
import type { RemoteConfig, RemoteHostConfig } from "./remote-config.js";

const realPath = await import("node:path");
const originalPlatform = process.platform;
const win32Path = realPath.win32;

mock.module("node:path", () => ({ ...realPath, default: win32Path }));
Object.defineProperty(process, "platform", { value: "win32" });

const { resolveLsPath } = await import("./remote-config.js");

afterAll(() => {
	Object.defineProperty(process, "platform", { value: originalPlatform });
	// Restore the real `node:path` module including its default export:
	// a bare `realPath` return drops the default shape other suites rely on.
	mock.module("node:path", () => ({ ...realPath, default: realPath.default }));
});

const DEVBOX: RemoteHostConfig = { name: "devbox", target: "joseph@devbox" };

const CONFIG: RemoteConfig = {
	default: "devbox",
	hosts: { devbox: DEVBOX },
	localCwd: "/home/joe/pi",
	agentDir: "/home/joe/.pi/agent",
	projectPiDir: "/home/joe/pi/.pi",
};

describe("resolveLsPath on win32", () => {
	test("a POSIX remote path under the live remote cwd stays remote", () => {
		expect(resolveLsPath(CONFIG, DEVBOX, "/srv/a/sub", undefined, "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a/sub",
		});
	});

	test("win32 tilde-backslash expands against the POSIX remote home", () => {
		expect(resolveLsPath(CONFIG, DEVBOX, "~\\sub", undefined, "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a/sub",
		});
	});

	test("a file:// URL decoded by win32 fileURLToPath stays remote under the live cwd", () => {
		// On win32 fileURLToPath yields backslash paths (`\\srv\\a`); the
		// POSIX derivation must convert them before containment, not feed
		// them raw to path.posix.normalize.
		expect(resolveLsPath(CONFIG, DEVBOX, "file:///srv/a", undefined, "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a",
		});
		expect(resolveLsPath(CONFIG, DEVBOX, "file:///srv/a/sub", undefined, "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a/sub",
		});
	});

	test("a backslash absolute path from win32 fileURLToPath stays remote under the live cwd", () => {
		// The exact shape win32 fileURLToPath produces for file:///srv/a/sub:
		// backslashes, not slashes. POSIX containment must see /srv/a/sub.
		expect(resolveLsPath(CONFIG, DEVBOX, "\\srv\\a\\sub", undefined, "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a/sub",
		});
	});

	test("nested win32 tilde-backslash expands each segment against the POSIX remote home", () => {
		expect(resolveLsPath(CONFIG, DEVBOX, "~\\sub\\child", undefined, "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a/sub/child",
		});
	});

	test("win32 relative backslashes join as POSIX segments under a remote ctx.cwd", () => {
		expect(resolveLsPath(CONFIG, DEVBOX, "sub\\child", "/srv/a", "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a/sub/child",
		});
		expect(resolveLsPath(CONFIG, DEVBOX, "sub\\child", undefined, "/srv/a", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/a/sub/child",
		});
	});

	test("win32 tilde-backslash traversal escapes the remote home loudly", () => {
		const d = resolveLsPath(CONFIG, DEVBOX, "~\\..\\x", undefined, "/srv/a", "/srv/a");
		expect(d.kind).toBe("error");
		expect((d as { message: string }).message).toContain("devbox");
	});
});
