/**
 * Tests for subagent-herdr/herdr-socket.ts — framing, correlation, push, fallback.
 *
 * No live herdr and no builtins faked: the transport and the timers are
 * **injected** (the module's effects seam), so the suite drives real
 * correlation logic against fake sockets and a manual scheduler. It keeps the
 * file in check.sh's grouped run. It pins the measured protocol facts:
 *
 *   - NDJSON framing, frames split across chunk boundaries;
 *   - replies correlate by `id`; a malformed line and a reply whose id nobody
 *     awaits are counted and dropped, never thrown;
 *   - push names route on BOTH spellings — dotted `pane.agent_status_changed`,
 *     underscored `pane_agent_detected`/`pane_exited`/`pane_closed`;
 *   - RPC is one-shot per connection: two calls ⇒ two connections;
 *   - transport failure falls back to the CLI verb arm; a structured herdr
 *     refusal does NOT (the CLI must never re-run a verb herdr answered).
 *
 * Run from the repo root: `bun test agent/extensions/subagent-herdr/herdr-socket.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import {
	PANE_SCOPED_SUBSCRIPTIONS,
	PRE_DELIVERY_FAILURE_CODES,
	RECONNECT_BASE_MS,
	RECONNECT_CAP_MS,
	TRANSPORT_FAILURE_CODES,
	cliArgsFor,
	createHerdrSocket,
	defaultCliCall,
	normalizeEventName,
	parseFrame,
	reconnectDelayMs,
	splitFrames,
	subscriptionKey,
	validateSubscription,
} from "./herdr-socket.js";
import type { HerdrEvent, HerdrEffects, SocketLike, SocketReply, SubscriptionSpec } from "./herdr-socket.js";
import type { HerdrEndpoint } from "./endpoint.js";

// ---------------------------------------------------------------------------
// Framing codec (pure)
// ---------------------------------------------------------------------------

describe("splitFrames", () => {
	test("complete lines split, the rest is carried", () => {
		const r = splitFrames('{"a":1}\n{"b":2}\n');
		expect(r.frames).toEqual(['{"a":1}', '{"b":2}']);
		expect(r.rest).toBe("");
	});

	test("a frame split across a chunk boundary reassembles", () => {
		const wire = '{"id":"x","result":{"type":"session_snapshot"}}\n{"id":"y","result":{"type":"ok"}}\n';
		const nl1 = wire.indexOf("\n");
		const first = splitFrames(wire.slice(0, 17)); // mid-first-frame
		expect(first.frames).toEqual([]);
		expect(first.rest).toBe(wire.slice(0, 17));
		// Next chunk completes frame 1 and dies mid-frame-2.
		const second = splitFrames(first.rest + wire.slice(17, nl1 + 21));
		expect(second.frames).toEqual([wire.slice(0, nl1)]);
		const third = splitFrames(second.rest + wire.slice(nl1 + 21));
		expect(third.frames).toEqual([wire.slice(nl1 + 1, wire.length - 1)]);
		expect(third.rest).toBe("");
	});
	test("a trailing \\r is trimmed; blank lines are not frames", () => {
		const r = splitFrames('{"a":1}\r\n\n{"b":2}\n');
		expect(r.frames).toEqual(['{"a":1}', '{"b":2}']);
	});

	test("no newline yet: nothing is a frame, everything is the rest", () => {
		const r = splitFrames('{"partial":tr');
		expect(r.frames).toEqual([]);
		expect(r.rest).toBe('{"partial":tr');
	});
});

describe("parseFrame", () => {
	test("a result reply correlates by id", () => {
		const f = parseFrame('{"id":"cap-1","result":{"type":"session_snapshot"}}');
		expect(f).toEqual({ kind: "reply", id: "cap-1", result: { type: "session_snapshot" } });
	});

	test("an error reply carries the machine code", () => {
		const f = parseFrame('{"id":"cap-1","error":{"code":"pane_not_found","message":"pane w5:p7M not found"}}');
		expect(f.kind === "reply" && f.error).toEqual({ code: "pane_not_found", message: "pane w5:p7M not found" });
	});

	test("push frames have no id, and data arrives as an object (empty when absent)", () => {
		const f = parseFrame('{"event":"pane_closed","data":{"pane_id":"w5:p1"}}');
		expect(f.kind === "event" && f.data).toEqual({ pane_id: "w5:p1" });
		const bare = parseFrame('{"event":"pane.closed"}');
		expect(bare.kind === "event" && bare.data).toEqual({});
	});

	test("garbage is a malformed frame, never a throw", () => {
		for (const line of ["not json", "", "[1,2]", '{"id":1}', '{"id":"x"}', '{"no":"id-no-event"}']) {
			expect(parseFrame(line).kind, line).toBe("malformed");
		}
	});
});

describe("normalizeEventName — route on BOTH spellings", () => {
	test("measured pushes", () => {
		expect(normalizeEventName("pane.agent_status_changed")).toBe("pane.agent_status_changed"); // dotted, genuine underscores survive
		expect(normalizeEventName("pane_agent_detected")).toBe("pane.agent_detected");
		expect(normalizeEventName("pane_exited")).toBe("pane.exited");
		expect(normalizeEventName("pane_closed")).toBe("pane.closed");
	});

	test("the wider set, and the passthrough rule", () => {
		expect(normalizeEventName("workspace_created")).toBe("workspace.created");
		expect(normalizeEventName("layout_updated")).toBe("layout.updated");
		expect(normalizeEventName("tab.created")).toBe("tab.created");
		expect(normalizeEventName("pane.agent.status.changed")).toBe("pane.agent.status.changed"); // mangling refused
		expect(normalizeEventName("future_event_x")).toBe("future_event_x");
	});
});

// ---------------------------------------------------------------------------
// CLI verb map
// ---------------------------------------------------------------------------

describe("cliArgsFor — the verb surface, not `herdr api <method>`", () => {
	const P: Record<string, Record<string, unknown>> = {
		snapshot: {},
		agentList: {},
		paneList: {},
		tabList: { workspace_id: "w5" },
		agentGet: { target: "w5:p1" },
		paneGet: { pane_id: "w5:p1" },
		paneSendKeys: { pane_id: "w5:p1", keys: ["enter"] },
		paneText: { pane_id: "w5:p1", text: "hi\n\n" },
		paneClose: { pane_id: "w5:p5" },
		tabCreate: { workspace_id: "w5", label: "herdr", cwd: "C:\\x", focus: false },
		agentStart: { name: "herdr01", kind: "pi", pane_id: "w5:p9", args: ["--approve"] },
	};

	test("measured argv shapes", () => {
		expect(cliArgsFor("session.snapshot", P.snapshot!)).toEqual(["api", "snapshot"]);
		expect(cliArgsFor("agent.get", P.agentGet!)).toEqual(["agent", "get", "w5:p1"]);
		expect(cliArgsFor("agent.list", P.agentList!)).toEqual(["agent", "list"]);
		expect(cliArgsFor("pane.list", P.paneList!)).toEqual(["pane", "list"]);
		expect(cliArgsFor("tab.list", P.tabList!)).toEqual(["tab", "list", "--workspace", "w5"]);
		// pane.send_keys maps to the AGENT verb: the CLI Enter is the one that lands.
		expect(cliArgsFor("pane.send_keys", P.paneSendKeys!)).toEqual(["agent", "send-keys", "w5:p1", "enter"]);
		expect(cliArgsFor("pane.send_text", P.paneText!)).toEqual(["pane", "send-text", "w5:p1", "hi\n\n"]);
		expect(cliArgsFor("pane.get", P.paneGet!)).toEqual(["pane", "get", "w5:p1"]);
		expect(cliArgsFor("pane.close", P.paneClose!)).toEqual(["pane", "close", "w5:p5"]);
		expect(cliArgsFor("tab.create", P.tabCreate!)).toEqual(["tab", "create", "--workspace", "w5", "--label", "herdr", "--cwd", "C:\\x", "--no-focus"]);
		expect(cliArgsFor("agent.start", P.agentStart!)).toEqual(["agent", "start", "herdr01", "--kind", "pi", "--pane", "w5:p9", "--", "--approve"]);
	});

	test("pane.read maps the socket source spelling to the CLI spelling", () => {
		expect(cliArgsFor("pane.read", { pane_id: "w5:p1", source: "recent_unwrapped" })).toEqual(["pane", "read", "w5:p1", "--source", "recent-unwrapped"]);
		expect(cliArgsFor("pane.read", { pane_id: "w5:p1", source: "recent" })).toEqual(["pane", "read", "w5:p1", "--source", "recent"]);
		expect(cliArgsFor("pane.read", { pane_id: "w5:p1", source: "visible" })).toEqual(["pane", "read", "w5:p1", "--source", "visible"]);
		expect(cliArgsFor("pane.read", { pane_id: "w5:p1", source: "detection" })).toEqual(["pane", "read", "w5:p1", "--source", "detection"]);
		expect(cliArgsFor("pane.read", { pane_id: "w5:p1" })).toEqual(["pane", "read", "w5:p1"]);
		expect(cliArgsFor("pane.read", { source: "recent" })).toBeNull();
		expect(cliArgsFor("pane.read", { pane_id: "w5:p1", source: "recent-unwrapped" })).toBeNull(); // CLI spelling is not a socket source
	});

	test("missing required params and unmapped methods produce null — no invented verbs", () => {
		expect(cliArgsFor("agent.get", {})).toBeNull();
		expect(cliArgsFor("pane.send_keys", { pane_id: "w5:p1", keys: "enter" })).toBeNull();
		expect(cliArgsFor("events.subscribe", {})).toBeNull();
		expect(cliArgsFor("server.stop", {})).toBeNull();
	});

	test("defaultCliCall reports cli_unsupported without spawning anything", async () => {
		const r = await defaultCliCall("server.stop", {});
		expect(r.ok).toBe(false);
		expect(!r.ok && r.code).toBe("cli_unsupported");
	});

	test("defaultCliCall preserves plain-text pane.read stdout as a pane_read result with truncated:true", async () => {
		const seen: string[][] = [];
		const fakeHerdr = async (args: string[]) => {
			seen.push(args);
			return { ok: true, data: null, stdout: "PS C:\\repo>\n", error: null, stderr: "" };
		};
		const r = await defaultCliCall("pane.read", { pane_id: "w5:p1", source: "recent_unwrapped" }, fakeHerdr);
		expect(seen).toEqual([["pane", "read", "w5:p1", "--source", "recent-unwrapped"]]);
		expect(r.ok).toBe(true);
		if (!r.ok) throw new Error("unreachable");
		expect(r.result).toEqual({
			type: "pane_read",
			read: { pane_id: "w5:p1", source: "recent_unwrapped", text: "PS C:\\repo>\n", truncated: true },
		});
	});

	test("defaultCliCall pane.read without a source defaults to recent in the raw result", async () => {
		const r = await defaultCliCall("pane.read", { pane_id: "w5:p1" }, async () => ({ ok: true, data: null, stdout: "PS> ", error: null, stderr: "" }));
		expect(r.ok && r.result.read).toEqual({ pane_id: "w5:p1", source: "recent", text: "PS> ", truncated: true });
	});

	test("defaultCliCall pane.read failure does not invent a raw read", async () => {
		const r = await defaultCliCall("pane.read", { pane_id: "w5:p1" }, async () => ({ ok: false, data: null, stdout: "", error: "herdr exited 1", stderr: "" }));
		expect(r).toEqual({ ok: false, code: "herdr exited 1" });
	});

	test("defaultCliCall pane.read preserves JSON-looking stdout verbatim (exit 0, no result arm)", async () => {
		const r = await defaultCliCall("pane.read", { pane_id: "w5:p1", source: "recent_unwrapped" }, async () => ({
			ok: true, data: { foo: "bar" }, stdout: '{ "foo": "bar" }\n', error: null, stderr: "", exitOk: true,
		}));
		expect(r.ok).toBe(true);
		if (!r.ok) throw new Error("unreachable");
		expect(r.result.read).toEqual({ pane_id: "w5:p1", source: "recent_unwrapped", text: '{ "foo": "bar" }\n', truncated: true });
	});

	test("defaultCliCall pane.read preserves error-shaped stdout as terminal text when the process exited 0", async () => {
		const r = await defaultCliCall("pane.read", { pane_id: "w5:p1", source: "recent" }, async () => ({
			ok: false, data: { error: { code: "pane_not_found", message: "gone" }, id: "cli:pane:read" }, stdout: '{ "error": { "code": "pane_not_found", "message": "gone" } }\n', error: "pane_not_found", stderr: "", exitOk: true,
		}));
		expect(r.ok).toBe(true);
		if (!r.ok) throw new Error("unreachable");
		expect(r.result.read).toEqual({ pane_id: "w5:p1", source: "recent", text: '{ "error": { "code": "pane_not_found", "message": "gone" } }\n', truncated: true });
	});

	test("defaultCliCall pane.read still refuses a genuine structured CLI failure (non-zero exit)", async () => {
		const r = await defaultCliCall("pane.read", { pane_id: "w5:p1", source: "recent" }, async () => ({
			ok: false, data: { error: { code: "pane_not_found", message: "gone" }, id: "cli:pane:read" }, stdout: '', error: "pane_not_found", stderr: '{ "error": { "code": "pane_not_found", "message": "gone" } }\n', exitOk: false,
		}));
		expect(r).toEqual({ ok: false, code: "pane_not_found" });
	});

	test("defaultCliCall pane.read still prefers a structured result arm over raw stdout", async () => {
		const r = await defaultCliCall("pane.read", { pane_id: "w5:p1", source: "recent" }, async () => ({
			ok: true, data: { id: "cli:pane:read", result: { type: "pane_read", read: { pane_id: "w5:p1", source: "recent", text: "structured\n", truncated: false } } }, stdout: '{ "id": "cli:pane:read", "result": { "type": "pane_read" } }\n', error: null, stderr: "", exitOk: true,
		}));
		expect(r.ok && r.result.read).toEqual({ type: "pane_read", read: { pane_id: "w5:p1", source: "recent", text: "structured\n", truncated: false } }.read);
	});
});

// ---------------------------------------------------------------------------
// Agent report/release CLI arms (root reporter)
// ---------------------------------------------------------------------------

describe("cliArgsFor — pane.report_agent* and pane.release_agent", () => {
	const reportSession = { pane_id: "w1:p1", source: "herdr:pi", agent: "pi", seq: 3, agent_session_id: "sess-1", agent_session_path: "/sessions/sess-1.jsonl", session_start_source: "startup" };
	test("report-agent-session maps to the Pi-Bolt CLI shape", () => {
		expect(cliArgsFor("pane.report_agent_session", reportSession)).toEqual([
			"pane", "report-agent-session", "w1:p1",
			"--source", "herdr:pi", "--agent", "pi", "--seq", "3",
			"--agent-session-id", "sess-1", "--agent-session-path", "/sessions/sess-1.jsonl",
			"--session-start-source", "startup",
		]);
		expect(cliArgsFor("pane.report_agent_session", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi" })).toEqual([
			"pane", "report-agent-session", "w1:p1", "--source", "herdr:pi", "--agent", "pi",
		]);
		expect(cliArgsFor("pane.report_agent_session", { pane_id: "w1:p1", agent: "pi" })).toBeNull();
	});

	test("report-agent maps state, seq, message, and session fields", () => {
		expect(cliArgsFor("pane.report_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi", state: "working", seq: 4, message: "busy", agent_session_id: "sess-1" })).toEqual([
			"pane", "report-agent", "w1:p1",
			"--source", "herdr:pi", "--agent", "pi", "--state", "working", "--seq", "4",
			"--message", "busy", "--agent-session-id", "sess-1",
		]);
		expect(cliArgsFor("pane.report_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi" })).toBeNull();
	});

	test("release-agent maps source, agent, and seq", () => {
		expect(cliArgsFor("pane.release_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi", seq: 9 })).toEqual([
			"pane", "release-agent", "w1:p1", "--source", "herdr:pi", "--agent", "pi", "--seq", "9",
		]);
		expect(cliArgsFor("pane.release_agent", { source: "herdr:pi", agent: "pi" })).toBeNull();
	});

	test("pane.send_keys keeps the pre-existing agent verb", () => {
		expect(cliArgsFor("pane.send_keys", { pane_id: "w5:p1", keys: ["enter"] })).toEqual(["agent", "send-keys", "w5:p1", "enter"]);
	});
});

describe("defaultCliCall — empty-success report/release replies", () => {
	test("exit-0 empty stdout is a successful void reply for report and release methods", async () => {
		const seen: string[][] = [];
		const fakeHerdr = async (args: string[]) => {
			seen.push(args);
			return { ok: true, data: null, stdout: "", error: null, stderr: "", exitOk: true };
		};
		expect(await defaultCliCall("pane.report_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi", state: "idle" }, fakeHerdr)).toEqual({ ok: true, result: {} });
		expect(await defaultCliCall("pane.release_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi" }, fakeHerdr)).toEqual({ ok: true, result: {} });
		expect(seen[0]![0]).toBe("pane");
	});

	test("a structured refusal is preserved, not swallowed by the empty-success rule", async () => {
		const r = await defaultCliCall("pane.report_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi", state: "idle" }, async () => ({
			ok: false, data: { error: { code: "pane_not_found", message: "gone" }, id: "cli:pane:report_agent" }, stdout: "", error: "pane_not_found", stderr: "", exitOk: false,
		}));
		expect(r).toEqual({ ok: false, code: "pane_not_found" });
	});

	test("exit-0 non-empty stdout without a parsed reply still refuses (not an empty-success void)", async () => {
		const r = await defaultCliCall("pane.report_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi", state: "idle" }, async () => ({
			ok: true, data: null, stdout: "not json\n", error: null, stderr: "", exitOk: true,
		}));
		expect(r).toEqual({ ok: false, code: "cli_error" });
	});
});

describe("defaultCliCall — AbortSignal forwarding", () => {
	test("forwards the caller's signal to the CLI seam", async () => {
		const controller = new AbortController();
		const seen: { args: string[]; timeoutMs: number | undefined; signal: AbortSignal | undefined } = { args: [], timeoutMs: undefined, signal: undefined };
		const r = await defaultCliCall(
			"pane.report_agent",
			{ pane_id: "w1:p1", source: "herdr:pi", agent: "pi", state: "idle" },
			async (args, timeoutMs, signal) => {
				seen.args = args;
				seen.timeoutMs = timeoutMs;
				seen.signal = signal;
				return { ok: true, data: null, stdout: "", error: null, stderr: "", exitOk: true };
		},
			controller.signal,
		);
		expect(r).toEqual({ ok: true, result: {} });
		expect(seen.signal).toBe(controller.signal);
		expect(seen.args[0]).toBe("pane");
	});
});


// ---------------------------------------------------------------------------
// Reconnect backoff curve
// ---------------------------------------------------------------------------

describe("reconnectDelayMs", () => {
	test("500 ms base, doubling, 30 s ceiling", () => {
		expect(reconnectDelayMs(0)).toBe(RECONNECT_BASE_MS);
		expect(reconnectDelayMs(1)).toBe(1000);
		expect(reconnectDelayMs(5)).toBe(16000);
		expect(reconnectDelayMs(10)).toBe(RECONNECT_CAP_MS);
	});
});

// ---------------------------------------------------------------------------
// The socket seam, over fake sockets + a manual scheduler
// ---------------------------------------------------------------------------

class FakeSocket extends EventEmitter implements SocketLike {
	writes: string[] = [];
	destroyed = false;
	write(s: string): void {
		this.writes.push(s);
	}
	destroy(): void {
		this.destroyed = true;
	}
	emitData(s: string): void {
		this.emit("data", Buffer.from(s, "utf8"));
	}
	/** The last request line, parsed. */
	lastRequest(): { id: string; method: string; params: Record<string, unknown> } {
		return JSON.parse(this.writes[this.writes.length - 1] ?? "null");
	}
}

