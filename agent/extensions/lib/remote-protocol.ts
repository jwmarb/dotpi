/**
 * The wire contract both sides of pi-remote share.
 *
 * This module is the TypeScript mirror of the Rust agent's codec
 * (`agent/extensions/pi-remote/rust/src/codec.rs`) and lifecycle
 * (`rust/src/main.rs`). The frame table is the plan's Task 2 contract: any
 * frame with `op` is a request, any frame with `type` is control/response,
 * exactly one terminal frame per request id, base64 payloads, NDJSON framing.
 * Constants are copied by value across the language boundary and each names
 * the Rust file it mirrors — renaming a value here is a protocol break, so
 * change both sides in one commit.
 *
 * It owns no policy: the path policy, host routing and ssh argv live in
 * `remote-config.ts`; the tunnels that speak these frames live in
 * `remote-tunnel.ts`. `RemoteOps` is the seam all three consumers
 * (pi-remote, vendored pi-better-edit, on-halt) pass across module
 * boundaries, defined structurally so `lib/` imports no pi package (it is
 * structurally assignable to pi's `ReadOperations`/`WriteOperations`/
 * `EditOperations`/`FindOperations`/`GrepOperations`).
 *
 * @module extensions/lib/remote-protocol
 */

/** Protocol version this side speaks — mirrors `PROTOCOL_VERSION` in `rust/src/codec.rs`. */
export const PROTOCOL_VERSION = 4;

/** Inbound line cap, bytes — mirrors `MAX_FRAME_BYTES` in `rust/src/codec.rs`. */
export const MAX_FRAME_BYTES = 1 << 20;

/** Raw bytes per data frame — mirrors `MAX_DATA_BYTES` in `rust/src/codec.rs`. */
export const MAX_DATA_BYTES = 1 << 16;

/**
 * The raw-byte threshold at which a single-frame payload stops fitting one
 * line: base64 inflates 4/3, so MAX_FRAME_BYTES minus the frame's JSON
 * overhead (128 bytes: punctuation + a 20-digit id/size) caps a single-frame
 * read/write at 786336 bytes (~768 KiB). Above it the payload rides `data`
 * frames (C1) — the Rust side (`RESULT_FRAME_OVERHEAD` in `rust/src/fs.rs`)
 * computes the same boundary; both must agree.
 */
export const MAX_SINGLE_FRAME_BYTES = Math.floor(((MAX_FRAME_BYTES - 128) * 3) / 4);

/** Concurrent operations per tunnel — mirrors `MAX_INFLIGHT` in `rust/src/codec.rs`. */
export const MAX_INFLIGHT = 32;

/** Agent binary version — mirrors `AGENT_VERSION` in `rust/src/codec.rs`. */
export const AGENT_VERSION = "0.4.0";

/** The `--version` line `rust/src/main.rs` prints — what a probe must return. */
export const EXPECTED_VERSION_LINE = `pi-remote-agent ${AGENT_VERSION} (protocol ${PROTOCOL_VERSION})`;

/** The ownership sentinel token (Global Constraints); in routed tool descriptions in remote mode only. */
export const SENTINEL = "pi-remote:v1";

/**
 * The exact error-code set the Rust codec emits (`rust/src/codec.rs`, Code).
 * Adding a code on one side without the other is a protocol break —
 * `remote-protocol.test.ts` pins the set, and `remote-tunnel` must handle
 * each member (resolve as an exec result, or reject).
 */
export const REMOTE_ERROR_CODES = [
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
] as const;

export type RemoteErrorCode = (typeof REMOTE_ERROR_CODES)[number];

/**
 * Codes an `exec` request resolves to as a terminal *result*: pi's bash
 * contract treats a timeout and an abort as observable outcomes, not failures
 * (`timeout:<secs>` / `aborted` throws are the adapter's job, Task 9). Every
 * other code rejects the exec promise.
 */
export const EXEC_RESULT_CODES: readonly RemoteErrorCode[] = ["timeout", "aborted"];

/** Request ops the agent dispatches — mirrors the request table in `rust/src/codec.rs`. */
export type RequestOp =
	| "ping"
	| "cwd"
	| "exec"
	| "read_file"
	| "write_file"
	| "mkdir"
	| "access"
	| "mime"
	| "stat"
	| "grep"
	| "find"
	| "readdir";

export type StreamName = "stdout" | "stderr" | "file";

export interface PingRequest {
	id: number;
	op: "ping";
}
export interface ExecRequest {
	id: number;
	op: "exec";
	command: string;
	cwd: string;
	timeoutSec?: number;
}

