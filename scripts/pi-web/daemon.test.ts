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
 *      level). Every row also carries C2's `role` (`parent`/`child`/`none`), and
 *      the `{panes}` envelope plus the other row fields are pinned unchanged.
 *      The `metaFor` seam is proven end-to-end through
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
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import type { RunRecord } from "../../agent/extensions/subagent-herdr/rundir.js";
import { buildSessionsPayload, runMetaFor, serve, transcriptPayload, webDistDir } from "./daemon.js";
import { writeTokenFile } from "./auth.js";
import { defaultCliCall, subscriptionKey } from "./herdr-socket.js";
import type { HerdrEvent, HerdrSocket, SocketReply, SubscriptionSpec } from "./herdr-socket.js";
import { createApp } from "./http.js";
import type { AppDeps } from "./http.js";
import type { SnapshotPane } from "./snapshot.js";
import { snapshotFromReply } from "./snapshot.js";
import { LEASE_TTL_MS } from "./queue.js";
import type { PaneObservation, Webhook } from "./webhook.js";
import { boundaryFor, groupSessions } from "./web/assets/view-model.js";

import { buildProjection } from "../../agent/extensions/kanban/lib.js";
import type { KanbanReader } from "./kanban.js";
const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "snapshot.json"), "utf8"));
const snapshot = snapshotFromReply({ ok: true, result: fixture.reply.result })!;

/** The eleven row fields the payload carries — the contract (modalDisabled by fix #6, role by C2). */
const CONTRACT_FIELDS = ["pane", "status", "role", "label", "name", "cwd", "sessionPath", "pending", "modalDisabled", "busy", "controls"];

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
	// C2: the role rides every row, and `ownerPane` stays child-only — the exact
	// key set, so no silent schema drift in either direction.
	expect(parent.role).toBe("parent");
	expect(kanban.role).toBe("none");
	expect(child.role).toBe("child");
	expect(child.ownerPane).toBe("w5:p1");
	// The run id is classify's internal key, never a row field.
	for (const row of payload.panes) expect("runId" in row).toBe(false);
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
	expect(child.role).toBe("child"); // still a child by path/name — just unattributed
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
	expect(child.role).toBe("child"); // classified by path alone, owner unknown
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
	/** Synthesize a pane.read reply echoing the requested pane/source (for multi-pane attach tests). */
	paneReadDynamic?: boolean;
	/** Block the Nth (1-indexed) session.snapshot call on this promise, to hold a fetch in flight. */
	deferredSnapshotFrom?: number;
	deferredSnapshot?: Promise<void>;
}

