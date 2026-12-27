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
	mock.module("node:path", () => realPath);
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
});
