/**
 * kanban — the read-only Kanban projection adapter.
 *
 * The kanban extension is the sole writer: it atomically renames a tmp file
 * onto `<runtimeDir>/projection.json`, under `$XDG_RUNTIME_DIR/pi-kanban/<pid>-<rand>`
 * or `<tmpdir>/pi-kanban-<pid>-<rand>`. This module only reads. It uses the
 * existing `parseProjection` (no second parser), never writes a file, and
 * never exposes another owner's board: a projection is selected only for the
 * workspace's own session, by the session JSONL first-line `id` (the writer
 * sets `sessionId` from `ctx.sessionManager.getSessionId()` — run ids for
 * subagent panes apply the same way), with the pane `cwd` as fallback only
 * when the JSONL is unreadable. Dead owners are dropped even when newer, the
 * newest `generatedAt` wins, and ties break on the per-process `seq` — never
 * on `state.revision`, which legitimately falls on a rewind.
 *
 * @module scripts/pi-web/kanban
 */
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseProjection, type KanbanProjection } from "../../agent/extensions/kanban/lib.js";

/** The selection basis for one workspace: a session id, or — only when no id is known — a cwd. */
export interface KanbanTarget {
	sessionId?: string;
	cwd?: string;
}

/** The first line of a session JSONL: `{ "type": "session", "id": ..., "cwd": ... }`. */
export interface KanbanSessionHeader {
	id?: string;
	cwd?: string;
}

/** One pane the discovery seam resolves for a workspace (snapshot identity only). */
export interface KanbanPaneRef {
	sessionPath?: string;
	cwd?: string;
}

/** An approved scan root. `entryPrefix: null` accepts every entry (the XDG root); otherwise entries must carry the prefix (the tmpdir root). */
export interface KanbanRoot {
	root: string;
	entryPrefix: string | null;
}

export interface KanbanDiscoveryEffects {
	/** Panes of the workspace, in snapshot order. */
	panes(workspaceId: string): Promise<readonly KanbanPaneRef[]>;
	/** The session JSONL first line, or `undefined` when unreadable/malformed. Default: reads only the first line. */
	header?(sessionPath: string): KanbanSessionHeader | undefined;
	/** The approved roots to scan. Default: `$XDG_RUNTIME_DIR/pi-kanban` (when set) plus the tmpdir. */
	roots?(): readonly KanbanRoot[];
	/** Parse one projection file. Default: {@link readKanbanProjection}. */
	readProjection?(filePath: string): KanbanProjection | undefined;
	/** Owner liveness. Default: `process.kill(pid, 0)` (EPERM counts as alive). */
	isAlive?(pid: number): boolean;
}

export interface KanbanReader {
	read(workspaceId: string): Promise<KanbanProjection | undefined>;
}

/**
 * Read and validate one projection file through the existing `parseProjection`.
 * Missing, malformed, or rejected files are `undefined` — never a throw.
 */
export function readKanbanProjection(filePath: string): KanbanProjection | undefined {
	try {
		return parseProjection(JSON.parse(readFileSync(filePath, "utf8")));
	} catch {
		return undefined;
	}
}

/** `process.kill(pid, 0)` liveness: EPERM means the process exists but is not ours. */
function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The session JSONL first line only — the header that carries the session id. */
function defaultHeader(sessionPath: string): KanbanSessionHeader | undefined {
	try {
		const first = readFileSync(sessionPath, "utf8").split("\n")[0];
		const parsed = JSON.parse(first) as Record<string, unknown>;
		if (parsed.type !== "session") return undefined;
		const header: KanbanSessionHeader = {};
		if (typeof parsed.id === "string" && parsed.id) header.id = parsed.id;
		if (typeof parsed.cwd === "string" && parsed.cwd) header.cwd = parsed.cwd;
		return header;
	} catch {
		return undefined;
	}
}