/** Manual scheduler: fires every pending timer, recording the requested delays. */
function scheduler() {
	let seq = 0;
	const timers = new Map<number, () => void>();
	return {
		delays: [] as number[],
		setTimer(cb: () => void, ms: number): unknown {
			this.delays.push(ms);
			const id = ++seq;
			timers.set(id, cb);
			return id;
		},
		clearTimer(handle: unknown): void {
			timers.delete(handle as number);
		},
		pending: () => timers.size,
		fireAll(): void {
			const due = [...timers.entries()];
			timers.clear();
			for (const [, cb] of due) cb();
		},
	};
}

const PIPE: HerdrEndpoint = { kind: "pipe", pipeName: "\\\\.\\pipe\\herdr-ctl-test", source: "env" };

function harness(endpoint: HerdrEndpoint = PIPE, opts: { connectThrows?: boolean } = {}) {
	const sockets: FakeSocket[] = [];
	const cliCalls: { method: string; params: Record<string, unknown> }[] = [];
	const sched = scheduler();
	const logs: string[] = [];
	const events: HerdrEvent[] = [];
	const effects: HerdrEffects = {
		connect: () => {
			if (opts.connectThrows) throw new Error("connect_failed");
			const s = new FakeSocket();
			sockets.push(s);
			return s;
		},
		cliCall: async (method, params) => {
			cliCalls.push({ method, params });
			return { ok: true, result: { type: "ok", arm: "cli" } } satisfies SocketReply;
		},
		setTimer: (cb, ms) => sched.setTimer(cb, ms),
		clearTimer: (h) => sched.clearTimer(h),
		log: (m) => logs.push(m),
	};
	const hs = createHerdrSocket(endpoint, effects);
	hs.onEvent((e) => events.push(e));
	return { hs, sockets, cliCalls, sched, logs, events };
}

