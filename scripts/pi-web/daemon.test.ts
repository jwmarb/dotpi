/**
 * Tests for scripts/pi-web/daemon.ts — its payload builders (the two Phase G
 * seam fixes, proven on the payloads the HTTP routes actually serve) and the
 * herdr WIRE CONTRACT the same file wires up (the bottom of this file): the
 * real calls `serve()` makes, pinned over a fake socket with no live herdr.
 *
 *   1. `buildSessionsPayload` — D3's attribution: a child pane whose run
 *      record names a LIVE parent carries `ownerPane` (the parent's pane id),
 *      the key `web/assets/view-model.js`'s `groupSessions` nests on; a child
 *      whose owner is not a live parent carries none (D3: orphans, never top
 *      level). The `{panes}` envelope and the nine existing row fields are
 *      pinned unchanged. The `metaFor` seam is proven end-to-end through
 *      `runMetaFor` + the real `readRunRecordFromDisk` over a temp agent dir —
 *      the run-dir's ONE parser, never a second meta.json reader.
 *   2. `transcriptPayload` — the `compaction` boundary addresses the SERVED
 *      slice: the slice-local index when the cap kept the marker, the uncapped
 *      index (the `>= 0` signal `boundaryFor` reads as `beforeWindow`) when
 *      the cap cut it out, -1 only when the branch never compacted. Every
 *      case is asserted through the UI's actual `boundaryFor` — the server
 *      payload and the client consumer must agree.
 *
 * No socket, no port, no live herdr: both builders are pure over injected
 * effects (the repo's standing pattern), and the temp agent dir moves
 * `PI_CODING_AGENT_DIR` exactly like `paths.test.ts`. The fixture snapshot is
 * the same live capture `sessions.test.ts` uses: parent `w5:p1`, Kanban side
 * pane `w5:p61`, child `w5:p65` (run `sub-b545`).
 *
 * Run from the repo root: `bun test scripts/pi-web/daemon.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import type { RunRecord } from "../../agent/extensions/subagent-herdr/rundir.js";
import { buildSessionsPayload, runMetaFor, serve, transcriptPayload } from "./daemon.js";
import type { HerdrEvent, HerdrSocket, SocketReply, SubscriptionSpec } from "./herdr-socket.js";
import type { AppDeps } from "./http.js";
import { snapshotFromReply } from "./snapshot.js";
import type { PaneObservation } from "./webhook.js";
import { boundaryFor, groupSessions } from "./web/assets/view-model.js";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "snapshot.json"), "utf8"));
const snapshot = snapshotFromReply({ ok: true, result: fixture.reply.result })!;

/** The ten row fields the payload carries — the contract (modalDisabled added by fix #6). */
const CONTRACT_FIELDS = ["pane", "status", "label", "name", "cwd", "sessionPath", "pending", "modalDisabled", "busy", "controls"];

const IDLE_BUSY = { busy: false, reason: "idle", queueDepth: 0 } as const;

/** A `RunRecord` stand-in: `classify` only reads `ownerPane` (as in sessions.test.ts). */
const record = (runId: string, ownerPane: string): RunRecord =>
	({ runId, agent: "worker", task: "t", cwd: "C:\\x", status: "running", startedAt: 0, ownerPane }) as RunRecord;

/** The fixture's child is run `sub-b545`; a stub metaFor keys on it. */
const metaForOwner = (ownerPane: string) => (runId: string): RunRecord | undefined =>
	runId === "sub-b545" ? record(runId, ownerPane) : undefined;

/**
 * Runs `body` with `PI_CODING_AGENT_DIR` pointed at a temp dir holding
 * `subagent-runs/sub-b545/meta.json` (when `meta` is given) — the same seam
 * `paths.test.ts` uses, so `agentDir()` (and therefore `runsDir(agentDir())`)
 * resolves there for the duration.
 */