function fakeSocket(script: FakeSocketScript = {}) {
	const rec = {
		calls: [] as RecordedCall[],
		/** Every subscribe() call, in order — the spec arrays exactly as the daemon sent them. */
		subs: [] as SubscriptionSpec[][],
		/** The subscribe/start/call interleaving, so "subscribe BEFORE start" is pinnable. */
		ops: [] as string[],
		/** The maintained subscription keys (W3): what a re-handshake would re-send. */
		subKeys: new Set<string>(),
		starts: 0,
	};
	const handlers = new Set<(event: HerdrEvent) => void>();
	let snapshotCalls = 0;
	const snapshotQueue = [...(script.snapshots ?? [])];
	const replyQueues = new Map<string, SocketReply[]>();
	for (const [method, reply] of Object.entries(script.replies ?? {})) {
		replyQueues.set(method, Array.isArray(reply) ? [...reply] : [reply]);
	}
	const setSnapshots = (replies: SocketReply[]): void => {
		snapshotQueue.length = 0;
		snapshotQueue.push(...replies);
	};
	const nextReply = (method: string, params: Record<string, unknown> = {}): SocketReply => {
		if (method === "pane.read" && script.paneReadDynamic) {
			return { ok: true, result: { type: "pane_read", read: { pane_id: params.pane_id, source: params.source, text: "x\n", revision: 0, truncated: false } } };
		}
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
			if (method === "session.snapshot") {
				snapshotCalls++;
				if (script.deferredSnapshotFrom === snapshotCalls && script.deferredSnapshot) await script.deferredSnapshot;
			}
			return nextReply(method, params);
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
		replace(specs) {
			rec.ops.push("replace");
			rec.subs.push([...specs]);
			// Mirror herdr-socket's own rule (§4.9) AND the W3 pruning: the maintained
			// set becomes EXACTLY these specs — a pane that left the snapshot loses
			// its status spec instead of keeping it for the daemon's lifetime.
			const rejected = specs.filter((s) => s.type === "pane.agent_status_changed" && typeof s.pane_id !== "string");
			const valid = specs.filter((s) => !rejected.includes(s));
			const desired = new Set(valid.map((s) => subscriptionKey(s)));
			let removed = 0;
			for (const key of [...rec.subKeys]) {
				if (desired.has(key)) continue;
				rec.subKeys.delete(key);
				removed++;
			}
			for (const s of valid) rec.subKeys.add(subscriptionKey(s));
			return { accepted: rec.subKeys.size, removed, rejected: rejected.map((s) => ({ spec: s, reason: `${s.type} requires pane_id` })) };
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

/** A manually released deferred — the explicit lifecycle gate for Step 3d tests. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => { resolve = r; });
	return { promise, resolve };
}

/** Wait until `condition` holds, polling on microtask turns only — a deferred
 *  lifecycle condition (a branch read / adoption signal), never a fixed yield
 *  count or timer. Bounded so a broken lifecycle fails instead of hanging. */
async function waitFor(condition: () => boolean, label: string): Promise<void> {
	for (let i = 0; i < 10000; i++) {
		if (condition()) return;
		await Promise.resolve();
	}
	throw new Error(`waitFor timed out: ${label}`);
}

interface DaemonCtx {
	rec: { calls: RecordedCall[]; subs: SubscriptionSpec[][]; ops: string[]; starts: number; subKeys: Set<string> };
	fire: (event: HerdrEvent) => void;
	setSnapshots: (replies: SocketReply[]) => void;
	log: string[];
	/** The `webRoot` `serve()` handed to `startServer` (Task 13 wiring). */
	webRoot?: string;
}

/**
 * Drives the daemon's REAL wiring (`serve()`) over a fake socket + fake bind.
 * The temp agent dir keeps config/token/lock/run-dir reads off real state.
 */
async function withDaemon(
	script: FakeSocketScript,
	body: (app: AppDeps, ctx: DaemonCtx) => Promise<void>,
	extraSeams?: { now?(): number; sleep?(ms: number): Promise<void>; cliCall?: typeof defaultCliCall; webhook?: Webhook; branchRead?(paneId: string, path: string | undefined): Promise<void> | void; deltaBranchOf?(path: string): readonly TranscriptEntry[]; catalogEffects?: CatalogEffects; completionSources?: CompletionSources; kanbanReader?: KanbanReader },
): Promise<void> {
	const saved = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(join(tmpdir(), "pi-web-contract-"));
	const log: string[] = [];
	const { socket, rec, fire, setSnapshots } = fakeSocket(script);
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		let app: AppDeps | undefined;
		let webRoot: string | undefined;
		const result = serve({
			endpoint: { kind: "pipe", pipeName: "\\\\.\\pipe\\pi-web-contract-fake", source: "env" },
			log: (message) => log.push(message),
			seams: {
				socket,
				startServer: (opts) => {
					app = opts.app; // capture the wired app — the tests drive the REAL deps
					webRoot = opts.webRoot;
					return { urls: [], port: 0, url: "http://contract.fake", close() {} };
				},
				...extraSeams,
			},
		});
		expect(result.fatal).toBeUndefined();
		expect(app).toBeDefined();
		await body(app!, { rec, fire, setSnapshots, log, webRoot });
		result.server?.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	}
}
// ---------------------------------------------------------------------------
// Task 13 — the serving path: `serve()` hands `startServer` the built dist
// ---------------------------------------------------------------------------

describe("webDistDir — the built SPA root (Task 13)", () => {
	test("returns scripts/pi-web/web/dist via fileURLToPath(new URL('web/dist', import.meta.url))", () => {
		expect(webDistDir()).toBe(join(import.meta.dir, "web", "dist"));
		expect(webDistDir().replaceAll("\\", "/")).toContain("scripts/pi-web/web/dist");
	});

	test("serve() wires webRoot: webDistDir() into startServer", async () => {
		await withDaemon({ snapshots: [snapshotReply([])] }, async (_app, ctx) => {
			expect(ctx.webRoot).toBe(webDistDir());
		});
	});
});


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
/** One assistant JSONL line carrying a `questionnaire` toolCall with TWO questions (same toolCallId shape, different shape — a one-answer payload is valid for the one-question file and bad-answers for this one). */
const questionnaireCallTwoQuestions = (id: string, callId: string, parentId: string | null): string =>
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
					arguments: { questions: [{ id: "Q1", label: "Q1", options: [{ label: "A" }, { label: "B" }], allowOther: true }, { id: "Q2", label: "Q2", options: [{ label: "C" }, { label: "D" }], allowOther: true }] },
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
					// W5: the readiness poll — the socket arm answers `unknown`, so the
					// daemon polls agent.get until the status is a real one (§4.4).
					"agent.get": { ok: true, result: { type: "agent", agent: { pane_id: "w5:p9", agent_status: "idle" } } },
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
					"agent.get": { ok: true, result: { type: "agent", agent: { pane_id: "w5:p9", agent_status: "idle" } } }, // W5: readiness resolves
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

	test("startSession returns workspaceId, tabId and pane from tab.create's reply, through the daemon wiring", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([])],
				replies: {
					"tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9", workspace_id: "w5" }, root_pane: { pane_id: "w5:p9" } } },
					"agent.start": { ok: true, result: { type: "agent_started", agent: {} } },
					"agent.get": { ok: true, result: { type: "agent", agent: { pane_id: "w5:p9", agent_status: "idle" } } },
				},
			},
			async (app, { rec }) => {
				const outcome = await app.controls.startSession("proj", "C:\\somewhere");
				expect(outcome).toMatchObject({ ok: true, pane: "w5:p9", tabId: "w5:t9", workspaceId: "w5" });
				const created = rec.calls.find((c) => c.method === "tab.create");
				expect(created?.params.workspace_id).toBe("w5");
				expect(created?.params.focus).toBe(false);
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
				// subscribe()/replace() on a null connection never opens one — so the
				// wiring order sync→start is the contract, not a detail. W3: the daemon
				// MAINTAINS the set with `replace` (a pane that left the snapshot must
				// lose its spec), so the first op is a replace.
				expect(rec.ops[0]).toBe("replace");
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

// ---------------------------------------------------------------------------
// The reviewer's in-scope Warnings — the daemon's OWN wiring, pinned
// ---------------------------------------------------------------------------
//
// Each of these is a bug that passed a green suite because the tests injected
// fake EFFECTS and never drove the daemon's real `serve()` wiring.

/** The `token` file path under the temp agent dir `withDaemon` points at. */
const tokenPath = (): string => join(process.env.PI_CODING_AGENT_DIR ?? "", "pi-web", "token");

describe("W4: token rotation revokes a RUNNING daemon", () => {
	test("`token --rotate` takes effect without a restart — the old token stops authenticating", async () => {
		await withDaemon({ snapshots: [snapshotReply([])] }, async (app) => {
			const stale = "0123456789abcdef0123456789abcdef";
			writeTokenFile(tokenPath(), stale);
			expect(app.token()).toBe(stale);

			const rotated = "fedcba9876543210fedcba9876543210";
			writeTokenFile(tokenPath(), rotated);
			expect(app.token()).toBe(rotated); // read per request, not closed over at startup

			// And that is the auth middleware's own subject: the stolen token is dead
			// and the new one is alive, with no restart in between.
			const bearer = (t: string): HeadersInit => ({ authorization: `Bearer ${t}` });
			const fakeServer = { timeout: () => undefined };
			const dead = await createApp(app)(new Request("http://h/api/sessions", { headers: bearer(stale) }), fakeServer);
			expect(dead.status).toBe(401);
			const alive = await createApp(app)(new Request("http://h/api/sessions", { headers: bearer(rotated) }), fakeServer);
			expect(alive.status).toBe(200);
		});
	});
});

describe("W5: the D1 alert rolls up to the parent — one alert per parent, not N", () => {
	test("a child's pending question alerts the PARENT, once, with the parent's metadata", async () => {
		const observed: PaneObservation[] = [];
		const panes: SnapshotPane[] = [
			{ paneId: "w5:p1", focused: false, status: "idle", label: "parent-label", name: "parent-session", sessionPath: "C:\\x\\agent\\sessions\\--C--x--\\s.jsonl" },
			{ paneId: "w5:p65", focused: false, status: "working", label: "worker sub-b545", name: "worker-sub-b545", sessionPath: "C:\\x\\agent\\subagent-runs\\sub-b545\\s.jsonl" },
		];
		await buildSessionsPayload(panes, {
			metaFor: metaForOwner("w5:p1"), // the fixture's child w5:p65 is run sub-b545
			questionnaireOf: async (paneId) => ({ pending: paneId === "w5:p65", modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: (o) => observed.push(o),
		});
		// ONE observation, on the PARENT: the old code observed the CHILD, so N
		// children with open questions fired N alerts for one parent (D1's storm).
		expect(observed).toEqual([{ pane: "w5:p1", session: "parent-session", label: "parent-label", status: "idle", pending: true }]);
	});

	test("a quiet tree still alerts once per pane, with the pane's own pending", async () => {
		const observed: PaneObservation[] = [];
		await buildSessionsPayload(snapshot.panes, {
			metaFor: metaForOwner("w5:p1"),
			questionnaireOf: async () => ({ pending: false, modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: (o) => observed.push(o),
		});
		expect(observed.find((o) => o.pane === "w5:p1")?.pending).toBe(false);
	});

	test("an orphan child (no live parent) alerts for ITSELF — a pending question is never invisible", async () => {
		const observed: PaneObservation[] = [];
		await buildSessionsPayload(snapshot.panes, {
			metaFor: metaForOwner("w5:p99"), // names a pane that is not in the snapshot
			questionnaireOf: async (paneId) => ({ pending: paneId === "w5:p65", modalDisabled: false }),
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: (o) => observed.push(o),
		});
		expect(observed.find((o) => o.pane === "w5:p65")?.pending).toBe(true);
	});
});

describe("W6: the D7 queue arbitrates the daemon's mutating controls", () => {
	test("an abort on a pane a prompt is delivering into is refused — no interleaved keystrokes", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle" }])],
				replies: { "pane.send_text": { ok: true, result: { type: "ok" } }, "pane.send_keys": { ok: true, result: { type: "ok" } } },
			},
			async (app, { rec }) => {
				// `deliverPrompt` takes its lease synchronously on entry, so it is held
				// by the time this line returns.
				const inFlight = app.controls.prompt("w5:p1", "hello");
				const aborted = await app.controls.abort("w5:p1");
				expect(aborted.ok).toBe(false);
				expect(aborted.code).toBe("lease-held"); // D7: structured refusal, never last-write-wins
				expect(rec.calls.filter((c) => c.method === "pane.send_keys" && JSON.stringify(c.params.keys) === JSON.stringify(["esc"]))).toHaveLength(0);
				await inFlight;
				const after = await app.controls.abort("w5:p1"); // released: the lease did not leak
				expect(after.ok).toBe(true);
			},
			{ ...makeClocks(), cliCall: async () => ({ ok: true, result: { type: "ok" } }) },
		);
	});

	test("the queue's lease expires on the INJECTED clock — `seams.now`, not a wall clock", async () => {
		// A controllable clock: `sleep` advances it, so the lease's 45 s TTL can be
		// crossed without waiting for it. The queue must read ITS time from the same
		// seam the control loops use (C1: `createInjectQueue({ now })`), or a lease
		// outlives the seam's world and every later control on that pane is refused.
		let clock = 0;
		const clockSeams = { now: () => clock, sleep: async (ms: number) => {
			clock += ms;
		} };
		await withDaemon(
			{
				snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle" }])],
				replies: { "pane.send_text": { ok: true, result: { type: "ok" } }, "pane.send_keys": { ok: true, result: { type: "ok" } } },
			},
			async (app, { rec }) => {
				const inFlight = app.controls.prompt("w5:p1", "hello"); // takes the lease at clock 0
				const held = await app.controls.abort("w5:p1");
				expect(held.ok).toBe(false);
				expect(held.code).toBe("lease-held");
				expect(rec.calls.filter((c) => c.method === "pane.send_keys")).toHaveLength(0);

				// Past LEASE_TTL_MS on the seam's own clock: the lease is expired.
				clock += LEASE_TTL_MS + 1;
				const expired = await app.controls.abort("w5:p1");
				expect(expired.ok).toBe(true);
				expect(rec.calls.filter((c) => c.method === "pane.send_keys" && JSON.stringify(c.params.keys) === JSON.stringify(["esc"]))).toHaveLength(1);
				await inFlight;
			},
			// The mocked CLI arm keeps delivery off the real herdr binary, exactly as
			// the lease-held case above does.
			{ ...clockSeams, cliCall: async () => ({ ok: true, result: { type: "ok" } }) },
		);
	});
});

describe("W7: the transcript is parsed once per growth, and growth streams", () => {
	test("a growing transcript publishes an `append` SSE event and the row re-reads it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-w7-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, "", "utf8");
			await withDaemon(
				{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: jsonl } }])] },
				async (app) => {
					const first = (await app.sessions()) as { panes: { pending: boolean }[] };
					expect(first.panes[0]!.pending).toBe(false);

					// pi appends a questionnaire; the tailer must see the growth.
					writeFileSync(jsonl, `${questionnaireCall("e1", "t1", null)}\n`, "utf8");
					const second = (await app.sessions()) as { panes: { pending: boolean }[] };
					expect(second.panes[0]!.pending).toBe(true); // the cached branch was invalidated

					// …and the UI is told without polling: `append` on the bus, metadata only.
					const ring = (app.events as unknown as { ring: { since(id: number): { event: string; data: string }[] } }).ring;
					const appends = ring.since(0).filter((item) => item.event === "append");
					expect(appends.length).toBeGreaterThan(0);
					expect(JSON.parse(appends[0]!.data)).toEqual({ pane: "w5:p1", kind: "append" });
				},
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// Task 4 — incremental transcript deltas over the existing SSE channel
// ---------------------------------------------------------------------------
describe("transcript.delta — incremental deltas, legacy append preserved", () => {
	const transcriptLine = (id: string, parentId: string | null): string =>
		JSON.stringify({ timestamp: "2026-12-17T00:00:00.000Z", id, parentId, type: "message", message: { role: "user", content: [{ type: "text", text: `m${id}` }] } });
	const ringItems = (app: AppDeps): { event: string; data: string }[] =>
		(app.events as unknown as { ring: { since(id: number): { event: string; data: string }[] } }).ring.since(0);

	test("growth after /api/transcript publishes transcript.delta with the suffix, and the legacy append still fires", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-delta-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${transcriptLine("e0", null)}\n`, "utf8");
			await withDaemon(
					{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])] },
					async (app) => {
						await app.sessions(); // populate the snapshot
						const served = (await app.transcript("w5:p1")) as { entries: { id?: string }[] };
					expect(served.entries.map((e) => e.id)).toEqual(["e0"]); // prime: baseline is what was served

					appendFileSync(jsonl, `${transcriptLine("e1", "e0")}\n`, "utf8");
					await app.sessions(); // refresh polls the tailer → growth

						const items = ringItems(app);
						const deltas = items.filter((item) => item.event === "transcript.delta");
					expect(deltas).toHaveLength(1);
						const delta = JSON.parse(deltas[0]!.data) as { pane: string; kind: string; entries: { id?: string; kind: string; text?: string }[]; reset: boolean };
					expect(delta.pane).toBe("w5:p1");
					expect(delta.kind).toBe("append");
					expect(delta.reset).toBe(false);
					expect(delta.entries).toHaveLength(1);
					expect(delta.entries[0]).toMatchObject({ id: "e1", kind: "message", text: "me1" });

						// Legacy `append` metadata event still fires, after the delta.
						const appends = items.filter((item) => item.event === "append");
					expect(appends.map((item) => JSON.parse(item.data))).toContainEqual({ pane: "w5:p1", kind: "append" });
					expect(items.findIndex((item) => item.event === "transcript.delta")).toBeLessThan(items.findIndex((item) => item.event === "append"));

						// A quiet re-read emits no duplicate delta.
						await app.sessions();
					expect(ringItems(app).filter((item) => item.event === "transcript.delta")).toHaveLength(1);
					},
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

	test("a rewrite publishes transcript.delta with reset: true and no entries", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-delta-rewrite-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${transcriptLine("e0", null)}\n${transcriptLine("e1", "e0")}\n${transcriptLine("e2", "e1")}\n`, "utf8");
			await withDaemon(
					{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])] },
					async (app) => {
						await app.sessions();
						await app.transcript("w5:p1"); // prime
						writeFileSync(jsonl, `${transcriptLine("e9", null)}\n`, "utf8"); // compaction: smaller file → rewrite
						await app.sessions();
						const deltas = ringItems(app).filter((item) => item.event === "transcript.delta");
					expect(deltas).toHaveLength(1);
					expect(JSON.parse(deltas[0]!.data)).toEqual({ pane: "w5:p1", kind: "rewrite", entries: [], reset: true });
				},
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
	});

	test("an appended compaction resets (kind append, reset: true, no entries)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-delta-compaction-"));
		const jsonl = join(dir, "session.jsonl");
		const compactionLine = JSON.stringify({ timestamp: "2026-12-17T00:00:00.000Z", id: "c1", parentId: "e0", type: "compaction" });
		try {
			writeFileSync(jsonl, `${transcriptLine("e0", null)}\n`, "utf8");
			await withDaemon(
					{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])] },
					async (app) => {
						await app.sessions();
						await app.transcript("w5:p1"); // prime [e0]
						appendFileSync(jsonl, `${compactionLine}\n`, "utf8");
						await app.sessions(); // growth: append of a compaction
						const deltas = ringItems(app).filter((item) => item.event === "transcript.delta");
						expect(deltas).toHaveLength(1);
						expect(JSON.parse(deltas[0]!.data)).toEqual({ pane: "w5:p1", kind: "append", entries: [], reset: true });
						// Legacy append still fires for the same growth.
						expect(ringItems(app).filter((item) => item.event === "append").map((item) => JSON.parse(item.data))).toContainEqual({ pane: "w5:p1", kind: "append" });
					},
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

	test("prime uses the capped branch served (201 entries, cap 200): next growth resets, never a full-branch suffix", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-delta-capped-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			let content = "";
			for (let i = 0; i <= 200; i++) content += `${transcriptLine(`e${i}`, i === 0 ? null : `e${i - 1}`)}\n`;
			writeFileSync(jsonl, content, "utf8");
			await withDaemon(
					{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])] },
					async (app) => {
						await app.sessions();
						const served = (await app.transcript("w5:p1")) as { entries: { id?: string }[] };
						expect(served.entries).toHaveLength(200);
						expect(served.entries[0]?.id).toBe("e1"); // capped tail, head cut
						appendFileSync(jsonl, `${transcriptLine("e201", "e200")}\n`, "utf8");
						await app.sessions();
						const deltas = ringItems(app).filter((item) => item.event === "transcript.delta");
						expect(deltas).toHaveLength(1);
						expect(JSON.parse(deltas[0]!.data)).toEqual({ pane: "w5:p1", kind: "append", entries: [], reset: true });
					},
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

	test("transcript response and prime are atomic: pending derives from the captured branch, no branch re-read after priming, and growth after prime leaves the served baseline intact", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-delta-prime-atomic-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${transcriptLine("e0", null)}\n`, "utf8");
			let gateArmed = false;
			let branchReadCalls = 0;
			const release = deferred();
			const branchRead = async (): Promise<void> => {
				branchReadCalls++;
				if (!gateArmed) return;
				gateArmed = false;
				await release.promise; // old pendingOf path: gated branch re-read
			};
			await withDaemon(
					{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])] },
					async (app) => {
						await app.sessions(); // settle boot reads
						branchReadCalls = 0;
						gateArmed = true;
						const pending = app.transcript("w5:p1");
						// Growth arriving while (in the old code) pendingOf was gated:
						// the served payload and the prime must both stay at [e0].
						appendFileSync(jsonl, `${transcriptLine("e1", "e0")}\n`, "utf8");
						release.resolve();
						const served = (await pending) as { entries: { id?: string }[]; pending: boolean };
						expect(served.entries.map((e) => e.id)).toEqual(["e0"]); // captured, not re-read
						expect(served.pending).toBe(false); // derived from the captured branch
						expect(branchReadCalls).toBe(0); // no branch re-read after priming
						// The growth above must not have advanced the baseline during
						// response construction: no delta yet.
						expect(ringItems(app).filter((item) => item.event === "transcript.delta")).toHaveLength(0);
						appendFileSync(jsonl, `${transcriptLine("e2", "e1")}\n`, "utf8");
						await app.sessions(); // poll sees both new entries against the served [e0]
						const deltas = ringItems(app).filter((item) => item.event === "transcript.delta");
						expect(deltas).toHaveLength(1);
						const delta = JSON.parse(deltas[0]!.data) as { kind: string; entries: { id?: string }[]; reset: boolean };
						expect(delta.kind).toBe("append");
						expect(delta.reset).toBe(false);
						expect(delta.entries.map((e) => e.id)).toEqual(["e1", "e2"]);
					},
					{ branchRead },
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

	test("unmapped snapshot prunes the baseline; remapped growth resets instead of diffing a stale baseline", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-delta-prune-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${transcriptLine("e0", null)}\n`, "utf8");
			const paneSnap = snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }]);
			const emptySnap = snapshotReply([]);
			await withDaemon(
					{ snapshots: [paneSnap] },
					async (app, { setSnapshots }) => {
						await app.sessions();
						await app.transcript("w5:p1"); // prime [e0]
						appendFileSync(jsonl, `${transcriptLine("e1", "e0")}\n`, "utf8");
						setSnapshots([emptySnap]);
						await app.sessions(); // unmapped: prune, no growth event for the pruned path
						expect(ringItems(app).filter((item) => item.event === "transcript.delta")).toHaveLength(0);
						expect(ringItems(app).filter((item) => item.event === "append")).toHaveLength(0);
						setSnapshots([paneSnap]);
						await app.sessions(); // remapped: entry re-baselined silently
						expect(ringItems(app).filter((item) => item.event === "transcript.delta")).toHaveLength(0);
						appendFileSync(jsonl, `${transcriptLine("e2", "e1")}\n`, "utf8");
						await app.sessions();
						const deltas = ringItems(app).filter((item) => item.event === "transcript.delta");
						expect(deltas).toHaveLength(1);
						// Baseline was pruned, not advanced by the unmapped growth: reset, not [e1, e2].
						expect(JSON.parse(deltas[0]!.data)).toEqual({ pane: "w5:p1", kind: "append", entries: [], reset: true });
					},
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

	test("a delta-tracking failure still publishes the legacy append", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-delta-failure-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, `${transcriptLine("e0", null)}\n`, "utf8");
			let failOnce = true;
			const deltaBranchOf = (): readonly TranscriptEntry[] => {
				if (failOnce) { failOnce = false; throw new Error("delta branch read failed"); }
				return [];
			};
			await withDaemon(
					{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])] },
					async (app) => {
						await app.sessions();
						await app.transcript("w5:p1"); // prime (served branch; no delta read)
						appendFileSync(jsonl, `${transcriptLine("e1", "e0")}\n`, "utf8");
						await app.sessions(); // growth: delta read throws, legacy append must still fire
						expect(ringItems(app).filter((item) => item.event === "transcript.delta")).toHaveLength(0);
						expect(ringItems(app).filter((item) => item.event === "append").map((item) => JSON.parse(item.data))).toContainEqual({ pane: "w5:p1", kind: "append" });
					},
					{ deltaBranchOf },
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
});