export interface CwdRequest {
	id: number;
	op: "cwd";
	/** Absent = get the current cwd; present = move and answer the new one. */
	set?: string;
}
export interface ReadFileRequest {
	id: number;
	op: "read_file";
	path: string;
}
export interface WriteFileRequest {
	id: number;
	op: "write_file";
	path: string;
	/**
	 * base64 of the bytes — the whole file when it fits one frame, empty when
	 * the payload rides `data` frames (the chunked contract, C1).
	 */
	data: string;
	/**
	 * Raw payload size — the chunked contract: with `data` empty the agent
	 * waits for exactly this many bytes across `data` frames (C1).
	 */
	size?: number;
	mode?: number;
}
export interface MkdirRequest {
	id: number;
	op: "mkdir";
	path: string;
}
export interface AccessRequest {
	id: number;
	op: "access";
	path: string;
}
export interface MimeRequest {
	id: number;
	op: "mime";
	path: string;
}
export interface StatRequest {
	id: number;
	op: "stat";
	path: string;
}
export interface GrepRequest {
	id: number;
	op: "grep";
	pattern: string;
	path: string;
	glob?: string | null;
	ignoreCase: boolean;
	literal: boolean;
	context: number;
	limit: number;
	/** Abort ⇒ the wire's `cancel` frame for this request (W11). */
	signal?: AbortSignal;
}
export interface FindRequest {
	id: number;
	op: "find";
	pattern: string;
	path: string;
	limit: number;
	/** Abort ⇒ the wire's `cancel` frame for this request (W11). */
	signal?: AbortSignal;
}
export interface ReaddirRequest {
	id: number;
	op: "readdir";
	path: string;
}
export interface ReaddirEntry {
	name: string;
	isDir: boolean;
}
export type LsPath = { kind: "local"; path: string } | { kind: "remote"; path: string };

export type RequestFrame =
	| PingRequest
	| CwdRequest
	| ExecRequest
	| ReadFileRequest
	| WriteFileRequest
	| MkdirRequest
	| AccessRequest
	| MimeRequest
	| StatRequest
	| GrepRequest
	| FindRequest
	| ReaddirRequest;

export interface CancelFrame {
	id: number;
	type: "cancel";
}
export interface DataFrame {
	id: number;
	type: "data";
	stream: StreamName;
	/** base64; ≤ MAX_DATA_BYTES raw bytes. */
	data: string;
}
export interface GrepMatch {
	path: string;
	line: number;
	text: string;
}
export interface GrepResult {
	matches: GrepMatch[];
	context: GrepMatch[];
	truncated: boolean;
	limitReached: boolean;
	engine: "rg" | "grep";
}
export interface FindResult {
	paths: string[];
	truncated: boolean;
	engine: "rg" | "find";
}
/**
 * A `result` frame — terminal for every non-streaming op. The known fields
 * mirror Task 2's result table (`ping` adds protocol/version/user/home/cwd/
 * pid; `read_file` data,size; `write_file` bytes; `access` ok; `mime` mime;
 * `grep` matches/context/truncated/limitReached/engine; `find`
 * paths/truncated/engine; `readdir` entries; `cwd` cwd).
 */
export interface ResultFrame {
	id: number;
	type: "result";
	protocol?: number;
	version?: string;
	user?: string;
	home?: string;
	cwd?: string;
	pid?: number;
	data?: string;
	size?: number;
	bytes?: number;
	ok?: boolean;
	mime?: string | null;
	ino?: number;
	mtimeMs?: number;
	ctimeMs?: number;
	isDir?: boolean;
	matches?: GrepMatch[];
	context?: GrepMatch[];
	truncated?: boolean;
	limitReached?: boolean;
	engine?: string;
	paths?: string[];
	entries?: ReaddirEntry[];
	[key: string]: unknown;
}
/** Terminal for `exec`; `exitCode` is `128 + signum` for signal deaths (Task 2 table). */
export interface DoneFrame {
	id: number;
	type: "done";
	exitCode: number;
	signal: string | null;
	pid: number;
	timedOut: boolean;
	stdoutBytes: number;
}
/** Terminal for any request; a `timeout` carries `timeoutSec` so the TS side throws `timeout:<secs>`. */
export interface ErrorFrame {
	id: number;
	type: "error";
	code: RemoteErrorCode;
	message: string;
	timeoutSec?: number;
}

