#!/usr/bin/env bun
/**
 * Task 0 fix round 1 — Kanban discovery: workspace→session mapping and the
 * deterministic selection rule, with negative cases.
 * Measures:
 *   1. session.snapshot → panes with agent_session.value (the session JSONL path);
 *   2. the JSONL first line {"type":"session","id":…} → the sessionId a projection carries;
 *   3. live projection scan + parseProjection; mapping check sessionId ↔ workspace;
 *   4. owner liveness (process.kill(pid,0)) on the real owner and a dead pid;
 *   5. selection rule on synthetic projections: stale owner excluded, other-session
 *      same-cwd excluded, newest generatedAt wins, seq tiebreak, malformed rejected,
 *      no-match → empty (never another workspace's board).
 */
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseProjection } from "../../../agent/extensions/kanban/lib.ts";

const pipeName = process.env.HERDR_SOCKET_PATH
	? `\\\\.\\pipe\\${process.env.HERDR_SOCKET_PATH}`
	: `\\\\.\\pipe\\${path.join(process.env.APPDATA ?? "", "herdr", "herdr.sock")}`;

function oneShot(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown> | null> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(pipeName);
		let buf = "";
		const timer = setTimeout(() => { try { sock.destroy(); } catch { /* */ } reject(new Error(`TIMEOUT ${method}`)); }, timeoutMs);
		sock.on("connect", () => sock.write(JSON.stringify({ id: `t0fix-${method}`, method, params }) + "\n"));
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				clearTimeout(timer);
				try { sock.destroy(); } catch { /* */ }
				try { resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>); } catch { resolve(null); }
			}
		});
		sock.on("error", (err) => { clearTimeout(timer); reject(err); });
	});
}

function pidAlive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The deterministic selection rule under test (what the daemon adapter must do).
 * Fix round 2: a dead-owner candidate is NEVER returned — when every match is
 * dead the result is empty (undefined), matching the fixture's "drop candidates
 * whose ownerPid is not alive" + "No match → empty". A target with neither
 * sessionId nor cwd has no selection basis and is also empty. */
function selectProjection(projections: Array<Record<string, unknown>>, target: { sessionId?: string; cwd?: string }): Record<string, unknown> | undefined {
	let candidates = projections;
	if (target.sessionId !== undefined) candidates = candidates.filter((p) => p.sessionId === target.sessionId);
	else if (target.cwd !== undefined) candidates = candidates.filter((p) => p.cwd === target.cwd);
	else return undefined; // no target key → no basis to select
	const alive = candidates.filter((p) => pidAlive(p.ownerPid as number));
	if (alive.length === 0) return undefined; // all dead → empty, never a dead board
	alive.sort((a, b) => {
		const ga = String(a.generatedAt), gb = String(b.generatedAt);
		if (ga !== gb) return ga < gb ? 1 : -1; // newest generatedAt first
		return (b.seq as number) - (a.seq as number); // tie → higher seq
	});
	return alive[0];
}

function synth(over: Record<string, unknown>): Record<string, unknown> {
	return { schemaVersion: 1, seq: 1, ownerPid: process.pid, sessionId: "s", leafId: null, generatedAt: "2026-12-24T00:00:00.000Z", state: { schemaVersion: 1, cards: [], nextId: 1, revision: 0 }, ...over };
}

