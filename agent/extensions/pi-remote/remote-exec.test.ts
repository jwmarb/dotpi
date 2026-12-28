/**
 * The guarded remote-exec/home helper (Task 3): `remoteExecCwd` is the
 * fail-closed guard — a remote cwd only counts when `mapPath` says the
 * session's local cwd maps remotely (the agent-dir / project-`.pi` local
 * exception must never let a lookup run locally) — and `execRemoteHome`
 * returns a cached absolute POSIX home without executing, or falls back to
 * `printf '%s' "$HOME"` through `RemoteOps` with `cwd: "."` (the gate maps
 * `"."` to the tunnel's current remote cwd; a remote POSIX path as `cwd`
 * would fail the gate), a 20 s timeout, bounded collection, and the
 * caller's abort signal. Nonzero/timeout/abort and missing, non-absolute,
 * or multiline output are rejected — never the local `$HOME`.
 *
 * The fake `RemoteOps` records every `exec` call and answers per test; no
 * tunnel, ssh, or network is involved.
 *
 * Run from the repo root: `bun test agent/extensions/pi-remote/remote-exec.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { parseRemoteAgent, type RemoteConfig } from "../lib/remote-config.js";
import type { RemoteExecResult, RemoteOps } from "../lib/remote-protocol.js";

import { execRemoteHome, remoteExecCwd } from "./remote-exec.js";

function cfg(): RemoteConfig {
	const parsed = parseRemoteAgent(["u@devhost"], { localCwd: "/home/joe/pi", agentDir: "/home/joe/.pi/agent" });
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

/** A config whose local cwd sits inside the agent dir — the local exception. */
function localCfg(): RemoteConfig {
	const parsed = parseRemoteAgent(["u@devhost"], { localCwd: "/home/joe/.pi/agent/work", agentDir: "/home/joe/.pi/agent" });
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

type ExecCall = Parameters<RemoteOps["exec"]>[0];

interface FakeOps {
	ops: RemoteOps;
	calls: ExecCall[];
}

function fakeOps(respond: (req: ExecCall) => Promise<RemoteExecResult>): FakeOps {
	const calls: ExecCall[] = [];
	const ops: RemoteOps = {
		host: "devhost",
		exec: (req) => {
			calls.push(req);
			return respond(req);
		},
		readFile: async () => {
			throw new Error("fakeOps: readFile unused");
		},
		access: async () => {
			throw new Error("fakeOps: access unused");
		},
		writeFile: async () => {
			throw new Error("fakeOps: writeFile unused");
		},
		mkdir: async () => {
			throw new Error("fakeOps: mkdir unused");
		},
		detectImageMimeType: async () => null,
		stat: async () => {
			throw new Error("fakeOps: stat unused");
		},
		isDirectory: async () => false,
		glob: async () => [],
		grep: async () => {
			throw new Error("fakeOps: grep unused");
		},
		find: async () => {
			throw new Error("fakeOps: find unused");
		},
		cwd: async () => {
			throw new Error("fakeOps: cwd unused");
		},
		readdir: async () => {
			throw new Error("fakeOps: readdir unused");
		},
		setCwd: async () => {
			throw new Error("fakeOps: setCwd unused");
		},
		ping: async () => {
			throw new Error("fakeOps: ping unused");
		},
	};
	return { ops, calls };
}

const okResult: RemoteExecResult = { exitCode: 0, signal: null, timedOut: false, aborted: false, stdoutBytes: 7 };

function homeRespond(output: string): (req: ExecCall) => Promise<RemoteExecResult> {
	return (req) => {
		if (output !== "") req.onData(Buffer.from(output, "utf8"));
		return Promise.resolve({ ...okResult, stdoutBytes: Buffer.byteLength(output) });
	};
}

describe("remoteExecCwd (the fail-closed guard)", () => {
	test("a remote mapping returns the remote cwd", () => {
		expect(remoteExecCwd(cfg(), "devhost", "/srv/a")).toBe("/srv/a");
	});

	test("the local exception (local cwd inside the agent dir) throws", () => {
		expect(() => remoteExecCwd(localCfg(), "devhost", "/srv/a")).toThrow(/local/);
	});

	test("an error decision (no live remote cwd) throws", () => {
		expect(() => remoteExecCwd(cfg(), "devhost", "")).toThrow(/cwd is not established/);
	});
	test("a relative remote cwd throws (not an absolute POSIX path)", () => {
		expect(() => remoteExecCwd(cfg(), "devhost", "srv/a")).toThrow(/absolute/);
	});

	test("a control-character remote cwd throws", () => {
		for (const bad of ["/srv/a\n", "/srv/a\r", "/srv/a\0"]) {
			expect(() => remoteExecCwd(cfg(), "devhost", bad)).toThrow(/NUL, CR, or LF/);
		}
	});

});

describe("execRemoteHome", () => {
	test("a valid cached home returns without executing", async () => {
		const { ops, calls } = fakeOps(() => Promise.reject(new Error("must not exec")));
		await expect(execRemoteHome(cfg(), "devhost", ops, "/srv/a", "/home/u")).resolves.toBe("/home/u");
		expect(calls).toHaveLength(0);
	});

	test("falls back to printf '%s' \"$HOME\" with cwd '.' and a 20 s timeout", async () => {
		const controller = new AbortController();
		const { ops, calls } = fakeOps(homeRespond("/home/u"));
		await expect(execRemoteHome(cfg(), "devhost", ops, "/srv/a", undefined, controller.signal)).resolves.toBe("/home/u");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.command).toBe(`printf '%s' "$HOME"`);
		expect(calls[0]!.cwd).toBe(".");
		expect(calls[0]!.timeoutSec).toBe(20);
		expect(calls[0]!.signal).toBe(controller.signal);
	});

	test("an invalid cached home (relative, multiline) falls back to exec", async () => {
		for (const cached of ["home/u", "/home/u\n", ""]) {
			const { ops, calls } = fakeOps(homeRespond("/home/u"));
			await expect(execRemoteHome(cfg(), "devhost", ops, "/srv/a", cached)).resolves.toBe("/home/u");
			expect(calls).toHaveLength(1);
		}
	});

	test("missing, non-absolute, and multiline exec output are rejected", async () => {
		for (const output of ["", "home/u", "/home/u\n/home/v", "/home/u\n"]) {
			const { ops } = fakeOps(homeRespond(output));
			await expect(execRemoteHome(cfg(), "devhost", ops, "/srv/a", undefined)).rejects.toThrow(/invalid/);
		}
	});

	test("a nonzero exec result is rejected (stderr does not become stdout)", async () => {
		const { ops } = fakeOps((req) => {
			req.onStderr?.(Buffer.from("boom", "utf8"));
			return Promise.resolve({ ...okResult, exitCode: 1, stdoutBytes: 0 });
		});
		await expect(execRemoteHome(cfg(), "devhost", ops, "/srv/a", undefined)).rejects.toThrow(/exit code 1/);
	});

	test("timeout and abort results are rejected", async () => {
		const timedOut = fakeOps(() => Promise.resolve({ ...okResult, exitCode: 1, timedOut: true, stdoutBytes: 0 }));
		await expect(execRemoteHome(cfg(), "devhost", timedOut.ops, "/srv/a", undefined)).rejects.toThrow(/timed out/);
		const aborted = fakeOps(() => Promise.resolve({ ...okResult, exitCode: 1, aborted: true, stdoutBytes: 0 }));
		await expect(execRemoteHome(cfg(), "devhost", aborted.ops, "/srv/a", undefined)).rejects.toThrow(/abort/i);
	});

	test("a thrown exec failure is rejected, never substituted with the local $HOME", async () => {
		const { ops } = fakeOps(() => Promise.reject(new Error("tunnel boom")));
		await expect(execRemoteHome(cfg(), "devhost", ops, "/srv/a", undefined)).rejects.toThrow("tunnel boom");
	});

	test("local and error mapPath decisions produce no exec — even with a cached home", async () => {
		const local = fakeOps(homeRespond("/home/u"));
		await expect(execRemoteHome(localCfg(), "devhost", local.ops, "/srv/a", "/home/u")).rejects.toThrow(/local/);
		expect(local.calls).toHaveLength(0);
		const err = fakeOps(homeRespond("/home/u"));
		await expect(execRemoteHome(cfg(), "devhost", err.ops, "", "/home/u")).rejects.toThrow(/cwd is not established/);
		expect(err.calls).toHaveLength(0);
	});
	test("relative and control-character remote cwds throw with no exec, even with a cached home", async () => {
		for (const badCwd of ["srv/a", "/srv/a\n"]) {
			const { ops, calls } = fakeOps(homeRespond("/home/u"));
			await expect(execRemoteHome(cfg(), "devhost", ops, badCwd, "/home/u")).rejects.toThrow();
			expect(calls).toHaveLength(0);
		}
	});

	test("a cached relative home falls back to exec", async () => {
		const { ops, calls } = fakeOps(homeRespond("/home/u"));
		await expect(execRemoteHome(cfg(), "devhost", ops, "/srv/a", "home/u")).resolves.toBe("/home/u");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.command).toBe(`printf '%s' "$HOME"`);
	});

});
