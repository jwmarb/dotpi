/**
 * snapshot — the field vocabulary of herdr's `session.snapshot`, typed.
 *
 * The snapshot is the daemon's cold-start state and its resync source: one read
 * returns the whole tree (workspaces → tabs → panes) with `agent_status` and
 * `agent_session` on the panes. This module is the ONLY place pi-web spells
 * those field names — the wire shape lives in
 * `scripts/pi-web/fixtures/snapshot.json` (a live capture from the Phase A
 * spike, the anti-guessing record), and every accessor here is total: herdr's
 * vocabulary is data crossing a process seam, and a malformed pane is one
 * dropped/normalised entry, never a throw in the daemon.
 *
 * The status enum is herdr's own — `idle | working | blocked | done | unknown`,
 * **no "waiting"** — imported as the `AgentState` type from
 * `agent/extensions/subagent-herdr/herdr.ts` (the repo's one herdr seam) rather
 * than restated. Two measured facts the consumers must keep in view:
 *
 *   - **`blocked` is never reported for pi questionnaires** (Phase A: 0/20
 *     detections — all read `working`). The tree may show status, but
 *     questionnaire-pending detection is JSONL-primary (plan step 17), never a
 *     `blocked` check;
 *   - `agent_session.value` is pi's session JSONL path — the daemon's transcript
 *     source with no directory scan. It can name a file that does not exist yet
 *     (pi creates it lazily): absence is "no transcript yet", never an error.
 *
 * @module scripts/pi-web/snapshot
 */
import type { AgentState } from "../../agent/extensions/subagent-herdr/herdr.js";
import type { SocketReply } from "./herdr-socket.js";

/** herdr's agent-status enum (the seam owns the type; no local restatement). */
export type AgentStatus = AgentState;

/** Runtime membership for the imported enum — unknown spellings normalise. */
const AGENT_STATUS_SET: ReadonlySet<string> = new Set<string>([
	"idle",
	"working",
	"blocked",
	"done",
	"unknown",
]);

/**
 * One status reading, normalised: a value outside herdr's enum (a newer herdr,
 * a malformed frame) reads `unknown` — the enum's own "no idea" member. Never
 * invent a status, never throw.
 */
export function normalizeAgentStatus(value: unknown): AgentStatus {
	return typeof value === "string" && AGENT_STATUS_SET.has(value) ? (value as AgentStatus) : "unknown";
}

/** `agent_session` as the snapshot spells it: we read `value`, the JSONL path. */
export interface AgentSessionRef {
	source?: string;
	agent?: string;
	kind?: string;
	value?: string;
}

/** A pane, as the daemon's tree needs it: identity, label, cwd, status, transcript. */
export interface SnapshotPane {
	/** The stable handle: `pane_id` (agent *names* go stale; pane ids do not). */
	paneId: string;
	workspaceId?: string;
	tabId?: string;
	terminalId?: string;
	focused: boolean;
	/** The herdr pane label (e.g. `worker sub-b545`), when set. */
	label?: string;
	/** The named-agent name (e.g. `worker-sub-b545`), when the pane runs one. */
	name?: string;
	/** The agent kind herdr detected (e.g. `pi`), when detected. */
	agentKind?: string;
	cwd?: string;
	status: AgentStatus;
	/** `agent_session.value`: pi's session JSONL path (may not exist on disk yet). */
	sessionPath?: string;
	agentSession?: AgentSessionRef;
}

/** The whole snapshot, flattened to what the daemon consumes. */
export interface Snapshot {
	version?: string;
	protocol?: number;
	focusedWorkspaceId?: string;
	focusedTabId?: string;
	focusedPaneId?: string;
	panes: SnapshotPane[];
	workspaces?: SnapshotWorkspace[];
	tabs?: SnapshotTab[];
}
/** A workspace, as the daemon's tree needs it. */
export interface SnapshotWorkspace {
	workspaceId: string;
	number?: number;
	label?: string;
	focused: boolean;
	paneCount?: number;
	activeTabId?: string;
}

/** A tab, as the daemon's tree needs it. */
export interface SnapshotTab {
	tabId: string;
	workspaceId: string;
	number?: number;
	label?: string;
	focused: boolean;
	paneCount?: number;
}