async function main(): Promise<void> {
	const out: Record<string, unknown> = {};

	// 1. snapshot → panes with a session path
	const snap = await oneShot("session.snapshot", {});
	const result = snap?.result as Record<string, unknown> | undefined;
	const snapshot = result?.snapshot as Record<string, unknown> | undefined;
	const panes = Array.isArray(snapshot?.panes) ? snapshot.panes as Array<Record<string, unknown>> : [];
	const sessionPanes = panes
		.map((p) => ({ paneId: p.pane_id, workspaceId: p.workspace_id, sessionPath: (p.agent_session as Record<string, unknown> | undefined)?.value }))
		.filter((p) => typeof p.sessionPath === "string" && p.sessionPath);
	out.snapshotSessionPanes = sessionPanes;

	// 2. JSONL first line → sessionId
	const mappings: Array<Record<string, unknown>> = [];
	for (const p of sessionPanes) {
		try {
			const first = fs.readFileSync(String(p.sessionPath), "utf8").split("\n")[0];
			const head = JSON.parse(first) as Record<string, unknown>;
			mappings.push({ ...p, headerId: head.id, headerCwd: head.cwd, headerType: head.type });
		} catch (err) { mappings.push({ ...p, error: String(err) }); }
	}
	out.jsonlHeaderMappings = mappings;

	// 3. live projection scan
	const roots: string[] = [];
	const xdg = process.env.XDG_RUNTIME_DIR;
	if (xdg) roots.push(path.join(xdg, "pi-kanban"));
	roots.push(os.tmpdir());
	const projections: Array<Record<string, unknown>> = [];
	const scanned: string[] = [];
	for (const root of roots) {
		let entries: string[] = [];
		try { entries = fs.readdirSync(root); } catch { continue; }
		for (const e of entries) {
			const dir = root === os.tmpdir() && e.startsWith("pi-kanban-") ? path.join(root, e) : (xdg && root.endsWith("pi-kanban") ? path.join(root, e) : null);
			if (!dir) continue;
			const file = path.join(dir, "projection.json");
			if (!fs.existsSync(file)) continue;
			scanned.push(file);
			try {
				const parsed = parseProjection(JSON.parse(fs.readFileSync(file, "utf8")));
				if (parsed) projections.push(parsed as unknown as Record<string, unknown>);
				else out[`rejected_${scanned.length}`] = file;
			} catch { out[`unparsable_${scanned.length}`] = file; }
		}
	}
	out.scannedProjectionFiles = scanned;
	out.liveProjections = projections.map((p) => ({ sessionId: p.sessionId, ownerPid: p.ownerPid, ownerAlive: pidAlive(p.ownerPid as number), cwd: p.cwd, generatedAt: p.generatedAt, seq: p.seq, leafId: p.leafId, cards: (p.state as Record<string, unknown> | undefined)?.cards !== undefined ? Array.isArray((p.state as Record<string, unknown>).cards) ? ((p.state as Record<string, unknown>).cards as unknown[]).length : null : null, hosts: Array.isArray(p.hosts) ? (p.hosts as unknown[]).length : null, changedFiles: Array.isArray(p.changedFiles) ? (p.changedFiles as unknown[]).length : null }));

	// mapping check: live projection sessionId ↔ a snapshot session's JSONL header id
	const headerIds = new Set(mappings.map((m) => m.headerId).filter((id) => typeof id === "string"));
	out.mappingCheck = projections.map((p) => ({ sessionId: p.sessionId, matchesSnapshotSession: headerIds.has(p.sessionId as string) }));

	// 4. owner liveness sanity
	out.ownerLiveness = { realOwnerPid: projections[0]?.ownerPid, realOwnerAlive: projections[0] ? pidAlive(projections[0].ownerPid as number) : null, deadPid: 2_000_000_000, deadPidAlive: pidAlive(2_000_000_000) };

	// 5. selection rule + negative cases (synthetic)
	const deadPid = 2_000_000_000;
	const cases: Array<{ name: string; projections: Array<Record<string, unknown>>; target: Record<string, unknown>; expect: { sessionId?: string; seq?: number } | undefined }> = [
		{ name: "staleOwnerExcludedEvenIfNewer", projections: [
			synth({ sessionId: "live", ownerPid: process.pid, generatedAt: "2026-12-24T01:00:00.000Z", seq: 5 }),
			synth({ sessionId: "live", ownerPid: deadPid, generatedAt: "2026-12-24T02:00:00.000Z", seq: 9 }),
		], target: { sessionId: "live" }, expect: { sessionId: "live", seq: 5 } },
		{ name: "otherSessionSameCwdExcluded", projections: [
			synth({ sessionId: "mine", cwd: "C:\\x", ownerPid: process.pid, generatedAt: "2026-12-24T01:00:00.000Z" }),
			synth({ sessionId: "theirs", cwd: "C:\\x", ownerPid: process.pid, generatedAt: "2026-12-24T02:00:00.000Z" }),
		], target: { sessionId: "mine" }, expect: { sessionId: "mine" } },
		{ name: "newestGeneratedAtWins", projections: [
			synth({ sessionId: "s", ownerPid: process.pid, generatedAt: "2026-12-24T01:00:00.000Z", seq: 1 }),
			synth({ sessionId: "s", ownerPid: process.pid, generatedAt: "2026-12-24T03:00:00.000Z", seq: 2 }),
		], target: { sessionId: "s" }, expect: { sessionId: "s", seq: 2 } },
		{ name: "generatedAtTieBreaksOnSeq", projections: [
			synth({ sessionId: "s", ownerPid: process.pid, generatedAt: "2026-12-24T03:00:00.000Z", seq: 1 }),
			synth({ sessionId: "s", ownerPid: process.pid, generatedAt: "2026-12-24T03:00:00.000Z", seq: 7 }),
		], target: { sessionId: "s" }, expect: { sessionId: "s", seq: 7 } },
		{ name: "cwdFallbackOnlyWhenNoSessionId", projections: [
			synth({ sessionId: "a", cwd: "C:\\x", ownerPid: process.pid, generatedAt: "2026-12-24T01:00:00.000Z" }),
			synth({ sessionId: "b", cwd: "C:\\x", ownerPid: process.pid, generatedAt: "2026-12-24T02:00:00.000Z" }),
		], target: { cwd: "C:\\x" }, expect: { sessionId: "b" } },
		{ name: "noMatchIsEmptyNeverAnotherBoard", projections: [
			synth({ sessionId: "other", ownerPid: process.pid }),
		], target: { sessionId: "mine" }, expect: undefined },
		// Fix round 2: the two cases the round-1 array missed.
		{ name: "allDeadCandidatesIsEmpty", projections: [
			synth({ sessionId: "live", ownerPid: deadPid, generatedAt: "2026-12-24T01:00:00.000Z", seq: 5 }),
			synth({ sessionId: "live", ownerPid: deadPid, generatedAt: "2026-12-24T02:00:00.000Z", seq: 9 }),
		], target: { sessionId: "live" }, expect: undefined },
		{ name: "targetWithoutSessionIdOrCwdIsEmpty", projections: [
			synth({ sessionId: "a", cwd: "C:\\x", ownerPid: process.pid }),
		], target: {}, expect: undefined },
	];
	out.selectionCases = cases.map((c) => {
		const picked = selectProjection(c.projections, c.target);
		const pass = c.expect === undefined
			? picked === undefined
			: picked !== undefined && picked.sessionId === c.expect.sessionId && (c.expect.seq === undefined || picked.seq === c.expect.seq);
		return { name: c.name, pickedSessionId: picked?.sessionId ?? null, pickedSeq: picked?.seq ?? null, pass };
	});
	// malformed rejection
	out.malformed = {
		wrongSchemaVersionRejected: parseProjection(synth({ schemaVersion: 2 })) === undefined,
		missingSessionIdRejected: parseProjection(synth({ sessionId: undefined })) === undefined,
		nonIntegerSeqRejected: parseProjection(synth({ seq: 1.5 })) === undefined,
		validSyntheticAccepted: parseProjection(synth({})) !== undefined,
	};

	console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => { console.error("SPIKE FAILED:", err); process.exit(1); });