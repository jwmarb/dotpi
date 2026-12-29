/**
 * Tests for subagent-herdr/root-reporter.ts — the root-only Pi-Bolt herdr
 * reporter.
 *
 * The transport is injected, so the suite drives the real queue/coalescing,
 * sequence, readback and retry logic against a recording fake socket with
 * a manual retry-timer scheduler. No live herdr, no real timers.
 *
 * Run from the repo root:
 * `bun test agent/extensions/subagent-herdr/root-reporter.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
  createRootHerdrReporter,
  type RootReporterDeps,
  type RootReporterTransport,
} from "./root-reporter.js";
import type { HerdrEndpoint } from "./endpoint.js";
import type { SocketReply } from "./herdr-socket.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeTransport implements RootReporterTransport {
  calls: { method: string; params: Record<string, unknown> }[] = [];
  closed = false;
  /** When true, every call returns a promise parked until `resolveAll`. */
  deferred = false;
  /** Scripted replies; returning `undefined` falls through to the default. */
  handler?: (method: string, params: Record<string, unknown>) => SocketReply | undefined;
	private resolvers: Array<() => void> = [];
	private canonicalSession: { kind: "path" | "id"; value: string } | undefined;
	private appliedState: string = "idle";
	private appliedSeq = 0;
  private stateChangeSeq = 0;
  /** Highest report sequence herdr accepted (applied, including rejected replacements). */
  get acceptedSeq(): number { return this.appliedSeq; }
  get stateChangeSeq(): number { return this.stateChangeSeq; }
  /** Whether a scripted timeout is assumed to have been applied server-side. Default: applied. */
  timeoutApplied = true;
  async call(method: string, params: Record<string, unknown> = {}): Promise<SocketReply> {
    this.calls.push({ method, params });
    if (this.deferred) {
      // Parked until resolveAll; close() deliberately does not resolve
      // these, so an aborted generation must not wait for them.
      await new Promise<void>((resolve) => this.resolvers.push(resolve));
    }
    let scripted: SocketReply | undefined;
    if (this.handler) scripted = this.handler(method, params);
    if (scripted !== undefined) {
      // A timeout is uncertain: herdr may have applied the report and lost
      // the reply, so it applies by default; `timeoutApplied = false` models
      // the timeout-before-apply case. Other refusals apply nothing.
      if ((method === "pane.report_agent_session" || method === "pane.report_agent") && (scripted.ok || (!scripted.ok && scripted.code === "timeout" && this.timeoutApplied))) this.applyReport(method, params);
      return scripted;
    }
    if (method === "agent.get") return this.agentGetReply();
    if (method === "pane.report_agent_session" || method === "pane.report_agent") this.applyReport(method, params);
    return { ok: true, result: {} };
  }

	/**
	 * Apply a successful report only, following herdr's route/sequence order:
	 * - session reports without a ref are a no-op before sequence handling;
	 *   an unanchored session requires a recognized `session_start_source`;
	 *   an anchored incoming-ref report advances the sequence before the
	 *   replacement decision, but replaces the canonical ref only for the
	 *   same ref or `new`/`resume`/`fork`.
	 * - state reports decide Ignore/apply before sequence handling: with no
	 *   canonical anchor (ref-bound or no-ref) or a conflicting ref, they
	 *   neither apply nor accept the sequence. An anchored matching-ref
	 *   report applies; an anchored no-ref report clears the anchor.
	 * `state_change_seq` increments only on an actual state change. */
	private applyReport(method: string, params: Record<string, unknown>): void {
		const seq = typeof params.seq === "number" ? params.seq : 0;
		const incoming =
			typeof params.agent_session_path === "string"
				? { kind: "path" as const, value: params.agent_session_path }
				: typeof params.agent_session_id === "string"
					? { kind: "id" as const, value: params.agent_session_id }
					: undefined;
		const sameRef = (a: { kind: string; value: string }, b: { kind: string; value: string }) => a.kind === b.kind && a.value === b.value;
		const source = typeof params.session_start_source === "string" ? params.session_start_source : undefined;
		if (method === "pane.report_agent_session") {
			if (!incoming) return;
			if (!this.canonicalSession) {
				if (!source || !["startup", "clear", "resume", "compact", "new", "fork", "select"].includes(source)) return;
				if (seq <= this.appliedSeq) return;
				this.appliedSeq = seq;
				this.canonicalSession = incoming;
				return;
			}
			if (seq <= this.appliedSeq) return;
			this.appliedSeq = seq;
			if (sameRef(incoming, this.canonicalSession) || source === "new" || source === "resume" || source === "fork") {
				this.canonicalSession = incoming;
			}
			return;
		}
		if (typeof params.state === "string") {
			if (!this.canonicalSession) return;
			if (incoming && !sameRef(incoming, this.canonicalSession)) return;
			if (seq <= this.appliedSeq) return;
			this.appliedSeq = seq;
			if (params.state !== this.appliedState) {
				this.appliedState = params.state;
				this.stateChangeSeq += 1;
			}
			if (!incoming) this.canonicalSession = undefined;
			else this.canonicalSession = incoming;
		}
	}

	/** A readback echoing the last *applied* canonical session/state, as herdr would. */
	agentGetReply(): SocketReply {
		const agentSession: Record<string, unknown> | undefined = this.canonicalSession
			? {
				source: "herdr:pi",
				agent: "pi",
				kind: this.canonicalSession.kind,
				value: this.canonicalSession.value,
			}
			: undefined;
		return {
			ok: true,
      result: {
        agent: {
          agent: "pi",
          agent_status: this.appliedState,
          state_change_seq: this.stateChangeSeq,
          ...(agentSession ? { agent_session: agentSession } : {}),
        },
      },
    };
  }

  resolveAll(): void {
    for (const resolve of this.resolvers.splice(0)) resolve();
  }

  close(): void {
    this.closed = true;
  }
}

const ROOT_ENV: NodeJS.ProcessEnv = {
  HERDR_ENV: "1",
  HERDR_PANE_ID: "w1:p1",
  HERDR_SOCKET_PATH: "herdr-ctl-test",
};

const TUI_CTX = {
  mode: "tui",
  cwd: "/work",
  sessionManager: {
    getSessionId: () => "sess-abc",
    getSessionFile: () => "/home/joseph/.pi/agent/sessions/sess-abc.jsonl",
  },
} as const;

const ID_ONLY_CTX = {
  mode: "tui",
  cwd: "/work",
  sessionManager: {
    getSessionId: () => "sess-abc",
    getSessionFile: () => undefined,
  },
} as const;

const OTHER_CTX = {
  mode: "tui",
  cwd: "/work",
  sessionManager: {
    getSessionId: () => "sess-other",
    getSessionFile: () => "/home/joseph/.pi/agent/sessions/sess-other.jsonl",
  },
} as const;

const THIRD_CTX = {
  mode: "tui",
  cwd: "/work",
  sessionManager: {
    getSessionId: () => "sess-c",
    getSessionFile: () => "/home/joseph/.pi/agent/sessions/sess-c.jsonl",
  },
} as const;


const PATH_ONLY_B_CTX = {
  mode: "tui",
  cwd: "/work",
  sessionManager: {
    getSessionId: () => undefined,
    getSessionFile: () => "/b.jsonl",
  },
} as const;

const THROWING_CTX = {
  mode: "tui",
  cwd: "/work",
  sessionManager: {
    getSessionId: () => { throw new Error("no id"); },
    getSessionFile: () => { throw new Error("no file"); },
  },
} as const;
interface ManualTimer {
  cb: () => void;
  ms: number;
}