const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const str = (rec: Record<string, unknown>, key: string): string | undefined =>
	typeof rec[key] === "string" ? (rec[key] as string) : undefined;

const num = (rec: Record<string, unknown>, key: string): number | undefined =>
	typeof rec[key] === "number" ? (rec[key] as number) : undefined;

/** One snapshot pane record; `undefined` when it has no usable `pane_id`. */
export function readPane(value: unknown): SnapshotPane | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const paneId = str(rec, "pane_id");
	if (!paneId) return undefined; // a pane with no id cannot be addressed: not data, noise
	const session = asRecord(rec.agent_session);
	const sessionPath = session ? str(session, "value") : undefined;
	return {
		paneId,
		workspaceId: str(rec, "workspace_id"),
		tabId: str(rec, "tab_id"),
		terminalId: str(rec, "terminal_id"),
		focused: rec.focused === true,
		label: str(rec, "label"),
		name: str(rec, "name"),
		agentKind: str(rec, "agent"),
		cwd: str(rec, "cwd"),
		status: normalizeAgentStatus(rec.agent_status),
		sessionPath,
		agentSession: session as AgentSessionRef | undefined,
	};
}

/** One workspace record; `undefined` when it has no usable `workspace_id`. */
export function readWorkspace(value: unknown): SnapshotWorkspace | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const workspaceId = str(rec, "workspace_id");
	if (!workspaceId) return undefined;
	return {
		workspaceId,
		number: num(rec, "number"),
		label: str(rec, "label"),
		focused: rec.focused === true,
		paneCount: num(rec, "pane_count"),
		activeTabId: str(rec, "active_tab_id"),
	};
}

/** One tab record; `undefined` when it has no usable `tab_id` or `workspace_id`. */
export function readTab(value: unknown): SnapshotTab | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const tabId = str(rec, "tab_id");
	const workspaceId = str(rec, "workspace_id");
	if (!tabId || !workspaceId) return undefined;
	return {
		tabId,
		workspaceId,
		number: num(rec, "number"),
		label: str(rec, "label"),
		focused: rec.focused === true,
		paneCount: num(rec, "pane_count"),
	};
}
/**
 * The snapshot object herdr sends as `result.snapshot` (protocol §4.1).
 * `undefined` for anything that is not one — callers treat that as "no
 * snapshot", the same arm as a transport failure, never as an empty tree.
 */
export function readSnapshot(value: unknown): Snapshot | undefined {
	const rec = asRecord(value);
	if (!rec || !Array.isArray(rec.panes)) return undefined;
	const panes: SnapshotPane[] = [];
	for (const p of rec.panes) {
		const pane = readPane(p);
		if (pane) panes.push(pane);
	}
	const workspaces = Array.isArray(rec.workspaces)
		? rec.workspaces.flatMap((w) => { const parsed = readWorkspace(w); return parsed ? [parsed] : []; })
		: undefined;
	const tabs = Array.isArray(rec.tabs)
		? rec.tabs.flatMap((t) => { const parsed = readTab(t); return parsed ? [parsed] : []; })
		: undefined;
	return {
		version: str(rec, "version"),
		protocol: num(rec, "protocol"),
		focusedWorkspaceId: str(rec, "focused_workspace_id"),
		focusedTabId: str(rec, "focused_tab_id"),
		focusedPaneId: str(rec, "focused_pane_id"),
		panes,
		...(workspaces === undefined ? {} : { workspaces }),
		...(tabs === undefined ? {} : { tabs }),
	};
}

/**
 * Dig `result.snapshot` out of a `call("session.snapshot")` reply
 * (`{ok:true, result:{type:"session_snapshot", snapshot:{…}}}`), from either
 * arm — the socket and the CLI `api snapshot` print the same document.
 */
export function snapshotFromReply(reply: SocketReply): Snapshot | undefined {
	if (!reply.ok) return undefined; // transport failure: "no snapshot", never an empty tree
	if (reply.result.type !== undefined && reply.result.type !== "session_snapshot") return undefined;
	return readSnapshot(asRecord(reply.result.snapshot));
}
