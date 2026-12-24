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
	readError?: Error;
	execError?: Error;
	headFailure?: { exitCode: number; output: string; stdout?: string };
	findFailure?: { exitCode: number; stdout?: string; stderr?: string };
	headStderr?: string;
	findStderr?: string;
	findRawStdout?: Buffer | string;
}): Fake {
	const calls: Fake["calls"] = { opsFor: [], exec: [], readFile: [], isDirectory: [], glob: [], cwd: 0 };
	const inside = (p: string): boolean => p === ROOT || p.startsWith(ROOT + "\\") || p.startsWith(ROOT + "/");
	const ops: RemoteOps = {
		host: "eagle",
		exec: async (req) => {
				calls.exec.push(req);
				// Simulate the tunnel: stderr goes to onStderr when supplied,
				// otherwise it mixes into onData (the pre-fix behaviour).
				const deliverStderr = (text: string): void => {
					if (req.onStderr) req.onStderr(Buffer.from(text));
					else req.onData(Buffer.from(text));
				};
				if (req.command.startsWith("head -c ")) {
					if (opts.execError) throw opts.execError;
					if (opts.headFailure) {
						if (opts.headFailure.stdout) req.onData(Buffer.from(opts.headFailure.stdout));
						deliverStderr(opts.headFailure.output);
						return { exitCode: opts.headFailure.exitCode, signal: null, timedOut: false, aborted: false, stdoutBytes: 0 };
					}
					const cap = Number(req.command.split(" ")[2]);
					const quoted = req.command.slice(req.command.indexOf("-- ") + 3);
					const base = quoted.startsWith("'") && quoted.endsWith("'") ? quoted.slice(1, -1).replace(/'\\''/g, "'") : quoted;
					const buf = opts.files?.get(join(req.cwd, base));
					if (!buf) {
						deliverStderr(`head: ${base}: No such file or directory\n`);
						return { exitCode: 1, signal: null, timedOut: false, aborted: false, stdoutBytes: 0 };
					}
					// `head -c cap+1` bounds the transfer: never deliver more than cap+1.
					req.onData(buf.subarray(0, cap + 1));
					if (opts.headStderr) deliverStderr(opts.headStderr);
					return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdoutBytes: 0 };
				}
				if (req.command !== "find . -maxdepth 1 -mindepth 1 -print0") throw new Error(`unexpected exec command: ${req.command}`);
				if (opts.findFailure) {
					if (opts.findFailure.stdout) req.onData(Buffer.from(opts.findFailure.stdout));
					if (opts.findFailure.stderr) deliverStderr(opts.findFailure.stderr);
					return { exitCode: opts.findFailure.exitCode, signal: null, timedOut: false, aborted: false, stdoutBytes: 0 };
				}
				// Keyed by the gated local-mapped cwd (the candidate), not a second remote path.
				if (opts.findRawStdout !== undefined) {
					req.onData(typeof opts.findRawStdout === "string" ? Buffer.from(opts.findRawStdout) : opts.findRawStdout);
				} else {
					const children = opts.remoteChildren?.get(req.cwd) ?? [];
					req.onData(Buffer.from(children.map((c) => `./${c}`).join("\0") + (children.length ? "\0" : "")));
				}
				if (opts.findStderr) deliverStderr(opts.findStderr);
				return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdoutBytes: 0 };
			},
		readFile: async (p) => {
			calls.readFile.push(p);
			if (opts.readError) throw opts.readError;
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
	test("lists immediate children via exec find . -print0 from the gated candidate cwd, never glob", async () => {
		const fake = fakeOps({
			remoteChildren: new Map([[join(ROOT, "sub"), ["a.txt", "dir2"]]]),
			localDirs: new Set([join(ROOT, "sub"), join(ROOT, "sub", "dir2")]),
		});
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		const res = await adapter.list(pane(ROOT), "sub");
		expect(fake.calls.opsFor).toEqual(["eagle"]);
		expect(fake.calls.glob).toEqual([]);
		expect(fake.calls.exec).toHaveLength(1);
		const execReq = fake.calls.exec[0] as { command: string; cwd: string };
		expect(execReq.command).toBe("find . -maxdepth 1 -mindepth 1 -print0");
		expect(execReq.cwd).toBe(join(ROOT, "sub"));
		expect(fake.calls.cwd).toBe(0);
		expect(res.entries).toEqual([
			{ name: "a.txt", path: join("sub", "a.txt"), isDirectory: false },
			{ name: "dir2", path: join("sub", "dir2"), isDirectory: true },
		]);
		expect(res.root).toBe(join(ROOT, "sub"));
	});

	test("nested pane cwd lists from the pane cwd, not the live cwd", async () => {
		const nested = join(ROOT, "project");
		const fake = fakeOps({
			remoteChildren: new Map([[nested, ["hello.txt"]], [join(nested, "sub"), ["inner.txt"]]]),
			localDirs: new Set([nested, join(nested, "sub")]),
		});
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		const rootList = await adapter.list(pane(nested), "");
		expect((fake.calls.exec[0] as { cwd: string }).cwd).toBe(nested);
		expect(rootList.entries).toEqual([{ name: "hello.txt", path: "hello.txt", isDirectory: false }]);
		const subList = await adapter.list(pane(nested), "sub");
		expect((fake.calls.exec[1] as { cwd: string }).cwd).toBe(join(nested, "sub"));
		expect(subList.entries).toEqual([{ name: "inner.txt", path: join("sub", "inner.txt"), isDirectory: false }]);
	});

	test("nested pane cwd refuses .. escapes that stay inside localCwd", async () => {
		const nested = join(ROOT, "project");
		const fake = fakeOps({ files: new Map([[join(ROOT, "sibling.txt"), Buffer.from("secret")]]) });
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		await expect(adapter.read(pane(nested), "../sibling.txt")).rejects.toMatchObject({ code: "path-outside-root" });
		expect(fake.calls.readFile).toEqual([]);
		await expect(adapter.list(pane(nested), "../sibling.txt")).rejects.toMatchObject({ code: "path-outside-root" });
		expect(fake.calls.exec).toEqual([]);
	});

	test("names with whitespace and newlines survive NUL-delimited parsing", async () => {
		const fake = fakeOps({
			remoteChildren: new Map([[ROOT, ["a b.txt", "line\nbreak.txt", "..data"]]]),
			localDirs: new Set([ROOT]),
		});
		const adapter = createRemoteFileAdapter("eagle", () => fake.ops);
		const res = await adapter.list(pane(ROOT), "");
		expect(res.entries.map((e) => e.name)).toEqual(["..data", "a b.txt", "line\nbreak.txt"]);
		expect([...fake.calls.isDirectory].sort()).toEqual([ROOT, join(ROOT, "..data"), join(ROOT, "a b.txt"), join(ROOT, "line\nbreak.txt")].sort());
	});

	test("out-of-root list propagates the ops gate error without a local read", async () => {
		const fake = fakeOps({});
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		await expect(adapter.list(pane(ROOT), "../outside")).rejects.toMatchObject({ code: "path-outside-root" });
		expect(fake.calls.exec).toEqual([]);
	});
});