describe("call — RPC is one-shot per connection", () => {
	test("one connection per request, correlated by id, destroyed after the reply", async () => {
		const h = harness();
		const p = h.hs.call("session.snapshot", {});
		expect(h.sockets.length).toBe(1);
		h.sockets[0]!.emit("connect");
		const req = h.sockets[0]!.lastRequest();
		expect(req.method).toBe("session.snapshot");
		expect(req.params).toEqual({});
		expect(typeof req.id).toBe("string");
		h.sockets[0]!.emitData(`${JSON.stringify({ id: req.id, result: { type: "session_snapshot", snapshot: { panes: [] } } })}\n`);
		const reply = await p;
		expect(reply.ok).toBe(true);
		expect(reply.ok && reply.result.type).toBe("session_snapshot");
		expect(h.sockets[0]!.destroyed).toBe(true);
		expect(h.hs.status().cliFallbacks).toBe(0);
	});

	test("two concurrent calls ⇒ two connections, replies resolve out of order", async () => {
		const h = harness();
		const p1 = h.hs.call("pane.list", {});
		const p2 = h.hs.call("agent.list", {});
		expect(h.sockets.length).toBe(2);
		h.sockets[0]!.emit("connect");
		h.sockets[1]!.emit("connect");
		const id1 = h.sockets[0]!.lastRequest().id;
		const id2 = h.sockets[1]!.lastRequest().id;
		expect(id1).not.toBe(id2); // unique ids: correlation across connections works
		// The SECOND connection answers first.
		h.sockets[1]!.emitData(`${JSON.stringify({ id: id2, result: { type: "agent_list", agents: [] } })}\n`);
		const r2 = await p2;
		expect(r2.ok && r2.result.type).toBe("agent_list");
		h.sockets[0]!.emitData(`${JSON.stringify({ id: id1, result: { type: "pane_list", panes: [] } })}\n`);
		const r1 = await p1;
		expect(r1.ok && r1.result.type).toBe("pane_list");
	});

	test("a reply split across chunk boundaries still resolves (framing on the wire)", async () => {
		const h = harness();
		const p = h.hs.call("session.snapshot", {});
		h.sockets[0]!.emit("connect");
		const id = h.sockets[0]!.lastRequest().id;
		const line = `${JSON.stringify({ id, result: { type: "session_snapshot" } })}\n`;
		h.sockets[0]!.emitData(line.slice(0, 9));
		h.sockets[0]!.emitData(line.slice(9, 30) + line.slice(30));
		const reply = await p;
		expect(reply.ok).toBe(true);
	});

	test("a malformed line and an id nobody awaits are ignored; the matching reply still resolves", async () => {
		const h = harness();
		const p = h.hs.call("session.snapshot", {});
		h.sockets[0]!.emit("connect");
		const id = h.sockets[0]!.lastRequest().id;
		h.sockets[0]!.emitData("this is not json\n");
		h.sockets[0]!.emitData(`${JSON.stringify({ id: "someone-elses-id", result: { type: "ok" } })}\n`);
		h.sockets[0]!.emitData(`${JSON.stringify({ id, result: { type: "session_snapshot" } })}\n`);
		const reply = await p;
		expect(reply.ok && reply.result.type).toBe("session_snapshot");
	});

	test("a structured herdr refusal is an ANSWER: returned as-is, no CLI re-run", async () => {
		const h = harness();
		const p = h.hs.call("agent.prompt", { target: "w5:p1", text: "x" });
		h.sockets[0]!.emit("connect");
		const id = h.sockets[0]!.lastRequest().id;
		h.sockets[0]!.emitData(`${JSON.stringify({ id, error: { code: "agent_blocked", message: "agent is blocked" } })}\n`);
		const reply = await p;
		expect(!reply.ok && reply.code).toBe("agent_blocked");
		expect(h.cliCalls.length).toBe(0); // the CLI arm must not re-run a verb herdr answered
		expect(h.hs.status().cliFallbacks).toBe(0);
	});

	// --- W12: the CLI fallback is restricted to failures PROVEN pre-delivery ------
	//
	// These two used to pin the opposite (a `closed` connection and a `timeout`
	// both re-ran the verb through the CLI). A `pane.send_text`/`pane.send_keys`
	// that was written and then timed out may already have executed, so re-running
	// it duplicates the text or the keystrokes — D6's "no blind re-send".

	test("W12: a connection closed before the reply is NOT re-run — the failure goes back to the caller to verify", async () => {
		const h = harness();
		const p = h.hs.call("pane.send_keys", { pane_id: "w5:p1", keys: ["enter"] });
		h.sockets[0]!.emit("connect");
		h.sockets[0]!.emit("end");
		const reply = await p;
		expect(reply.ok).toBe(false);
		expect(!reply.ok && reply.code).toBe("closed");
		expect(h.cliCalls).toHaveLength(0); // the CLI arm must not re-run an unproven-delivery verb
		expect(h.hs.status().cliFallbacks).toBe(0);
	});

	test("W12: a timed-out request is NOT re-run (manual timer, no sleep) — the wedged connection is still destroyed", async () => {
		const h = harness();
		const p = h.hs.call("pane.send_text", { pane_id: "w5:p1", text: "hello" });
		h.sockets[0]!.emit("connect");
		h.sched.fireAll(); // fires the request timeout
		const reply = await p;
		expect(reply.ok).toBe(false);
		expect(!reply.ok && reply.code).toBe("timeout");
		expect(h.cliCalls).toHaveLength(0); // a duplicate `send-text` is a duplicate prompt
		expect(h.sockets[0]!.destroyed).toBe(true); // the wedged connection is destroyed
	});

	test("W12: EPIPE / ECONNRESET / socket_error are unproven too — no CLI re-run", async () => {
		for (const code of ["EPIPE", "ECONNRESET", "socket_error", "ETIMEDOUT", "ENOTCONN"]) {
			const h = harness();
			const p = h.hs.call("pane.close", { pane_id: "w5:p1" });
			h.sockets[0]!.emit("error", Object.assign(new Error(code), { code }));
			const reply = await p;
			expect(reply.ok, code).toBe(false);
			expect(!reply.ok && reply.code, code).toBe(code);
			expect(h.cliCalls, code).toHaveLength(0);
		}
	});

	test("W12: a PRE-DELIVERY failure (connect refused / no such pipe / write threw / access denied) DOES fall back", async () => {
		for (const code of ["ECONNREFUSED", "ENOENT", "EACCES", "EPERM"]) {
			const h = harness();
			const p = h.hs.call("pane.list", {});
			h.sockets[0]!.emit("error", Object.assign(new Error(code), { code }));
			const reply = await p;
			expect(reply.ok && reply.result.arm, code).toBe("cli");
			expect(h.cliCalls[0]?.method, code).toBe("pane.list");
			expect(h.hs.status().cliFallbacks, code).toBe(1);
		}
		// A connect that throws locally is the same arm.
		// A connect that throws locally is the same arm (`connect_failed`).
		const h = harness(PIPE, { connectThrows: true });
		const reply = await h.hs.call("pane.list", {});
		expect(reply.ok && reply.result.arm).toBe("cli");
		expect(h.cliCalls[0]?.method).toBe("pane.list");
	});

	test("W12: the pre-delivery set is a strict subset of the transport failures, and excludes the unproven ones", () => {
		for (const code of PRE_DELIVERY_FAILURE_CODES) expect(TRANSPORT_FAILURE_CODES.has(code), code).toBe(true);
		for (const code of ["timeout", "closed", "EPIPE", "ECONNRESET", "ETIMEDOUT", "ENOTCONN", "socket_error"]) {
			expect(PRE_DELIVERY_FAILURE_CODES.has(code), code).toBe(false);
			expect(TRANSPORT_FAILURE_CODES.has(code), code).toBe(true);
		}
	});

	test("endpoint kind cli: connect is never attempted", async () => {
		const h = harness({ kind: "cli" });
		const reply = await h.hs.call("session.snapshot", {});
		expect(h.sockets.length).toBe(0);
		expect(reply.ok && reply.result.arm).toBe("cli");
	});

	test("close before CLI fallback returns closed without a CLI call", async () => {
		const h = harness();
		const p = h.hs.call("pane.list", {});
		h.sockets[0]!.emit("error", Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }));
		// Close synchronously, before the requestOverOneShot continuation
		// (a microtask) can decide about the CLI fallback arm.
		h.hs.close();
		const reply = await p;
		expect(reply.ok).toBe(false);
		expect(!reply.ok && reply.code).toBe("closed");
		expect(h.cliCalls).toHaveLength(0);
		expect(h.hs.status().cliFallbacks).toBe(0);
	});

	test("after close(), calls refuse with a structured code (no silent hang)", async () => {
		const h = harness();
		h.hs.close();
		const reply = await h.hs.call("pane.list", {});
		expect(!reply.ok && reply.code).toBe("closed");
	});

	test("close() settles an in-flight request as closed and destroys its socket without waiting for timeout", async () => {
		const h = harness();
		const p = h.hs.call("agent.get", { target: "w5:p1" });
		expect(h.sockets.length).toBe(1);
		h.sockets[0]!.emit("connect");
		expect(h.sched.pending()).toBe(1);

		h.hs.close();

		expect(h.sockets[0]!.destroyed).toBe(true);
		expect(h.sched.pending()).toBe(0);
		const settled = await Promise.race([
			p,
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 25)),
		]);
		expect(settled).not.toBe("pending");
		if (settled === "pending") return;
		expect(settled.ok).toBe(false);
		expect(!settled.ok && settled.code).toBe("closed");
		expect(h.cliCalls).toHaveLength(0);
	});

	test("close() aborts a pending CLI-arm call and settles it as closed, ignoring a late reply", async () => {
		const signals: AbortSignal[] = [];
		const sched = scheduler();
		const hs = createHerdrSocket({ kind: "cli" }, {
			connect: () => { throw new Error("cli endpoint must not connect"); },
			cliCall: (_method, _params, signal) => {
				signals.push(signal as AbortSignal);
				return new Promise<SocketReply>((resolve) => {
					signal?.addEventListener("abort", () => resolve({ ok: true, result: { arm: "late-cli" } }));
				});
			},
			setTimer: (cb, ms) => sched.setTimer(cb, ms),
			clearTimer: (h) => sched.clearTimer(h),
			log: () => {},
		});
		const p = hs.call("pane.report_agent", { pane_id: "w1:p1", source: "herdr:pi", agent: "pi", state: "idle" });
		expect(signals).toHaveLength(1);
		hs.close();
		expect(signals[0]!.aborted).toBe(true);
		const reply = await Promise.race([p, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 25))]);
		expect(reply).not.toBe("pending");
		if (reply !== "pending") expect(reply).toEqual({ ok: false, code: "closed", message: "herdr-socket is closed" });
	});

	test("close() aborts a pending CLI fallback after a pre-delivery socket failure", async () => {
		const signals: AbortSignal[] = [];
		const sockets: FakeSocket[] = [];
		const sched = scheduler();
		const hs = createHerdrSocket(PIPE, {
			connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
			cliCall: (_method, _params, signal) => {
				signals.push(signal as AbortSignal);
				return new Promise<SocketReply>((resolve) => {
					signal?.addEventListener("abort", () => resolve({ ok: true, result: { arm: "late-cli" } }));
				});
			},
			setTimer: (cb, ms) => sched.setTimer(cb, ms),
			clearTimer: (h) => sched.clearTimer(h),
			log: () => {},
		});
		const p = hs.call("pane.list", {});
		sockets[0]!.emit("error", Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }));
		await Promise.resolve();
		await Promise.resolve();
		expect(signals).toHaveLength(1);
		hs.close();
		expect(signals[0]!.aborted).toBe(true);
		const reply = await Promise.race([p, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 25))]);
		expect(reply).not.toBe("pending");
		if (reply !== "pending") expect(reply.ok).toBe(false);
	});

});