/** The two approved roots, and only those: the writer's XDG root and the tmpdir fallback. */
function defaultRoots(): KanbanRoot[] {
	const roots: KanbanRoot[] = [];
	if (process.env.XDG_RUNTIME_DIR) roots.push({ root: join(process.env.XDG_RUNTIME_DIR, "pi-kanban"), entryPrefix: null });
	roots.push({ root: tmpdir(), entryPrefix: "pi-kanban-" });
	return roots;
}

/**
 * Pick the workspace's own projection from parsed candidates. A session id
 * matches only that session; cwd matches only when no session id is known.
 * Dead owners are dropped (all-dead ⇒ empty), the newest `generatedAt` wins,
 * and a tie breaks on the higher per-process `seq`.
 */
export function selectKanbanProjection(
	candidates: readonly KanbanProjection[],
	target: KanbanTarget,
	isAlive: (pid: number) => boolean,
): KanbanProjection | undefined {
	if (!target.sessionId && !target.cwd) return undefined;
	const matched = target.sessionId
		? candidates.filter((p) => p.sessionId === target.sessionId)
		: candidates.filter((p) => p.cwd === target.cwd);
	const alive = matched.filter((p) => isAlive(p.ownerPid));
	if (alive.length === 0) return undefined;
	return [...alive].sort((a, b) => {
		if (a.generatedAt !== b.generatedAt) return a.generatedAt < b.generatedAt ? 1 : -1;
		return b.seq - a.seq;
	})[0];
}

/**
 * Build a discoverer: `(workspaceId) => Promise<string | undefined>` returning
 * the selected projection's path. It resolves the workspace's first
 * session-bearing pane (snapshot order), reads its JSONL first-line id, and
 * falls back to the pane cwd only when no id is known. It scans only the
 * approved roots, parses each candidate through {@link readKanbanProjection},
 * and selects by {@link selectKanbanProjection}. Any failure is `undefined`.
 */
export function createKanbanDiscoverer(effects: KanbanDiscoveryEffects): (workspaceId: string) => Promise<string | undefined> {
	const header = effects.header ?? defaultHeader;
	const roots = effects.roots ?? defaultRoots;
	const readProjection = effects.readProjection ?? readKanbanProjection;
	const isAlive = effects.isAlive ?? defaultIsAlive;

	return async (workspaceId: string): Promise<string | undefined> => {
		try {
			const panes = await effects.panes(workspaceId);
			const pane = panes.find((p) => p.sessionPath) ?? panes.find((p) => p.cwd);
			if (!pane) return undefined;
			let target: KanbanTarget | undefined;
			if (pane.sessionPath) {
				const h = header(pane.sessionPath);
				if (h?.id) target = { sessionId: h.id };
				else if (pane.cwd || h?.cwd) target = { cwd: pane.cwd ?? h?.cwd };
			} else if (pane.cwd) {
				target = { cwd: pane.cwd };
			}
			if (!target) return undefined;

			const found: { path: string; projection: KanbanProjection }[] = [];
			for (const { root, entryPrefix } of roots()) {
				let entries: string[];
				try {
					entries = readdirSync(root);
				} catch {
					continue;
				}
				for (const entry of entries) {
					if (entryPrefix !== null && !entry.startsWith(entryPrefix)) continue;
					const file = join(root, entry, "projection.json");
					const projection = readProjection(file);
					if (projection) found.push({ path: file, projection });
				}
			}
			const selected = selectKanbanProjection(found.map((f) => f.projection), target, isAlive);
			return selected ? found.find((f) => f.projection === selected)?.path : undefined;
		} catch {
			return undefined;
		}
	};
}

/**
 * A read-only reader: discover the workspace's projection path, then parse it.
 * Total on failure — a throwing discover or an unparseable file is `undefined`.
 */
export function createKanbanReader(
	discover: (workspaceId: string) => Promise<string | undefined>,
	parse: typeof readKanbanProjection,
): KanbanReader {
	return {
		async read(workspaceId: string): Promise<KanbanProjection | undefined> {
			try {
				const filePath = await discover(workspaceId);
				if (!filePath) return undefined;
				return parse(filePath) ?? undefined;
			} catch {
				return undefined;
			}
		},
	};
}
