/**
 * kanban — the read-only Kanban projection adapter.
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
 * Startup contract: this module is pi-free at load time. `parseProjection`
 * lives in `agent/extensions/kanban/lib.js`, whose `@earendil-works/pi-tui`
 * dependency resolves only through the upward `node_modules` link, so the
 * parser is loaded lazily with a dynamic import inside
 * {@link readKanbanProjection}. If that optional dependency is unavailable
 * the read degrades to `undefined` (an empty `GET /api/kanban`) without
 * preventing daemon startup or any other API. Discovery tries every Pi pane
 * (classified by `projectWorkspace`, never the first session/cwd-bearing
 * pane) and reads only a bounded first line of each session JSONL.
 *
 * @module scripts/pi-web/kanban
 */
import { closeSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { KanbanProjection } from "../../agent/extensions/kanban/lib.js";
import type { WorkspaceKind } from "./workspace.js";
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
	/** `projectWorkspace` classification, when the seam supplies it. Non-Pi panes never supply a discovery basis. */
	kind?: WorkspaceKind;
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
	readProjection?(filePath: string): Promise<KanbanProjection | undefined>;
	/** Owner liveness. Default: `process.kill(pid, 0)` (EPERM counts as alive). */
	isAlive?(pid: number): boolean;
}

export interface KanbanReader {
	read(workspaceId: string): Promise<KanbanProjection | undefined>;
}

/**
 * Read and validate one projection file through the existing `parseProjection`.
 * The parser is loaded lazily (dynamic import) so this module — and the
 * daemon that imports it — stays pi-free at startup: if the optional
 * `@earendil-works/pi-tui` dependency is unavailable, the import fails and
 * this degrades to `undefined` (an empty Kanban) instead of preventing
 * startup. Missing, malformed, or rejected files are `undefined` — never a throw.
 */
export async function readKanbanProjection(filePath: string): Promise<KanbanProjection | undefined> {
	try {
		const { parseProjection } = await import("../../agent/extensions/kanban/lib.js");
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

/**
 * Bytes read from a session JSONL to find its first line. Session headers
 * are short (`{type, id, cwd}`); the cap keeps a 32 MB transcript from
 * being materialised on every discovery (tailer.ts's fd-read precedent).
 * A first line longer than this is treated as unreadable.
 */
export const SESSION_HEADER_READ_LIMIT = 8192;

/**
 * The session JSONL first line only — the header that carries the session
 * id. Reads at most {@link SESSION_HEADER_READ_LIMIT} + 1 bytes through a
 * file descriptor and stops at the first `\n`, never materialising the
 * whole transcript. The extra byte proves an overlong first line: parse
 * only when a terminator is seen within the bound or EOF is proven with
 * at most the bound read; a first line longer than the bound is unreadable,
 * even when its truncated prefix is valid JSON followed by whitespace.
 */
export function readSessionHeader(sessionPath: string): KanbanSessionHeader | undefined {
	try {
		const fd = openSync(sessionPath, "r");
		try {
			// One byte past the bound distinguishes a line of exactly the bound
			// (terminator/EOF proven) from an overlong one (extra byte, no terminator).
			const buf = Buffer.allocUnsafe(SESSION_HEADER_READ_LIMIT + 1);
			let filled = 0;
			let newline = -1;
			let sawEof = false;
			while (filled < buf.length) {
				const n = readSync(fd, buf, filled, buf.length - filled, filled);
				if (n === 0) {
					sawEof = true;
					break;
				}
				filled += n;
				const found = buf.subarray(0, filled).indexOf(0x0a);
				if (found !== -1) {
					newline = found;
					break;
				}
			}
			if (newline === -1) {
				// No terminator: only EOF with at most the bound read proves a
				// complete first line. Hitting the LIMIT+1 cap proves it is overlong.
				if (!sawEof || filled > SESSION_HEADER_READ_LIMIT) return undefined;
			} else if (newline > SESSION_HEADER_READ_LIMIT) {
				return undefined;
			}
			const first = buf.subarray(0, newline === -1 ? filled : newline).toString("utf8");
			const parsed = JSON.parse(first) as Record<string, unknown>;
			if (parsed.type !== "session") return undefined;
			const header: KanbanSessionHeader = {};
			if (typeof parsed.id === "string" && parsed.id) header.id = parsed.id;
			if (typeof parsed.cwd === "string" && parsed.cwd) header.cwd = parsed.cwd;
			return header;
		} finally {
			closeSync(fd);
		}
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
 * the selected projection's path. It tries every Pi pane in snapshot order
 * (panes classified non-Pi by `projectWorkspace` never supply a basis),
 * reads each Pi pane's JSONL first-line id, and falls back to the pane cwd
 * only when no id is known — an empty-string pane cwd falls through to the
 * header cwd (logical OR, never `??` on an empty string). A pane that
 * yields no target, no matching projection, or throws, falls through to the next
 * Pi pane (caught per pane, so one bad pane never aborts later panes). It scans only the approved roots, parses each candidate through
 * {@link readKanbanProjection}, and selects by {@link selectKanbanProjection}.
 * Any failure is `undefined`.
 */
export function createKanbanDiscoverer(effects: KanbanDiscoveryEffects): (workspaceId: string) => Promise<string | undefined> {
	const header = effects.header ?? readSessionHeader;
	const roots = effects.roots ?? defaultRoots;
	const readProjection = effects.readProjection ?? readKanbanProjection;
	const isAlive = effects.isAlive ?? defaultIsAlive;

	async function findForTarget(target: KanbanTarget): Promise<string | undefined> {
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
				const projection = await readProjection(file);
				if (projection) found.push({ path: file, projection });
			}
		}
		const selected = selectKanbanProjection(found.map((f) => f.projection), target, isAlive);
		return selected ? found.find((f) => f.projection === selected)?.path : undefined;
	}

	return async (workspaceId: string): Promise<string | undefined> => {
		try {
			const panes = await effects.panes(workspaceId);
			for (const pane of panes) {
				try {
					if (pane.kind !== undefined && pane.kind !== "pi") continue;
					let target: KanbanTarget | undefined;
					if (pane.sessionPath) {
						const h = header(pane.sessionPath);
						if (h?.id) target = { sessionId: h.id };
						else {
							const cwd = pane.cwd || h?.cwd;
							if (cwd) target = { cwd };
						}
					} else if (pane.cwd) {
						target = { cwd: pane.cwd };
					}
					if (!target) continue;
					const foundPath = await findForTarget(target);
					if (foundPath) return foundPath;
				} catch {
					// A throwing pane (unreadable header, failed scan/parse) must
					// not abort discovery: fall through to the next Pi pane.
					continue;
				}
			}
			return undefined;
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
				return (await parse(filePath)) ?? undefined;
			} catch {
				return undefined;
			}
		},
	};
}