describe("subscriptions — the persistent push connection", () => {
	test("pane-scoped specs missing pane_id are rejected; the rest is accepted", () => {
		const h = harness();
		const r = h.hs.subscribe([
			{ type: "pane.agent_status_changed" }, // pane-scoped, no pane_id: refused, not sent
			{ type: "pane.closed" },
			{ type: "pane.agent_status_changed", pane_id: "w5:p1" },
		]);
		expect(r.accepted).toBe(2);
		expect(r.rejected.length).toBe(1);
		expect(r.rejected[0]!.reason).toContain("pane_id");
		for (const t of PANE_SCOPED_SUBSCRIPTIONS) {
			expect(validateSubscription({ type: t })).toContain("pane_id");
			expect(validateSubscription({ type: t, pane_id: "w5:p1" })).toBeNull();
		}
	});

	test("start opens ONE connection whose only write is events.subscribe", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.hs.start(); // idempotent
		expect(h.sockets.length).toBe(1);
		h.sockets[0]!.emit("connect");
		expect(h.sockets[0]!.writes.length).toBe(1);
		const req = h.sockets[0]!.lastRequest();
		expect(req.method).toBe("events.subscribe");
		expect(req.params.subscriptions).toEqual([{ type: "pane.closed" }]);
		h.sockets[0]!.emitData(`${JSON.stringify({ id: req.id, result: { type: "subscription_started" } })}\n`);
		expect(h.hs.status().subscribed).toBe(true);
	});

	test("no subscriptions ⇒ start opens nothing (there is no global firehose to grab)", () => {
		const h = harness();
		h.hs.start();
		expect(h.sockets.length).toBe(0);
	});

	test("pushes dispatch on BOTH spellings, rawName preserved", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.agent_status_changed", pane_id: "w5:p1" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		h.sockets[0]!.emitData('{"event":"pane.agent_status_changed","data":{"pane_id":"w5:p1","agent":{"agent_status":"working"}}}\n');
		h.sockets[0]!.emitData('{"event":"pane_agent_detected","data":{"pane_id":"w5:p1"}}\n');
		h.sockets[0]!.emitData('{"event":"pane_exited","data":{"pane_id":"w5:p1"}}\n');
		expect(h.events.map((e) => e.name)).toEqual(["pane.agent_status_changed", "pane.agent_detected", "pane.exited"]);
		expect(h.events[1]!.rawName).toBe("pane_agent_detected");
	});

	test("a push split across chunks dispatches once", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		const frame = '{"event":"pane_closed","data":{"pane_id":"w5:p9"}}\n';
		h.sockets[0]!.emitData(frame.slice(0, 13));
		h.sockets[0]!.emitData(frame.slice(13));
		expect(h.events.length).toBe(1);
		expect(h.events[0]!.name).toBe("pane.closed");
	});

	test("malformed frames and unknown ids are counted, not thrown, and pushes keep flowing", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		h.sockets[0]!.emitData("garbage\n");
		h.sockets[0]!.emitData('{"id":"nobody-awaits-this","result":{"type":"ok"}}\n');
		h.sockets[0]!.emitData('{"event":"pane_closed","data":{}}\n');
		const st = h.hs.status();
		expect(st.malformedFrames).toBe(1);
		expect(st.unknownIds).toBe(1);
		expect(h.events.length).toBe(1);
	});

	test("drop ⇒ backoff reconnect ⇒ the FULL maintained set is re-sent", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }, { type: "pane.agent_status_changed", pane_id: "w5:p1" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		const first = h.sockets[0]!.lastRequest();
		h.sockets[0]!.emitData(`${JSON.stringify({ id: first.id, result: { type: "subscription_started" } })}\n`);

		h.sockets[0]!.emit("close"); // herdr closes idle connections (measured)
		expect(h.hs.status().subscribed).toBe(false);
		expect(h.hs.status().reconnects).toBe(1);
		expect(h.sched.pending()).toBe(1);
		expect(h.sched.delays[0]).toBe(RECONNECT_BASE_MS);
		h.sched.fireAll();
		expect(h.sockets.length).toBe(2);
		h.sockets[1]!.emit("connect");
		const re = h.sockets[1]!.lastRequest();
		expect(re.method).toBe("events.subscribe");
		const types = (re.params.subscriptions as SubscriptionSpec[]).map((s) => subscriptionKey(s)).sort();
		expect(types).toEqual(["pane.agent_status_changed\u0000w5:p1", "pane.closed"]);
		h.sockets[1]!.emitData(`${JSON.stringify({ id: re.id, result: { type: "subscription_started" } })}\n`);
		expect(h.hs.status().subscribed).toBe(true);
	});

	test("backoff doubles while the handshake keeps failing, and resets after one succeeds", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		h.sockets[0]!.emit("close"); // outage 1 (never handshaked)
		h.sched.fireAll();
		h.sockets[1]!.emit("connect");
		h.sockets[1]!.emit("close"); // outage 2 — handshake never completed, backoff doubles
		h.sched.fireAll();
		h.sockets[2]!.emit("connect");
		const third = h.sockets[2]!.lastRequest();
		h.sockets[2]!.emitData(`${JSON.stringify({ id: third.id, result: { type: "subscription_started" } })}\n`);
		expect(h.sched.delays).toEqual([500, 1000]);
		h.sockets[2]!.emit("close"); // outage 3 — after a success, backoff is rebilled cheap
		h.sched.fireAll();
		expect(h.sched.delays[2]).toBe(500);
	});

	test("growing the set mid-session re-handshakes on a fresh connection with the union", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		const first = h.sockets[0]!.lastRequest();
		h.sockets[0]!.emitData(`${JSON.stringify({ id: first.id, result: { type: "subscription_started" } })}\n`);

		h.hs.subscribe([{ type: "pane.agent_status_changed", pane_id: "w5:p2" }]);
		expect(h.sockets[0]!.destroyed).toBe(true); // the old push connection is torn down
		expect(h.sockets.length).toBe(2);
		h.sockets[1]!.emit("connect");
		const req = h.sockets[1]!.lastRequest();
		expect((req.params.subscriptions as SubscriptionSpec[]).length).toBe(2); // the union, not a delta
		h.sockets[1]!.emitData(`${JSON.stringify({ id: req.id, result: { type: "subscription_started" } })}\n`);
		expect(h.hs.status().subscribed).toBe(true);
		// Duplicates are idempotent: no extra connection churn for a re-subscribe.
		const socketsBefore = h.sockets.length;
		const r = h.hs.subscribe([{ type: "pane.closed" }]);
		expect(r.accepted).toBe(0);
		expect(h.sockets.length).toBe(socketsBefore);
	});

	test("W3: replace() prunes the specs of panes that left the snapshot and re-handshakes with the shrunk set", () => {
		const h = harness();
		h.hs.subscribe([
			{ type: "pane.closed" },
			{ type: "pane.agent_status_changed", pane_id: "w5:p1" },
			{ type: "pane.agent_status_changed", pane_id: "w5:p2" },
		]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		const first = h.sockets[0]!.lastRequest();
		h.sockets[0]!.emitData(`${JSON.stringify({ id: first.id, result: { type: "subscription_started" } })}\n`);
		expect(h.hs.status().subscriptionCount).toBe(3);

		// p2 closed: the caller rebuilds the set from the snapshot — the stale
		// pane-scoped spec must be DROPPED, not kept indefinitely
		// (a stale spec re-sent on every re-handshake is an invalid_request
		// waiting to close the push connection).
		const r = h.hs.replace([
			{ type: "pane.closed" },
			{ type: "pane.agent_status_changed", pane_id: "w5:p1" },
		]);
		expect(r.removed).toBe(1);
		expect(h.sockets[0]!.destroyed).toBe(true); // the stale set is not kept on a live connection
		expect(h.sockets.length).toBe(2);
		expect(h.hs.status().subscriptionCount).toBe(2);
		h.sockets[1]!.emit("connect");
		const re = h.sockets[1]!.lastRequest();
		expect(re.method).toBe("events.subscribe");
		const keys = (re.params.subscriptions as SubscriptionSpec[]).map((s) => subscriptionKey(s)).sort();
		expect(keys).toEqual(["pane.agent_status_changed\u0000w5:p1", "pane.closed"]); // the shrunk set, not the union-with-stale
		h.sockets[1]!.emitData(`${JSON.stringify({ id: re.id, result: { type: "subscription_started" } })}\n`);
		expect(h.hs.status().subscribed).toBe(true);
	});

	test("W3: replace() with an unchanged set is a no-op — every observation re-syncs; a quiet tree must not churn", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		const first = h.sockets[0]!.lastRequest();
		h.sockets[0]!.emitData(`${JSON.stringify({ id: first.id, result: { type: "subscription_started" } })}\n`);
		const r = h.hs.replace([{ type: "pane.closed" }]);
		expect(r.removed).toBe(0);
		expect(h.sockets.length).toBe(1); // no fresh connection, no churn
		expect(h.sockets[0]!.destroyed).toBe(false);
	});

	test("W3: replace() rejects a pane-scoped spec without pane_id the same way subscribe() does", () => {
		const h = harness();
		const r = h.hs.replace([{ type: "pane.agent_status_changed" }]);
		expect(r.accepted).toBe(0);
		expect(r.rejected.length).toBe(1);
		expect(r.rejected[0]!.reason).toContain("pane_id");
		expect(h.hs.status().subscriptionCount).toBe(0);
	});

	test("close() stops the reconnect loop and clears the pending timer", () => {
		const h = harness();
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		h.sockets[0]!.emit("close"); // the server closed it: no local destroy to assert
		expect(h.sched.pending()).toBe(1);
		h.hs.close();
		expect(h.sched.pending()).toBe(0); // the armed reconnect timer is cleared
		h.sched.fireAll();
		expect(h.sockets.length).toBe(1); // no reconnect after close
	});

	test("onEvent returns a working unsubscribe", () => {
		const h = harness();
		let seen = 0;
		const off = h.hs.onEvent(() => seen++);
		h.hs.subscribe([{ type: "pane.closed" }]);
		h.hs.start();
		h.sockets[0]!.emit("connect");
		h.sockets[0]!.emitData('{"event":"pane_closed","data":{}}\n');
		expect(seen).toBe(1);
		off();
		h.sockets[0]!.emitData('{"event":"pane_closed","data":{}}\n');
		expect(seen).toBe(1);
	});
});
