import { describe, expect, test } from "bun:test";
import { win32TreeKill, type KillableChild } from "./win32-kill.js";

/** A child that records every kill it receives — nothing else happens to it. */
function fakeChild(pid: number | undefined): { child: KillableChild; kills: (string | number | undefined)[] } {
	const kills: (string | number | undefined)[] = [];
	return { child: { pid, kill: (signal: string | number | undefined): void => { kills.push(signal); } }, kills };
}

/** A spawn that records its calls and exposes the listeners it was handed. */
function fakeSpawn(throwOnSpawn: boolean): {
	spawnFn: (cmd: string, args: string[], opts: { stdio: string; windowsHide: boolean }) => { on(event: string, cb: (code?: number) => void): void };
	calls: { cmd: string; args: string[]; opts: { stdio: string; windowsHide: boolean } }[];
	listeners: Record<string, ((code?: number) => void)[]>;
} {
	const calls: { cmd: string; args: string[]; opts: { stdio: string; windowsHide: boolean } }[] = [];
	const listeners: Record<string, ((code?: number) => void)[]> = { error: [], exit: [] };
	const spawnFn = (cmd: string, args: string[], opts: { stdio: string; windowsHide: boolean }): { on(event: string, cb: (code?: number) => void): void } => {
		if (throwOnSpawn) throw new Error("spawn ENOENT");
		calls.push({ cmd, args, opts });
		return {
			on(event: string, cb: (code?: number) => void): void {
				(listeners[event] ??= []).push(cb);
			},
		};
	};
	return { spawnFn, calls, listeners };
}

describe("win32TreeKill", () => {
	test("win32 with a pid: fires taskkill /F /T on the child's pid and claims the kill", () => {
		const { child, kills } = fakeChild(4321);
		const fx = fakeSpawn(false);
		expect(win32TreeKill(child, "SIGTERM", "win32", fx.spawnFn)).toBe(true);
		expect(fx.calls).toHaveLength(1);
		expect(fx.calls[0]!.cmd).toBe("taskkill");
		expect(fx.calls[0]!.args).toEqual(["/F", "/T", "/PID", "4321"]);
		expect(fx.calls[0]!.opts).toEqual({ stdio: "ignore", windowsHide: true });
		expect(kills).toEqual([]); // the direct child waits for taskkill's verdict
	});

	test("win32, exit code 0: taskkill found the tree — no fallback kill", () => {
		const { child, kills } = fakeChild(4321);
		const fx = fakeSpawn(false);
		win32TreeKill(child, "SIGTERM", "win32", fx.spawnFn);
		for (const cb of fx.listeners.exit!) cb(0);
		expect(kills).toEqual([]);
	});

	test("win32, exit code 1: taskkill missed the tree — the direct child is the fallback", () => {
		const { child, kills } = fakeChild(4321);
		const fx = fakeSpawn(false);
		win32TreeKill(child, "SIGTERM", "win32", fx.spawnFn);
		for (const cb of fx.listeners.exit!) cb(1);
		expect(kills).toEqual(["SIGTERM"]);
	});

	test("win32, exit without a code (signal kill): the fallback fires too", () => {
		const { child, kills } = fakeChild(4321);
		const fx = fakeSpawn(false);
		win32TreeKill(child, "SIGTERM", "win32", fx.spawnFn);
		for (const cb of fx.listeners.exit!) cb(undefined);
		expect(kills).toEqual(["SIGTERM"]);
	});

	test("win32, spawn error: the 'error' listener is mandatory and falls back", () => {
		const { child, kills } = fakeChild(4321);
		const fx = fakeSpawn(false);
		win32TreeKill(child, "SIGTERM", "win32", fx.spawnFn);
		expect(fx.listeners.error).toHaveLength(1); // an EventEmitter 'error' with no listener throws and kills pi
		for (const cb of fx.listeners.error!) cb(undefined);
		expect(kills).toEqual(["SIGTERM"]);
	});

	test("win32, spawn throws: the direct child is the fallback, and the kill is still claimed", () => {
		const { child, kills } = fakeChild(4321);
		const fx = fakeSpawn(true);
		expect(win32TreeKill(child, "SIGKILL", "win32", fx.spawnFn)).toBe(true);
		expect(fx.calls).toHaveLength(0);
		expect(kills).toEqual(["SIGKILL"]);
	});

	test("win32 without a pid: the direct kill is the whole ruling", () => {
		const { child, kills } = fakeChild(undefined);
		const fx = fakeSpawn(false);
		expect(win32TreeKill(child, "SIGTERM", "win32", fx.spawnFn)).toBe(true);
		expect(fx.calls).toHaveLength(0);
		expect(kills).toEqual(["SIGTERM"]);
	});

	test("posix: nothing is fired — the caller's process-group kill owns it", () => {
		const { child, kills } = fakeChild(4321);
		const fx = fakeSpawn(false);
		expect(win32TreeKill(child, "SIGTERM", "linux", fx.spawnFn)).toBe(false);
		expect(fx.calls).toHaveLength(0);
		expect(kills).toEqual([]);
	});

	test("win32, the fallback's child.kill throws (died race): the throw is swallowed", () => {
		const fx = fakeSpawn(false);
		const child: KillableChild = { pid: 4321, kill: (): void => { throw new Error("ESRCH"); } };
		win32TreeKill(child, "SIGTERM", "win32", fx.spawnFn);
		for (const cb of fx.listeners.exit!) cb(1); // the fallback's kill throws — must not propagate
	});

});