describe("W13: a model/thinking switch is proven from the transcript (D10)", () => {
	/** The CLI arm lands the pane's Enters; `lines` are what the transcript gains. */
	const cliWriting = (jsonl: string, lines: readonly string[]): typeof defaultCliCall => {
		let written = false;
		return (async () => {
			if (!written) {
				written = true;
				for (const line of lines) appendFileSync(jsonl, `${line}\n`, "utf8");
			}
			return { ok: true, result: { type: "ok" } };
		}) as unknown as typeof defaultCliCall;
	};

	const userLine = (id: string, text: string): string =>
		JSON.stringify({ timestamp: "2026-12-17T00:00:00.000Z", id, parentId: null, type: "message", message: { role: "user", content: [{ type: "text", text }] } });
	// The switch entry hangs off the user entry: `activeBranch` walks leaf→root, so
	// two independent roots would leave the user entry off the served branch.
	const modelChangeLine = (id: string, parentId: string, modelId = "gpt-x"): string =>
		JSON.stringify({ timestamp: "2026-12-17T00:00:00.000Z", id, parentId, type: "model_change", provider: "eagle", modelId });
	const thinkingLine = (id: string, parentId: string, level = "high"): string =>
		JSON.stringify({ timestamp: "2026-12-17T00:00:00.000Z", id, parentId, type: "thinking_level_change", level });

	test("setModel returns proof \"transcript\" when the model_change entry lands", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-w13-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, "", "utf8");
			await withDaemon(
				{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])], replies: { "pane.send_text": { ok: true, result: { type: "ok" } } } },
				async (app, { rec }) => {
					const outcome = (await app.controls.setModel("w5:p1", "gpt-x")) as { ok: boolean; proof?: string; code?: string; reason?: string };
					expect(outcome.ok).toBe(true);
					expect(outcome.proof).toBe("transcript"); // D10: proven from the branch, not from an `ok`
					// It rode the prompt recipe: staged text, then the CLI Enters.
					expect(rec.calls.some((c) => c.method === "pane.send_text")).toBe(true);
				},
				{ ...makeClocks(), cliCall: cliWriting(jsonl, [userLine("u1", "/model gpt-x"), modelChangeLine("m1", "u1")]) },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("setThinking proves a thinking_level_change entry (analytics records it as `unknown` + the raw line)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-w13-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, "", "utf8");
			await withDaemon(
				{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])], replies: { "pane.send_text": { ok: true, result: { type: "ok" } } } },
				async (app) => {
					const outcome = (await app.controls.setThinking("w5:p1", "high")) as { ok: boolean; proof?: string };
					expect(outcome.proof).toBe("transcript");
				},
				{ ...makeClocks(), cliCall: cliWriting(jsonl, [userLine("u1", "/thinking high"), thinkingLine("t1", "u1")]) },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a switch that never lands is reported UNVERIFIED — delivered is not verified", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-w13-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, "", "utf8");
			await withDaemon(
				{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])], replies: { "pane.send_text": { ok: true, result: { type: "ok" } } } },
				async (app, { log }) => {
					const outcome = (await app.controls.setModel("w5:p1", "gpt-x")) as { ok: boolean; proof?: string; reason?: string };
					expect(outcome.ok).toBe(true); // the COMMAND was delivered…
					expect(outcome.proof).toBe("unverified"); // …but the switch is not proven
					expect(outcome.reason).toMatch(/model_change/);
					expect(log.join("\n")).toContain("UNVERIFIED");
				},
				{ ...makeClocks(), cliCall: cliWriting(jsonl, [userLine("u1", "/model gpt-x")]) },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a model_change for a DIFFERENT model is not proof of THIS switch (W13 follow-up)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-w13-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, "", "utf8");
			await withDaemon(
				{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])], replies: { "pane.send_text": { ok: true, result: { type: "ok" } } } },
				async (app) => {
					// The slash command was delivered and the transcript shows a switch —
					// but to ANOTHER model. The old matcher accepted ANY model_change,
					// so this reported proof "transcript" for a switch that is not this one.
					const outcome = (await app.controls.setModel("w5:p1", "gpt-x")) as { ok: boolean; proof?: string };
					expect(outcome.ok).toBe(true); // the COMMAND was delivered…
					expect(outcome.proof).toBe("unverified"); // …but THIS switch is not proven
				},
				{ ...makeClocks(), cliCall: cliWriting(jsonl, [userLine("u1", "/model gpt-x"), modelChangeLine("m1", "u1", "other-model")]) },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a thinking_level_change to a DIFFERENT level is not proof of THIS switch (W13 follow-up)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-w13-"));
		const jsonl = join(dir, "session.jsonl");
		try {
			writeFileSync(jsonl, "", "utf8");
			await withDaemon(
				{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle", agent_session: { value: jsonl } }])], replies: { "pane.send_text": { ok: true, result: { type: "ok" } } } },
				async (app) => {
					const outcome = (await app.controls.setThinking("w5:p1", "high")) as { ok: boolean; proof?: string };
					expect(outcome.proof).toBe("unverified"); // a switch to "low" is not the switch to "high"
				},
				{ ...makeClocks(), cliCall: cliWriting(jsonl, [userLine("u1", "/thinking high"), thinkingLine("t1", "u1", "low")]) },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("W1 at the daemon seam: `not_found` is herdr's own answer, not a snapshot reading", () => {
	test("a `done` pane whose agent is GONE closes; a `done` pane whose agent is alive does not", async () => {
		const gone = await withStop({ replies: { "agent.get": { ok: false, code: "agent_not_found", message: "gone" } } });
		expect(gone.paneClosed).toBe(true);
		const alive = await withStop({ replies: { "agent.get": { ok: true, result: { type: "agent", agent: { pane_id: "w5:p1", agent_status: "done" } } } } });
		expect(alive.paneClosed).toBe(false); // the turn ended; the agent is alive: no close
	});

	/** One drain over a `done` pane, with `agent.get` scripted as given. */
	async function withStop(script: { replies: Record<string, SocketReply> }): Promise<{ paneClosed: boolean; stepsRun: string[]; code?: string }> {
		let outcome: { paneClosed: boolean; stepsRun: string[]; code?: string } = { paneClosed: false, stepsRun: [] };
		await withDaemon(
			{
				// The snapshot always says `done`; only `agent.get` can prove absence.
				snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "done" }])],
				replies: { "pane.send_keys": { ok: true, result: { type: "ok" } }, "pane.close": { ok: true, result: { type: "ok" } }, ...script.replies },
			},
			async (app) => {
				const res = (await app.controls.stopSession("w5:p1", { confirmed: true })) as { ok: boolean; paneClosed?: boolean; stepsRun?: string[]; code?: string };
				outcome = { paneClosed: res.paneClosed === true, stepsRun: res.stepsRun ?? [], code: res.code };
			},
			makeClocks(),
		);
		return outcome;
	}
});