export type ResponseFrame = CancelFrame | DataFrame | ResultFrame | DoneFrame | ErrorFrame;

export type Frame = RequestFrame | ResponseFrame;

/** The resolved outcome of an `exec` op, per pi's bash contract (Task 9 throws `aborted`/`timeout:<secs>`). */
export interface RemoteExecResult {
	exitCode: number;
	signal: string | null;
	timedOut: boolean;
	aborted: boolean;
	pid?: number;
	stdoutBytes: number;
}

/** The winner row `pi.getAllTools()` exposes — the sentinel channel (probe note). */
export interface ToolInfoLike {
	name: string;
	description: string;
	sourceInfo: { path: string };
}

/**
 * The operations seam Tasks 8–11 pass across module boundaries. Structural
 * by design: `lib/` imports no pi package, and these shapes are assignable
 * to pi's tool `*Operations` interfaces. Paths arrive local; `opsFor()`
 * (remote-tunnel.ts) is the single policy gate that maps them.
 */
export interface RemoteOps {
	host: string;
	exec(req: {
		command: string;
		cwd: string;
		timeoutSec?: number;
		signal?: AbortSignal;
		onData: (b: Buffer) => void;
		/** Optional stderr sink: when supplied, stderr data frames go here instead of `onData`. */
		onStderr?: (b: Buffer) => void;
	}): Promise<RemoteExecResult>;
	readFile(p: string): Promise<Buffer>;
	access(p: string): Promise<void>;
	writeFile(p: string, content: string | Buffer): Promise<void>;
	mkdir(p: string): Promise<void>;
	detectImageMimeType(p: string): Promise<string | null>;
	/** The four numbers the file layer's snapshot identity needs (`FileStats`) plus `isDir`. */
	stat(p: string): Promise<{ ino: number; size: number; mtimeMs: number; ctimeMs: number; isDir: boolean }>;
	isDirectory(p: string): Promise<boolean>;
	glob(pattern: string, cwd: string, opts: { ignore: string[]; limit: number }): Promise<string[]>;
	grep(req: {
		pattern: string;
		path: string;
		glob?: string | null;
		ignoreCase: boolean;
		literal: boolean;
		context: number;
		limit: number;
		/** Abort ⇒ the wire's `cancel` frame for this request (W11). */
		signal?: AbortSignal;
	}): Promise<GrepResult>;
	find(req: { pattern: string; path: string; limit: number; signal?: AbortSignal }): Promise<FindResult>;
	/**
	 * List one directory through an already-classified path. This method
	 * consumes an `LsPath` and does not call `mapPath`: callers classify
	 * the path first, so a direct remote path is sent unchanged and a
	 * local exception reads locally.
	 */
	readdir(p: LsPath): Promise<ReaddirEntry[]>;
	/** The agent's current cwd (get). */
	cwd(): Promise<string>;
	/** Move the agent's cwd and answer the new one (set). */
	setCwd(p: string): Promise<string>;
	/** Fresh readiness/survival check: one wire `ping` frame, validated against PROTOCOL_VERSION and AGENT_VERSION. */
	ping(): Promise<void>;
}

/** Codec failure kinds. `LineTooLong`/`BadJson` mirror Rust's `CodecError`; `DataTooLarge` is the send-side cap. */
export type FrameErrorCode = "LineTooLong" | "BadJson" | "DataTooLarge";

export class FrameError extends Error {
	readonly code: FrameErrorCode;

	constructor(code: FrameErrorCode, message: string) {
		super(message);
		this.name = "FrameError";
		this.code = code;
	}
}

/** base64 for the wire: accepts text or bytes, emits the payload string. */
export function encodeB64(data: Buffer | Uint8Array | string): string {
	return Buffer.isBuffer(data)
		? data.toString("base64")
		: Buffer.from(data).toString("base64");
}

/** base64 from the wire. */
export function decodeB64(text: string): Buffer {
	return Buffer.from(text, "base64");
}

/**
 * Encode one frame as a complete NDJSON line (trailing `\n`).
 * Throws `FrameError("DataTooLarge")` when a data frame's payload exceeds
 * MAX_DATA_BYTES raw — the cap is a wire contract, enforced at encode so a
 * producer cannot emit what the agent (Rust `codec.rs`) will refuse.
 */
export function encodeFrame(frame: Frame): string {
	if ("type" in frame && frame.type === "data") {
		const raw = decodeB64(frame.data).length;
		if (raw > MAX_DATA_BYTES) {
			throw new FrameError(
				"DataTooLarge",
				`data frame carries ${raw} raw bytes, cap is ${MAX_DATA_BYTES}`,
			);
		}
	}
	return JSON.stringify(frame) + "\n";
}

