/**
 * sessions — D3's hierarchy tree, pure: parents, children under their parent,
 * orphans in one group.
 *
 * Classification is machine-checkable, and every rule here is the design's
 * (D3), from measured facts:
 *
 *   - **parent**: `agent_session.value` runs under `agent/sessions/` — a top
 *     level node of the tree;
 *   - **child**: the value runs under `agent/subagent-runs/`, **or** the pane's
 *     agent name / label ends in a run id — the grammar is `RUN_ID_PATTERN`
 *     from `lib/run-identity.ts` (the one mint; this module applies it to the
 *     trailing segment of `worker-sub-b545`, it does not restate the pattern);
 *   - **the grouping key** is `meta.json`'s `ownerPane` (the parent's pane id,
 *     present in 351/351 records), reached through the injected `metaFor` — the
 *     daemon supplies it as a one-liner over `readRunRecordFromDisk` from
 *     `subagent-herdr/rundir.ts`, the run-dir's ONE parser. This module imports
 *     no fs: the tree logic stays testable with a fixture map.
 *
 * Two rules the tree's UX (step 25) and the daemon's lifetime (step 20) lean
 * on: a child whose `ownerPane` is not a **live parent** goes to `orphans`,
 * never to top level; and `parentCount` answers the lifetime question —
 * children never keep the daemon alive.
 *
 * `agent_status` rides along for the tree, with the Phase A caveat stamped on
 * it: `blocked` is NEVER reported for pi questionnaires (0/20), so
 * questionnaire-pending is JSONL-primary (step 17) — nothing here may gate on
 * `blocked`.
 *
 * @module scripts/pi-web/sessions
 */
import { RUN_ID_PATTERN } from "../../agent/extensions/lib/run-identity.js";
import type { RunRecord } from "../../agent/extensions/subagent-herdr/rundir.js";
import type { SnapshotPane } from "./snapshot.js";

/** Session-directory markers, slash-normalised (the capture uses `\`). */
const PARENT_MARKER = "/agent/sessions/";
const CHILD_MARKER = "/agent/subagent-runs/";

/**
 * The one classifier's verdict. `none` is a pane that is not a pi session at
 * all — a shell, herdr's Kanban side pane — and appears in no group.
 */
export type SessionRole = "parent" | "child" | "none";

/** `classify`'s input item: a snapshot pane plus nothing else (pure). */
export type SessionPane = SnapshotPane;

/** One classified pane: the pane plus its role and (for children) its run id. */
export interface ClassifiedPane {
	pane: SessionPane;
	role: Exclude<SessionRole, "none">;
	/** The run id, when the path segment or the name tail yielded one. */
	runId?: string;
}

/** The whole tree, partitioned: every classified pane is in exactly one place. */
export interface Tree {
	parents: ClassifiedPane[];
	/** Live-parent pane id → its children. Keys are always in `parents`. */
	childrenByOwnerPane: Map<string, ClassifiedPane[]>;
	/** Children whose owner is not a live parent (and name-only children with no run id). */
	orphans: ClassifiedPane[];
}

/** Path normalisation for marker tests: `\` → `/`, lower-case (win32 paths). */
const norm = (p: string): string => p.replaceAll("\\", "/").toLowerCase();

/**
 * The trailing run id of a herdr agent name/label: `worker-sub-b545` and
 * `worker sub-b545` both end in the segment `sub-b545`, which `RUN_ID_PATTERN`
 * decides. Applying the pattern to the last `-`/space-separated segment is the
 * plan's `-sub-[0-9a-f]{4}$` with the grammar imported, not restated.
 */
export function runIdFromName(name: string | undefined): string | undefined {
	if (!name) return undefined;
	// The tail is the LAST TWO `-`/space-separated segments joined by `-`: the
	// name `worker-sub-b545` (agent name) and the label `worker sub-b545` both
	// tail as `sub-b545`; a bare `pi-a1b2` tails as `pi-a1b2` and fails the
	// pattern. The grammar is RUN_ID_PATTERN's, applied — not restated.
	const tail = name.split(/[\-\s]+/).slice(-2).join("-");
	return RUN_ID_PATTERN.test(tail) ? tail : undefined;
}

/** The run id named by a transcript path: the segment after `subagent-runs/`. */
export function runIdFromPath(sessionPath: string | undefined): string | undefined {
	if (!sessionPath) return undefined;
	const n = norm(sessionPath);
	const at = n.indexOf(CHILD_MARKER);
	if (at === -1) return undefined;
	const seg = n.slice(at + CHILD_MARKER.length).split("/")[0];
	return seg && RUN_ID_PATTERN.test(seg) ? seg : undefined;
}

/** One pane's role: parent by session path, child by path or name tail, else none. */
export function classifyPane(pane: SessionPane): ClassifiedPane | undefined {
	const path = pane.sessionPath ? norm(pane.sessionPath) : undefined;
	if (path?.includes(CHILD_MARKER)) {
		return { pane, role: "child", runId: runIdFromPath(pane.sessionPath) ?? runIdFromName(pane.name) ?? runIdFromName(pane.label) };
	}
	if (path?.includes(PARENT_MARKER)) return { pane, role: "parent" };
	// Name/label is the second child arm: a child whose transcript file pi has
	// not created yet carries no usable path, but its herdr name was stamped at
	// launch (`<agent>-<runId>`).
	const nameRunId = runIdFromName(pane.name) ?? runIdFromName(pane.label);
	if (nameRunId) return { pane, role: "child", runId: nameRunId };
	return undefined; // not a pi session: shell pane, side pane, kanban widget
}

/**
 * Group the snapshot's panes into the hierarchy tree.
 *
 * @param panes - the snapshot's panes (`snapshotFromReply(...).panes`).
 * @param metaFor - the run record for a run id, `undefined` when the dir (or
 *        its `meta.json`) is gone. The daemon wires this to
 *        `readRunRecordFromDisk(runsDir(agentDir()), runId)` — the one parser.
 *        A child with no record is STILL a child (classified by path/name) and
 *        lands in `orphans`; it is never promoted to top level.
 */
export function classify(panes: readonly SessionPane[], metaFor: (runId: string) => RunRecord | undefined): Tree {
	const parents: ClassifiedPane[] = [];
	const parentIds = new Set<string>();
	const childrenByOwnerPane = new Map<string, ClassifiedPane[]>();
	const orphans: ClassifiedPane[] = [];

	// Parents first: a child's ownerPane can only name a parent already seen.
	const children: ClassifiedPane[] = [];
	for (const pane of panes) {
		const classified = classifyPane(pane);
		if (!classified) continue;
		if (classified.role === "parent") {
			parents.push(classified);
			parentIds.add(pane.paneId);
		} else {
			children.push(classified);
		}
	}

	for (const child of children) {
		const ownerPane = child.runId ? metaFor(child.runId)?.ownerPane : undefined;
		if (ownerPane && parentIds.has(ownerPane)) {
			const list = childrenByOwnerPane.get(ownerPane);
			if (list) list.push(child);
			else childrenByOwnerPane.set(ownerPane, [child]);
		} else {
			// No record, no ownerPane, an owner that is not a live parent, or a
			// name-only child with no run id to ask about: the D3 rule is
			// `orphans`, never top level.
			orphans.push(child);
		}
	}

	return { parents, childrenByOwnerPane, orphans };
}

/**
 * Live parent count — the daemon's lifetime signal (D3/D11: exits at zero
 * parents; children never extend its life).
 */
export function parentCount(panes: readonly SessionPane[]): number {
	let n = 0;
	for (const pane of panes) {
		if (classifyPane(pane)?.role === "parent") n++;
	}
	return n;
}