function makeReporter(env: NodeJS.ProcessEnv = ROOT_ENV, extra: Partial<RootReporterDeps> = {}) {
  const transport = new FakeTransport();
  const endpoints: HerdrEndpoint[] = [];
  const timers: ManualTimer[] = [];
  const reporter = createRootHerdrReporter(
    { on: () => undefined } as never,
    {
      env,
      sharedState: new Map(),
      now: () => 1000,
      createSocket: (endpoint) => {
        endpoints.push(endpoint);
        return transport;
      },
      setTimer: (cb, ms) => {
        const timer: ManualTimer = { cb, ms };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        const idx = timers.indexOf(handle as ManualTimer);
        if (idx >= 0) timers.splice(idx, 1);
      },
      ...extra,
    },
  );
  const runTimers = () => {
    for (const timer of timers.splice(0)) timer.cb();
  };
  return { reporter, transport, endpoints, timers, runTimers };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const reportSeqs = (transport: FakeTransport) =>
  transport.calls.filter((c) => c.method.startsWith("pane.report_agent")).map((c) => c.params.seq);

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

describe("createRootHerdrReporter — root-only gates", () => {
  test("a delegated child registers nothing and sends nothing", async () => {
    const handlers = new Map<string, Array<(...args: never[]) => unknown>>();
    const { reporter, transport, endpoints } = makeReporter({ ...ROOT_ENV, PI_SUBAGENT_RUN_ID: "sub-1111" });
    // Rebuild with a real host so registration is observable.
    const child = createRootHerdrReporter(
      {
        on(event: string, handler: (...args: never[]) => unknown) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      } as never,
      { env: { ...ROOT_ENV, PI_SUBAGENT_RUN_ID: "sub-1111" }, createSocket: () => transport, now: () => 1000 },
    );
    child.register();
    expect(handlers.size).toBe(0);
    child.sessionStart({ reason: "startup" }, TUI_CTX as never);
    child.agentStart(TUI_CTX as never);
    await flush();
    expect(transport.calls).toEqual([]);
    expect(endpoints).toEqual([]);
    void reporter;
  });

  test("non-herdr and pane-less processes register nothing", async () => {
    for (const env of [
      { ...ROOT_ENV, HERDR_ENV: undefined },
      { ...ROOT_ENV, HERDR_ENV: "0" },
      { ...ROOT_ENV, HERDR_PANE_ID: "" },
      { ...ROOT_ENV, HERDR_PANE_ID: undefined },
    ]) {
      const handlers = new Map<string, unknown[]>();
      const { reporter, transport } = makeReporter(env);
      void reporter;
      const seen = createRootHerdrReporter(
        { on(event: string, handler: unknown) { const l = handlers.get(event) ?? []; l.push(handler); handlers.set(event, l); } } as never,
        { env, createSocket: () => transport, now: () => 1000 },
      );
      seen.register();
      expect(handlers.size).toBe(0);
      seen.sessionStart({ reason: "startup" }, TUI_CTX as never);
      await flush();
      expect(transport.calls).toEqual([]);
    }
  });

  test("a non-TUI session start emits nothing", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, { ...TUI_CTX, mode: "json" } as never);
    await flush();
    expect(transport.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Wire contract: sequence, verification, retry
// ---------------------------------------------------------------------------

describe("createRootHerdrReporter — session and state reports", () => {
  test("session report precedes the state report, both verified by readback", async () => {
    const { reporter, transport, endpoints } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(endpoints).toEqual([{ kind: "pipe", pipeName: "herdr-ctl-test", source: "env" }]);
    expect(transport.calls.map((c) => c.method)).toEqual([
      "pane.report_agent_session",
      "agent.get",
      "pane.report_agent",
      "agent.get",
    ]);
    const session = transport.calls[0]!;
    expect(session.params).toMatchObject({
      pane_id: "w1:p1",
      source: "herdr:pi",
      agent: "pi",
      agent_session_path: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl",
      session_start_source: "startup",
      seq: 1_000_001,
    });
    expect(session.params.agent_session_id).toBeUndefined();
    const state = transport.calls[2]!;
    expect(state.params).toMatchObject({ pane_id: "w1:p1", source: "herdr:pi", agent: "pi", state: "idle", agent_session_path: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl", seq: 1_000_002 });
    expect(state.params.agent_session_id).toBeUndefined();
    expect(reporter.status()).toMatchObject({ seq: 1_000_002, lastState: "idle", lastReportAt: 1000 });
  });
  test("state reports carry the verified session ref and keep agent_session anchored", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    reporter.agentStart(TUI_CTX as never);
    await flush();
    const stateReports = transport.calls.filter((c) => c.method === "pane.report_agent");
    expect(stateReports.length).toBeGreaterThan(0);
    for (const call of stateReports) {
      expect(call.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
      expect(call.params.agent_session_id).toBeUndefined();
    }
    expect(transport.agentGetReply()).toMatchObject({
      ok: true,
      result: { agent: { agent_session: { kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } },
    });
  });

  test("state reports carry the id-only ref when no session file is available", async () => {
    const { reporter, transport } = makeReporter();
    const idOnlyCtx = {
      mode: "tui",
      cwd: "/work",
      sessionManager: {
        getSessionId: () => "sess-abc",
        getSessionFile: () => undefined,
      },
    } as const;
    reporter.sessionStart({ reason: "startup" }, idOnlyCtx as never);
    await flush();
    reporter.agentStart(idOnlyCtx as never);
    await flush();
    const session = transport.calls.find((c) => c.method === "pane.report_agent_session")!;
    expect(session.params.agent_session_id).toBe("sess-abc");
    expect(session.params.agent_session_path).toBeUndefined();
    const stateReports = transport.calls.filter((c) => c.method === "pane.report_agent");
    expect(stateReports.length).toBeGreaterThan(0);
    for (const call of stateReports) {
      expect(call.params.agent_session_id).toBe("sess-abc");
      expect(call.params.agent_session_path).toBeUndefined();
    }
  });

  test("a session appearing after session_start is re-anchored on agent_start before working", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, { mode: "tui", cwd: "/work" } as never);
    await flush();
    const before = transport.calls.length;
    reporter.agentStart(TUI_CTX as never);
    await flush();
    const after = transport.calls.slice(before);
    expect(after.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect(after[0]!.params.session_start_source).toBe("startup");
    expect(after[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(after[2]!.params.state).toBe("working");
    expect(after[2]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(after[2]!.params.agent_session_id).toBeUndefined();
  });

  test("a changed session ref on agent_start re-sends the session report before working, and an unchanged ref does not", async () => {
    const { reporter, transport } = makeReporter();
    const idOnlyCtx = {
      mode: "tui",
      cwd: "/work",
      sessionManager: {
        getSessionId: () => "sess-abc",
        getSessionFile: () => undefined,
      },
    } as const;
    reporter.sessionStart({ reason: "startup" }, idOnlyCtx as never);
    await flush();
    const beforeChanged = transport.calls.length;
    reporter.agentStart(TUI_CTX as never);
    await flush();
    const changed = transport.calls.slice(beforeChanged);
    expect(changed.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect(changed[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(changed[0]!.params.session_start_source).toBe("resume");
    expect(changed[2]!.params.state).toBe("working");
    expect(changed[2]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    reporter.agentSettled({ aborted: false }, TUI_CTX as never);
    await flush();
    const beforeUnchanged = transport.calls.length;
    reporter.agentStart(TUI_CTX as never);
    await flush();
    const unchanged = transport.calls.slice(beforeUnchanged);
    expect(unchanged.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(0);
    const unchangedStates = unchanged.filter((c) => c.method === "pane.report_agent");
    expect(unchangedStates).toHaveLength(1);
    expect(unchangedStates[0]!.params.state).toBe("working");
    expect(unchangedStates[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
  });

  test("session_start_source 'reload' is reported as 'resume'", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(transport.calls[0]!.params.session_start_source).toBe("resume");
  });

  test("sequence numbers increase monotonically across reports", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    reporter.agentStart(TUI_CTX as never);
    await flush();
    reporter.agentSettled({ aborted: false }, TUI_CTX as never);
    await flush();
    expect(reportSeqs(transport)).toEqual([1_000_001, 1_000_002, 1_000_003, 1_000_004]);
    expect(transport.calls.filter((c) => c.method === "pane.report_agent").map((c) => c.params.state)).toEqual(["idle", "working", "idle"]);
  });

  test("a second instance re-anchors above the first instance's high-water mark", async () => {
    const first = makeReporter(ROOT_ENV, { now: () => 1000 });
    first.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    first.reporter.agentStart(TUI_CTX as never);
    await flush();
    const highWater = first.reporter.status().seq;
    expect(highWater).toBe(1_000_003);
    const second = makeReporter(ROOT_ENV, { now: () => 2000 });
    second.reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(second.transport.calls[0]!.params.seq).toBe(2_000_001);
    expect(second.transport.calls[0]!.params.seq as number).toBeGreaterThan(highWater);
  });

  test("same-clock instances sharing one slot allocate above the high-water mark", async () => {
    const shared = new Map();
    const first = makeReporter(ROOT_ENV, { now: () => 1000, sharedState: shared });
    first.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    first.reporter.agentStart(TUI_CTX as never);
    await flush();
    const highWater = first.reporter.status().seq;
    const second = makeReporter(ROOT_ENV, { now: () => 1000, sharedState: shared });
    second.reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(second.transport.calls[0]!.params.seq).toBe(highWater + 1);
  });

  test("backward-clock instances sharing one slot still allocate above the high-water mark", async () => {
    const shared = new Map();
    const first = makeReporter(ROOT_ENV, { now: () => 2000, sharedState: shared });
    first.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    const highWater = first.reporter.status().seq;
    const second = makeReporter(ROOT_ENV, { now: () => 1000, sharedState: shared });
    second.reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(second.transport.calls[0]!.params.seq).toBeGreaterThan(highWater);
    expect(second.transport.calls[0]!.params.seq as number).toBeGreaterThan(2_000_000);
  });

  test("a new generation waits for the old deferred drain before its first send", async () => {
    const shared = new Map();
    const first = makeReporter(ROOT_ENV, { now: () => 1000, sharedState: shared });
    first.transport.deferred = true;
    first.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    expect(first.transport.calls).toHaveLength(1);
    const second = makeReporter(ROOT_ENV, { now: () => 1000, sharedState: shared });
    second.reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    // The old generation was aborted (its parked call never resolves), so the
    // new one sent without waiting for resolveAll, and the old one never
    // reached readback.
    expect(first.transport.closed).toBe(true);
    expect(first.transport.calls).toHaveLength(1);
    expect(second.transport.calls.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect((second.transport.calls[0]!.params.seq as number) > (first.transport.calls[0]!.params.seq as number)).toBe(true);
  });

  test("sessionShutdown drains a deferred in-flight call without waiting for it", async () => {
    const { reporter, transport } = makeReporter();
    transport.deferred = true;
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    expect(transport.calls).toHaveLength(1);
    const done = await Promise.race([reporter.sessionShutdown({ reason: "reload" }), new Promise<"pending">((r) => setTimeout(() => r("pending"), 25))]);
    expect(done).not.toBe("pending");
    expect(transport.closed).toBe(true);
    expect(transport.calls).toHaveLength(1);
  });


  test("register() binds the pi events to the handlers, with no herdr:blocked listener", async () => {
    const handlers = new Map<string, Array<(...args: never[]) => unknown>>();
    const transport = new FakeTransport();
    const reporter = createRootHerdrReporter(
      {
        on(event: string, handler: (...args: never[]) => unknown) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      } as never,
      { env: ROOT_ENV, createSocket: () => transport, now: () => 1000 },
    );
    reporter.register();
    expect([...handlers.keys()].sort()).toEqual(["agent_settled", "agent_start", "session_shutdown", "session_start"]);
    handlers.get("session_start")![0]!({ reason: "startup" } as never, TUI_CTX as never);
    await flush();
    expect(transport.calls.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
  });

  test("rapid transitions coalesce through one in-flight slot and the latest state wins", async () => {
    const { reporter, transport } = makeReporter();
    transport.deferred = true;
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    // The session report is in flight; a burst of state transitions follows.
    reporter.agentStart(TUI_CTX as never);
    reporter.blocked(TUI_CTX as never);
    reporter.agentSettled({ aborted: false }, TUI_CTX as never);
    expect(transport.calls).toHaveLength(1);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    // The session verifies, then only the newest desired state (idle) follows.
    expect(transport.calls.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect(transport.calls[2]!.params.state).toBe("idle");
    // After the burst drains, ordinary transitions flow again.
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent")).toHaveLength(2);
    expect(transport.calls.at(-2)!.params.state).toBe("working");
  });

  test("a blocked→idle burst during an in-flight working report sends only idle next", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.deferred = true;
    reporter.agentStart(TUI_CTX as never); // working in flight
    reporter.blocked(TUI_CTX as never);
    reporter.agentSettled({ aborted: false }, TUI_CTX as never);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent").map((c) => c.params.state)).toEqual(["idle", "working", "idle"]);
  });

  test("a pre-delivery failure retries on the 500 ms timer with a fresh sequence", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    let failed = false;
    transport.handler = (method) => {
      if (method === "pane.report_agent" && !failed) {
        failed = true;
        return { ok: false, code: "ECONNREFUSED" };
      }
      return undefined;
    };
    reporter.agentStart(TUI_CTX as never);
    await flush();
    // Unverified: lastSentState and lastReportAt did not move to working.
    expect(reporter.status().lastState).toBe("idle");
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(500);
    const firstSeq = transport.calls.at(-1)!.params.seq as number;
    runTimers();
    await flush();
    const workingSends = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working");
    expect(workingSends).toHaveLength(2);
    expect((workingSends[1]!.params.seq as number) > firstSeq).toBe(true);
    expect(workingSends.every((c) => typeof c.params.seq === "number")).toBe(true);
    expect(reporter.status().lastState).toBe("working");
  });

  test("an uncertain timeout is verified by readback, never resent", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    let timedOut = false;
    transport.handler = (method) => {
      if (method === "pane.report_agent" && !timedOut) {
        timedOut = true;
        return { ok: false, code: "timeout" };
      }
      return undefined;
    };
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(1);
    expect(reporter.status().lastState).toBe("working");
  });

  test("an ok stale readback resends with a fresh, higher sequence", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    let stale = true;
    transport.handler = (method, params) => {
      if (method === "agent.get" && stale) {
        stale = false;
        // Echo the previous state, not the one just reported.
        return { ok: true, result: { agent: { agent: "pi", agent_status: "idle" } } };
      }
      return undefined;
    };
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("idle");
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    const workingSends = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working");
    expect(workingSends).toHaveLength(2);
    expect((workingSends[1]!.params.seq as number) > (workingSends[0]!.params.seq as number)).toBe(true);
    expect(reporter.status().lastState).toBe("working");
  });

  test("a failing readback retries the readback, not the report", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    let failed = false;
    transport.handler = (method) => {
      if (method === "agent.get" && !failed) {
        failed = true;
        return { ok: false, code: "timeout" };
      }
      return undefined;
    };
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(1);
    expect(reporter.status().lastState).toBe("working");
  });

  test("a session report must verify before any following state report is sent", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    let stale = true;
    transport.handler = (method) => {
      if (method === "agent.get" && stale) {
        stale = false;
        return { ok: true, result: { agent: { agent: "pi", agent_status: "idle", agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/stale" } } } };
      }
      return undefined;
    };
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    reporter.agentStart(TUI_CTX as never); // state queued behind the unverified session
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent")).toHaveLength(0);
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    expect(transport.calls.map((c) => c.method)).toEqual([
      "pane.report_agent_session",
      "agent.get",
      "pane.report_agent_session",
      "agent.get",
      "pane.report_agent",
      "agent.get",
    ]);
    expect(transport.calls[4]!.params.state).toBe("working");
  });

  test("definitive agent_kind_mismatch and invalid_agent refusals are not retried", async () => {
    for (const code of ["agent_kind_mismatch", "invalid_agent"]) {
      const { reporter, transport, timers, runTimers } = makeReporter();
      reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
      await flush();
      transport.handler = (method) => (method === "pane.report_agent" ? { ok: false, code } : undefined);
      reporter.agentStart(TUI_CTX as never);
      await flush();
      expect(timers, code).toHaveLength(0);
      expect(reporter.status().lastState, code).toBe("idle");
      runTimers();
      await flush();
      expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working"), code).toHaveLength(1);
    }
  });

  test("a session pre-delivery failure retries with a fresh sequence", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    let failed = false;
    transport.handler = (method) => {
      if (method === "pane.report_agent_session" && !failed) {
        failed = true;
        return { ok: false, code: "connect_failed" };
      }
      return undefined;
    };
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(500);
    const firstSeq = transport.calls[0]!.params.seq as number;
    runTimers();
    await flush();
    const sessionSends = transport.calls.filter((c) => c.method === "pane.report_agent_session");
    expect(sessionSends).toHaveLength(2);
    expect((sessionSends[1]!.params.seq as number) > firstSeq).toBe(true);
    expect(reporter.status().lastState).toBe("idle");
  });
});

describe("createRootHerdrReporter — recovery, dedup, strict readback", () => {
  test("transient socket-creation failure recovers on the retry timer", async () => {
    const transport = new FakeTransport();
    let attempts = 0;
    const timers: ManualTimer[] = [];
    const reporter = createRootHerdrReporter(
      { on: () => undefined } as never,
      {
        env: ROOT_ENV,
        now: () => 1000,
        sharedState: new Map(),
        createSocket: () => {
          attempts += 1;
          if (attempts === 1) throw new Error("no endpoint yet");
          return transport;
        },
        setTimer: (cb, ms) => { const t: ManualTimer = { cb, ms }; timers.push(t); return t; },
        clearTimer: (h) => { const i = timers.indexOf(h as ManualTimer); if (i >= 0) timers.splice(i, 1); },
      },
    );
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(transport.calls).toHaveLength(0);
    expect(timers).toHaveLength(1);
    for (const t of timers.splice(0)) t.cb();
    await flush();
    expect(attempts).toBe(2);
    expect(reporter.status().lastState).toBe("idle");
  });

  test("a failed sessionStart with the same key is retryable after exhaustion", async () => {
    const { reporter, transport, runTimers } = makeReporter();
    let failing = true;
    transport.handler = (method) => (method === "pane.report_agent_session" && failing ? { ok: false, code: "connect_failed" } : undefined);
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    runTimers();
    await flush();
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(3);
    failing = false;
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(4);
    expect(reporter.status().lastState).toBe("idle");
  });

  test("duplicate session starts are suppressed in flight and while queued for retry", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    transport.deferred = true;
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    expect(transport.calls).toHaveLength(1);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    // Now fail the next session so a retry timer is pending, then duplicate it.
    transport.handler = (method) => (method === "pane.report_agent_session" ? { ok: false, code: "connect_failed" } : undefined);
    reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(timers).toHaveLength(1);
    const before = transport.calls.length;
    reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(transport.calls).toHaveLength(before);
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    expect(transport.calls.length).toBeGreaterThan(before);
  });

  test("retry exhaustion on a session job drops a queued dependent state job", async () => {
    const { reporter, transport, runTimers } = makeReporter();
    transport.handler = (method) => (method === "pane.report_agent_session" ? { ok: false, code: "connect_failed" } : undefined);
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    reporter.agentStart(TUI_CTX as never); // queued behind the session
    await flush();
    runTimers();
    await flush();
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(3);
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(0);
    expect(reporter.status().lastState).toBeUndefined();
  });

  test("replacing a queued state job cancels only its own retry timer and kicks immediately", async () => {
    const { reporter, transport, timers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.handler = (method, params) => (method === "pane.report_agent" && params.state === "working" ? { ok: false, code: "ECONNREFUSED" } : undefined);
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(timers).toHaveLength(1);
    const workingSends = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working").length;
    reporter.blocked(TUI_CTX as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(workingSends);
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "blocked")).toHaveLength(1);
    expect(reporter.status().lastState).toBe("blocked");
    expect(timers).toHaveLength(0);
  });

  test("persistent readback failure is bounded verify-only: one send, no resend", async () => {
    const { reporter, transport, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.handler = (method) => (method === "agent.get" ? { ok: false, code: "timeout" } : undefined);
    reporter.agentStart(TUI_CTX as never);
    await flush();
    runTimers();
    await flush();
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(1);
  });

  test("foreign agent/session readbacks are rejected and resent", async () => {
    const { reporter, transport, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    let foreign = true;
    transport.handler = (method) => {
      if (method === "agent.get" && foreign) {
        foreign = false;
        return { ok: true, result: { agent: { agent: "other", agent_status: "working", state_change_seq: 1 } } };
      }
      return undefined;
    };
    reporter.agentStart(TUI_CTX as never);
    await flush();
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(2);
    expect(reporter.status().lastState).toBe("working");
    let foreignSession = true;
    transport.handler = (method) => {
      if (method === "agent.get" && foreignSession) {
        foreignSession = false;
        return { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 2, agent_session: { source: "herdr:other", agent: "pi", kind: "path", value: "/x" } } } };
      }
      return undefined;
    };
    reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(2);
  });

  test("a state report does not verify when agent_session is absent from the readback for a ref-bound job", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    // Script the working readback to omit agent_session: a ref-bound state
    // job must be rejected and retried, not verified on status alone.
    let missing = true;
    transport.handler = (method) => {
      if (method !== "agent.get") return undefined;
      if (!missing) return undefined;
      missing = false;
      return { ok: true, result: { agent: { agent: "pi", agent_status: "working", state_change_seq: 1 } } };
    };
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("idle");
    expect(timers).toHaveLength(1);
    const firstSeq = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working").at(-1)!.params.seq as number;
    runTimers();
    await flush();
    const working = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working");
    expect(working).toHaveLength(2);
    expect((working[1]!.params.seq as number) > firstSeq).toBe(true);
    expect(working[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(reporter.status().lastState).toBe("working");
  });

  test("same-state readback with unchanged state_change_seq verifies; transition requires a greater seq", async () => {
    const { reporter, transport, runTimers } = makeReporter();
    // Session + initial idle readbacks report state_change_seq 5 (same state).
    let gets = 0;
    transport.handler = (method) => {
      if (method !== "agent.get") return undefined;
      gets += 1;
      if (gets === 1) return { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 0, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } } };
      if (gets === 2) return { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 0, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } } };
      if (gets === 3) return { ok: true, result: { agent: { agent: "pi", agent_status: "working", state_change_seq: 0, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } } }; // transition, no increase: stale
      return undefined;
    };
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("idle");
    reporter.agentStart(TUI_CTX as never);
    await flush();
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(2);
    expect(reporter.status().lastState).toBe("working");
  });

  test("session start with no captured session ref skips to state reporting", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    // A conflicting scripted readback proves the no-ref idle report is not
    // verified on the default idle readback alone: the unanchored no-ref
    // report is ignored server-side, so only a matching readback verifies.
    let foreign = true;
    transport.handler = (method) => {
      if (method !== "agent.get" || !foreign) return undefined;
      foreign = false;
      return { ok: true, result: { agent: { agent: "pi", agent_status: "working", state_change_seq: 1, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/unexpected" } } } };
    };
    reporter.sessionStart({ reason: "startup" }, { mode: "tui", cwd: "/work" } as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(0);
    expect(reporter.status().lastState).toBeUndefined();
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "idle")).toHaveLength(2);
    expect(reporter.status().lastState).toBe("idle");
  });

  test("FakeTransport models seq<=lastSeq as Ok-no-apply and state_change_seq on transitions only", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent_session", { seq: 9, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    await t.call("pane.report_agent", { state: "working", seq: 10, agent_session_path: "/a.jsonl" });
    await t.call("pane.report_agent", { state: "blocked", seq: 10, agent_session_path: "/a.jsonl" }); // duplicate seq: Ok, no apply
    expect((await t.call("agent.get", {})).ok && (await t.call("agent.get", {})).result.agent).toMatchObject({ agent_status: "working", state_change_seq: 1 });
    await t.call("pane.report_agent", { state: "working", seq: 11, agent_session_path: "/a.jsonl" }); // same state: no seq increment
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_status: "working", state_change_seq: 1 });
  });
});



// ---------------------------------------------------------------------------
// Canonical-ref rework (k17/k18/k22)
// ---------------------------------------------------------------------------

describe("createRootHerdrReporter — canonical-ref rework", () => {
  test("FakeTransport models canonical anchoring, replacement, and state no-ops", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    await t.call("pane.report_agent_session", { seq: 11, agent_session_path: "/b.jsonl" }); // no source: Ok no-op
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/a.jsonl" } });
    await t.call("pane.report_agent_session", { seq: 12, agent_session_path: "/b.jsonl", session_start_source: "resume" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/b.jsonl" } });
    await t.call("pane.report_agent", { seq: 13, state: "working", agent_session_path: "/a.jsonl" }); // conflicting: Ok no-op
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_status: "idle", state_change_seq: 0 });
    await t.call("pane.report_agent", { seq: 14, state: "working", agent_session_path: "/b.jsonl" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_status: "working", state_change_seq: 1 });
    await t.call("pane.report_agent", { seq: 15, state: "idle" }); // no ref clears
    expect((await t.call("agent.get", {})).result.agent).not.toHaveProperty("agent_session");
  });

  test("live replacement source: same-id upgrade resumes, different session is new, initial anchor may use startup", async () => {
    // id-only -> path, same session id.
    const a = makeReporter();
    a.reporter.sessionStart({ reason: "startup" }, ID_ONLY_CTX as never);
    await flush();
    const beforeA = a.transport.calls.length;
    a.reporter.agentStart(TUI_CTX as never);
    await flush();
    const changed = a.transport.calls.slice(beforeA);
    expect(changed.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect(changed[0]!.params.session_start_source).toBe("resume");
    expect(changed[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");

    // Different session.
    const b = makeReporter();
    b.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    const beforeB = b.transport.calls.length;
    b.reporter.agentStart(OTHER_CTX as never);
    await flush();
    const other = b.transport.calls.slice(beforeB);
    expect(other.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect(other[0]!.params.session_start_source).toBe("new");
    expect(other[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    expect(other[2]!.params.state).toBe("working");

    // Initial no-ref anchor -> first ref may use startup.
    const c = makeReporter();
    c.reporter.sessionStart({ reason: "startup" }, { mode: "tui", cwd: "/work" } as never);
    await flush();
    expect(c.transport.calls.filter((x) => x.method === "pane.report_agent_session")).toHaveLength(0);
    const beforeC = c.transport.calls.length;
    c.reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(c.transport.calls.slice(beforeC)[0]!.params.session_start_source).toBe("startup");
  });

  test("transient capture preservation retains the verified path ref", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    const throwingCtx = {
      mode: "tui",
      cwd: "/work",
      sessionManager: {
        getSessionId: () => { throw new Error("no id"); },
        getSessionFile: () => { throw new Error("no file"); },
      },
    } as never;
    const before = transport.calls.length;
    reporter.agentStart(throwingCtx);
    await flush();
    const working = transport.calls.slice(before).filter((c) => c.method === "pane.report_agent");
    expect(working).toHaveLength(1);
    expect(working[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(working[0]!.params.agent_session_id).toBeUndefined();
    expect(transport.calls.slice(before).filter((c) => c.method === "pane.report_agent_session")).toHaveLength(0);
    expect(reporter.status().lastState).toBe("working");

    // Same-id path -> id downgrade must not replace the verified path ref.
    const before2 = transport.calls.length;
    reporter.agentSettled({ aborted: false }, ID_ONLY_CTX as never);
    await flush();
    expect(transport.calls.slice(before2).filter((c) => c.method === "pane.report_agent_session")).toHaveLength(0);
    const idle = transport.calls.slice(before2).filter((c) => c.method === "pane.report_agent" && c.params.state === "idle");
    expect(idle).toHaveLength(1);
    expect(idle[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(idle[0]!.params.agent_session_id).toBeUndefined();
  });

  test("strict readback: stale agent_session does not update lastSentState and retries with a higher seq", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    let stale = true;
    transport.handler = (method) => {
      if (method === "agent.get" && stale) {
        stale = false;
        return { ok: true, result: { agent: { agent: "pi", agent_status: "working", state_change_seq: 1, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/stale" } } } };
      }
      return undefined;
    };
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("idle");
    expect(timers).toHaveLength(1);
    const firstSeq = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working").at(-1)!.params.seq as number;
    runTimers();
    await flush();
    const working = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working");
    expect(working).toHaveLength(2);
    expect((working[1]!.params.seq as number) > firstSeq).toBe(true);
    expect(reporter.status().lastState).toBe("working");
  });

  test("intentional no-ref state verifies only when the readback omits agent_session", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    let foreign = true;
    transport.handler = (method) => {
      if (method !== "agent.get") return undefined;
      if (!foreign) return undefined;
      foreign = false;
      return { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 0, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/unexpected" } } } };
    };
    reporter.sessionStart({ reason: "startup" }, { mode: "tui", cwd: "/work" } as never);
    await flush();
    expect(reporter.status().lastState).toBeUndefined();
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "idle")).toHaveLength(2);
    expect(reporter.status().lastState).toBe("idle");
  });

  test("retry exhaustion drops the dependent state and its timer, then a later event re-anchors", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    let failing = true;
    transport.handler = (method) => (method === "pane.report_agent_session" && failing ? { ok: false, code: "connect_failed" } : undefined);
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    reporter.agentStart(TUI_CTX as never);
    await flush();
    runTimers();
    await flush();
    runTimers();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(3);
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(0);
    expect(timers).toHaveLength(0);
    expect(reporter.status().lastState).toBeUndefined();
    failing = false;
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent_session")).toHaveLength(4);
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(1);
    expect(reporter.status().lastState).toBe("working");
  });

  test("deferred A -> B -> C barrier: session first, no B state, C session readback precedes C state", async () => {
    const shared = new Map();
    const { reporter, transport } = makeReporter(ROOT_ENV, { sharedState: shared });
    transport.deferred = true;
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    expect(transport.calls).toHaveLength(1);
    reporter.agentStart(OTHER_CTX as never); // B: working
    reporter.agentSettled({ aborted: false }, THIRD_CTX as never); // C: idle
    expect(transport.calls).toHaveLength(1);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    expect(transport.calls.map((c) => c.method)).toEqual([
      "pane.report_agent_session", "agent.get",
      "pane.report_agent_session", "agent.get",
      "pane.report_agent", "agent.get",
    ]);
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working")).toHaveLength(0);
    expect(transport.calls[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(transport.calls[2]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-c.jsonl");
    expect(transport.calls[2]!.params.session_start_source).toBe("new");
    expect(transport.calls[4]!.params.state).toBe("idle");
    expect(transport.calls[4]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-c.jsonl");
    expect((transport.calls[2]!.params.seq as number) > (transport.calls[0]!.params.seq as number)).toBe(true);
  });

  test("done verifies an idle job with the matching ref and an increased state_change_seq", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("working");
    let doneOnce = true;
    transport.handler = (method) => {
      if (method === "agent.get" && doneOnce) {
        doneOnce = false;
        return { ok: true, result: { agent: { agent: "pi", agent_status: "done", state_change_seq: 2, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } } };
      }
      return undefined;
    };
    reporter.agentSettled({ aborted: false }, TUI_CTX as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "idle")).toHaveLength(2);
    expect(reporter.status().lastState).toBe("idle");
  });

  test("done does not verify working or blocked", async () => {
    for (const kind of ["working", "blocked"] as const) {
      const { reporter, transport, runTimers } = makeReporter();
      reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
      await flush();
      let doneOnce = true;
      transport.handler = (method) => {
        if (method === "agent.get" && doneOnce) {
          doneOnce = false;
          return { ok: true, result: { agent: { agent: "pi", agent_status: "done", state_change_seq: 1, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } } };
        }
        return undefined;
      };
      if (kind === "working") reporter.agentStart(TUI_CTX as never);
      else reporter.blocked(TUI_CTX as never);
      await flush();
      expect(reporter.status().lastState, kind).toBe("idle");
      expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === kind), kind).toHaveLength(1);
      runTimers();
      await flush();
      expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === kind), kind).toHaveLength(2);
      expect(reporter.status().lastState, kind).toBe(kind);
    }
  });

  test("registered two-generation reload: shutdown handler returns a promise and Gen2 waits for Gen1 drain", async () => {
    const shared = new Map();
    const makeRegistered = (now: number) => {
      const handlers = new Map<string, Array<(...args: never[]) => unknown>>();
      const transport = new FakeTransport();
      const reporter = createRootHerdrReporter(
        {
          on(event: string, handler: (...args: never[]) => unknown) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          },
        } as never,
        { env: ROOT_ENV, sharedState: shared, now: () => now, createSocket: () => transport },
      );
      reporter.register();
      return { handlers, transport, reporter };
    };
    const gen1 = makeRegistered(1000);
    gen1.transport.deferred = true;
    gen1.handlers.get("session_start")![0]!({ reason: "startup" } as never, TUI_CTX as never);
    expect(gen1.transport.calls).toHaveLength(1);
    const shutdownResult = gen1.handlers.get("session_shutdown")![0]!({ reason: "reload" } as never) as Promise<void>;
    expect(typeof shutdownResult?.then).toBe("function");
    const gen2 = makeRegistered(1000);
    gen2.handlers.get("session_start")![0]!({ reason: "reload" } as never, TUI_CTX as never);
    expect(gen2.transport.calls).toHaveLength(0); // synchronous: no leapfrog
    await shutdownResult;
    await flush();
    expect(gen1.transport.calls).toHaveLength(1);
    expect(gen1.transport.closed).toBe(true);
    expect(gen2.transport.calls.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect(gen2.transport.calls[0]!.params.session_start_source).toBe("resume");
    expect((gen2.transport.calls[0]!.params.seq as number) > (gen1.transport.calls[0]!.params.seq as number)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------
describe("createRootHerdrReporter — k24 fake server-faithful routes", () => {
  test("k24 fake unanchored ref state ignored", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent", { seq: 10, state: "working", agent_session_path: "/a.jsonl" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_status: "idle", state_change_seq: 0 });
    expect((await t.call("agent.get", {})).result.agent).not.toHaveProperty("agent_session");
    expect(t.acceptedSeq).toBe(0);
  });

  test("k24 fake unanchored no-ref state ignored", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent", { seq: 10, state: "working" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_status: "idle", state_change_seq: 0 });
    expect(t.acceptedSeq).toBe(0);
  });

  test("k24 fake conflicting state does not accept seq", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    await t.call("pane.report_agent", { seq: 11, state: "working", agent_session_path: "/b.jsonl" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_status: "idle", state_change_seq: 0, agent_session: { kind: "path", value: "/a.jsonl" } });
    expect(t.acceptedSeq).toBe(10);
  });

  test("k24 fake no-ref session does not accept seq", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent_session", { seq: 10 });
    expect((await t.call("agent.get", {})).result.agent).not.toHaveProperty("agent_session");
    expect(t.acceptedSeq).toBe(0);
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/a.jsonl" } });
  });

  test("k24 fake rejected session replacement accepts seq", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    await t.call("pane.report_agent_session", { seq: 11, agent_session_path: "/b.jsonl", session_start_source: "startup" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/a.jsonl" } });
    expect(t.acceptedSeq).toBe(11);
    await t.call("pane.report_agent_session", { seq: 12, agent_session_path: "/b.jsonl" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/a.jsonl" } });
    expect(t.acceptedSeq).toBe(12);
  });

  test("k24 fake unanchored session requires source", async () => {
    const t = new FakeTransport();
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl" });
    expect((await t.call("agent.get", {})).result.agent).not.toHaveProperty("agent_session");
    expect(t.acceptedSeq).toBe(0);
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/a.jsonl" } });
    expect(t.acceptedSeq).toBe(10);
  });

  test("k24 fake timeout not applied when timeoutApplied is false", async () => {
    const t = new FakeTransport();
    t.timeoutApplied = false;
    let first = true;
    t.handler = (method) => {
      if (method === "pane.report_agent_session" && first) { first = false; return { ok: false, code: "timeout" }; }
      return undefined;
    };
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    expect((await t.call("agent.get", {})).result.agent).not.toHaveProperty("agent_session");
    expect(t.acceptedSeq).toBe(0);
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/a.jsonl" } });
  });

  test("k24 fake timeout applied by default", async () => {
    const t = new FakeTransport();
    let first = true;
    t.handler = (method) => {
      if (method === "pane.report_agent_session" && first) { first = false; return { ok: false, code: "timeout" }; }
      return undefined;
    };
    await t.call("pane.report_agent_session", { seq: 10, agent_session_path: "/a.jsonl", session_start_source: "startup" });
    expect((await t.call("agent.get", {})).result.agent).toMatchObject({ agent_session: { kind: "path", value: "/a.jsonl" } });
  });
});


describe("createRootHerdrReporter — k24 identity and source", () => {
  test("k24 identity path-only pending B does not borrow verified A", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    const before = transport.calls.length;
    transport.deferred = true;
    reporter.agentStart(PATH_ONLY_B_CTX as never); // B session in flight
    expect(transport.calls.length).toBe(before + 1);
    expect(transport.calls.at(-1)!.params.agent_session_path).toBe("/b.jsonl");
    reporter.agentStart(ID_ONLY_CTX as never); // later A capture supersedes B
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const states = transport.calls.slice(before).filter((c) => c.method === "pane.report_agent");
    expect(states.map((c) => [c.params.state, c.params.agent_session_path])).toEqual([["working", "/home/joseph/.pi/agent/sessions/sess-abc.jsonl"]]);
    expect(reporter.status().lastState).toBe("working");
  });

  test("k24 identity failing getters before anchor emit nothing, then valid A works", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, THROWING_CTX as never);
    await flush();
    reporter.agentStart(THROWING_CTX as never);
    await flush();
    expect(transport.calls).toEqual([]);
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(transport.calls.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent").map((c) => c.params.state)).toEqual(["idle", "working"]);
  });

  test("k24 identity sessionStart id-only keeps verified path", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    const before = transport.calls.length;
    reporter.sessionStart({ reason: "startup" }, ID_ONLY_CTX as never);
    await flush();
    expect(transport.calls.length).toBe(before);
    expect(reporter.status().lastState).toBe("idle");
  });

  test("k24 source pending new duplicate startup preserves new", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    const before = transport.calls.length;
    transport.deferred = true;
    reporter.agentStart(OTHER_CTX as never); // B session in flight, source new
    expect(transport.calls.length).toBe(before + 1);
    expect(transport.calls.at(-1)!.params.session_start_source).toBe("new");
    reporter.sessionStart({ reason: "startup" }, OTHER_CTX as never); // duplicate: preserve new
    expect(transport.calls.length).toBe(before + 1);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const otherSessions = transport.calls.filter((c) => c.method === "pane.report_agent_session" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    expect(otherSessions).toHaveLength(1);
    expect(otherSessions[0]!.params.session_start_source).toBe("new");
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "working" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl")).toHaveLength(1);
    expect(reporter.status().lastState).toBe("working");
  });

  test("k24 source fresh slot prior startup uses new for a different ref, startup for the same ref", async () => {
    const seedPrior = async (shared: Map<string, unknown>) => {
      const first = makeReporter(ROOT_ENV, { sharedState: shared as never, now: () => 1000 });
      first.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
      await flush();
      expect(first.reporter.status().lastState).toBe("idle");
      return first;
    };
    const shared = new Map();
    await seedPrior(shared);
    const second = makeReporter(ROOT_ENV, { sharedState: shared as never, now: () => 1000 });
    await second.transport.call("pane.report_agent_session", { seq: 1, agent_session_path: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl", session_start_source: "startup" });
    second.transport.calls.length = 0;
    second.reporter.sessionStart({ reason: "startup" }, OTHER_CTX as never);
    await flush();
    expect(second.transport.calls[0]!.params.session_start_source).toBe("new");
    expect(second.transport.calls[0]!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    expect(second.reporter.status().lastState).toBe("idle");
    const sharedSame = new Map();
    await seedPrior(sharedSame);
    const sameRefReporter = makeReporter(ROOT_ENV, { sharedState: sharedSame as never, now: () => 1000 });
    await sameRefReporter.transport.call("pane.report_agent_session", { seq: 1, agent_session_path: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl", session_start_source: "startup" });
    sameRefReporter.transport.calls.length = 0;
    sameRefReporter.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(sameRefReporter.transport.calls[0]!.params.session_start_source).toBe("startup");
    expect(sameRefReporter.reporter.status().lastState).toBe("idle");
  });
});

describe("createRootHerdrReporter — k24 queue", () => {
  test("k24 queue deferred A->B->A settled honors later A idle", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.deferred = true;
    reporter.agentStart(OTHER_CTX as never); // B working session in flight
    reporter.agentSettled({ aborted: false }, TUI_CTX as never); // later A event supersedes B
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const states = transport.calls.filter((c) => c.method === "pane.report_agent");
    expect(states.map((c) => [c.params.state, c.params.agent_session_path])).toEqual([
      ["idle", "/home/joseph/.pi/agent/sessions/sess-abc.jsonl"],
      ["idle", "/home/joseph/.pi/agent/sessions/sess-abc.jsonl"],
    ]);
    expect(reporter.status().lastState).toBe("idle");
  });

  test("k24 queue deferred A->B->A started honors later A working", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.deferred = true;
    reporter.agentStart(OTHER_CTX as never); // B working session in flight
    reporter.agentStart(TUI_CTX as never); // later A event supersedes B
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const states = transport.calls.filter((c) => c.method === "pane.report_agent");
    expect(states.map((c) => [c.params.state, c.params.agent_session_path])).toEqual([
      ["idle", "/home/joseph/.pi/agent/sessions/sess-abc.jsonl"],
      ["working", "/home/joseph/.pi/agent/sessions/sess-abc.jsonl"],
    ]);
    expect(reporter.status().lastState).toBe("working");
  });

  test("k24 queue stale state cannot wedge a later target", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.deferred = true;
    reporter.agentStart(OTHER_CTX as never); // B session in flight
    reporter.agentSettled({ aborted: false }, TUI_CTX as never); // A idle supersedes B
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    expect(reporter.status().lastState).toBe("idle");
    // A second B->A cycle must still flow: the stale B state did not wedge the pump.
    reporter.agentStart(OTHER_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("working");
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl").length).toBeGreaterThan(0);
    reporter.agentSettled({ aborted: false }, TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("idle");
  });

  test("k24 queue intentional no-ref then new session works", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    reporter.sessionStart({ reason: "startup" }, { mode: "tui", cwd: "/work" } as never); // intentional no sessionManager
    await flush();
    const nullIdle = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "idle" && c.params.agent_session_path === undefined && c.params.agent_session_id === undefined);
    expect(nullIdle.length).toBeGreaterThan(0);
    expect(reporter.status().lastState).toBe("idle");
    reporter.agentStart(OTHER_CTX as never);
    await flush();
    const other = transport.calls.filter((c) => c.method === "pane.report_agent_session" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    expect(other.length).toBeGreaterThan(0);
    // The verified no-ref readback cleared the prior hint, so B is a fresh initial anchor.
    expect(other[other.length - 1]!.params.session_start_source).toBe("startup");
    expect(reporter.status().lastState).toBe("working");
  });

  test("k24 queue no-ref supersedes active B", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.deferred = true;
    reporter.agentStart(OTHER_CTX as never); // B session in flight
    reporter.sessionStart({ reason: "startup" }, { mode: "tui", cwd: "/work" } as never); // intentional no-ref
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const bStates = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    expect(bStates).toHaveLength(0);
    expect(reporter.status().lastState).toBe("idle");
    const nullIdle = transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "idle" && c.params.agent_session_path === undefined);
    expect(nullIdle.length).toBeGreaterThan(0);
  });
  test("k24 queue intentional no-ref retains prior hint until verified readback", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    transport.deferred = true;
    reporter.sessionStart({ reason: "startup" }, { mode: "tui", cwd: "/work" } as never); // null idle in flight, prior hint retained
    reporter.agentStart(OTHER_CTX as never); // B queued behind the unverified no-ref; prior hint still present -> new
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const other = transport.calls.filter((c) => c.method === "pane.report_agent_session" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    expect(other.length).toBeGreaterThan(0);
    expect(other[0]!.params.session_start_source).toBe("new");
    expect(reporter.status().lastState).toBe("working");
  });

});

describe("createRootHerdrReporter — k24 drain", () => {
  test("k24 drain Gen1 aborted Gen2 Gen3 waits for the whole prior chain", async () => {
    const shared = new Map();
    let releaseOldest!: () => void;
    const oldestDrained = new Promise<void>((resolve) => { releaseOldest = resolve; });
    shared.set("w1:p1", { highWaterSeq: 0, active: { abort: () => {}, drained: oldestDrained } });
    const makeGen = (now: number) => makeReporter(ROOT_ENV, { sharedState: shared as never, now: () => now });
    const gen1 = makeGen(1000);
    gen1.reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    const gen2 = makeGen(1000);
    gen2.reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    const gen3 = makeGen(1000);
    gen3.reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(gen1.transport.calls).toHaveLength(0);
    expect(gen2.transport.calls).toHaveLength(0);
    expect(gen3.transport.calls).toHaveLength(0);
    releaseOldest();
    await flush();
    expect(gen1.transport.calls).toHaveLength(0);
    expect(gen2.transport.calls).toHaveLength(0);
    expect(gen3.transport.calls.map((c) => c.method)).toEqual(["pane.report_agent_session", "agent.get", "pane.report_agent", "agent.get"]);
    expect(gen3.reporter.status().lastState).toBe("idle");
  });

  test("k24 drain immediate shutdown waits prior", async () => {
    const shared = new Map();
    let releasePrior!: () => void;
    const priorDrained = new Promise<void>((resolve) => { releasePrior = resolve; });
    shared.set("w1:p1", { highWaterSeq: 0, active: { abort: () => {}, drained: priorDrained } });
    const { reporter } = makeReporter(ROOT_ENV, { sharedState: shared as never, now: () => 1000 });
    expect(shared.get("w1:p1")!.active).toBeDefined();
    let resolved = false;
    const shutdown = reporter.sessionShutdown({ reason: "reload" }).then(() => { resolved = true; });
    await flush();
    expect(resolved).toBe(false);
    expect(shared.get("w1:p1")!.active).toBeDefined();
    releasePrior();
    await shutdown;
    expect(resolved).toBe(true);
    expect(shared.get("w1:p1")!.active).toBeUndefined();
  });
});

describe("createRootHerdrReporter — k24 verification", () => {
  const establishBaseline = async (reporter: ReturnType<typeof makeReporter>["reporter"], transport: FakeTransport) => {
    let gets = 0;
    transport.handler = (method) => {
      if (method !== "agent.get") return undefined;
      gets += 1;
      if (gets <= 2) return { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 10, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } } };
      return undefined;
    };
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("idle");
    transport.handler = undefined;
  };

  test("k24 verification dropped state readback does not pollute the baseline", async () => {
    const { reporter, transport, timers } = makeReporter();
    await establishBaseline(reporter, transport);
    transport.deferred = true;
    reporter.agentStart(TUI_CTX as never); // A working in flight
    reporter.sessionStart({ reason: "startup" }, OTHER_CTX as never); // B session queued behind it
    const queue: SocketReply[] = [
      { ok: true, result: { agent: { agent: "pi", agent_status: "working", state_change_seq: 20, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-abc.jsonl" } } } },
      { ok: true, result: { agent: { agent: "pi", agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-other.jsonl" } } } },
      { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 15, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-other.jsonl" } } } },
    ];
    transport.handler = (method) => (method === "agent.get" ? queue.shift() : undefined);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "idle" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl")).toHaveLength(1);
    expect(reporter.status().lastState).toBe("idle");
    expect(timers).toHaveLength(0);
  });

  test("k24 verification dropped session readback does not pollute the baseline", async () => {
    const { reporter, transport, timers } = makeReporter();
    await establishBaseline(reporter, transport);
    transport.deferred = true;
    reporter.sessionStart({ reason: "startup" }, OTHER_CTX as never); // B session in flight
    reporter.sessionStart({ reason: "startup" }, THIRD_CTX as never); // C supersedes B
    const queue: SocketReply[] = [
      { ok: true, result: { agent: { agent: "pi", agent_status: "working", state_change_seq: 20, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-other.jsonl" } } } },
      { ok: true, result: { agent: { agent: "pi", agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-c.jsonl" } } } },
      { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 15, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-c.jsonl" } } } },
    ];
    transport.handler = (method) => (method === "agent.get" ? queue.shift() : undefined);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    expect(transport.calls.filter((c) => c.method === "pane.report_agent" && c.params.state === "idle" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-c.jsonl")).toHaveLength(1);
    expect(reporter.status().lastState).toBe("idle");
    expect(timers).toHaveLength(0);
  });
});

describe("createRootHerdrReporter — shutdown", () => {
  test("quit and reload both close the transport with zero release calls", async () => {
    for (const reason of ["quit", "reload"] as const) {
      const { reporter, transport } = makeReporter();
      reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
      await flush();
      await reporter.sessionShutdown({ reason });
      expect(transport.calls.map((c) => c.method), reason).not.toContain("pane.release_agent");
      expect(transport.closed, reason).toBe(true);
      expect(reporter.status().closed, reason).toBe(true);
    }
  });
});

describe("createRootHerdrReporter — reviewer fixes (k26)", () => {
  test("reload-verified A re-anchors after superseding deferred B that applied server-side", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(transport.calls[0]!.params.session_start_source).toBe("resume");
    expect(reporter.status().lastState).toBe("idle");
    const before = transport.calls.length;
    transport.deferred = true;
    reporter.agentStart(OTHER_CTX as never);
    expect(transport.calls.length).toBe(before + 1);
    expect(transport.calls.at(-1)!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    reporter.agentSettled({ aborted: false }, TUI_CTX as never);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const after = transport.calls.slice(before);
    const aSessionIdx = after.findIndex((c) => c.method === "pane.report_agent_session" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    const aStateIdx = after.findIndex((c) => c.method === "pane.report_agent" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(aSessionIdx).toBeGreaterThanOrEqual(0);
    expect(aStateIdx).toBeGreaterThan(aSessionIdx);
    expect(after.filter((c) => c.method === "pane.report_agent" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-abc.jsonl").at(-1)!.params.state).toBe("idle");
    expect(reporter.status().lastState).toBe("idle");
  });
  test("direct sessionStart reload re-anchors verified A after superseding deferred B that applied server-side", async () => {
    const { reporter, transport } = makeReporter();
    reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    await flush();
    expect(transport.calls[0]!.params.session_start_source).toBe("resume");
    expect(reporter.status().lastState).toBe("idle");
    const before = transport.calls.length;
    transport.deferred = true;
    reporter.agentStart(OTHER_CTX as never);
    expect(transport.calls.length).toBe(before + 1);
    expect(transport.calls.at(-1)!.params.agent_session_path).toBe("/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    reporter.sessionStart({ reason: "reload" }, TUI_CTX as never);
    transport.deferred = false;
    transport.resolveAll();
    await flush();
    const after = transport.calls.slice(before);
    const aSessionIdx = after.findIndex((c) => c.method === "pane.report_agent_session" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    const aStateIdx = after.findIndex((c) => c.method === "pane.report_agent" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-abc.jsonl");
    expect(aSessionIdx).toBeGreaterThanOrEqual(0);
    expect(aStateIdx).toBeGreaterThan(aSessionIdx);
    expect(after.filter((c) => c.method === "pane.report_agent" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-abc.jsonl").at(-1)!.params.state).toBe("idle");
    expect(reporter.status().lastState).toBe("idle");
  });
  test("session readback with stale lower status+seq retries instead of regressing monotonic baseline", async () => {
    const { reporter, transport, timers, runTimers } = makeReporter();
    reporter.sessionStart({ reason: "startup" }, TUI_CTX as never);
    await flush();
    reporter.agentStart(TUI_CTX as never);
    await flush();
    expect(reporter.status().lastState).toBe("working");
    let staleOnce = true;
    transport.handler = (method) => {
      if (method === "agent.get" && staleOnce) {
        staleOnce = false;
        return { ok: true, result: { agent: { agent: "pi", agent_status: "idle", state_change_seq: 0, agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/home/joseph/.pi/agent/sessions/sess-other.jsonl" } } } };
      }
      return undefined;
    };
    reporter.sessionStart({ reason: "startup" }, OTHER_CTX as never);
    await flush();
    expect(timers).toHaveLength(1);
    runTimers();
    await flush();
    const bSessions = transport.calls.filter((c) => c.method === "pane.report_agent_session" && c.params.agent_session_path === "/home/joseph/.pi/agent/sessions/sess-other.jsonl");
    expect(bSessions).toHaveLength(2);
    expect((bSessions[1]!.params.seq as number) > (bSessions[0]!.params.seq as number)).toBe(true);
    expect(reporter.status().lastState).toBe("idle");
  });
});