/**
 * Decode one wire line (no newline) into a frame.
 * Throws `FrameError("BadJson")` with a byte offset for malformed JSON, and
 * for a JSON value that is not a frame (no numeric `id`, no `op`/`type` tag).
 */
export function decodeFrame(line: Buffer): Frame {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line.toString("utf8"));
	} catch {
		// Byte offset of the start of the bad line, so a log names the frame.
		throw new FrameError("BadJson", `malformed JSON frame at byte offset 0: ${line.subarray(0, 80).toString("utf8")}`);
	}
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		typeof (parsed as { id?: unknown }).id !== "number"
	) {
		throw new FrameError("BadJson", `frame is not an object with a numeric id: ${line.subarray(0, 80).toString("utf8")}`);
	}
	const frame = parsed as Frame;
	if (typeof (frame as { op?: unknown }).op !== "string" && typeof (frame as { type?: unknown }).type !== "string") {
		throw new FrameError("BadJson", `frame has neither an op nor a type tag: ${line.subarray(0, 80).toString("utf8")}`);
	}
	return frame;
}

/**
 * A stateful NDJSON frame reader: push stdout chunks, get the frames each
 * chunk completes. Buffers partial lines across chunks; splitting is on the
 * newline *byte*, so a multibyte UTF-8 payload split mid-sequence decodes
 * once its bytes arrive (validated on decode, never on the byte split).
 * Throws `FrameError("LineTooLong")` when a line exceeds MAX_FRAME_BYTES,
 * and `FrameError("BadJson")` for a malformed line — a broken stream is a
 * loud failure, never a skipped frame.
 */
export function createFrameReader(): (chunk: Buffer) => Frame[] {
	let buffer: Buffer = Buffer.alloc(0);
	return (chunk: Buffer): Frame[] => {
		buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
		const frames: Frame[] = [];
		for (;;) {
			const nl = buffer.indexOf(0x0a);
			if (nl === -1) break;
			const line = buffer.subarray(0, nl);
			buffer = buffer.subarray(nl + 1);
			if (line.length === 0) continue; // tolerate blank lines (channel noise, trailing newline)
			if (line.length > MAX_FRAME_BYTES) {
				throw new FrameError("LineTooLong", `frame line is ${line.length} bytes, cap is ${MAX_FRAME_BYTES}`);
			}
			frames.push(decodeFrame(line));
		}
		if (buffer.length > MAX_FRAME_BYTES) {
			buffer = Buffer.alloc(0);
			throw new FrameError(
				"LineTooLong",
				`buffered line exceeded ${MAX_FRAME_BYTES} bytes without a newline`,
			);
		}
		return frames;
	};
}

/**
 * Signal number → name, per the termination signals pi's exec contract
 * reports (`core/tools/bash.js` kills with these; the agent emits
 * `128 + signum`). `0` and `1` are null by contract: a plain exit is not a
 * signal, and SIGHUP on a remote agent means its channel closed — an exit,
 * not a kill.
 */
const SIGNAL_NAMES: Readonly<Record<number, string>> = {
	2: "SIGINT",
	3: "SIGQUIT",
	4: "SIGILL",
	5: "SIGTRAP",
	6: "SIGABRT",
	7: "SIGBUS",
	8: "SIGFPE",
	9: "SIGKILL",
	10: "SIGUSR1",
	11: "SIGSEGV",
	12: "SIGUSR2",
	13: "SIGPIPE",
	14: "SIGALRM",
	15: "SIGTERM",
	16: "SIGSTKFLT",
	17: "SIGCHLD",
	18: "SIGCONT",
	19: "SIGSTOP",
	20: "SIGTSTP",
	21: "SIGTTIN",
	22: "SIGTTOU",
	23: "SIGURG",
	24: "SIGXCPU",
	25: "SIGXFSZ",
	26: "SIGVTALRM",
	27: "SIGPROF",
	28: "SIGWINCH",
	29: "SIGIO",
	30: "SIGPWR",
	31: "SIGSYS",
};

export function signalNameFromNumber(signum: number): string | null {
	return SIGNAL_NAMES[signum] ?? null;
}

/** The shell convention pi reports for signal deaths: `128 + signum`. */
export function exitCodeForSignal(signum: number): number {
	return 128 + signum;
}
