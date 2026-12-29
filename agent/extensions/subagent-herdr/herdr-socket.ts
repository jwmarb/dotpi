/**
 * herdr-socket — the herdr access layer: NDJSON framing, RPC, push, CLI fallback.
 *
 * The connection model here is **measured, not assumed** and unusual:
 *
 *   - **RPC is one-shot per connection.** The server replies, then closes. A
 *     second request on the same connection gets `EPIPE`. So every `call()`
 *     opens its own connection; there is no pool, no keep-alive, no multiplexing
 *   - **`events.subscribe` is the exception, and it is push-only.** Its reply
 *     arrives, the connection stays open, and events stream forever after — but
 *     a *request* sent on that connection gets **no reply at all** (measured:
 *     timeout). So callers keep exactly two kinds of connection: one
 *     persistent subscription connection (events in, nothing else), and
 *     one-shot request connections.
 *   - **The CLI is the fallback arm.** `herdr api <method> <json>` does not
 *     exist; the fallback is the verb surface, reached through
 *     `herdr()` from `./herdr.ts` — the repo's
 *     one herdr seam, which never throws and already parses both reply shapes.
 *     `cliArgsFor` is the method→verb map; a method it does not name has no
 *     CLI arm and says so (`cli_unsupported`) instead of guessing.
 *
 * The framing codec is pure and exported (`splitFrames`, `parseFrame`,
 * `normalizeEventName`): the byte-level facts — frames split across chunk
 * boundaries, malformed lines, ids nobody is waiting on, push names that arrive
 * dotted for `pane.agent_status_changed` and underscored for
 * `pane_agent_detected`/`pane_exited`/`pane_closed` — are pinned by unit tests.
 *
 * Reconnect: exponential backoff (base 500 ms, cap 30 s), and a reconnect is
 * **not** complete until the maintained subscription set has been re-sent on
 * the new connection — a caller that reconnects quietly deaf is the failure
 * this exists to prevent.
 *
 * Effects are injectable (`connect`, `cliCall`, timers), so the correlation and
 * reconnect logic is unit-tested with fake sockets and a manual scheduler — no
 * live herdr, no real timers in the suite.
 *
 * @module subagent-herdr/herdr-socket
 */
import net from "node:net";

import { herdr } from "./herdr.js";
import type { HerdrCall } from "./herdr.js";
import type { HerdrEndpoint } from "./endpoint.js";

// ---------------------------------------------------------------------------
// Framing codec (pure)
// ---------------------------------------------------------------------------

/**
 * One NDJSON read: the complete lines in a buffer, and the incomplete tail.
 *
 * The caller concatenates its carry-over with each new chunk and calls this in
 * a loop; `rest` is what must be carried to the next chunk. A trailing `\r` is
 * trimmed (tolerance, not a requirement: herdr writes bare `\n`). Empty lines
 * are dropped — they carry no frame, and a blank line arriving between two
 * frames must not be counted as a malformed one.
 */
export function splitFrames(buffer: string): { frames: string[]; rest: string } {
	const frames: string[] = [];
	let rest = "";
	let start = 0;
	for (;;) {
		const nl = buffer.indexOf("\n", start);
		if (nl === -1) break;
		let line = buffer.slice(start, nl);
		if (line.endsWith("\r")) line = line.slice(0, -1);
		if (line.length > 0) frames.push(line);
		start = nl + 1;
	}
	rest = buffer.slice(start);
	return { frames, rest };
}

/** herdr's error shape: a machine-readable `code`. */
export interface HerdrError {
	code: string;
	message: string;
}

/** One parsed frame, discriminated by `kind`. */
export type Frame =
	/** A reply correlating to a request by `id`; success iff `result` is set. */
	| { kind: "reply"; id: string; result?: Record<string, unknown>; error?: HerdrError }
	/** A server push: no `id`, name routed through {@link normalizeEventName}. */
	| { kind: "event"; name: string; rawName: string; data: Record<string, unknown> }
	/** Not a JSON object, no `id` and no `event`: counted and dropped, never thrown. */
	| { kind: "malformed"; raw: string };

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