describe("remote file adapter — read", () => {
	test("reads via bounded head -c cap+1 exec from the candidate directory, never readFile", async () => {
		const fake = fakeOps({ files: new Map([[join(ROOT, "hello.txt"), Buffer.from("hello\n")]]) });
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		expect(await adapter.read(pane(ROOT), "hello.txt")).toEqual({ path: join(ROOT, "hello.txt"), text: "hello\n", truncated: false });
		expect(fake.calls.readFile).toEqual([]);
		expect(fake.calls.exec).toHaveLength(1);
		const execReq = fake.calls.exec[0] as { command: string; cwd: string };
		expect(execReq.cwd).toBe(ROOT);
		expect(execReq.command).toBe(`head -c ${MAX_SINGLE_FRAME_BYTES + 1} -- 'hello.txt'`);
		expect(execReq.command).not.toContain(join(ROOT, "hello.txt"));

		const big = fakeOps({ files: new Map([[join(ROOT, "big.txt"), Buffer.alloc(MAX_SINGLE_FRAME_BYTES + 5, 97)]]) });
		const bigAdapter = createRemoteFileAdapter("eagle", () => big.ops);
		const res = await bigAdapter.read(pane(ROOT), "big.txt");
		expect(res.truncated).toBe(true);
		expect(res.text.length).toBe(MAX_SINGLE_FRAME_BYTES);
		expect(big.calls.readFile).toEqual([]);
	});

	test("a subdir read uses the subdir as exec cwd and only the basename in the command", async () => {
		const fake = fakeOps({ files: new Map([[join(ROOT, "sub", "hello.txt"), Buffer.from("sub hello")]]) });
		const res = await createRemoteFileAdapter("eagle", () => fake.ops).read(pane(ROOT), "sub/hello.txt");
		expect(res).toEqual({ path: join(ROOT, "sub", "hello.txt"), text: "sub hello", truncated: false });
		const execReq = fake.calls.exec[0] as { command: string; cwd: string };
		expect(execReq.cwd).toBe(join(ROOT, "sub"));
		expect(execReq.command).toBe(`head -c ${MAX_SINGLE_FRAME_BYTES + 1} -- 'hello.txt'`);
	});
	test("a directory read refuses is-a-directory without a head exec", async () => {
		const fake = fakeOps({ localDirs: new Set([ROOT]) });
		const adapter = createRemoteFileAdapter("eagle", () => fake.ops);
		await expect(adapter.read(pane(ROOT), "")).rejects.toMatchObject({ code: "is-a-directory" });
		expect(fake.calls.exec).toEqual([]);
	});

	test("a missing file via head exit 1 normalizes to not-found", async () => {
		const fake = fakeOps({});
		const adapter = createRemoteFileAdapter("eagle", () => fake.ops);
		await expect(adapter.read(pane(ROOT), "missing.txt")).rejects.toMatchObject({ code: "not-found" });
	});

	test("an uncoded Permission denied head failure normalizes to permission-denied", async () => {
		const fake = fakeOps({ headFailure: { exitCode: 1, output: "head: secret.txt: Permission denied\n" } });
		const adapter = createRemoteFileAdapter("eagle", () => fake.ops);
		await expect(adapter.read(pane(ROOT), "secret.txt")).rejects.toMatchObject({ code: "permission-denied" });
	});

	test("out-of-root read propagates the ops gate error", async () => {
		const fake = fakeOps({});
		const adapter = createRemoteFileAdapter("eagle", () => fake.ops);
		await expect(adapter.read(pane(ROOT), "../outside")).rejects.toMatchObject({ code: "path-outside-root" });
	});

	test("a multibyte file over the cap truncates on a codepoint boundary", async () => {
		const fake = fakeOps({ files: new Map([[join(ROOT, "multi.txt"), Buffer.from("é".repeat(Math.ceil(MAX_SINGLE_FRAME_BYTES / 2) + 10), "utf8")]]) });
		const res = await createRemoteFileAdapter("eagle", () => fake.ops).read(pane(ROOT), "multi.txt");
		expect(res.truncated).toBe(true);
		expect(res.text.includes("\uFFFD")).toBe(false);
		expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(MAX_SINGLE_FRAME_BYTES);
		expect(res.text.endsWith("é")).toBe(true);
	});

	test("remote wire codes normalize: not_found and permission", async () => {
		const notFound = Object.assign(new Error("no such file"), { code: "not_found" });
		const adapter = createRemoteFileAdapter("eagle", () => fakeOps({ execError: notFound }).ops);
		await expect(adapter.read(pane(ROOT), "missing.txt")).rejects.toMatchObject({ code: "not-found" });
		const perm = Object.assign(new Error("access denied"), { code: "permission" });
		const permAdapter = createRemoteFileAdapter("eagle", () => fakeOps({ execError: perm }).ops);
		await expect(permAdapter.read(pane(ROOT), "secret.txt")).rejects.toMatchObject({ code: "permission-denied" });
	});

	test("read separates stdout from stderr on exit 0 and bounds stderr", async () => {
		const fake = fakeOps({ files: new Map([[join(ROOT, "hello.txt"), Buffer.from("hello\n")]]), headStderr: "warning: noisy stderr\n" + "x".repeat(MAX_SINGLE_FRAME_BYTES + 10) });
		const res = await createRemoteFileAdapter("eagle", () => fake.ops).read(pane(ROOT), "hello.txt");
		expect(res).toEqual({ path: join(ROOT, "hello.txt"), text: "hello\n", truncated: false });
	});

	test("list separates stdout from stderr on exit 0 and bounds stderr", async () => {
		const fake = fakeOps({
			remoteChildren: new Map([[ROOT, ["a.txt"]]]),
			localDirs: new Set([ROOT]),
			findStderr: "find: warning\n" + "x".repeat(MAX_SINGLE_FRAME_BYTES + 10),
		});
		const res = await createRemoteFileAdapter("eagle", () => fake.ops).list(pane(ROOT), "");
		expect(res.entries).toEqual([{ name: "a.txt", path: "a.txt", isDirectory: false }]);
	});

	test("a nonzero head exit uses stderr detail, not stdout, for error mapping", async () => {
		const fake = fakeOps({ headFailure: { exitCode: 1, output: "head: secret.txt: Permission denied\n", stdout: "junk stdout\n" } });
		await expect(createRemoteFileAdapter("eagle", () => fake.ops).read(pane(ROOT), "secret.txt")).rejects.toMatchObject({ code: "permission-denied" });
	});

	test("nonzero head exits map EISDIR/ENOTDIR stderr to directory codes", async () => {
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ headFailure: { exitCode: 1, output: "head: sub: Is a directory\n" } }).ops).read(pane(ROOT), "sub")).rejects.toMatchObject({ code: "is-a-directory" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ headFailure: { exitCode: 1, output: "head: x: Not a directory\n" } }).ops).read(pane(ROOT), "x")).rejects.toMatchObject({ code: "not-a-directory" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ headFailure: { exitCode: 1, output: "head: x: operation not permitted\n" } }).ops).read(pane(ROOT), "x")).rejects.toMatchObject({ code: "permission-denied" });
	});

	test("find failures go through normalizeOpsError from stderr, not remote-list-failed", async () => {
		const dirs = new Set([ROOT]);
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ localDirs: dirs, findFailure: { exitCode: 1, stderr: "find: . Permission denied\n", stdout: "junk\n" } }).ops).list(pane(ROOT), "")).rejects.toMatchObject({ code: "permission-denied" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ localDirs: dirs, findFailure: { exitCode: 1, stderr: "find: .: No such file or directory\n" } }).ops).list(pane(ROOT), "")).rejects.toMatchObject({ code: "not-found" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ localDirs: dirs, findFailure: { exitCode: 1, stderr: "find: .: Is a directory\n" } }).ops).list(pane(ROOT), "")).rejects.toMatchObject({ code: "is-a-directory" });
	});

	test("stderr and gate error ordering: permission, directory, and containment beat generic no-such-file", async () => {
		const dirs = new Set([ROOT]);
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ headFailure: { exitCode: 1, output: "head: no such file: Permission denied\n" } }).ops).read(pane(ROOT), "no such file")).rejects.toMatchObject({ code: "permission-denied" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ headFailure: { exitCode: 1, output: "head: no such file: Is a directory\n" } }).ops).read(pane(ROOT), "no such file")).rejects.toMatchObject({ code: "is-a-directory" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ headFailure: { exitCode: 1, output: "head: no such file: Not a directory\n" } }).ops).read(pane(ROOT), "no such file")).rejects.toMatchObject({ code: "not-a-directory" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ localDirs: dirs, findFailure: { exitCode: 1, stderr: "find: 'no such file': Permission denied\n" } }).ops).list(pane(ROOT), "")).rejects.toMatchObject({ code: "permission-denied" });
		const gateErr = new Error('remote host "eagle": path "C:\\remote-root\\no such file" is outside the roots this session can reach');
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ execError: gateErr }).ops).read(pane(ROOT), "no such file")).rejects.toMatchObject({ code: "path-outside-root" });
		const codedPerm = Object.assign(new Error("no such file"), { code: "permission" });
		await expect(createRemoteFileAdapter("eagle", () => fakeOps({ execError: codedPerm }).ops).read(pane(ROOT), "no such file")).rejects.toMatchObject({ code: "permission-denied" });
	});

	test("large listing exceeding MAX_SINGLE_FRAME_BYTES refuses overflow instead of returning a truncated or partial NUL entry", async () => {
		const entry = `./${"a".repeat(95)}\0`;
		const count = Math.ceil(MAX_SINGLE_FRAME_BYTES / entry.length) + 5;
		// Over the cap with a trailing partial NUL entry that is never NUL-terminated.
		const oversized = entry.repeat(count) + "./partial-entry-without-nul";
		expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(MAX_SINGLE_FRAME_BYTES + 1);
		const fake = fakeOps({ localDirs: new Set([ROOT]), findRawStdout: oversized });
		await expect(createRemoteFileAdapter("eagle", () => fake.ops).list(pane(ROOT), "")).rejects.toMatchObject({ code: "listing-too-large" });
		// Only the initial directory check ran; no child entries (including the partial one) were probed.
		expect(fake.calls.isDirectory).toEqual([ROOT]);
	});


	test("a non-Pi pane refuses before opsFor runs", async () => {
		const fake = fakeOps({});
		const adapter = createRemoteFileAdapter("eagle", (host) => { fake.calls.opsFor.push(host); return fake.ops; });
		await expect(adapter.read(pane(ROOT, "terminal"), "hello.txt")).rejects.toMatchObject({ code: "not-pi-pane" });
		expect(fake.calls.opsFor).toEqual([]);
	});
});