// ---------------------------------------------------------------------------
// The re-review's new Warnings — W1/W3/W4/W5/ALERT, pinned at the daemon seam
// ---------------------------------------------------------------------------

describe("W1: a cold cache or a missing pane is `unknown` — never a synthesized absence that closes a LIVE pane", () => {
	test("a snapshot failure does NOT close the pane: the drain holds, it never panic-closes (§5)", async () => {
		// The OLD statusOf synthesized `not_found` from a pane the (failed) snapshot
		// did not list: stop.ts's isGone fired on the drain's FIRST tick and
		// pane.close went to a pane that may be alive — with no Esc, no ctrl+d, no
		// grace. §5: absence is proven ONLY by a request's agent_not_found error.
		await withDaemon(
			{
				snapshots: [{ ok: false, code: "timeout", message: "cold cache" }], // every observation fails
				replies: {
					"pane.send_keys": { ok: true, result: { type: "ok" } },
					"pane.close": { ok: true, result: { type: "ok" } },
				},
			},
			async (app, { rec }) => {
				const res = (await app.controls.stopSession("w5:pX", { confirmed: true })) as { ok?: boolean; paneClosed?: boolean; code?: string };
				expect(res.ok).toBe(false);
				expect(res.paneClosed ?? false).toBe(false); // the failure arm carries no close: nothing closed
				expect(res.code).toBe("exit-unproven"); // held, not closed
				expect(rec.calls.map((c) => c.method)).not.toContain("pane.close");
				// Nothing was typed either: the unknown arm's plan is poll-then-close,
				// and the poll never proved absence — only observation calls were made.
				expect(rec.calls.every((c) => c.method === "session.snapshot" || c.method === "agent.get")).toBe(true);
			},
			makeClocks(),
		);
	});

	test("a pane a SUCCESSFUL snapshot does not list is also held — `unknown`, not `not_found`", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([])], // herdr answered; the pane is not in the tree
				replies: {
					"pane.close": { ok: true, result: { type: "ok" } },
				},
			},
			async (app, { rec }) => {
				const res = (await app.controls.stopSession("w5:pX", { confirmed: true })) as { ok?: boolean; paneClosed?: boolean };
				expect(res.ok).toBe(false);
				expect(res.paneClosed ?? false).toBe(false); // held: the pane was never proven gone
				expect(rec.calls.map((c) => c.method)).not.toContain("pane.close");
			},
			makeClocks(),
		);
	});
});

describe("W3: a shrinking snapshot prunes the closed pane's subscription spec", () => {
	test("the maintained set shrinks — the stale pane-scoped spec is gone, not re-sent forever", async () => {
		await withDaemon(
			{
				snapshots: [
					snapshotReply([{ pane_id: "w5:p1", agent_status: "idle" }, { pane_id: "w5:p2", agent_status: "idle" }, { pane_id: "w5:p3", agent_status: "idle" }]),
					snapshotReply([{ pane_id: "w5:p1", agent_status: "idle" }, { pane_id: "w5:p2", agent_status: "idle" }]), // p3 closed
				],
			},
			async (app, { rec }) => {
				await app.sessions(); // the second observation: p3 left the tree
				const last = rec.subs[rec.subs.length - 1]!;
				const statusPanes = last.filter((s) => s.type === "pane.agent_status_changed").map((s) => s.pane_id);
				expect(statusPanes).toEqual(["w5:p1", "w5:p2"]); // the stale spec is NOT re-sent
				// The maintained set shrank: a stale spec re-sent on every re-handshake
				// is an invalid_request waiting to close the push connection (§4.9).
				expect(rec.subKeys.has(subscriptionKey({ type: "pane.agent_status_changed", pane_id: "w5:p3" }))).toBe(false);
				expect(rec.subKeys.size).toBe(6); // 4 global + 2 pane-scoped
			},
		);
	});
});

describe("W4: the drain's poll confirms `unknown` inside its grace — it does not stop at leaving", () => {
	test("agent.get answers unknown then agent_not_found ~200ms later: the pane IS closed (proven)", async () => {
		// §5's measured sequence: `unknown` marks the agent leaving, pane_closed
		// follows ~200 ms later. The OLD wiring stopped poll-exit AT `unknown`
		// (isLeaving) and reported exit-unproven with the pane still open — the
		// remaining grace is exactly where the cross-check confirms agent_not_found.
		await withDaemon(
			{
				// The snapshot keeps listing the pane as `unknown` (the cache may not
				// have caught the pane_closed yet); agent.get answers `ok` on the
				// first reading and `agent_not_found` after — the measured sequence.
				snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "unknown" }])],
				replies: {
					"agent.get": [
						{ ok: true, result: { type: "agent", agent: { pane_id: "w5:p1", agent_status: "unknown" } } },
						{ ok: false, code: "agent_not_found", message: "gone" },
					],
					"pane.close": { ok: true, result: { type: "ok" } },
				},
			},
			async (app, { rec }) => {
				const res = (await app.controls.stopSession("w5:p1", { confirmed: true })) as { ok?: boolean; paneClosed?: boolean; stepsRun?: string[]; code?: string };
				expect(res.paneClosed).toBe(true); // PROVEN absence: the pane closes
				expect(res.code).toBeUndefined();
				expect(res.stepsRun).toEqual(["poll-exit", "pane-close"]); // the unknown arm: poll, then close
				const closes = rec.calls.filter((c) => c.method === "pane.close");
				expect(closes).toHaveLength(1);
				expect(closes[0]!.params).toEqual({ pane_id: "w5:p1" }); // §4.8's params
			},
			makeClocks(),
		);
	});
});

