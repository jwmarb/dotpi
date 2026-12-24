/**
 * Tests for scripts/pi-web/remote-files.ts — the remote read-only adapter.
 *
 * Every path goes through the injected `opsFor` (the one `mapPath` gate);
 * immediate children come from the spike-measured `exec`
 * `find <dir> -maxdepth 1 -mindepth 1 | sort`, never from recursive
 * files-only `glob` filtering; out-of-root errors propagate, and no local
 * filesystem read is ever attempted.
 *
 * Run from the repo root: `bun test scripts/pi-web/remote-files.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { MAX_SINGLE_FRAME_BYTES, type RemoteOps } from "../../agent/extensions/lib/remote-protocol.js";
import type { WorkspacePane } from "./workspace.js";
import { createRemoteFileAdapter } from "./remote-files.js";

const ROOT = "C:\\remote-root";
const LIVE_CWD = "/home/joseph";

function pane(cwd: string, kind: WorkspacePane["kind"] = "pi"): WorkspacePane {
	return {
		pane: "w5:p1",
		status: "idle",
		role: "parent",
		label: "",
		name: "",
		cwd,
		sessionPath: "s.jsonl",
		pending: false,
		modalDisabled: false,
		busy: { busy: false, reason: "idle", queueDepth: 0 },
		controls: {} as WorkspacePane["controls"],
		workspaceId: "w5",
		tabId: "w5:t1",
		kind,
	};
}

interface Fake {
	ops: RemoteOps;
	calls: { opsFor: string[]; exec: unknown[]; readFile: string[]; isDirectory: string[]; glob: unknown[]; cwd: number };
}

/**
 * A fake RemoteOps whose `exec` answers `find <dir> -maxdepth 1 -mindepth 1`
 * from a remote-dir -> children map, and whose path ops are keyed by the
 * local-mapped paths the adapter passes through `opsFor`.
 */
function fakeOps(opts: {
	remoteChildren?: ReadonlyMap<string, readonly string[]>;
	localDirs?: ReadonlySet<string>;
	files?: ReadonlyMap<string, Buffer>;
}): Fake {
	const calls: Fake["calls"] = { opsFor: [], exec: [], readFile: [], isDirectory: [], glob: [], cwd: 0 };
	const inside = (p: string): boolean => p === ROOT || p.startsWith(`${ROOT}\\`) || p.startsWith(`${ROOT}/`);
	const ops: RemoteOps = {
		host: "eagle",
		exec: async (req) => {
			calls.exec.push(req);
			const m = /^find '([^']+)' -maxdepth 1 -mindepth 1 \| sort$/.exec(req.command);
			if (!m) throw new Error(`unexpected exec command: ${req.command}`);
			const children = opts.remoteChildren?.get(m[1]!) ?? [];
			req.onData(Buffer.from([...children].sort().join("\n")));
			return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdoutBytes: 0 };
		},
		readFile: async (p) => {
			calls.readFile.push(p);
			if (!inside(p)) throw new Error(`remote host "eagle": path ${JSON.stringify(p)} is outside the roots this session can reach`);
			const buf = opts.files?.get(p);
			if (!buf) throw new Error(`not found: ${p}`);
			return buf;
		},
		access: async () => undefined,
		writeFile: async () => { throw new Error("writeFile must never be called"); },
		mkdir: async () => { throw new Error("mkdir must never be called"); },
		detectImageMimeType: async () => null,
		stat: async () => { throw new Error("stat must never be called"); },
		isDirectory: async (p) => {
			calls.isDirectory.push(p);
			if (!inside(p)) throw new Error(`remote host "eagle": path ${JSON.stringify(p)} is outside the roots this session can reach`);
			return opts.localDirs?.has(p) ?? false;
		},
		glob: async (pattern, cwd, o) => {
			calls.glob.push({ pattern, cwd, opts: o });
			return [];
		},
		grep: async () => { throw new Error("grep must never be called"); },
		find: async () => { throw new Error("find op must never be called"); },
		cwd: async () => { calls.cwd++; return LIVE_CWD; },
		setCwd: async () => { throw new Error("setCwd must never be called"); },
	};
	return { ops, calls };
}

describe("remote file adapter — list", () => {
	test("lists immediate children via exec find -maxdepth 1, never glob", async () => {
		const fake = fakeOps({
			remoteChildren: new Map([[`${LIVE_CWD}/sub`, [`${LIVE_CWD}/sub/a.txt`, `${LIVE_CWD}/sub/dir2`]]]),
			localDirs: new Set([join(ROOT, "sub"), join(ROOT, "sub", "dir2")]),
		});
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		const res = await adapter.list(pane(ROOT), "sub");
		expect(fake.calls.opsFor).toEqual(["eagle"]);
		expect(fake.calls.glob).toEqual([]);
		expect(fake.calls.exec).toHaveLength(1);
		const execReq = fake.calls.exec[0] as { command: string; cwd: string };
		expect(execReq.command).toBe(`find '${LIVE_CWD}/sub' -maxdepth 1 -mindepth 1 | sort`);
		expect(execReq.cwd).toBe(ROOT);
		expect(res.entries).toEqual([
			{ name: "a.txt", path: join("sub", "a.txt"), isDirectory: false },
			{ name: "dir2", path: join("sub", "dir2"), isDirectory: true },
		]);
		expect(res.root).toBe(join(ROOT, "sub"));
	});

	test("out-of-root list propagates the ops gate error without a local read", async () => {
		const fake = fakeOps({});
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		await expect(adapter.list(pane(ROOT), "../outside")).rejects.toThrow("outside the roots");
		expect(fake.calls.exec).toEqual([]);
	});
});

describe("remote file adapter — read", () => {
	test("reads through opsFor readFile and caps at MAX_SINGLE_FRAME_BYTES", async () => {
		const fake = fakeOps({ files: new Map([[join(ROOT, "hello.txt"), Buffer.from("hello\n")]]) });
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		expect(await adapter.read(pane(ROOT), "hello.txt")).toEqual({ path: join(ROOT, "hello.txt"), text: "hello\n", truncated: false });
		expect(fake.calls.readFile).toEqual([join(ROOT, "hello.txt")]);

		const big = fakeOps({ files: new Map([[join(ROOT, "big.txt"), Buffer.alloc(MAX_SINGLE_FRAME_BYTES + 5, 97)]]) });
		const bigAdapter = createRemoteFileAdapter("eagle", () => big.ops);
		const res = await bigAdapter.read(pane(ROOT), "big.txt");
		expect(res.truncated).toBe(true);
		expect(res.text.length).toBe(MAX_SINGLE_FRAME_BYTES);
	});

	test("out-of-root read propagates the ops gate error", async () => {
		const fake = fakeOps({});
		const adapter = createRemoteFileAdapter("eagle", () => fake.ops);
		await expect(adapter.read(pane(ROOT), "../outside")).rejects.toThrow("outside the roots");
	});

	test("a non-Pi pane refuses before opsFor runs", async () => {
		const fake = fakeOps({});
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		await expect(adapter.read(pane(ROOT, "terminal"), "hello.txt")).rejects.toMatchObject({ code: "not-pi-pane" });
		expect(fake.calls.opsFor).toEqual([]);
	});
});
