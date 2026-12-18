/**
 * Tests for scripts/pi-web/daemon.ts's payload builders — the two Phase G
 * seam fixes, proven on the payloads the HTTP routes actually serve:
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
import { buildSessionsPayload, runMetaFor, transcriptPayload } from "./daemon.js";
import { snapshotFromReply } from "./snapshot.js";
import type { PaneObservation } from "./webhook.js";
import { boundaryFor, groupSessions } from "./web/assets/view-model.js";

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "snapshot.json"), "utf8"));
const snapshot = snapshotFromReply({ ok: true, result: fixture.reply.result })!;

/** The nine row fields the F1/F2 payload already carried — the contract. */
const CONTRACT_FIELDS = ["pane", "status", "label", "name", "cwd", "sessionPath", "pending", "busy", "controls"];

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
				pendingOf: async () => false,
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
			pendingOf: async () => false,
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
			pendingOf: async () => false,
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: () => {},
		});
		const child = payload.panes.find((r) => r.pane === "w5:p65")!;
		expect("ownerPane" in child).toBe(false);
	});

	test("a child with no run record stays classified by path — and carries no ownerPane", async () => {
		const payload = await buildSessionsPayload(snapshot.panes, {
			metaFor: () => undefined,
			pendingOf: async () => false,
			busyInfo: () => ({ ...IDLE_BUSY }),
			observe: () => {},
		});
		const child = payload.panes.find((r) => r.pane === "w5:p65")!;
		expect("ownerPane" in child).toBe(false);
	});

	test("the payload's ownerPane nests the child in the UI's grouping — even when cwd cannot", async () => {
		const payload = await buildSessionsPayload(snapshot.panes, {
			metaFor: metaForOwner("w5:p1"),
			pendingOf: async () => false,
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
			pendingOf: async (paneId) => paneId === "w5:p65",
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