describe("W5: start polls readiness before the first prompt (§4.4)", () => {
	const startReplies = (agentGets: SocketReply | SocketReply[]): Record<string, SocketReply | SocketReply[]> => ({
		"tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } } },
		"agent.start": { ok: true, result: { type: "agent_started", agent: { pane_id: "w5:p9", agent_status: "unknown" } } },
		"agent.get": agentGets,
		"pane.send_text": { ok: true, result: { type: "ok" } },
	});
	const okCli: typeof defaultCliCall = async () => ({ ok: true, result: { type: "ok" } });

	test("the socket arm answers `unknown`; the first prompt waits for a real status", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([])],
				replies: startReplies([
					{ ok: true, result: { type: "agent", agent: { pane_id: "w5:p9", agent_status: "unknown" } } },
					{ ok: true, result: { type: "agent", agent: { pane_id: "w5:p9", agent_status: "idle" } } },
				]),
			},
			async (app, { rec }) => {
				const outcome = await app.controls.startSession("proj", "C:\\somewhere", "hello");
				expect(outcome.ok).toBe(true);
				// The readiness poll ran BEFORE the prompt was staged: the first
				// pane.send_text comes only after the agent.get readings (unknown,
				// then idle). A first prompt typed into an unready TUI is the
				// prompt-undelivered race — §4.4: poll until status ≠ unknown.
				const ops = rec.ops;
				const firstSend = ops.indexOf("call:pane.send_text");
				expect(firstSend).toBeGreaterThan(-1);
				const getsBefore = ops.slice(0, firstSend).filter((op) => op === "call:agent.get");
				expect(getsBefore.length).toBeGreaterThanOrEqual(2);
			},
			{ ...makeClocks(), cliCall: okCli },
		);
	});

	test("a start that never leaves `unknown` reports the timeout at the bound — and never prompts", async () => {
		await withDaemon(
			{
				snapshots: [snapshotReply([])],
				replies: startReplies({ ok: true, result: { type: "agent", agent: { pane_id: "w5:p9", agent_status: "unknown" } } }),
			},
			async (app, { rec }) => {
				const outcome = await app.controls.startSession("proj", "C:\\somewhere", "hello");
				expect(outcome.ok).toBe(false);
				expect(outcome.code).toBe("timeout"); // herdr's own code, at the bound
				expect(rec.calls.filter((c) => c.method === "pane.send_text")).toHaveLength(0); // never typed into the unready TUI
			},
			makeClocks(),
		);
	});
});