/** Parse one NDJSON line into a frame. Never throws — garbage is a `malformed` frame. */
export function parseFrame(line: string): Frame {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return { kind: "malformed", raw: line };
	}
	const obj = asRecord(parsed);
	if (!obj) return { kind: "malformed", raw: line };

	if (typeof obj.id === "string") {
		const result = asRecord(obj.result);
		if (result) return { kind: "reply", id: obj.id, result };
		const err = asRecord(obj.error);
		if (err) return { kind: "reply", id: obj.id, error: { code: String(err.code ?? "herdr_error"), message: String(err.message ?? "") } };
		// An id with neither arm is a protocol surprise; correlate it as a
		// malformed reply so the waiting call fails loud rather than hanging.
		return { kind: "malformed", raw: line };
	}
	if (typeof obj.event === "string") {
		return { kind: "event", name: normalizeEventName(obj.event), rawName: obj.event, data: asRecord(obj.data) ?? {} };
	}
	return { kind: "malformed", raw: line };
}

/**
 * Every subscription type in herdr 0.9.3's schema (measured from
 * `herdr api schema --json`), as the subscription side spells them (dotted).
 */
export const EVENT_NAMES: readonly string[] = [
	"workspace.created",
	"workspace.updated",
	"workspace.metadata_updated",
	"workspace.renamed",
	"workspace.moved",
	"workspace.reordered",
	"workspace.closed",
	"workspace.focused",
	"worktree.created",
	"worktree.opened",
	"worktree.removed",
	"tab.created",
	"tab.closed",
	"tab.focused",
	"tab.renamed",
	"tab.moved",
	"pane.created",
	"pane.closed",
	"pane.updated",
	"pane.focused",
	"pane.moved",
	"pane.exited",
	"pane.agent_detected",
	"pane.output_matched",
	"pane.agent_status_changed",
	"pane.scroll_changed",
	"layout.updated",
];

const EVENT_SET = new Set(EVENT_NAMES);

/**
 * Route a push name to its canonical dotted form, on BOTH spellings.
 *
 * Measured: the subscription type is dotted (`pane.agent_status_changed`) while
 * several *pushes* arrive underscored (`pane_agent_detected`, `pane_exited`,
 * `pane_closed`) — and `pane.agent_status_changed` arrives dotted. The rule is
 * the safe generalisation: exact dotted first (so the genuine underscores
 * inside `agent_status_changed` survive), then all-underscores→dots, and an
 * unrecognised name passes through unchanged rather than being mangled.
 */
export function normalizeEventName(name: string): string {
	if (EVENT_SET.has(name)) return name;
	// `pane_agent_detected` must become `pane.agent_detected` — the measured push
	// keeps the segment-internal underscore of `agent_detected`, so an
	// all-underscores replacement misses it. Candidate order: first-underscore
	// split, then the full replacement, then the original: an unrecognised name
	// passes through unchanged rather than being mangled.
	const first = name.indexOf("_");
	if (first > 0) {
		const dotted = `${name.slice(0, first)}.${name.slice(first + 1)}`;
		if (EVENT_SET.has(dotted)) return dotted;
	}
	const dotted = name.replaceAll("_", ".");
	return EVENT_SET.has(dotted) ? dotted : name;
}

// ---------------------------------------------------------------------------
// Requests: reply shape, ids, the CLI verb map
// ---------------------------------------------------------------------------

/** The one reply shape callers see, from either arm. */
export type SocketReply =
	| { ok: true; result: Record<string, unknown> }
	| { ok: false; code: string; message?: string };

/**
 * Transport-level failures of the pipe arm: no reply DOCUMENT came back. That is
 * not the same as "herdr never received it" — the split W12 exists to make.
 * herdr's own structured codes are NOT in this set: a refusal from a reachable
 * herdr is an answer, not a failure to retry. The errno names ride in from the
 * socket's `error` event (`ECONNREFUSED` on a dead pipe, `ENOENT` on a vanished
 * POSIX socket).
 *
 * This set describes WHAT failed; the CLI arm's permission to re-run keys on the
 * narrower {@link PRE_DELIVERY_FAILURE_CODES} subset, because "no reply came
 * back" is not "herdr never got it".
 */
export const TRANSPORT_FAILURE_CODES: ReadonlySet<string> = new Set([
	"connect_failed",
	"write_failed",
	"timeout",
	"closed",
	"socket_error",
	"ECONNREFUSED",
	"ECONNRESET",
	"EPIPE",
	"ENOENT",
	"ETIMEDOUT",
	"ENOTCONN",
	"EACCES",
	"EPERM",
]);

/**
 * The subset a CLI re-run may NOT double-execute (W12 / D6's "no blind re-send").
 *
 * These are the failures proven to happen BEFORE herdr could have received the
 * request: the connect was refused, the pipe name does not exist, the local
 * write threw, or the OS refused access to the pipe. A `timeout` or a `closed`
 * connection says nothing about delivery — herdr may well have taken the
 * `pane.send_text` / `pane.send_keys` and be typing it now — so those go back to
 * the caller to VERIFY (the transcript, the branch, a fresh `agent.get`) instead
 * of being re-sent. A duplicated Enter is a duplicated prompt; a duplicated key
 * program answers the next tab.
 */
