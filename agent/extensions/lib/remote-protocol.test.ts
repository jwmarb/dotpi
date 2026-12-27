/**
 * The TS mirror of the Rust agent's wire codec.
 *
 * The contract is Task 2's frame table (`rust/src/codec.rs` on the Rust side):
 * any frame with `op` is a request, any frame with `type` is control/response,
 * exactly one terminal frame per request id, base64 payloads, and the exact
 * error-code set. Both ends of the tunnel are built from this table, so the
 * names and values pinned here are cross-language constants — renaming one is
 * a protocol break, not a refactor.
 *
 * Run from the repo root: `bun test agent/extensions/lib/remote-protocol.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
	AGENT_VERSION,
	EXPECTED_VERSION_LINE,
	EXEC_RESULT_CODES,
	FrameError,
	MAX_DATA_BYTES,
	MAX_FRAME_BYTES,
	MAX_INFLIGHT,
	MAX_SINGLE_FRAME_BYTES,
	PROTOCOL_VERSION,
	REMOTE_ERROR_CODES,
	SENTINEL,
	createFrameReader,
	decodeB64,
	encodeB64,
	encodeFrame,
	decodeFrame,
	exitCodeForSignal,
	signalNameFromNumber,
	type Frame,
	type LsPath,
	type ReaddirEntry,
	type RemoteOps,
	type RequestFrame,
	type ResultFrame,
} from "./remote-protocol.js";

describe("frame round-trips", () => {
	test("frame round-trips: request, data, result, done, error, cancel", () => {
		const frames: Frame[] = [
			{ id: 1, op: "ping" },
			{ id: 2, op: "exec", command: "echo hi", cwd: "/srv/a", timeoutSec: 5 },
			{ id: 3, op: "read_file", path: "/srv/a/f.txt" },
			{ id: 4, op: "write_file", path: "/srv/a/f.txt", data: "aGk=", mode: 420 },
			{ id: 5, op: "mkdir", path: "/srv/a/d" },
			{ id: 6, op: "access", path: "/srv/a/f.txt" },
			{ id: 7, op: "mime", path: "/srv/a/i.png" },
			{
				id: 8,
				op: "grep",
				pattern: "x",
				path: "/srv/a",
				glob: "*.ts",
				ignoreCase: false,
				literal: true,
				context: 2,
				limit: 100,
			},
		{ id: 9, op: "find", pattern: "*.ts", path: "/srv/a", limit: 10 },
		{ id: 11, op: "readdir", path: "/srv/a" },
		{ id: 11, type: "result", entries: [{ name: "dir", isDir: true }, { name: "file", isDir: false }] },
		{ id: 13, op: "cwd", set: "/srv/b" },
			{ id: 2, type: "cancel" },
			{ id: 2, type: "data", stream: "stdout", data: "aGk=\n" },
			{ id: 10, type: "data", stream: "file", data: "ZmlsZSBjaHVjaw==" },
			{ id: 1, type: "result", protocol: 1, version: "0.1.0", user: "joe", home: "/home/joe", cwd: "/srv/a", pid: 42 },
		{ id: 9, type: "result", paths: ["/srv/a/x.ts"], truncated: false, engine: "rg" },
		{ id: 12, type: "result", cwd: "/srv/a" },
			{ id: 2, type: "done", exitCode: 0, signal: null, pid: 43, timedOut: false, stdoutBytes: 3 },
			{ id: 2, type: "error", code: "timeout", message: "timeout after 5s", timeoutSec: 5 },
		];
		const reader = createFrameReader();
		const encoded = frames.map((f) => encodeFrame(f)).join("");
		const decoded = reader(Buffer.from(encoded, "utf8"));
		expect(decoded).toEqual(frames);
	});

	test("encodeFrame emits one NDJSON line per frame", () => {
		const line = encodeFrame({ id: 1, op: "ping" });
		expect(line.endsWith("\n")).toBe(true);
		expect(line.slice(0, -1).includes("\n")).toBe(false);
		expect(JSON.parse(line)).toEqual({ id: 1, op: "ping" });
	});
});

describe("createFrameReader", () => {
	test("reader reassembles a frame split across chunks and a frame per chunk boundary", () => {
		const reader = createFrameReader();
		const a = encodeFrame({ id: 1, op: "ping" });
		const b = encodeFrame({ id: 2, op: "read_file", path: "/x" });
		const whole = Buffer.concat([Buffer.from(a + b, "utf8")]);
		// Split mid-frame: the first chunk yields nothing, the second both frames.
		const readerSplit = createFrameReader();
		expect(readerSplit(whole.subarray(0, 7))).toEqual([]);
		expect(readerSplit(whole.subarray(7))).toEqual([
			{ id: 1, op: "ping" },
			{ id: 2, op: "read_file", path: "/x" },
		]);
		// One whole frame per chunk boundary.
		const readerWhole = createFrameReader();
		expect(readerWhole(Buffer.from(a, "utf8"))).toEqual([{ id: 1, op: "ping" }]);
		expect(readerWhole(Buffer.from(b, "utf8"))).toEqual([{ id: 2, op: "read_file", path: "/x" }]);
	});

	test("a split multibyte UTF-8 payload is decoded once the bytes arrive", () => {
		const reader = createFrameReader();
		const payload = encodeB64(Buffer.from("héllo ü", "utf8"));
		const line = Buffer.from(encodeFrame({ id: 1, type: "data", stream: "stdout", data: payload }), "utf8");
		expect(reader(line.subarray(0, 20))).toEqual([]);
		const frames = reader(line.subarray(20));
		expect(frames).toHaveLength(1);
		expect(decodeB64((frames[0] as { data: string }).data).toString("utf8")).toBe("héllo ü");
	});

	test("reader throws FrameError.LineTooLong past MAX_FRAME_BYTES", () => {
		const reader = createFrameReader();
		const big = Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61); // no newline: a line over the cap
		let caught: unknown;
		try {
			reader(big);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(FrameError);
		expect((caught as FrameError).code).toBe("LineTooLong");
	});

	test("reader throws FrameError.BadJson on a malformed line", () => {
		const reader = createFrameReader();
		let caught: unknown;
		try {
			reader(Buffer.from("{not json}\n", "utf8"));
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(FrameError);
		expect((caught as FrameError).code).toBe("BadJson");
	});
});

describe("payload caps and codecs", () => {
	test("data payload cap is 64 KiB raw", () => {
		expect(MAX_DATA_BYTES).toBe(65536);
		const atCap = encodeB64(Buffer.alloc(MAX_DATA_BYTES, 0x7f));
		expect(() => encodeFrame({ id: 1, type: "data", stream: "stdout", data: atCap })).not.toThrow();
		const overCap = encodeB64(Buffer.alloc(MAX_DATA_BYTES + 1, 0x7f));
		let caught: unknown;
		try {
			encodeFrame({ id: 1, type: "data", stream: "stdout", data: overCap });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(FrameError);
		expect((caught as FrameError).code).toBe("DataTooLarge");
	});

	test("data payload base64 round-trips binary with nul and newline", () => {
		const bytes = Buffer.from([0, 10, 255, 128, 0, 13, 10]);
		expect(decodeB64(encodeB64(bytes))).toEqual(bytes);
		expect(decodeB64(encodeB64("hi\n")).toString("utf8")).toBe("hi\n");
	});
});

describe("pi's exec exit contract", () => {
	test("signalNameFromNumber: 15→SIGTERM, 9→SIGKILL, 2→SIGINT; exitCodeForSignal(15)===143", () => {
		expect(signalNameFromNumber(15)).toBe("SIGTERM");
		expect(signalNameFromNumber(9)).toBe("SIGKILL");
		expect(signalNameFromNumber(2)).toBe("SIGINT");
		expect(exitCodeForSignal(15)).toBe(143);
		expect(exitCodeForSignal(9)).toBe(137);
	});

	test("signalNameFromNumber(1) and (0) are null", () => {
		// A plain exit is not a signal: pi's bash contract reports exit 1 as
		// exit 1, and the agent's done frame carries signal: null for it.
		expect(signalNameFromNumber(1)).toBeNull();
		expect(signalNameFromNumber(0)).toBeNull();
		expect(signalNameFromNumber(-1)).toBeNull();
		expect(signalNameFromNumber(999)).toBeNull();
	});
});

describe("shared constants", () => {
	test("SENTINEL is the exact token pi-remote:v1", () => {
		expect(SENTINEL).toBe("pi-remote:v1");
	});

	test("the wire constants match Task 2 by value", () => {
		expect(PROTOCOL_VERSION).toBe(4);
		expect(AGENT_VERSION).toBe("0.4.0");
		expect(MAX_FRAME_BYTES).toBe(1048576);
		expect(MAX_DATA_BYTES).toBe(65536);
		expect(MAX_INFLIGHT).toBe(32);
		expect(MAX_SINGLE_FRAME_BYTES).toBe(786336); // (1 MiB - 128) * 3/4 — the C1 single-frame boundary
	});

	test("every REMOTE_ERROR_CODES member the rust codec emits is handled", () => {
		// The exact set Task 2's codec emits — `rust/src/codec.rs` Code enum.
		const RUST_EMITTED = [
			"bad_request",
			"unknown_op",
			"not_found",
			"permission",
			"not_a_directory",
			"is_a_directory",
			"timeout",
			"aborted",
			"no_search_binary",
			"too_many_operations",
			"internal",
		];
		expect([...REMOTE_ERROR_CODES].sort()).toEqual([...RUST_EMITTED].sort());
		// Every code is handled by the exec pump: it resolves the exec as a
		// terminal result (timeout/aborted ride the pi contract through
		// RemoteExecResult) or rejects every other code. The set partition is
		// declared here so a code added on one side is caught on both.
		for (const code of EXEC_RESULT_CODES) {
			expect(REMOTE_ERROR_CODES).toContain(code);
		}
		expect([...EXEC_RESULT_CODES].sort()).toEqual(["aborted", "timeout"]);
		// Each code survives a frame round-trip (a renamed code on one side
		// would decode to something not in the set).
		const reader = createFrameReader();
		for (const code of REMOTE_ERROR_CODES) {
			const frame = encodeFrame({ id: 7, type: "error", code, message: `boom ${code}` });
			expect(reader(Buffer.from(frame, "utf8"))).toEqual([
				{ id: 7, type: "error", code, message: `boom ${code}` },
			]);
		}
	});
});

	test("RemoteOps.exec accepts optional onStderr without changing the wire shape", () => {
		const req: Parameters<RemoteOps["exec"]>[0] = { command: "x", cwd: "/x", onData: () => {}, onStderr: (b) => { expect(b).toBeInstanceOf(Buffer); } };
		expect(typeof req.onStderr).toBe("function");
		const without: Parameters<RemoteOps["exec"]>[0] = { command: "x", cwd: "/x", onData: () => {} };
		expect(without.onStderr).toBeUndefined();
	});

	test("readdir is a protocol-4 request whose result carries entries", () => {
		const req: RequestFrame = { id: 11, op: "readdir", path: "/srv/a" };
		const res: ResultFrame = {
			id: 11,
			type: "result",
			entries: [
				{ name: "dir", isDir: true },
				{ name: "file", isDir: false },
			],
		};
		const entries: ReaddirEntry[] = res.entries as ReaddirEntry[];
		const local: LsPath = { kind: "local", path: "/home/joe/.pi" };
		const remote: LsPath = { kind: "remote", path: "/srv/a/.pi" };
		expect(entries).toEqual([
			{ name: "dir", isDir: true },
			{ name: "file", isDir: false },
		]);
		expect(local).toEqual({ kind: "local", path: "/home/joe/.pi" });
		expect(remote).toEqual({ kind: "remote", path: "/srv/a/.pi" });
		expect(encodeFrame(req)).toBe(JSON.stringify(req) + "\n");
		expect(decodeFrame(Buffer.from(encodeFrame(res).slice(0, -1), "utf8"))).toEqual(res);
		const reader = createFrameReader();
		expect(reader(Buffer.from(encodeFrame(req) + encodeFrame(res), "utf8"))).toEqual([req, res]);
	});

	test("RemoteOps.readdir consumes a classified LsPath and returns entries", () => {
		const readdir: RemoteOps["readdir"] = async (p: LsPath): Promise<ReaddirEntry[]> =>
			p.kind === "local" ? [{ name: "dir", isDir: true }] : [{ name: "file", isDir: false }];
		expect(typeof readdir).toBe("function");
	});

	test("EXPECTED_VERSION_LINE is the protocol-4 agent line", () => {
		expect(EXPECTED_VERSION_LINE).toBe("pi-remote-agent 0.4.0 (protocol 4)");
	});