describe("ALERT (W6): the D1 webhook fires on herdr pushes — not only on GET /api/sessions", () => {
	test("a push that reveals a pending questionnaire fires webhook.observe with no /api/sessions request", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-alert-"));
		const jsonl = join(dir, "session.jsonl");
		const observations: PaneObservation[] = [];
		const fakeWebhook: Webhook = {
			observe: async (observation) => {
				observations.push(observation);
			},
			fired: () => observations.length,
			failures: () => 0,
			activeKeys: () => observations.map((o) => o.pane),
		};
		try {
			writeFileSync(jsonl, `${questionnaireCall("e1", "t1", null)}\n`, "utf8");
			await withDaemon(
				{
					// The daemon's initial observation sees an empty tree; the PUSH
					// re-observes and the second snapshot lists the pane with the
					// questionnaire-bearing transcript.
					snapshots: [snapshotReply([]), snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: jsonl } }])],
				},
				async (_app, { fire }) => {
					// Settle the daemon's INITIAL refresh first: it and the push's refresh
					// share the snapshot cache, and overlapping refreshes would both observe
					// the post-push tree (the real webhook is edge-triggered, so the real
					// daemon dedupes — this fake counts raw calls, so serialize).
					await new Promise((r) => setTimeout(r, 0));
					expect(observations).toHaveLength(0); // nothing observed yet: no push, no /api/sessions
					fire({ name: "pane.agent_status_changed", rawName: "pane.agent_status_changed", data: { pane_id: "w5:p1" } });
					await new Promise((r) => setTimeout(r, 0)); // the push handler's refresh is async
					// The alert fired from the PUSH path — metadata only, pending included.
					expect(observations).toEqual([{ pane: "w5:p1", session: "", label: "", status: "working", pending: true }]);
				},
				{ webhook: fakeWebhook },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("serve() wires the additive workspace API (Task 2)", () => {
	const workspaceReply = (): SocketReply => ({
		ok: true,
		result: {
			type: "session_snapshot",
			snapshot: {
				version: "0.9.3",
				protocol: 22,
				focused_workspace_id: "w5",
				focused_tab_id: "w5:t57",
				focused_pane_id: "w5:p65",
				workspaces: [{ workspace_id: "w5", number: 1, label: ".pi", focused: true, pane_count: 3, active_tab_id: "w5:t57" }],
				tabs: [
					{ tab_id: "w5:t1", workspace_id: "w5", number: 1, label: "1", focused: false, pane_count: 2 },
					{ tab_id: "w5:t57", workspace_id: "w5", number: 167, label: "worker sub-b545", focused: true, pane_count: 1 },
				],
				panes: [
					{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", agent: "pi", agent_status: "idle", agent_session: { value: "C:\\x\\agent\\sessions\\s.jsonl" } },
					{ pane_id: "w5:p61", workspace_id: "w5", tab_id: "w5:t1", label: "Kanban", agent_status: "unknown" },
					{ pane_id: "w5:p65", workspace_id: "w5", tab_id: "w5:t57", label: "worker sub-b545", agent: "pi", agent_status: "working", agent_session: { value: "C:\\x\\agent\\subagent-runs\\sub-b545\\s.jsonl" } },
				],
			},
		},
	});

	test("GET /api/workspaces projects workspaces/tabs/panes; POST is 404; /api/sessions keeps its row keys", async () => {
		await withDaemon({ snapshots: [workspaceReply()] }, async (app) => {
			expect(app.extensions).toHaveLength(1);
			const token = app.token()!;
			const bearer = { authorization: `Bearer ${token}` };
			const fakeServer = { timeout: () => undefined };

			const res = await createApp(app)(new Request("http://h/api/workspaces", { headers: bearer }), fakeServer);
			expect(res.status).toBe(200);
			const body = await res.json() as { workspaces: unknown[]; tabs: { tabId: string; label?: string }[]; panes: { pane: string; workspaceId: string; tabId: string; kind: string }[] };
			expect(body.workspaces).toEqual([{ workspaceId: "w5", number: 1, label: ".pi", focused: true, paneCount: 3, activeTabId: "w5:t57" }]);
			expect(body.tabs.find((t) => t.tabId === "w5:t57")?.label).toBe("worker sub-b545");
			expect(body.panes.map((p) => [p.pane, p.workspaceId, p.tabId, p.kind])).toEqual([
				["w5:p1", "w5", "w5:t1", "pi"],
				["w5:p61", "w5", "w5:t1", "terminal"],
				["w5:p65", "w5", "w5:t57", "pi"],
			]);

			const post = await createApp(app)(new Request("http://h/api/workspaces", { method: "POST", headers: bearer, body: "{}" }), fakeServer);
			expect(post.status).toBe(404);

			const sessions = (await app.sessions()) as { panes: Record<string, unknown>[] };
			expect(sessions.panes.map((r) => r.pane)).toEqual(["w5:p1", "w5:p61", "w5:p65"]);
			for (const row of sessions.panes) {
				expect("workspaceId" in row).toBe(false);
				expect("tabId" in row).toBe(false);
				expect("kind" in row).toBe(false);
			}
		});
	});
	test("a snapshot replaced during the awaited row build does not mix generations in /api/workspaces", async () => {
		const generation = (ws: string): SocketReply => ({
			ok: true,
			result: {
				type: "session_snapshot",
				snapshot: {
					version: "0.9.3",
					protocol: 22,
					focused_workspace_id: ws,
					focused_tab_id: `${ws}:t1`,
					workspaces: [{ workspace_id: ws, number: 1, label: ws, focused: true, pane_count: 10, active_tab_id: `${ws}:t1` }],
					tabs: [{ tab_id: `${ws}:t1`, workspace_id: ws, number: 1, label: "1", focused: true, pane_count: 10 }],
					panes: Array.from({ length: 10 }, (_, i) => ({ pane_id: `${ws}:p${i + 1}`, workspace_id: ws, tab_id: `${ws}:t1`, agent: "pi", agent_status: "idle" })),
				},
			},
		});
		const genA = generation("w5");
		const genB = generation("w9");
		const reads: string[] = [];
		await withDaemon({ snapshots: [genA, genB] }, async (app, { fire, setSnapshots }) => {
			// Deferred on the actual lifecycle: boot's observe pass reads every
			// pane once; wait for that, then queue genA for the request and genB
			// for the concurrent push refresh.
			await waitFor(() => reads.length >= 10, "boot observe pass branch reads");
			setSnapshots([genA, genB]);
			reads.length = 0;
			const token = app.token()!;
			const fakeServer = { timeout: () => undefined };
			const pending = createApp(app)(new Request("http://h/api/workspaces", { headers: { authorization: `Bearer ${token}` } }), fakeServer);
			// The request's refresh observe pass reads 10 panes; the 11th read
			// is the first row-build read — the row build is provably underway
			// (generation captured) before the push replaces the global.
			await waitFor(() => reads.length >= 11, "row-build branch read");
			fire({ name: "pane.agent_status_changed", rawName: "pane.agent_status_changed", data: { pane_id: "w9:p1" } });
			const res = await pending;
			expect(res.status).toBe(200);
			const body = await res.json() as { focusedWorkspaceId: string; workspaces: { workspaceId: string }[]; panes: { pane: string; workspaceId: string; tabId: string }[] };
			// One generation only: metadata and every pane identity agree.
			expect(body.focusedWorkspaceId).toBe(body.workspaces[0]?.workspaceId);
			expect(body.panes.length).toBe(10);
			for (const pane of body.panes) {
				expect(pane.workspaceId).toBe(body.focusedWorkspaceId);
				expect(pane.tabId).toBe(`${body.focusedWorkspaceId}:t1`);
				expect(pane.pane.startsWith(`${body.focusedWorkspaceId}:p`)).toBe(true);
			}
			// /api/sessions remains the old contract: no workspace fields.
			const sessions = (await app.sessions()) as { panes: Record<string, unknown>[] };
			for (const row of sessions.panes) {
				expect("workspaceId" in row).toBe(false);
				expect("tabId" in row).toBe(false);
				expect("kind" in row).toBe(false);
			}
		}, { branchRead: (paneId) => { reads.push(paneId); } });
	});
	test("Step 3d: an old-generation read after a prune does not resurrect its transcript (distinct session paths, gated branch read)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-stale-"));
		const fileA = join(dir, "a.jsonl");
		const fileB = join(dir, "b.jsonl");
		try {
			// Generation A: 10 panes, all reading the A-only file, all pending.
			// Generation B: one pane reading a different, questionnaire-free file.
			writeFileSync(fileA, `${questionnaireCall("e1", "t1", null)}\n`, "utf8");
			writeFileSync(fileB, "", "utf8");
			const genA = snapshotReply(Array.from({ length: 10 }, (_, i) => ({ pane_id: `w5:p${i + 1}`, agent_status: "working", agent_session: { value: fileA } })));
			const genB = snapshotReply([{ pane_id: "w9:p1", agent_status: "idle", agent_session: { value: fileB } }], "w9");
			const reads: { paneId: string; path: string | undefined }[] = [];
			let fileAReads = 0;
			let gateArmed = false;
			let gateUsed = false;
			const blocked = deferred();
			const release = deferred();
			const branchRead = async (paneId: string, path: string | undefined): Promise<void> => {
				reads.push({ paneId, path });
				if (path !== fileA) return;
				fileAReads++;
				// 12th fileA read = second row-build pane (observe pass reads 10,
			// row build reads p1, then p2). Gate it: the prune check resumes
				// only when the test releases it, after B has been adopted.
				if (gateArmed && !gateUsed && fileAReads === 12) {
					gateUsed = true;
					blocked.resolve();
					await release.promise;
				}
			};
			await withDaemon({ snapshots: [genA] }, async (app, { fire, setSnapshots }) => {
				// Boot observe pass reads all 10 panes once.
				await waitFor(() => reads.length >= 10, "boot observe pass branch reads");
				setSnapshots([genA, genB]);
				reads.length = 0;
				fileAReads = 0;
				gateArmed = true;
				const pending = app.sessions();
				// Explicit gate: the second row-build read is deferred.
				await blocked.promise;
				expect(fileAReads).toBe(12);
				// Adopt B (and prune fileA) while the stale row build is gated.
				fire({ name: "pane.agent_status_changed", rawName: "pane.agent_status_changed", data: { pane_id: "w9:p1" } });
				// A fileB branch read happens only in the push observe pass,
				// which runs after fetchSnapshot adopted B and pruned fileA.
				await waitFor(() => reads.some((r) => r.path === fileB), "B adoption branch read");
				const adoptionIndex = reads.findIndex((r) => r.path === fileB);
				release.resolve(); // stale reads now resume after pruning
				const payload = (await pending) as { panes: { pane: string; pending: boolean }[] };
				// Generation consistency is kept (all rows are A panes)…
				expect(payload.panes.map((r) => r.pane)).toEqual(Array.from({ length: 10 }, (_, i) => `w5:p${i + 1}`));
				// …but the first row read (pre-prune) was pending, and every
				// post-prune read must stay false — a resurrected cache/tailer
				// would re-parse fileA and make this and all cached successors true.
				expect(payload.panes[0]?.pending).toBe(true);
				for (const row of payload.panes.slice(1)) expect(row.pending).toBe(false);
				// Stale fileA reads did occur after the adoption signal.
				expect(reads.slice(adoptionIndex + 1).some((r) => r.path === fileA)).toBe(true);
			}, { branchRead });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("Step 3d: a persistent bridge rebinds when the same toolCallId moves to a new session path", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-bridge-"));
		const fileA = join(dir, "a.jsonl");
		const fileB = join(dir, "b.jsonl");
		try {
			// Same pane, same toolCallId t1, distinct paths: A has ONE question
			// (one answer is valid); B has TWO (one answer is bad-answers).
			writeFileSync(fileA, `${questionnaireCall("e1", "t1", null)}\n`, "utf8");
			writeFileSync(fileB, `${questionnaireCallTwoQuestions("e1", "t1", null)}\n`, "utf8");
			const reads: { paneId: string; path: string | undefined }[] = [];
			await withDaemon(
				{
					snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: fileA } }])],
					replies: { "pane.send_keys": { ok: true, result: { type: "ok" } } },
				},
				async (app, { fire, setSnapshots, rec }) => {
					await app.sessions(); // registers the bridge against fileA
					const sends = () => rec.calls.filter((c) => c.method === "pane.send_keys");
					// Adopt B (same pane/toolCallId, new path) via a push, then
					// answer. A fileB branch read happens only in the push observe
					// pass, after fetchSnapshot adopted B and pruned fileA.
					setSnapshots([snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: fileB } }])]);
					fire({ name: "pane.agent_status_changed", rawName: "pane.agent_status_changed", data: { pane_id: "w5:p1" } });
					await waitFor(() => reads.some((r) => r.path === fileB), "B adoption branch read");
					const outcome = await app.controls.answer("w5:p1", [{ option: 0 }]);
					// Reading fileB: two questions, one answer → bad-answers, no send.
					// (Reading stale fileA would send the one-question program and go unproven.)
					expect(outcome.ok).toBe(false);
					expect(outcome.code).toBe("bad-answers");
					expect(sends()).toHaveLength(0);
				},
				{ ...makeClocks(), branchRead: (paneId, path) => { reads.push({ paneId, path }); } },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("Step 3d: a stale-generation payload must not evict or reset a current bridge/latch", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-stale-bridge-"));
		const fileA = join(dir, "a.jsonl");
		const fileB = join(dir, "b.jsonl");
		try {
			// Same pane, same toolCallId t1, same one-question shape on both
			// paths: a reset latch would send again (and go unproven); a kept
			// latch refuses as modal-disabled with no send.
			writeFileSync(fileA, `${questionnaireCall("e1", "t1", null)}\n`, "utf8");
			writeFileSync(fileB, `${questionnaireCall("e1", "t1", null)}\n`, "utf8");
			const genA = snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: fileA } }]);
			const genB = snapshotReply([{ pane_id: "w5:p1", agent_status: "working", agent_session: { value: fileB } }]);
			const reads: { paneId: string; path: string | undefined }[] = [];
			let fileAReads = 0;
			let gateArmed = false;
			let gateUsed = false;
			const blocked = deferred();
			const release = deferred();
			const branchRead = async (paneId: string, path: string | undefined): Promise<void> => {
				reads.push({ paneId, path });
				if (path !== fileA) return;
				fileAReads++;
				// 2nd fileA read = row-build read of the stale A payload
				// (observe pass reads once). Gate it so B can adopt and install
				// a current bridge before the stale read resumes.
				if (gateArmed && !gateUsed && fileAReads === 2) {
					gateUsed = true;
					blocked.resolve();
					await release.promise;
				}
			};
			await withDaemon(
				{
					snapshots: [genA],
					replies: { "pane.send_keys": { ok: true, result: { type: "ok" } } },
				},
				async (app, { fire, setSnapshots, rec }) => {
					const sends = () => rec.calls.filter((c) => c.method === "pane.send_keys");
					await app.sessions(); // installs the bridge against fileA
					const first = await app.controls.answer("w5:p1", [{ option: 0 }]);
					expect(first.ok).toBe(false);
					expect(first.code).toBe("unproven"); // latch now disabled, one send
					expect(sends()).toHaveLength(1);
					// Start a stale A payload and gate its row-build read.
					setSnapshots([genA, genB, genB]);
					reads.length = 0;
					fileAReads = 0;
					gateArmed = true;
					const stale = app.sessions();
					await blocked.promise;
					// Adopt B while stale is gated; a fileB read proves adoption.
					fire({ name: "pane.agent_status_changed", rawName: "pane.agent_status_changed", data: { pane_id: "w5:p1" } });
					await waitFor(() => reads.some((r) => r.path === fileB), "B adoption branch read");
					// Current-generation B payload installs the current bridge.
					// Same toolCallId, new path: latch must be preserved.
					const current = (await app.sessions()) as { panes: { pending: boolean; modalDisabled: boolean }[] };
					expect(current.panes[0]?.pending).toBe(true);
					expect(current.panes[0]?.modalDisabled).toBe(true);
					release.resolve(); // stale read resumes after pruning
					const stalePayload = (await stale) as { panes: { pane: string; pending: boolean }[] };
					expect(stalePayload.panes.map((r) => r.pane)).toEqual(["w5:p1"]);
					expect(stalePayload.panes[0]?.pending).toBe(false); // pruned fileA reads as no transcript
					// The gated stale read resumes only after release (post-adoption),
					// so its pruned `[]` result is what makes pending false above.
					// Current bridge/latch survives: no blind re-send.
					const second = await app.controls.answer("w5:p1", [{ option: 0 }]);
					expect(second.ok).toBe(false);
					expect(second.code).toBe("modal-disabled");
					expect(sends()).toHaveLength(1);
				},
				{ ...makeClocks(), branchRead },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("serve() wires the terminal transport (Task 5)", () => {
	test("POST /api/terminal/input sends pane.send_text with no D10 gate", async () => {
		await withDaemon({
			snapshots: [snapshotReply([{ pane_id: "w5:p61", workspace_id: "w5", tab_id: "w5:t1", agent_status: "working" }])],
			replies: { "pane.send_text": { ok: true, result: { type: "ok" } } },
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/input", {
				method: "POST",
				headers: { authorization: `Bearer ${app.token()!}` },
				body: JSON.stringify({ pane: "w5:p61", text: "echo hi" }),
			}), { timeout: () => undefined });
			expect(res.status).toBe(200);
			expect(ctx.rec.calls.filter((c) => c.method === "pane.send_text")).toEqual([{ method: "pane.send_text", params: { pane_id: "w5:p61", text: "echo hi" } }]);
		});
	});

	test("GET /api/terminal/read reads result.read.text via recent_unwrapped", async () => {
		await withDaemon({
			snapshots: [snapshotReply([{ pane_id: "w5:p61", workspace_id: "w5", tab_id: "w5:t1", agent_status: "idle" }])],
			replies: { "pane.read": { ok: true, result: { type: "pane_read", read: { pane_id: "w5:p61", source: "recent_unwrapped", text: "PS> ", revision: 0, truncated: false } } } },
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/read?pane=w5:p61", { headers: { authorization: `Bearer ${app.token()!}` } }), { timeout: () => undefined });
			expect(res.status).toBe(200);
			expect(await res.json()).toMatchObject({ text: "PS> ", source: "recent_unwrapped" });
			const reads = ctx.rec.calls.filter((c) => c.method === "pane.read");
			expect(reads.at(-1)?.params).toEqual({ pane_id: "w5:p61", source: "recent_unwrapped" });
		});
	});

	test("every recent_unwrapped read requests a fresh ordered reset barrier", async () => {
		await withDaemon({
			snapshots: [snapshotReply([{ pane_id: "w5:p61", workspace_id: "w5", tab_id: "w5:t1", agent_status: "idle" }])],
			paneReadDynamic: true,
		}, async (app) => {
			const resets: { pane: string; text: string; reset: boolean }[] = [];
			const unsubscribe = app.events.subscribe((event, data) => {
				if (event !== "terminal.output") return;
				const parsed = JSON.parse(data) as { pane: string; text: string; reset: boolean };
				if (parsed.reset) resets.push(parsed);
			});
			const doRead = async (): Promise<void> => {
				const res = await createApp(app)(new Request("http://h/api/terminal/read?pane=w5:p61", { headers: { authorization: `Bearer ${app.token()!}` } }), { timeout: () => undefined });
				expect(res.status).toBe(200);
			};
			const waitForResets = async (count: number): Promise<void> => {
				for (let i = 0; i < 50 && resets.length < count; i++) await new Promise<void>((resolve) => setTimeout(resolve, 50));
				expect(resets.length).toBeGreaterThanOrEqual(count);
			};
			await doRead();
			await waitForResets(1);
			expect(resets[0]).toEqual({ pane: "w5:p61", text: "x\n", reset: true });
			await doRead();
			await waitForResets(2);
			expect(resets[1]).toEqual({ pane: "w5:p61", text: "x\n", reset: true });
			unsubscribe();
		});
	});

	test("POST /api/terminal/create with no matching terminal calls tab.create and returns reply IDs", async () => {
		await withDaemon({
			snapshots: [snapshotReply([{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", cwd: "C:\\x", agent: "pi", agent_status: "idle", agent_session: { value: "s.jsonl" } }])],
			replies: { "tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9", workspace_id: "w5" }, root_pane: { pane_id: "w5:p9" } } } },
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/create", {
				method: "POST",
				headers: { authorization: `Bearer ${app.token()!}` },
				body: JSON.stringify({ workspaceId: "w5", cwd: "C:\\x", label: "term" }),
			}), { timeout: () => undefined });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" });
			expect(ctx.rec.calls.filter((c) => c.method === "tab.create")).toEqual([{ method: "tab.create", params: { workspace_id: "w5", cwd: "C:\\x", label: "term", focus: false } }]);
			expect(ctx.rec.calls.map((c) => c.method)).not.toContain("agent.start");
		});
	});

	test("POST /api/terminal/create reuses an existing terminal pane in the same workspace/cwd", async () => {
		await withDaemon({
			snapshots: [snapshotReply([
				{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", cwd: "C:\\x", agent: "pi", agent_status: "idle", agent_session: { value: "s.jsonl" } },
				{ pane_id: "w5:p61", workspace_id: "w5", tab_id: "w5:t1", cwd: "C:\\x", agent_status: "idle" },
			])],
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/create", {
				method: "POST",
				headers: { authorization: `Bearer ${app.token()!}` },
				body: JSON.stringify({ workspaceId: "w5", cwd: "C:\\x", label: "term" }),
			}), { timeout: () => undefined });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ workspaceId: "w5", tabId: "w5:t1", paneId: "w5:p61" });
			expect(ctx.rec.calls.map((c) => c.method)).not.toContain("tab.create");
		});
	});

	test("POST /api/terminal/create without workspaceId forwards the focused workspace and accepts a reply without workspace_id", async () => {
		await withDaemon({
			snapshots: [snapshotReply([{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", cwd: "C:\\x", agent: "pi", agent_status: "idle", agent_session: { value: "s.jsonl" } }])],
			replies: { "tab.create": { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } } } },
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/create", {
				method: "POST",
				headers: { authorization: `Bearer ${app.token()!}` },
				body: JSON.stringify({ cwd: "C:\\x", label: "term" }),
			}), { timeout: () => undefined });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" });
			expect(ctx.rec.calls.filter((c) => c.method === "tab.create")).toEqual([{ method: "tab.create", params: { workspace_id: "w5", cwd: "C:\\x", label: "term", focus: false } }]);
		});
	});

	test("POST /api/terminal/create refuses a remote host instead of creating on the local endpoint", async () => {
		await withDaemon({
			snapshots: [snapshotReply([])],
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/create", {
				method: "POST",
				headers: { authorization: `Bearer ${app.token()!}` },
				body: JSON.stringify({ cwd: "C:\\x", label: "term", host: "hornet.lan" }),
			}), { timeout: () => undefined });
			expect(res.status).toBe(422);
			expect(await res.json()).toMatchObject({ error: "unsupported_host" });
			expect(ctx.rec.calls.map((c) => c.method)).not.toContain("tab.create");
		});
	});

	test("POST /api/terminal/input refuses a Pi parent pane and sends nothing", async () => {
		await withDaemon({
			snapshots: [snapshotReply([{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", cwd: "C:\\x", agent: "pi", agent_status: "idle", agent_session: { value: "s.jsonl" } }])],
			replies: { "pane.send_text": { ok: true, result: { type: "ok" } } },
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/input", {
				method: "POST",
				headers: { authorization: `Bearer ${app.token()!}` },
				body: JSON.stringify({ pane: "w5:p1", text: "echo hi" }),
			}), { timeout: () => undefined });
			expect(res.status).toBe(422);
			expect(await res.json()).toMatchObject({ error: "not-terminal-pane" });
			expect(ctx.rec.calls.map((c) => c.method)).not.toContain("pane.send_text");
		});
	});

	test("same-ID remap detaches the old terminal attachment (workspace/tab/cwd identity, not just pane id)", async () => {
		await withDaemon({
			snapshots: [snapshotReply([{ pane_id: "w5:p61", workspace_id: "w5", tab_id: "w5:t1", cwd: "C:\\x", agent_status: "idle" }])],
			paneReadDynamic: true,
		}, async (app, ctx) => {
			const res = await createApp(app)(new Request("http://h/api/terminal/read?pane=w5:p61", { headers: { authorization: `Bearer ${app.token()!}` } }), { timeout: () => undefined });
			expect(res.status).toBe(200);
			ctx.setSnapshots([snapshotReply([{ pane_id: "w5:p61", workspace_id: "w5", tab_id: "w5:t2", cwd: "C:\\other", agent_status: "idle" }])]);
			await app.sessions(); // fetch adopts the remapped pane
			const readsAtDetach = ctx.rec.calls.filter((c) => c.method === "pane.read" && c.params.pane_id === "w5:p61").length;
			await new Promise<void>((resolve) => setTimeout(resolve, 650));
			expect(ctx.rec.calls.filter((c) => c.method === "pane.read" && c.params.pane_id === "w5:p61").length).toBe(readsAtDetach);
		});
	});

	test("evict + reattach during an in-flight snapshot does not let the stale fetch detach the new generation", async () => {
		const gate = deferred();
		const allPanes = ["w5:p61", "w5:p62", "w5:p63", "w5:p64", "w5:p65"].map((pane_id) => ({ pane_id, workspace_id: "w5", tab_id: "w5:t1", cwd: "C:\\x", agent_status: "idle" }));
		const withoutP61 = allPanes.filter((p) => p.pane_id !== "w5:p61");
		await withDaemon({
			snapshots: [snapshotReply(allPanes)],
			paneReadDynamic: true,
			replies: { "pane.send_text": { ok: true, result: { type: "ok" } } },
			deferredSnapshotFrom: 10, // boot refresh is #1; each input fetches twice (route check + daemon lookup), so four inputs are #2-9; the sessions() fetch below is #10
			deferredSnapshot: gate.promise,
		}, async (app, ctx) => {
			const input = async (pane: string) => {
				const res = await createApp(app)(new Request("http://h/api/terminal/input", {
					method: "POST",
					headers: { authorization: `Bearer ${app.token()!}` },
					body: JSON.stringify({ pane, text: "echo hi" }),
				}), { timeout: () => undefined });
				expect(res.status).toBe(200);
			};
			for (const pane of ["w5:p61", "w5:p62", "w5:p63", "w5:p64"]) await input(pane); // four attachments, at the bound
			ctx.setSnapshots([snapshotReply(withoutP61), snapshotReply(allPanes)]);
			const inFlight = app.sessions(); // captures attachedAtEntry, then blocks on the deferred snapshot
			await waitFor(() => ctx.rec.calls.filter((c) => c.method === "session.snapshot").length >= 10, "in-flight snapshot fetch reached the gate");
			await input("w5:p65"); // evicts w5:p61
			await input("w5:p61"); // reattaches w5:p61 as a new generation
			gate.resolve();
			await inFlight;
			const readsBeforeWait = ctx.rec.calls.filter((c) => c.method === "pane.read" && c.params.pane_id === "w5:p61").length;
			await new Promise<void>((resolve) => setTimeout(resolve, 650));
			expect(ctx.rec.calls.filter((c) => c.method === "pane.read" && c.params.pane_id === "w5:p61").length).toBeGreaterThan(readsBeforeWait);
		});
	});
});