export const PRE_DELIVERY_FAILURE_CODES: ReadonlySet<string> = new Set([
	"connect_failed",
	"write_failed",
	"ENOENT",
	"ECONNREFUSED",
	"EACCES",
	"EPERM",
]);

const str = (params: Record<string, unknown>, key: string): string | null =>
	typeof params[key] === "string" && (params[key] as string).length > 0 ? (params[key] as string) : null;

/**
 * Map a socket method onto the CLI verb surface. `null` =
 * this method has no CLI arm; `cliCall` then reports `cli_unsupported` rather
 * than inventing a command. Deliberately narrow: the verbs callers need, with
 * the measured spellings — `pane.send_keys` maps to the **agent** verb because
 * the CLI arm is the one whose Enter lands.
 */
export function cliArgsFor(method: string, params: Record<string, unknown>): string[] | null {
	switch (method) {
		case "session.snapshot":
			return ["api", "snapshot"];
		case "agent.list":
			return ["agent", "list"];
		case "pane.list":
			return ["pane", "list"];
		case "tab.list": {
			const ws = str(params, "workspace_id");
			return ws ? ["tab", "list", "--workspace", ws] : ["tab", "list"];
		}
		case "agent.get": {
			const target = str(params, "target");
			return target ? ["agent", "get", target] : null;
		}
		case "pane.get": {
			const paneId = str(params, "pane_id");
			return paneId ? ["pane", "get", paneId] : null;
		}
		case "pane.read": {
			// CLI `--source` uses dashes —
			// `recent-unwrapped`, where the socket enum is `recent_unwrapped`.
			// Any other spelling has no CLI arm, rather than a guessed one.
			const paneId = str(params, "pane_id");
			if (!paneId) return null;
			const source = str(params, "source");
			if (source !== null && source !== "visible" && source !== "recent" && source !== "recent_unwrapped" && source !== "detection") return null;
			const args = ["pane", "read", paneId];
			if (source) args.push("--source", source === "recent_unwrapped" ? "recent-unwrapped" : source);
			return args;
		}
		case "pane.send_text": {
			const paneId = str(params, "pane_id");
			const text = typeof params.text === "string" ? params.text : null;
			return paneId && text !== null ? ["pane", "send-text", paneId, text] : null;
		}
		case "pane.send_keys": {
			const paneId = str(params, "pane_id");
			const keys = Array.isArray(params.keys) && params.keys.every((k) => typeof k === "string") ? (params.keys as string[]) : null;
			return paneId && keys ? ["agent", "send-keys", paneId, ...keys] : null;
		}
		case "pane.close": {
			const paneId = str(params, "pane_id");
			return paneId ? ["pane", "close", paneId] : null;
		}
		case "tab.create": {
			const args = ["tab", "create"];
			const ws = str(params, "workspace_id");
			if (ws) args.push("--workspace", ws);
			const label = str(params, "label");
			if (label) args.push("--label", label);
			const cwd = str(params, "cwd");
			if (cwd) args.push("--cwd", cwd);
			if (params.focus === false) args.push("--no-focus");
			return args;
		}
		case "agent.start": {
			const name = str(params, "name");
			const kind = str(params, "kind");
			const paneId = str(params, "pane_id");
			if (!name || !kind || !paneId) return null;
			const args = ["agent", "start", name, "--kind", kind, "--pane", paneId];
			const extra = Array.isArray(params.args) && params.args.every((a) => typeof a === "string") ? (params.args as string[]) : [];
			if (extra.length > 0) args.push("--", ...extra);
			return args;
		}
		case "pane.report_agent_session": {
			const paneId = str(params, "pane_id");
			const source = str(params, "source");
			const agent = str(params, "agent");
			if (!paneId || !source || !agent) return null;
			const args = ["pane", "report-agent-session", paneId, "--source", source, "--agent", agent];
			if (typeof params.seq === "number" && Number.isFinite(params.seq)) args.push("--seq", String(params.seq));
			const sessionId = str(params, "agent_session_id");
			if (sessionId) args.push("--agent-session-id", sessionId);
			const sessionPath = str(params, "agent_session_path");
			if (sessionPath) args.push("--agent-session-path", sessionPath);
			const startSource = str(params, "session_start_source");
			if (startSource) args.push("--session-start-source", startSource);
			return args;
		}
		case "pane.report_agent": {
			const paneId = str(params, "pane_id");
			const source = str(params, "source");
			const agent = str(params, "agent");
			const state = str(params, "state");
			if (!paneId || !source || !agent || !state) return null;
			const args = ["pane", "report-agent", paneId, "--source", source, "--agent", agent, "--state", state];
			if (typeof params.seq === "number" && Number.isFinite(params.seq)) args.push("--seq", String(params.seq));
			const message = str(params, "message");
			if (message) args.push("--message", message);
			const sessionId = str(params, "agent_session_id");
			if (sessionId) args.push("--agent-session-id", sessionId);
			const sessionPath = str(params, "agent_session_path");
			if (sessionPath) args.push("--agent-session-path", sessionPath);
			return args;
		}
		case "pane.release_agent": {
			const paneId = str(params, "pane_id");
			const source = str(params, "source");
			const agent = str(params, "agent");
			if (!paneId || !source || !agent) return null;
			const args = ["pane", "release-agent", paneId, "--source", source, "--agent", agent];
			if (typeof params.seq === "number" && Number.isFinite(params.seq)) args.push("--seq", String(params.seq));
			return args;
		}
		default:
			return null;
	}
}