async function withAgentDir(meta: Record<string, unknown> | undefined, body: () => Promise<void>): Promise<void> {
	const saved = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(join(tmpdir(), "pi-web-daemon-"));
	try {
		if (meta) {
			mkdirSync(join(dir, "subagent-runs", "sub-b545"), { recursive: true });
			writeFileSync(join(dir, "subagent-runs", "sub-b545", "meta.json"), JSON.stringify(meta));
		}
		process.env.PI_CODING_AGENT_DIR = dir;
		await body();
	} finally {
		rmSync(dir, { recursive: true, force: true });
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
}

const META = { runId: "sub-b545", agent: "worker", task: "t", cwd: "C:\\x", status: "running", startedAt: 0, ownerPane: "w5:p1" };

// ---------------------------------------------------------------------------
// Fix 1 — the sessions payload carries D3's ownerPane attribution
// ---------------------------------------------------------------------------

describe("buildSessionsPayload — the D3 attribution rides the payload", () => {
	test("a child whose meta.json names a LIVE parent carries ownerPane — the full chain", async () => {
		await withAgentDir(META, async () => {
			const payload = await buildSessionsPayload(snapshot.panes, {
				metaFor: runMetaFor,
				questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
				busyInfo: () => ({ ...IDLE_BUSY }),
				observe: () => {},
			});
			const child = payload.panes.find((r) => r.pane === "w5:p65")!;
			expect(child.ownerPane).toBe("w5:p1");
		});
	});

	test("the envelope and the row contract are unchanged — ownerPane is additive, child-only", async () => {
		const payload = await buildSessionsPayload(snapshot.panes, {
			metaFor: metaForOwner("w5:p1"),
			questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: () => {},
		});
		// One row per snapshot pane, in snapshot order — the `{panes}` envelope
		// the UI reads, including the role-none Kanban pane (the UI filters).
		expect(payload.panes.map((r) => r.pane)).toEqual(["w5:p1", "w5:p61", "w5:p65"]);
		const parent = payload.panes.find((r) => r.pane === "w5:p1")!;
		const kanban = payload.panes.find((r) => r.pane === "w5:p61")!;
		const child = payload.panes.find((r) => r.pane === "w5:p65")!;
		expect(Object.keys(parent).sort()).toEqual([...CONTRACT_FIELDS].sort());
		expect(Object.keys(kanban).sort()).toEqual([...CONTRACT_FIELDS].sort());
		expect(Object.keys(child).sort()).toEqual([...CONTRACT_FIELDS, "ownerPane"].sort());
		expect(child.ownerPane).toBe("w5:p1");
		// The row's own fields still describe the snapshot pane.
		expect(child.status).toBe("working");
		expect(child.label).toBe("worker sub-b545");
		expect(child.controls.prompt.allowed).toBe(false); // working: abort+steer only (D10)
	});

	test("a child whose owner is NOT a live parent carries no ownerPane — it stays an orphan", async () => {
		const payload = await buildSessionsPayload(snapshot.panes, {
			metaFor: metaForOwner("w5:p99"), // names a pane that is not in the snapshot
			questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: () => {},
		});
		const child = payload.panes.find((r) => r.pane === "w5:p65")!;
		expect("ownerPane" in child).toBe(false);
	});

	test("a child with no run record stays classified by path — and carries no ownerPane", async () => {
		const payload = await buildSessionsPayload(snapshot.panes, {
			metaFor: () => undefined,
			questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: () => {},
		});
		const child = payload.panes.find((r) => r.pane === "w5:p65")!;
		expect("ownerPane" in child).toBe(false);
	});

	test("the payload's ownerPane nests the child in the UI's grouping — even when cwd cannot", async () => {
		const payload = await buildSessionsPayload(snapshot.panes, {
			metaFor: metaForOwner("w5:p1"),
			questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: () => {},
		});
		// Make cwd useless as an attribution key, so ONLY ownerPane can explain
		// the nesting: the UI's forward-compat path must fire with no client change.
		const rows = payload.panes.map((r) => (r.pane === "w5:p65" ? { ...r, cwd: "D:\\elsewhere" } : r));
		const grouped = groupSessions(rows);
		expect(grouped.parents).toHaveLength(1);
		expect(grouped.parents[0]!.pane.pane).toBe("w5:p1");
		expect(grouped.parents[0]!.children.map((c) => c.pane)).toEqual(["w5:p65"]);
		expect(grouped.orphans).toHaveLength(0);
	});

	test("the D1 webhook observation still fires per pane, pending included", async () => {
		const observed: PaneObservation[] = [];
		await buildSessionsPayload(snapshot.panes, {
			metaFor: () => undefined,
			questionnaireOf: async (paneId) => ({ pending: paneId === "w5:p65", modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: (o) => observed.push(o),
		});
		expect(observed.map((o) => o.pane)).toEqual(["w5:p1", "w5:p61", "w5:p65"]);
		expect(observed[2]).toEqual({ pane: "w5:p65", session: "worker sub-b545", label: "worker sub-b545", status: "working", pending: true });
	});
});

describe("runMetaFor — the meta.json seam, through the run-dir's ONE parser", () => {
	test("reads ownerPane from a real meta.json under runsDir(agentDir())", async () => {
		await withAgentDir(META, async () => {
			expect(runMetaFor("sub-b545")?.ownerPane).toBe("w5:p1");
		});
	});

	test("an id the grammar refuses never reaches the filesystem", async () => {
		await withAgentDir(META, async () => {
			expect(runMetaFor("sub-zzzz")).toBeUndefined(); // not hex
			expect(runMetaFor("../escape")).toBeUndefined(); // no path built from it
			expect(runMetaFor("sub-b54")).toBeUndefined(); // four hex digits, not three
		});
	});

	test("a run id with no record reads undefined — the orphan arm, not an error", async () => {
		await withAgentDir(undefined, async () => {
			expect(runMetaFor("sub-b545")).toBeUndefined();
		});
	});
});

// ---------------------------------------------------------------------------
// Fix 2 — the transcript payload's compaction boundary addresses the served slice
// ---------------------------------------------------------------------------

const msg = (id: string, text: string): TranscriptEntry => ({ kind: "message", ts: "t", role: "user", text, id });
const comp = (id: string): TranscriptEntry => ({ kind: "compaction", ts: "t", id });

describe("transcriptPayload — the boundary addresses the SAME array as entries", () => {
	test("an uncapped branch: the boundary is its own slice index", () => {
		const payload = transcriptPayload("s.jsonl", [msg("e0", "0"), comp("c1"), msg("e2", "2")], 10, false);
		expect(payload.session).toBe("s.jsonl");
		expect(payload.pending).toBe(false);
		expect(payload.compaction).toBe(1);
		expect(payload.entries[payload.compaction]!.kind).toBe("compaction");
		expect(boundaryFor(payload.entries, payload.compaction)).toEqual({ index: 1, beforeWindow: false });
	});

	test("capped, marker kept: the boundary is the SLICE-LOCAL index — the served slice, not the branch", () => {
		// 8 entries, compaction at uncapped index 5, cap 4 → slice = [e4, c5, e6, e7].
		const branch = [msg("e0", "0"), msg("e1", "1"), msg("e2", "2"), msg("e3", "3"), msg("e4", "4"), comp("c5"), msg("e6", "6"), msg("e7", "7")];
		const payload = transcriptPayload("s.jsonl", branch, 4, false);
		expect(payload.entries.map((e) => e.id)).toEqual(["e4", "c5", "e6", "e7"]);
		// The old payload shipped 5 here — past the served slice's marker position.
		expect(payload.compaction).toBe(1);
		expect(payload.entries[payload.compaction]!.kind).toBe("compaction");
		expect(boundaryFor(payload.entries, payload.compaction)).toEqual({ index: 1, beforeWindow: false });
	});

	test("capped, marker cut: the uncapped index rides as the beforeWindow signal — not -1", () => {
		// Compaction at uncapped index 1, cap 4 → the slice [e4..e7] holds no marker.
		const branch = [msg("e0", "0"), comp("c1"), msg("e2", "2"), msg("e3", "3"), msg("e4", "4"), msg("e5", "5"), msg("e6", "6"), msg("e7", "7")];
		const payload = transcriptPayload("s.jsonl", branch, 4, false);
		expect(payload.entries.some((e) => e.kind === "compaction")).toBe(false);
		expect(payload.compaction).toBeGreaterThanOrEqual(0);
		// boundaryFor: the trust check fails (the slice position holds a message),
		// the scan finds nothing, and the >= 0 value reports beforeWindow —
		// "compacted earlier in this branch", never "no compaction".
		expect(boundaryFor(payload.entries, payload.compaction)).toEqual({ index: -1, beforeWindow: true });
	});

	test("a branch that never compacted: -1, and no note", () => {
		const payload = transcriptPayload("s.jsonl", [msg("e0", "0"), msg("e1", "1")], 10, true);
		expect(payload.compaction).toBe(-1);
		expect(payload.pending).toBe(true);
		expect(boundaryFor(payload.entries, payload.compaction)).toEqual({ index: -1, beforeWindow: false });
	});
});

// ---------------------------------------------------------------------------
// The REAL wire contract — daemon.ts's own herdr calls, pinned without herdr
// ---------------------------------------------------------------------------
//
// The bugs these tests pin passed a green suite because the old tests injected
// fake EFFECTS and never asserted what the daemon itself sends: the method
// name (`session.snapshot`, §4.1 — not `snapshot`), the start params
// ({name,kind,pane_id,args,timeout_ms}, §4.4 — not `argv`), the reply read
// ({ok:true;result} | {ok:false;code;message} — there is NO `error` key), the
// pane-scoped subscription specs (§3/§4.9), the refresh-before-consult gate
// (#4), the one-bridge-per-pane latch (#6), and the cancel verb (#7).
// Everything below drives the REAL `serve()` wiring over a fake socket +
// fake bind: no live herdr, no port, no real state (PI_CODING_AGENT_DIR →
// temp dir, the same seam the payload tests above use).

interface RecordedCall {
	method: string;
	params: Record<string, unknown>;
}

interface FakeSocketScript {
	/** `session.snapshot` replies, in order; the LAST one repeats when the queue empties. */
	snapshots?: SocketReply[];
	/** Per-method replies: a single value repeats; an array queues them (last repeats). */
	replies?: Record<string, SocketReply | SocketReply[]>;
}

function fakeSocket(script: FakeSocketScript = {}) {
	const rec = {
		calls: [] as RecordedCall[],
		/** Every subscribe() call, in order — the spec arrays exactly as the daemon sent them. */
		subs: [] as SubscriptionSpec[][],
		/** The subscribe/start/call interleaving, so "subscribe BEFORE start" is pinnable. */
		ops: [] as string[],
		starts: 0,
	};
	const handlers = new Set<(event: HerdrEvent) => void>();
	const snapshotQueue = [...(script.snapshots ?? [])];
	const replyQueues = new Map<string, SocketReply[]>();
	for (const [method, reply] of Object.entries(script.replies ?? {})) {
		replyQueues.set(method, Array.isArray(reply) ? [...reply] : [reply]);
	}
	const setSnapshots = (replies: SocketReply[]): void => {
		snapshotQueue.length = 0;
		snapshotQueue.push(...replies);
	};
	const nextReply = (method: string): SocketReply => {
		if (method === "session.snapshot") {
			if (snapshotQueue.length > 1) return snapshotQueue.shift()!;
			return snapshotQueue[0] ?? { ok: false, code: "no_snapshot_scripted" };
		}
		const queue = replyQueues.get(method);
		if (queue !== undefined) {
			if (queue.length > 1) return queue.shift()!;
			return queue[0]!;
		}
		return { ok: false, code: "unscripted", message: `${method} was not scripted — the fake refuses rather than guesses` };
	};
	const socket: HerdrSocket = {
		start() {
			rec.ops.push("start");
			rec.starts++;
		},
		close() {
			rec.ops.push("close");
		},
		async call(method, params = {}) {
			rec.ops.push(`call:${method}`);
			rec.calls.push({ method, params });
			return nextReply(method);
		},
		subscribe(specs) {
			rec.ops.push("subscribe");
			rec.subs.push([...specs]);
			// Mirror herdr-socket's own rule: a pane-scoped spec without pane_id is
			// refused (§4.9 — sending it would make herdr close the connection).
			const rejected = specs.filter((s) => s.type === "pane.agent_status_changed" && typeof s.pane_id !== "string");
			return {
				accepted: specs.length - rejected.length,
				rejected: rejected.map((s) => ({ spec: s, reason: `${s.type} requires pane_id` })),
			};
		},
		onEvent(handler) {
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
		status() {
			return {
				endpoint: "pipe" as const,
				subscribed: rec.starts > 0,
				subscriptionCount: rec.subs.flat().length,
				reconnects: 0,
				requests: rec.calls.length,
				cliFallbacks: 0,
				malformedFrames: 0,
				unknownIds: 0,
			};
		},
	};
	const fire = (event: HerdrEvent): void => {
		for (const handler of handlers) handler(event);
	};
	return { socket, rec, fire, setSnapshots };
}

/** A `session.snapshot` reply in the wire shape (§4.1), from plain pane specs. */
const snapshotReply = (panes: readonly Record<string, unknown>[], focusedWorkspaceId = "w5"): SocketReply => ({
	ok: true,
	result: {
		type: "session_snapshot",
		snapshot: { version: "0.9.3", protocol: 22, focused_workspace_id: focusedWorkspaceId, panes },
	},
});

/** Fake clocks: `sleep` advances the clock, so the 30 s proof window elapses in microseconds. */
function makeClocks(): { now(): number; sleep(ms: number): Promise<void> } {
	let clock = 0;
	return {
		now: () => clock,
		sleep: async (ms: number) => {
			clock += ms;
		},
	};
}

interface DaemonCtx {
	rec: { calls: RecordedCall[]; subs: SubscriptionSpec[][]; ops: string[]; starts: number };
	fire: (event: HerdrEvent) => void;
	setSnapshots: (replies: SocketReply[]) => void;
	log: string[];
}

/**
 * Drives the daemon's REAL wiring (`serve()`) over a fake socket + fake bind.
 * The temp agent dir keeps config/token/lock/run-dir reads off real state.
 */
async function withDaemon(
	script: FakeSocketScript,
	body: (app: AppDeps, ctx: DaemonCtx) => Promise<void>,
	clocks?: { now(): number; sleep(ms: number): Promise<void> },
): Promise<void> {
	const saved = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(join(tmpdir(), "pi-web-contract-"));
	const log: string[] = [];
	const { socket, rec, fire, setSnapshots } = fakeSocket(script);
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		let app: AppDeps | undefined;
		const result = serve({
			endpoint: { kind: "pipe", pipeName: "\\\\.\\pipe\\pi-web-contract-fake", source: "env" },
			log: (message) => log.push(message),
			seams: {
				socket,
				startServer: (opts) => {
					app = opts.app; // capture the wired app — the tests drive the REAL deps
					return { urls: [], port: 0, url: "http://contract.fake", close() {} };
				},
				...clocks,
			},
		});
		expect(result.fatal).toBeUndefined();
		expect(app).toBeDefined();
		await body(app!, { rec, fire, setSnapshots, log });
		result.server?.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
}

/** One assistant JSONL line carrying a `questionnaire` toolCall (D6's detection signal). */
const questionnaireCall = (id: string, callId: string, parentId: string | null): string =>
	JSON.stringify({
		timestamp: "2026-12-17T00:00:00.000Z",
		id,
		parentId,
		type: "message",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "questionnaire",
					arguments: { questions: [{ id: "Q1", label: "Q1", options: [{ label: "A" }, { label: "B" }], allowOther: true }] },
				},
			],
		},
	});

/** One toolResult JSONL line answering `callId` (the delivery proof's other half). */
const toolResultLine = (id: string, callId: string, parentId: string): string =>
	JSON.stringify({
		timestamp: "2026-12-17T00:00:00.000Z",
		id,
		parentId,
		type: "message",
		message: { role: "toolResult", toolCallId: callId, content: [] },
	});

describe("daemon × herdr wire contract (protocol §4) — the REAL calls, no live herdr", () => {
	test("#1: the daemon observes with `session.snapshot` — never the wrong `snapshot` name", async () => {
		await withDaemon({ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle" }])] }, async (app, { rec }) => {
			const payload = (await app.sessions()) as { panes: { pane: string }[] };
			// The payload carries the REAL pane — the wrong method name errored on
			// every call, so the cache stayed empty and /api/sessions was always `{panes: []}`.
			expect(payload.panes.map((r) => r.pane)).toEqual(["w5:p1"]);
			const methods = rec.calls.map((c) => c.method);
			expect(methods).toContain("session.snapshot");
			expect(methods).not.toContain("snapshot");
		});
	});

	test("#2: the start effect sends {name,kind,pane_id,args,timeout_ms} (§4.4) and the collision retry fires (reply.ok is read)", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([])],
				replies: {
					"tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } } },
					"agent.start": [
						{ ok: false, code: "agent_name_taken", message: "taken" },
						{ ok: true, result: { type: "agent_started", agent: { terminal_id: "term_x", name: "pi-0001" } } },
					],
				},
			},
			async (app, { rec }) => {
				const outcome = await app.controls.startSession("proj", "C:\\somewhere");
				const starts = rec.calls.filter((c) => c.method === "agent.start");
				// The retry FIRED: the old `"error" in reply` read made every failure
				// look like success, so a taken name ended the start.
				expect(starts).toHaveLength(2);
				const params = starts[1]!.params;
				expect(Object.keys(params).sort()).toEqual(["args", "kind", "name", "pane_id", "timeout_ms"]); // no `argv`
				expect(params.kind).toBe("pi"); // §4.4: kind is REQUIRED
				expect(params.pane_id).toBe("w5:p9"); // the pane id came from tab.create's reply
				expect(params.args).toEqual(["--approve"]);
				expect(params.timeout_ms).toBe(30_000);
				expect(typeof params.name).toBe("string");
				expect(outcome.ok).toBe(true);
			},
		);
	});

	test("#2/#2b: a failed start reports FAILURE with herdr's code; cleanup asks herdr, and close reads reply.ok", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([])],
				replies: {
					"tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } } },
					"agent.start": { ok: false, code: "timeout", message: "never became ready" },
					"agent.get": { ok: false, code: "agent_not_found", message: "no agent on the pane" },
					"pane.close": { ok: false, code: "pane_not_found", message: "gone" },
				},
			},
			async (app, { rec, log }) => {
				const outcome = await app.controls.startSession("proj", "C:\\somewhere");
				expect(outcome.ok).toBe(false); // the old read reported SUCCESS for this
				expect(outcome.code).toBe("timeout");
				const methods = rec.calls.map((c) => c.method);
				expect(methods).toContain("agent.get"); // agentSeen asks herdr — the stale cache cannot contain the new pane
				expect(methods).toContain("pane.close"); // cleanup fired — it never did while ok was always true
				expect(log.join("\n")).toContain("close refused by herdr"); // close read reply.ok: a refusal is NOT a close
			},
		);
	});

	test("#2b: agentSeen=true keeps the pane open — the scrollback is the evidence (D4)", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([])],
				replies: {
					"tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } } },
					"agent.start": { ok: false, code: "timeout", message: "never became ready" },
					"agent.get": { ok: true, result: { type: "agent", agent: { pane_id: "w5:p9", agent_status: "unknown" } } },
					"pane.close": { ok: true, result: { type: "ok" } },
				},
			},
			async (app, { rec, log }) => {
				const outcome = await app.controls.startSession("proj", "C:\\somewhere");
				expect(outcome.ok).toBe(false);
				expect(rec.calls.map((c) => c.method)).not.toContain("pane.close"); // an agent was seen: the pane stays
				expect(log.join("\n")).toContain("pane left open");
			},
		);
	});

	test("#2b: tab.create targets the caller's workspace — focused_workspace_id, not an arbitrary panes[0]", async () => {
		await withDaemon(
			{
				// panes[0] lives in w9; the FOCUSED workspace is w5 — the tab must follow the focus.
				snapshots: [snapshotReply([{ pane_id: "w5:p1", workspace_id: "w9", agent_status: "idle" }], "w5")],
				replies: {
					"tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } } },
					"agent.start": { ok: true, result: { type: "agent_started", agent: {} } },
				},
			},
			async (app, { rec }) => {
				await app.controls.startSession("proj", "C:\\somewhere");
				const created = rec.calls.find((c) => c.method === "tab.create");
				expect(created?.params.workspace_id).toBe("w5");
				expect(created?.params.focus).toBe(false); // §4.3: focus:false, not no_focus
				expect(created?.params.cwd).toBe("C:\\somewhere");
			},
		);
	});

	test("#3: the daemon SUBSCRIBES before start — global discovery specs + one pane-scoped status spec per snapshot pane", async () => {
		await withDaemon(
			{
				snapshots: [
					snapshotReply([
						{ pane_id: "w5:p1", agent_status: "idle" },
						{ pane_id: "w5:p2", agent_status: "working" },
						{ pane_id: "w5:p3", agent_status: "done" },
					]),
				],
			},
			async (app, { rec, fire }) => {
				// herdr-socket opens NOTHING on start() with an empty set (§3), and
				// subscribe() on a null connection never opens one — so the wiring
				// order subscribe→start is the contract, not a detail.
				expect(rec.ops[0]).toBe("subscribe");
				expect(rec.ops).toContain("start");
				expect(rec.starts).toBe(1);
				await app.sessions(); // the first client observation re-syncs the set with the snapshot
				const last = rec.subs[rec.subs.length - 1]!;
				for (const type of ["pane.created", "pane.closed", "pane.exited", "pane.agent_detected"]) {
					expect(last.some((s) => s.type === type && s.pane_id === undefined)).toBe(true);
				}
				for (const paneId of ["w5:p1", "w5:p2", "w5:p3"]) {
					// §3/§4.9: status subscriptions are PANE-SCOPED — pane_id required.
					expect(last.some((s) => s.type === "pane.agent_status_changed" && s.pane_id === paneId)).toBe(true);
				}
				// A push re-observes (the handler is name-agnostic; herdr-socket
				// canonicalises both spellings — pinned in herdr-socket.test.ts).
				const before = rec.calls.filter((c) => c.method === "session.snapshot").length;
				fire({ name: "pane.closed", rawName: "pane_closed", data: { pane_id: "w5:p3" } });
				await new Promise((r) => setTimeout(r, 0));
				expect(rec.calls.filter((c) => c.method === "session.snapshot").length).toBeGreaterThan(before);
			},
		);
	});

	test("#4: paneState refreshes BEFORE consulting — the D10 gate never sees a stale status", async () => {
		await withDaemon({ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle" }])] }, async (app, { setSnapshots }) => {
			await app.sessions(); // populate the cache: idle
			expect((await app.paneState("w5:p1")).status).toBe("idle");
			// herdr says the turn started. The old code found the pane in the cache
			// and never refreshed: a prompt POST passed the 409 gate on a stale
			// `idle` — or was refused after the turn had ended.
			setSnapshots([snapshotReply([{ pane_id: "w5:p1", agent_status: "working" }])]);
			expect((await app.paneState("w5:p1")).status).toBe("working");
		});
	});

	test("#6: ONE bridge per pane — the unproven latch survives a second POST; no blind re-send (C6/C7/C1b)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-q-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${questionnaireCall("e1", "t1", null)}\n`);
			await withDaemon(
				{
					snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: jsonl } }])],
					replies: { "pane.send_keys": { ok: true, result: { type: "ok" } } },
				},
				async (app, { rec }) => {
					await app.sessions(); // registers the pane's bridge (pending t1)
					const answers = [{ option: 0 }];
					const sends = () => rec.calls.filter((c) => c.method === "pane.send_keys");
					const first = await app.controls.answer("w5:p1", answers);
					expect(first.ok).toBe(false);
					expect(first.code).toBe("unproven"); // the proof window elapsed with no toolResult
					expect(sends()).toHaveLength(1); // ONE key program, under the lease
					const second = await app.controls.answer("w5:p1", answers);
					expect(second.ok).toBe(false);
					expect(second.code).toBe("modal-disabled"); // the SAME bridge answered: the latch survived
					expect(sends()).toHaveLength(1); // and NO blind re-send — the C6/C7/C1b anti-goal
					// The latch rides the sessions row (#6: surfaced, not buried).
					const rows = (await app.sessions()) as { panes: { modalDisabled: boolean; pending: boolean }[] };
					expect(rows.panes[0]!.modalDisabled).toBe(true);
					expect(rows.panes[0]!.pending).toBe(true);
				},
				makeClocks(),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#6: the latch is per-questionnaire — a NEW toolCallId earns a fresh bridge; pending clearing evicts it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-q-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${questionnaireCall("e1", "t1", null)}\n`);
			await withDaemon(
				{
					snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: jsonl } }])],
					replies: { "pane.send_keys": { ok: true, result: { type: "ok" } } },
				},
				async (app, { rec }) => {
					const answers = [{ option: 0 }];
					const sends = () => rec.calls.filter((c) => c.method === "pane.send_keys");
					await app.sessions();
					expect((await app.controls.answer("w5:p1", answers)).code).toBe("unproven");
					expect(sends()).toHaveLength(1);
					// A NEW questionnaire (t2) arrives: the t1 latch must not block it.
					writeFileSync(jsonl, `${questionnaireCall("e1", "t1", null)}\n${questionnaireCall("e2", "t2", "e1")}\n`);
					const third = await app.controls.answer("w5:p1", answers);
					expect(third.code).not.toBe("modal-disabled");
					expect(sends()).toHaveLength(2); // a fresh bridge tried the program
					// Both answered at the terminal → pending clears → the latch is evicted.
					writeFileSync(
						jsonl,
						`${questionnaireCall("e1", "t1", null)}\n${questionnaireCall("e2", "t2", "e1")}\n${toolResultLine("e3", "t1", "e2")}\n${toolResultLine("e4", "t2", "e3")}\n`,
					);
					const rows = (await app.sessions()) as { panes: { modalDisabled: boolean; pending: boolean }[] };
					expect(rows.panes[0]!.pending).toBe(false);
					expect(rows.panes[0]!.modalDisabled).toBe(false);
				},
				makeClocks(),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#7: controls.cancel sends ONE esc (the measured D6 verb) — even with the modal latched, and never the stop pipeline", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-q-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${questionnaireCall("e1", "t1", null)}\n`);
			await withDaemon(
				{
					snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: jsonl } }])],
					replies: { "pane.send_keys": { ok: true, result: { type: "ok" } } },
				},
				async (app, { rec }) => {
					await app.sessions();
					// Latch it first: an unproven answer disables the modal — cancel
					// is the escape hatch and must STILL run (questionnaire.ts:
					// cancel bypasses the latch by design).
					expect((await app.controls.answer("w5:p1", [{ option: 0 }])).code).toBe("unproven");
					const outcome = await app.controls.cancel("w5:p1");
					const escCalls = rec.calls.filter((c) => c.method === "pane.send_keys" && JSON.stringify(c.params.keys) === JSON.stringify(["esc"]));
					expect(escCalls).toHaveLength(1); // ONE esc — cancelProgram(), the measured D6 verb
					expect(outcome.code).toBe("unproven"); // sent, but the fixture never writes the toolResult
					// NOT the stop pipeline: no pane.close, no ctrl+d — a healthy
					// session is never terminated to cancel one questionnaire.
					expect(rec.calls.map((c) => c.method)).not.toContain("pane.close");
					expect(rec.calls.every((c) => !JSON.stringify(c.params).includes("ctrl+d"))).toBe(true);
				},
				makeClocks(),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