describe("serve() wires read-only files and remote status (Task 6)", () => {
	const tagLine = (tag: Record<string, unknown>): string =>
		JSON.stringify({ type: "custom", customType: "pi-session-env", data: tag }) + "\n";

	test("a local-tagged session shows remote local and files list/read work; unauthenticated is 401", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-files-daemon-"));
		try {
			const sessionFile = join(dir, "s.jsonl");
			writeFileSync(sessionFile, tagLine({ env: "local", at: "2026-12-24T00:00:00.000Z" }), "utf8");
			writeFileSync(join(dir, "hello.txt"), "hello\n", "utf8");
			const reply = snapshotReply([
				{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", agent: "pi", agent_status: "idle", cwd: dir, agent_session: { value: sessionFile } },
			]);
			await withDaemon({ snapshots: [reply] }, async (app) => {
				const token = app.token()!;
				const bearer = { authorization: `Bearer ${token}` };
				const fakeServer = { timeout: () => undefined };

				const ws = await createApp(app)(new Request("http://h/api/workspaces", { headers: bearer }), fakeServer);
				expect(ws.status).toBe(200);
				const wsBody = await ws.json() as { panes: { pane: string; remote?: unknown }[] };
				expect(wsBody.panes.find((p) => p.pane === "w5:p1")?.remote).toEqual({ kind: "local" });

				const list = await createApp(app)(new Request("http://h/api/files/list?pane=w5:p1", { headers: bearer }), fakeServer);
				expect(list.status).toBe(200);
				expect((await list.json() as { entries: { name: string }[] }).entries.map((e) => e.name)).toContain("hello.txt");

				const read = await createApp(app)(new Request(`http://h/api/files/read?pane=w5:p1&path=hello.txt`, { headers: bearer }), fakeServer);
				expect(read.status).toBe(200);
				expect((await read.json() as { text: string }).text).toBe("hello\n");

				expect((await createApp(app)(new Request("http://h/api/files/list?pane=w5:p1"), fakeServer)).status).toBe(401);
				expect((await createApp(app)(new Request("http://h/api/files/list?pane=w5:p1", { method: "POST", headers: bearer, body: "{}" }), fakeServer)).status).toBe(404);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an untagged session shows unknown/unrecoverable and files refuse without a local fallback", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-files-daemon-"));
		try {
			const sessionFile = join(dir, "s.jsonl");
			writeFileSync(sessionFile, "", "utf8");
			writeFileSync(join(dir, "hello.txt"), "hello\n", "utf8");
			const reply = snapshotReply([
				{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", agent: "pi", agent_status: "idle", cwd: dir, agent_session: { value: sessionFile } },
			]);
			await withDaemon({ snapshots: [reply] }, async (app) => {
				const token = app.token()!;
				const bearer = { authorization: `Bearer ${token}` };
				const fakeServer = { timeout: () => undefined };
				const ws = await createApp(app)(new Request("http://h/api/workspaces", { headers: bearer }), fakeServer);
				const wsBody = await ws.json() as { panes: { pane: string; remote?: unknown }[] };
				expect(wsBody.panes.find((p) => p.pane === "w5:p1")?.remote).toEqual({ kind: "unknown", reason: "unrecoverable" });
				const list = await createApp(app)(new Request("http://h/api/files/list?pane=w5:p1", { headers: bearer }), fakeServer);
				expect(list.status).toBe(422);
				expect(await list.json()).toMatchObject({ error: "remote-unknown" });
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// Catalog wiring (Task 7) — serve() wires models/completions through the
// additional-API extension, behind the same auth gate.
// ---------------------------------------------------------------------------

import type { CatalogEffects } from "./catalog.js";
import type { CompletionSources } from "./completion-catalog.js";

describe("catalog routes — daemon wiring", () => {
	test("GET /api/catalog/models and /completions serve the injected catalogs behind auth", async () => {
		const catalogEffects: CatalogEffects = {
			config: () => ({ baseUrl: "http://litellm.local:4000/v1", apiKey: "sk-daemon-test" }),
			fetchJson: async (url) => (url.endsWith("/model_group/info") ? { data: [] } : { data: [] }),
			buildModels: () => [
				{
					id: "qwen/x",
					name: "qwen/x",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 262_144,
					maxTokens: 32_768,
				},
			] as never,
		};
		const completionSources: CompletionSources = {
			commands: async () => [{ kind: "command", name: "model", description: "Select model (opens selector UI)", parameterHint: "<provider/model>", insertText: "/model " }],
			skills: async () => [{ kind: "skill", name: "brainstorming", description: "You MUST use this before any creative work", insertText: "/skill:brainstorming " }],
		};
		await withDaemon(
			{ snapshots: [snapshotReply([{ pane_id: "w5:p1", agent_status: "idle" }])] },
			async (app) => {
				const token = app.token()!;
				const fakeServer = { timeout: () => undefined };
				const unauth = await createApp(app)(new Request("http://h/api/catalog/models"), fakeServer);
				expect(unauth.status).toBe(401);
				const models = await createApp(app)(new Request("http://h/api/catalog/models", { headers: { authorization: `Bearer ${token}` } }), fakeServer);
				expect(models.status).toBe(200);
				expect(await models.json()).toEqual({
					items: [
						{ id: "qwen/x", name: "qwen/x", reasoning: true, input: ["text", "image"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 262_144, maxTokens: 32_768 },
					],
				});
				const completions = await createApp(app)(new Request("http://h/api/catalog/completions", { headers: { authorization: `Bearer ${token}` } }), fakeServer);
				expect(completions.status).toBe(200);
				expect(await completions.json()).toEqual({
					commands: [{ kind: "command", name: "model", description: "Select model (opens selector UI)", parameterHint: "<provider/model>", insertText: "/model " }],
					skills: [{ kind: "skill", name: "brainstorming", description: "You MUST use this before any creative work", insertText: "/skill:brainstorming " }],
				});
			},
			{ catalogEffects, completionSources },
		);
	});
});

// ---------------------------------------------------------------------------
// Kanban wiring (Task 8) — serve() wires the read-only reader through the
// additional-API extension, behind the same auth gate.
// ---------------------------------------------------------------------------
describe("kanban routes — daemon wiring", () => {
	test("an injected reader serves GET /api/kanban behind auth; POST and missing workspace refuse", async () => {
		const calls: string[] = [];
		const projection = buildProjection({ seq: 5, ownerPid: process.pid, sessionId: "sess-1", leafId: null, generatedAt: "2026-12-24T03:39:32.895Z", state: { schemaVersion: 1, cards: [{ id: "k1", title: "Do it", column: "in_progress" }], nextId: 2, revision: 1 } });
		const kanbanReader: KanbanReader = { read: async (workspaceId) => { calls.push(workspaceId); return workspaceId === "w5" ? projection : undefined; } };
		await withDaemon(
			{ snapshots: [snapshotReply([{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", agent_status: "idle" }])] },
			async (app) => {
				const token = app.token()!;
				const fakeServer = { timeout: () => undefined };
				expect((await createApp(app)(new Request("http://h/api/kanban?workspace=w5"), fakeServer)).status).toBe(401);
				expect(calls).toEqual([]);
				const res = await createApp(app)(new Request("http://h/api/kanban?workspace=w5", { headers: { authorization: `Bearer ${token}` } }), fakeServer);
				expect(res.status).toBe(200);
				expect(await res.json()).toEqual(projection);
				expect(calls).toEqual(["w5"]);
				const unknown = await createApp(app)(new Request("http://h/api/kanban?workspace=w9", { headers: { authorization: `Bearer ${token}` } }), fakeServer);
				expect(unknown.status).toBe(200);
				expect(await unknown.json()).toBeNull();
				expect((await createApp(app)(new Request("http://h/api/kanban", { headers: { authorization: `Bearer ${token}` } }), fakeServer)).status).toBe(400);
				expect((await createApp(app)(new Request("http://h/api/kanban?workspace=w5", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" }), fakeServer)).status).toBe(404);
			},
			{ kanbanReader },
		);
	});

	test("the default reader discovers a live-owner projection by the session JSONL first-line id", async () => {
		const savedXdg = process.env.XDG_RUNTIME_DIR;
		const dir = mkdtempSync(join(tmpdir(), "pi-web-kanban-daemon-"));
		const xdg = join(dir, "xdg");
		try {
			const sessionFile = join(dir, "s.jsonl");
			writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "sess-kanban-daemon", cwd: dir }) + "\n", "utf8");
			const runtimeDir = join(xdg, "pi-kanban", `${process.pid}-abc`);
			mkdirSync(runtimeDir, { recursive: true });
			const expected = buildProjection({ seq: 3, ownerPid: process.pid, sessionId: "sess-kanban-daemon", cwd: dir, leafId: null, generatedAt: "2026-12-24T03:39:32.895Z", state: { schemaVersion: 1, cards: [{ id: "k1", title: "From disk", column: "backlog" }], nextId: 2, revision: 0 } });
			writeFileSync(join(runtimeDir, "projection.json"), JSON.stringify(expected), "utf8");
			process.env.XDG_RUNTIME_DIR = xdg;
			await withDaemon(
				{ snapshots: [snapshotReply([{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", agent: "pi", agent_status: "idle", cwd: dir, agent_session: { value: sessionFile } }])] },
				async (app) => {
					const token = app.token()!;
					const res = await createApp(app)(new Request("http://h/api/kanban?workspace=w5", { headers: { authorization: `Bearer ${token}` } }), { timeout: () => undefined });
					expect(res.status).toBe(200);
					expect(await res.json()).toEqual(expected);
				},
			);
		} finally {
			if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedXdg;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("the default reader skips a terminal pane preceding the Pi pane and uses the Pi pane's board", async () => {
		const savedXdg = process.env.XDG_RUNTIME_DIR;
		const dir = mkdtempSync(join(tmpdir(), "pi-web-kanban-daemon-multi-"));
		const xdg = join(dir, "xdg");
		try {
			const terminalSession = join(dir, "terminal.jsonl");
			writeFileSync(terminalSession, JSON.stringify({ type: "session", id: "terminal-sess", cwd: dir }) + "\n", "utf8");
			const piSession = join(dir, "pi.jsonl");
			writeFileSync(piSession, JSON.stringify({ type: "session", id: "pi-sess", cwd: dir }) + "\n", "utf8");
			const runtimeDir = join(xdg, "pi-kanban", `${process.pid}-abc`);
			mkdirSync(runtimeDir, { recursive: true });
			const terminalBoard = buildProjection({ seq: 9, ownerPid: process.pid, sessionId: "terminal-sess", cwd: dir, leafId: null, generatedAt: "2026-12-24T03:39:32.895Z", state: { schemaVersion: 1, cards: [{ id: "k1", title: "Terminal board", column: "backlog" }], nextId: 2, revision: 0 } });
			writeFileSync(join(runtimeDir, "projection.json"), JSON.stringify(terminalBoard), "utf8");
			const piBoard = buildProjection({ seq: 3, ownerPid: process.pid, sessionId: "pi-sess", cwd: dir, leafId: null, generatedAt: "2026-12-24T01:00:00.000Z", state: { schemaVersion: 1, cards: [{ id: "k1", title: "Pi board", column: "backlog" }], nextId: 2, revision: 0 } });
			const piRuntimeDir = join(xdg, "pi-kanban", `${process.pid}-pi`);
			mkdirSync(piRuntimeDir, { recursive: true });
			writeFileSync(join(piRuntimeDir, "projection.json"), JSON.stringify(piBoard), "utf8");
			process.env.XDG_RUNTIME_DIR = xdg;
			await withDaemon(
				{ snapshots: [snapshotReply([
					{ pane_id: "w5:p1", workspace_id: "w5", tab_id: "w5:t1", agent: "shell", agent_status: "idle", cwd: dir, agent_session: { value: terminalSession } },
					{ pane_id: "w5:p2", workspace_id: "w5", tab_id: "w5:t1", agent: "pi", agent_status: "idle", cwd: dir, agent_session: { value: piSession } },
				])] },
				async (app) => {
					const token = app.token()!;
					const res = await createApp(app)(new Request("http://h/api/kanban?workspace=w5", { headers: { authorization: `Bearer ${token}` } }), { timeout: () => undefined });
					expect(res.status).toBe(200);
					expect(await res.json()).toEqual(piBoard);
				},
			);
		} finally {
			if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedXdg;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