/** Run one method through the CLI verbs via the repo's herdr seam. Never throws. */
/** The herdr CLI seam `defaultCliCall` runs through (injectable for tests). */
export type HerdrCallFn = (args: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<HerdrCall>;

/**
 * Normalise a `pane read` CLI reply. The measured CLI prints raw terminal
 * text, not JSON, so `herdr()` preserves the verbatim stdout on `call.stdout`.
 * No second parser is introduced: the raw stdout becomes `result.read.text`
 * exactly as printed, with the requested (socket-spelled) source and a
 * conservative `truncated: true` — the CLI supplies no truncation metadata,
 * so claiming `false` would be inventing evidence. An exit-0 process whose
 * stdout happens to look like JSON (or like an `{"error": …}` document) is
 * terminal text, not a herdr reply, so `exitOk` — not `ok`/`data` — decides
 * failure: a rejected (non-zero) process still refuses via the caller's
 * `call.error`. A parsed `result` arm is a genuine structured reply and
 * keeps the existing `result`-arm handling. Hand-built fixtures without
 * `exitOk` keep the legacy `!ok` gate.
 */
export function paneReadCliReply(call: HerdrCall, params: Record<string, unknown>): SocketReply | undefined {
	if (call.exitOk === false) return undefined;
	if (asRecord(call.data?.result)) return undefined;
	if (call.exitOk === undefined && !call.ok) return undefined;
	const paneId = str(params, "pane_id");
	if (!paneId) return undefined;
	const source = str(params, "source");
	const readSource = source === "visible" || source === "recent" || source === "recent_unwrapped" || source === "detection" ? source : "recent";
	return {
		ok: true,
		result: {
			type: "pane_read",
			read: { pane_id: paneId, source: readSource, text: call.stdout ?? "", truncated: true },
		},
	};
}

/** Run one method through the CLI verbs via the repo's herdr seam. Never throws. */
export async function defaultCliCall(method: string, params: Record<string, unknown>, herdrCall: HerdrCallFn = herdr, signal?: AbortSignal): Promise<SocketReply> {
	const args = cliArgsFor(method, params);
	if (!args) return { ok: false, code: "cli_unsupported", message: `no CLI verb for ${method}` };
	const call = await herdrCall(args, undefined, signal);
	if (method === "pane.read") {
		const raw = paneReadCliReply(call, params);
		if (raw) return raw;
	}
	if (
		(method === "pane.report_agent" || method === "pane.report_agent_session" || method === "pane.release_agent") &&
		!call.error &&
		(call.exitOk === true || (call.exitOk === undefined && call.ok)) &&
		(call.stdout ?? "").trim() === ""
	) {
		// Report/release verbs are fire-and-forget: an exit-0 process with no
		// reply document is a successful void, not a broken reply contract.
		// A structured error above still falls through to the refusal arm.
		return { ok: true, result: {} };
	}
	if (call.ok && call.data) {
		const result = asRecord(call.data.result);
		if (result) return { ok: true, result };
		// Exit 0 with no result arm: herdr's `{"id","result"}` contract broken —
		// say so, do not pretend an empty result is a reply.
		return { ok: false, code: "malformed_cli_reply", message: `${method}: CLI reply has no result` };
	}
	return { ok: false, code: call.error ?? "cli_error" };
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

/** One `events.subscribe` entry, as the schema spells it. */
export interface SubscriptionSpec {
	type: string;
	pane_id?: string;
	[k: string]: unknown;
}

/**
 * The pane-scoped subscription variants (schema-confirmed, live-confirmed:
 * omitting a required field is an `invalid_request` **and closes the
 * connection**). There is no global status firehose — callers hold one
 * `pane.agent_status_changed` per tracked pane.
 */
export const PANE_SCOPED_SUBSCRIPTIONS: readonly string[] = [
	"pane.agent_status_changed",
	"pane.scroll_changed",
	"pane.output_matched",
];

/** A spec's identity in the maintained set: type + pane (the pane-scoped pair). */
export function subscriptionKey(spec: SubscriptionSpec): string {
	return spec.pane_id ? `${spec.type}\u0000${spec.pane_id}` : spec.type;
}

/** Why a spec would make herdr close the connection, or null when it is sound. */
export function validateSubscription(spec: SubscriptionSpec): string | null {
	if (typeof spec.type !== "string" || spec.type.length === 0) return "missing type";
	if (PANE_SCOPED_SUBSCRIPTIONS.includes(spec.type) && typeof spec.pane_id !== "string") {
		return `${spec.type} requires pane_id (pane-scoped; measured: omission closes the connection)`;
	}
	return null;
}

/** A dispatched push: canonical name, the raw wire name, and the payload. */
export interface HerdrEvent {
	name: string;
	rawName: string;
	data: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// The socket seam
// ---------------------------------------------------------------------------

/** The socket surface callers use (a `net.Socket` satisfies it). */
export interface SocketLike {
	write(data: string): void;
	destroy(): void;
	on(event: string, listener: (arg?: unknown) => void): void;
}

/** Injectable effects; the defaults are the real transport and real timers. */
export interface HerdrEffects {
	connect(pipeName: string): SocketLike;
	cliCall(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<SocketReply>;
	setTimer(cb: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
	/** Names, ids, and codes only — never parameter values (no secret logging). */
	log(message: string): void;
}

/** Patience for a one-shot request: a pipe RPC is a loopback write+read. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** Reconnect backoff: first retry after 500 ms, doubling to a 30 s ceiling. */
export const RECONNECT_BASE_MS = 500;
export const RECONNECT_CAP_MS = 30_000;

/** Backoff for attempt `n` (0-based), capped. Pure, so the curve is pinned. */
export function reconnectDelayMs(attempt: number, base = RECONNECT_BASE_MS, cap = RECONNECT_CAP_MS): number {
	return Math.min(base * 2 ** Math.max(0, attempt), cap);
}

const realEffects: HerdrEffects = {
	connect: (pipeName) => net.connect(pipeName) as unknown as SocketLike,
	cliCall: (method, params, signal) => defaultCliCall(method, params, herdr, signal),
	setTimer: (cb, ms) => setTimeout(cb, ms),
	clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	log: (message) => console.error(`[herdr-socket] ${message}`),
};

/** The control surface callers build on. */
export interface HerdrSocket {
	/** Open (and keep open) the subscription connection. Idempotent. */
	start(): void;
	/** Shut down: no reconnects, all connections destroyed, timers cleared. */
	close(): void;
	/**
	 * One request. Pipe arm: a fresh one-shot connection (the server closes
	 * after replying; a second request on the same connection is `EPIPE`).
	 * Only a failure PROVEN pre-delivery ({@link PRE_DELIVERY_FAILURE_CODES}: connect
	 * refused, no such pipe, the local write threw, access denied) falls back to the
	 * CLI verb arm. Everything else — an app-level `{"id","error"}` reply, a
	 * `timeout`, a connection `closed` before the reply — is returned as-is, because
	 * delivery is UNPROVEN and re-running a mutating verb would double-execute it
	 * (W12 / D6's no-blind-re-send). The caller verifies those from the transcript
	 * or a fresh `agent.get`.
	 */
	call(method: string, params?: Record<string, unknown>): Promise<SocketReply>;
	/**
	 * Merge specs into the maintained subscription set. Pane-scoped specs
	 * missing `pane_id` are **rejected** here — sending them would make herdr
	 * close the connection and take every live subscription with it. A change
	 * while connected re-handshakes on a fresh connection (measured: a second
	 * `events.subscribe` on the live one is unproven; a fresh connection with
	 * the full set is the measured arm).
	 */
	subscribe(specs: readonly SubscriptionSpec[]): { accepted: number; rejected: { spec: SubscriptionSpec; reason: string }[] };
	/**
	 * Make the maintained set EXACTLY these specs (W3): a pane-scoped spec whose
	 * pane left the snapshot is DROPPED here, not retained indefinitely.
	 * A stale spec is re-sent on every re-handshake, and an `invalid_request`
	 * subscription closes the connection — so a spec herdr
	 * no longer accepts could get the push connection refused over and over. A
	 * change while connected re-handshakes on a fresh connection with the new
	 * full set (same arm as {@link subscribe}: the set, never a delta). An
	 * unchanged set is a no-op — no connection churn, because every observation
	 * re-syncs and a quiet tree must not cost a handshake. Specs are rejected
	 * exactly as `subscribe` rejects them (pane-scoped without `pane_id`).
	 */
	replace(specs: readonly SubscriptionSpec[]): { accepted: number; removed: number; rejected: { spec: SubscriptionSpec; reason: string }[] };
	/** Observe pushes (names canonicalised). Returns the unsubscribe. */
	onEvent(handler: (event: HerdrEvent) => void): () => void;
	/** Counters for the caller's log. Never throws. */
	status(): {
		endpoint: HerdrEndpoint["kind"];
		subscribed: boolean;
		subscriptionCount: number;
		reconnects: number;
		requests: number;
		cliFallbacks: number;
		malformedFrames: number;
		unknownIds: number;
	};
}

/**
 * Build the access layer over a resolved endpoint.
 *
 * `endpoint.kind === "cli"` (no pipe evidence) makes every `call` go straight
 * through the CLI verbs; the subscription arm simply never opens — push is a
 * socket-only capability, and a CLI-only caller polls (snapshot
 * accessors are its tree source).
 */
export function createHerdrSocket(endpoint: HerdrEndpoint, effects: Partial<HerdrEffects> = {}): HerdrSocket {
	const eff: HerdrEffects = { ...realEffects, ...effects };

	let seq = 0;
	const nextId = (what: string): string => `herdr:${what}:${++seq}`;

	const handlers = new Set<(event: HerdrEvent) => void>();
	const subscriptions = new Map<string, SubscriptionSpec>();

	let closing = false;
	// --- request arm -------------------------------------------------------
	let requests = 0;
	let cliFallbacks = 0;
	const inflightRequests = new Set<() => void>();

	const requestOverOneShot = (method: string, params: Record<string, unknown>): Promise<SocketReply> =>
		new Promise<SocketReply>((resolve) => {
			const id = nextId("req");
			let settled = false;
			let buffer = "";
			let timer: unknown = null;
			let sock: SocketLike;
			const finish = (reply: SocketReply): void => {
				if (settled) return;
				settled = true;
				inflightRequests.delete(cancel);
				if (timer !== null) eff.clearTimer(timer);
				try {
					sock.destroy();
				} catch {
					// the server closed it already; destroying twice is fine
				}
				resolve(reply);
			};
			const cancel = (): void => finish({ ok: false, code: "closed", message: `${method}: herdr-socket closed` });
			try {
				sock = eff.connect(endpoint.kind === "pipe" ? endpoint.pipeName : "");
			} catch (e) {
				finish({ ok: false, code: "connect_failed", message: String((e as Error)?.message ?? e) });
				return;
			}
			inflightRequests.add(cancel);
			timer = eff.setTimer(() => finish({ ok: false, code: "timeout", message: `${method}: no reply in ${REQUEST_TIMEOUT_MS}ms` }), REQUEST_TIMEOUT_MS);
			sock.on("connect", () => {
				try {
					sock.write(`${JSON.stringify({ id, method, params })}\n`);
				} catch (e) {
					finish({ ok: false, code: "write_failed", message: String((e as Error)?.message ?? e) });
				}
			});
			sock.on("data", (chunk: unknown) => {
				buffer += String(chunk);
				const { frames, rest } = splitFrames(buffer);
				buffer = rest;
				for (const line of frames) {
					const frame = parseFrame(line);
					if (frame.kind === "reply" && frame.id === id) {
						finish(
							frame.result
								? { ok: true, result: frame.result }
								: { ok: false, code: frame.error?.code ?? "herdr_error", message: frame.error?.message },
						);
						return;
					}
					// A push on a request connection, an id we do not own, a
					// malformed line: nothing to do with it here; the counters
					// live on the subscription path's stats.
				}
			});
			sock.on("end", () => finish({ ok: false, code: "closed", message: `${method}: connection closed before a reply` }));
			sock.on("close", () => finish({ ok: false, code: "closed", message: `${method}: connection closed before a reply` }));
			sock.on("error", (err: unknown) =>
				finish({ ok: false, code: String((err as NodeJS.ErrnoException)?.code ?? "socket_error") }),
			);
		});

	// CLI fallback processes are not cancelled by socket teardown, so each
	// one gets its own AbortController (aborted from close()); the race also
	// settles the caller as closed even if an injected cliCall ignores its
	// signal, and a late reply after abort is ignored.
	const cliAbortControllers = new Set<AbortController>();
	const runCliCall = async (method: string, params: Record<string, unknown>): Promise<SocketReply> => {
		if (closing) return { ok: false, code: "closed", message: "herdr-socket is closed" };
		const controller = new AbortController();
		cliAbortControllers.add(controller);
		let onAbort: (() => void) | null = null;
		const aborted = new Promise<SocketReply>((resolve) => {
			onAbort = () => resolve({ ok: false, code: "closed", message: "herdr-socket is closed" });
			if (controller.signal.aborted) onAbort();
			else controller.signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			let result: SocketReply;
			try {
				result = await Promise.race([eff.cliCall(method, params, controller.signal), aborted]);
			} catch (e) {
				if (controller.signal.aborted) return { ok: false, code: "closed", message: "herdr-socket is closed" };
				throw e;
			}
			if (controller.signal.aborted) return { ok: false, code: "closed", message: "herdr-socket is closed" };
			return result;
		} finally {
			if (onAbort) controller.signal.removeEventListener("abort", onAbort);
			cliAbortControllers.delete(controller);
		}
	};

	const call = async (method: string, params: Record<string, unknown> = {}): Promise<SocketReply> => {
		if (closing) return { ok: false, code: "closed", message: "herdr-socket is closed" };
		requests++;
		if (endpoint.kind === "cli") {
			cliFallbacks++;
			return runCliCall(method, params);
		}
		const reply = await requestOverOneShot(method, params);
		if (closing) return { ok: false, code: "closed", message: "herdr-socket is closed" };
		const code = reply.ok ? null : reply.code;
		if (reply.ok || code === null || !PRE_DELIVERY_FAILURE_CODES.has(code)) {
			// Herdr answered — success or a structured refusal (`agent_blocked`,
			// `agent_name_taken`, `pane_not_found`, …) — or the failure is one where
			// delivery is UNPROVEN (`timeout`, `closed`, `EPIPE`, …). Neither may be
			// re-run: a blind CLI re-send of a call herdr already received would
			// double-run the verb (D6's anti-goal). The caller verifies instead.
			return reply;
		}
		cliFallbacks++;
		eff.log(`call ${method}: socket arm never delivered (${reply.code}), CLI verb arm`);
		return runCliCall(method, params);
	};

	// --- subscription arm --------------------------------------------------
	let subSocket: SocketLike | null = null;
	let subscribed = false;
	let reconnects = 0;
	let attempts = 0;
	let reconnectTimer: unknown = null;
	let malformedFrames = 0;
	let unknownIds = 0;

	const scheduleReconnect = (): void => {
		if (closing || reconnectTimer !== null || subscriptions.size === 0) return;
		const delay = reconnectDelayMs(attempts);
		attempts++;
		reconnectTimer = eff.setTimer(() => {
			reconnectTimer = null;
			openSubscription();
		}, delay);
	};

	const openSubscription = (): void => {
		if (closing || endpoint.kind !== "pipe" || subscriptions.size === 0) return;
		if (subSocket) return; // one persistent connection
		let sock: SocketLike;
		try {
			sock = eff.connect(endpoint.pipeName);
		} catch (e) {
			eff.log(`subscribe connect failed: ${String((e as Error)?.message ?? e)}`);
			scheduleReconnect();
			return;
		}
		subSocket = sock;
		const subId = nextId("sub");
		let buffer = "";
		sock.on("connect", () => {
			try {
				sock.write(`${JSON.stringify({ id: subId, method: "events.subscribe", params: { subscriptions: [...subscriptions.values()] } })}\n`);
			} catch (e) {
				eff.log(`subscribe write failed: ${String((e as Error)?.message ?? e)}`);
			}
		});
		sock.on("data", (chunk: unknown) => {
			buffer += String(chunk);
			const { frames, rest } = splitFrames(buffer);
			buffer = rest;
			for (const line of frames) {
				const frame = parseFrame(line);
				if (frame.kind === "malformed") {
					malformedFrames++;
					eff.log(`malformed frame dropped (${line.length} bytes)`);
					continue;
				}
				if (frame.kind === "reply") {
					if (frame.id === subId) {
						if (frame.result?.type === "subscription_started") {
							subscribed = true;
							attempts = 0; // a completed handshake rebills the next outage cheap
						} else if (frame.error) {
							// Measured: an invalid subscription request is an
							// `invalid_request` *and closes the connection* —
							// surface the code, let the close path re-schedule.
							eff.log(`subscribe refused: ${frame.error.code} — ${frame.error.message}`);
						}
					} else {
						unknownIds++;
					}
					continue;
				}
				for (const handler of handlers) handler({ name: frame.name, rawName: frame.rawName, data: frame.data });
			}
		});
		const onGone = (why: string): void => {
			if (subSocket !== sock) return;
			subSocket = null;
			subscribed = false;
			if (closing) return;
			eff.log(`subscription connection ${why}; reconnect scheduled`);
			reconnects++;
			scheduleReconnect();
		};
		sock.on("end", () => onGone("ended"));
		sock.on("close", () => onGone("closed"));
		sock.on("error", (err: unknown) => onGone(`error ${String((err as NodeJS.ErrnoException)?.code ?? err)}`));
	};

	return {
		start() {
			openSubscription();
		},
		close() {
			closing = true;
			if (reconnectTimer !== null) {
				eff.clearTimer(reconnectTimer);
				reconnectTimer = null;
			}
			if (subSocket) {
				try {
					subSocket.destroy();
				} catch {
					// already gone
				}
				subSocket = null;
			}
			subscribed = false;
			for (const cancel of [...inflightRequests]) cancel();
			inflightRequests.clear();
			for (const controller of [...cliAbortControllers]) controller.abort();
		},
		call,
		subscribe(specs) {
			const rejected: { spec: SubscriptionSpec; reason: string }[] = [];
			let accepted = 0;
			for (const spec of specs) {
				const reason = validateSubscription(spec);
				if (reason) {
					rejected.push({ spec, reason });
					continue;
				}
				const key = subscriptionKey(spec);
				if (subscriptions.has(key)) continue;
				subscriptions.set(key, spec);
				accepted++;
			}
			if (accepted > 0 && subSocket) {
				// Re-handshake with the full maintained set on a fresh
				// connection: the union, never a delta — the server has no
				// notion of "add one" over a one-shot `events.subscribe`.
				eff.log(`subscription set grew by ${accepted}; re-handshaking`);
				const sock = subSocket;
				subSocket = null; // suppress the close path's reconnect bookkeeping
				subscribed = false;
				try {
					sock.destroy();
				} catch {
					// already gone
				}
				openSubscription();
			}
			return { accepted, rejected };
		},
		replace(specs) {
			const rejected: { spec: SubscriptionSpec; reason: string }[] = [];
			const next = new Map<string, SubscriptionSpec>();
			for (const spec of specs) {
				const reason = validateSubscription(spec);
				if (reason) {
					rejected.push({ spec, reason });
					continue;
				}
				next.set(subscriptionKey(spec), spec);
			}
			// Identity is the key (type + pane): same keys means the same specs
			// (callers rebuild them from the snapshot), so an unchanged set is a
			// no-op — every observation re-syncs, and a quiet tree must not churn.
			const changed = subscriptions.size !== next.size || [...subscriptions.keys()].some((key) => !next.has(key));
			let removed = 0;
			for (const key of [...subscriptions.keys()]) {
				if (next.has(key)) continue;
				subscriptions.delete(key);
				removed++;
			}
			for (const [key, spec] of next) subscriptions.set(key, spec);
			if (changed && subSocket) {
				// Re-handshake with the full maintained set on a fresh connection
				// (the union arm, minus the members that left): the old connection
				// may still be pushing events for a pane that is no longer tracked.
				eff.log(`subscription set changed (now ${subscriptions.size}, dropped ${removed}); re-handshaking`);
				const sock = subSocket;
				subSocket = null; // suppress the close path's reconnect bookkeeping
				subscribed = false;
				try {
					sock.destroy();
				} catch {
					// already gone
				}
				openSubscription();
			}
			return { accepted: subscriptions.size, removed, rejected };
		},
		onEvent(handler) {
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
		status() {
			return {
				endpoint: endpoint.kind,
				subscribed,
				subscriptionCount: subscriptions.size,
				reconnects,
				requests,
				cliFallbacks,
				malformedFrames,
				unknownIds,
			};
		},
	};
}
