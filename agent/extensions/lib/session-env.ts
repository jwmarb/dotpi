/**
 * The session environment-tagging grammar (plan 2026-12-13-session-env).
 *
 * Every pi session is tagged with the environment it was conducted in —
 * `local` or a configured `remoteAgent` host — so `/sessions` can show the
 * current environment's previous sessions and a resume can carry the
 * environment with it. The tag lives TWO places:
 *
 *   - a JSONL custom entry `pi-session-env` — the AUTHORITY, appended by pi
 *     through `appendCustomEntry` (it lands with the session's first message);
 *   - a `.session-env.json` sidecar index in the session dir — a CACHE for
 *     fast listing, invisible to pi's `listSessionsFromDir` (which keeps only
 *     `.jsonl`), rebuilt from the entries by `recoverTagFromSessionFile` when
 *     the index misses.
 *
 * "The environment of a session" is last-touch wins: every touch point
 * (session_start, session_shutdown, the environment-move announce) appends a
 * fresh entry, and the LAST one in the file's tail is the session's
 * environment. A session with no tag is `local`, marked `legacy` — the
 * pre-axis sessions that a configured remoteAgent may really have conducted
 * remotely; the "all" view surfaces them.
 *
 * The whole feature is INERT without `remoteAgent` configuration: the writer
 * in `sessions.ts` returns immediately when no config exists, so an
 * unconfigured install keeps no sidecar, writes no entry, and shows no UI
 * change. The environment axis itself lives in `./remote-env.js`; this module
 * imports only its `LOCAL_ENV` (a lib-internal import is not a consumer, and
 * `remote-env.ts` imports nothing from `lib/`, so there is no cycle).
 *
 * Pure — no pi package, no TUI: the pi-facing writers live in `sessions.ts`
 * and `pi-remote/index.ts`, which own the `appendCustomEntry` cast (the
 * documented `ReadonlySessionManager` Pick gap, `model-fallback/footer.ts`).
 *
 * @module extensions/lib/session-env
 */

import { closeSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { LOCAL_ENV } from "./remote-env.js";

/** The custom-entry type the authority tag is appended under. */
export const SESSION_ENV_CUSTOM_TYPE = "pi-session-env";

/** The sidecar index's file name, in the session dir (a dotfile: never listed). */
export const SESSION_ENV_INDEX_NAME = ".session-env.json";

/** The sidecar's schema version; an index of any other version is refused. */
export const SESSION_ENV_SCHEMA_VERSION = 1;

/** `pi.events` channel: pi-remote → sessions, payload `{env, host, at}` — the environment moved. */
export const SESSION_ENV_EVENT = "session-env:changed";

/** The sidecar read cap: a file past it is refused, never parsed (load-safe). */
export const MAX_SESSION_ENV_FILE_BYTES = 256 * 1024;

/** The session-file tail window `recoverTagFromSessionFile` reads (the last entries live there). */
export const SESSION_ENV_TAIL_BYTES = 64 * 1024;

/**
 * One environment tag. `env` is the environment's name (`local` or a host
 * name); `host` the environment's host name when remote (the
 * `currentEnvHost()` value, `undefined` for local); `at` when the tag was
 * written (the writer's clock — the backfilled legacy row carries none);
 * `legacy` marks a session the index never saw tagged (assumption 5).
 */
export interface SessionEnvTag {
	env: string;
	host?: string;
	at?: string;
	legacy?: boolean;
}

/** The sidecar's shape: a schema version and one row per session file (keyed by basename). */
export interface SessionEnvIndex {
	version: number;
	sessions: Record<string, SessionEnvTag>;
}

/** The sidecar's path inside one session dir. */
export function sessionEnvIndexPath(sessionDir: string): string {
	return join(sessionDir, SESSION_ENV_INDEX_NAME);
}

/** The index key for a session file: its basename (the sidecar never sees a path). */
export function indexKeyFor(sessionFilePath: string): string {
	return basename(sessionFilePath);
}

/**
 * Encode a tag as the custom entry's `data`: the fields that survive JSON,
 * the optional ones omitted when absent. `appendCustomEntry` stores this
 * object as-is; `decodeSessionEnvTag` is its inverse.
 */
export function encodeSessionEnvTag(tag: SessionEnvTag): Record<string, unknown> {
	const data: Record<string, unknown> = { env: tag.env };
	if (tag.at !== undefined) data.at = tag.at;
	if (tag.host !== undefined) data.host = tag.host;
	if (tag.legacy !== undefined) data.legacy = tag.legacy;
	return data;
}

/**
 * Decode an entry's `data` back to a tag: `env` (a non-empty string) is the
 * only required field — a row without one is corrupt and reads as no row
 * (legacy local); unknown fields are ignored; `host`/`legacy` survive when
 * well-formed. Never throws.
 */
export function decodeSessionEnvTag(data: unknown): SessionEnvTag | undefined {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	const d = data as Record<string, unknown>;
	if (typeof d.env !== "string" || d.env === "") return undefined;
	const tag: SessionEnvTag = { env: d.env };
	if (typeof d.at === "string") tag.at = d.at;
	if (typeof d.host === "string" && d.host !== "") tag.host = d.host;
	if (d.legacy === true) tag.legacy = true;
	return tag;
}

function emptyIndex(): SessionEnvIndex {
	return { version: SESSION_ENV_SCHEMA_VERSION, sessions: {} };
}

/**
 * Parse the sidecar's text, load-safe: garbage, a non-object, an unknown
 * schema version, or a non-object `sessions` all read as the empty index —
 * a cache that cannot be trusted is a cache that is not there. Rows that do
 * not decode are dropped; the rest are kept.
 */
export function parseSessionEnvIndex(text: string): SessionEnvIndex {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return emptyIndex();
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return emptyIndex();
	const obj = parsed as Record<string, unknown>;
	if (obj.version !== SESSION_ENV_SCHEMA_VERSION) return emptyIndex();
	const sessions: Record<string, SessionEnvTag> = {};
	const raw = obj.sessions;
	if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
		for (const [key, value] of Object.entries(raw)) {
			const tag = decodeSessionEnvTag(value);
			if (tag) sessions[key] = tag;
		}
	}
	return { version: SESSION_ENV_SCHEMA_VERSION, sessions };
}

/**
 * Read the sidecar of one session dir: a missing, unreadable, non-file or
 * oversize file is the empty index. Never throws.
 */
export function readSessionEnvIndex(sessionDir: string): SessionEnvIndex {
	const file = sessionEnvIndexPath(sessionDir);
	try {
		const stat = statSync(file);
		if (!stat.isFile() || stat.size > MAX_SESSION_ENV_FILE_BYTES) return emptyIndex();
		return parseSessionEnvIndex(readFileSync(file, "utf8"));
	} catch {
		return emptyIndex();
	}
}

/**
 * Write a WHOLE index of the sidecar, atomically: `<path>.<pid>.tmp` +
 * `renameSync`, mode 0600, every key outside `liveKeys` dropped (the caller
 * passes the session dir's live `.jsonl` basenames). A write failure is
 * swallowed — the sidecar is a cache, and a cache is not worth a session.
 *
 * The batch form {@link writeSessionEnvTag} shares: one read, the rows filled
 * in memory, ONE write — the backfill of a few hundred sessions must not be a
 * few hundred full rewrites inside the /sessions open path (W5).
 */
export function writeSessionEnvIndex(sessionDir: string, index: SessionEnvIndex, liveKeys: readonly string[]): void {
	const live = new Set(liveKeys);
	for (const k of Object.keys(index.sessions)) {
		if (!live.has(k)) delete index.sessions[k];
	}
	const file = sessionEnvIndexPath(sessionDir);
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(index, null, 2) + "\n", { mode: 0o600 });
		renameSync(tmp, file);
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// A temp file that cannot be removed is litter, not a second failure.
		}
	}
}

/**
 * Write one row of the sidecar, atomically: a read of the index, the row set,
 * then the batch writer ({@link writeSessionEnvIndex}) — the row being written
 * never pruned as its own dead key, and every other key outside `liveKeys`
 * dropped (the caller passes the session dir's live `.jsonl` basenames). A
 * write failure is swallowed — the sidecar is a cache, and a cache is not
 * worth a session.
 */
export function writeSessionEnvTag(sessionDir: string, key: string, tag: SessionEnvTag, liveKeys: readonly string[]): void {
	const index = readSessionEnvIndex(sessionDir);
	index.sessions[key] = tag;
	const live = new Set(liveKeys);
	live.add(key);
	writeSessionEnvIndex(sessionDir, index, [...live]);
}

/**
 * The environment of one session file: its index row when the sidecar has
 * one, else `{env: LOCAL_ENV, legacy: true}` — a session with no tag is
 * local, marked legacy (assumption 5).
 */
export function envOfSessionFile(sessionFilePath: string, tags: Record<string, SessionEnvTag>): SessionEnvTag {
	return tags[indexKeyFor(sessionFilePath)] ?? { env: LOCAL_ENV, legacy: true };
}

/**
 * Recover a session's tag from its file's TAIL when the index misses: the
 * last `pi-session-env` custom entry in the window wins (last touch). A
 * window that opens mid-line is harmless — an unparseable line is skipped —
 * and a tag older than the window is not recovered (the heuristic's bound).
 * `undefined` when the file has no entry (or cannot be read): the caller
 * writes the legacy-local row.
 */
export function recoverTagFromSessionFile(sessionFilePath: string): SessionEnvTag | undefined {
	let text: string;
	try {
		const stat = statSync(sessionFilePath);
		if (!stat.isFile()) return undefined;
		const start = Math.max(0, stat.size - SESSION_ENV_TAIL_BYTES);
		const fd = openSync(sessionFilePath, "r");
		try {
			const buf = Buffer.alloc(stat.size - start);
			readSync(fd, buf, 0, buf.length, start);
			text = buf.toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (!line) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof entry !== "object" || entry === null) continue;
		const e = entry as Record<string, unknown>;
		if (e.type !== "custom" || e.customType !== SESSION_ENV_CUSTOM_TYPE) continue;
		const tag = decodeSessionEnvTag(e.data);
		if (tag) return tag;
	}
	return undefined;
}

/**
 * The environment filter: the sessions whose tag's environment equals `env`
 * (a session with no row is legacy local, so it matches `local` only).
 */
export function filterSessionsByEnv<T extends { path: string }>(
	sessions: readonly T[],
	tags: Record<string, SessionEnvTag>,
	env: string,
): T[] {
	return sessions.filter((s) => envOfSessionFile(s.path, tags).env === env);
}

/**
 * Whether the row env-token column is wanted: false when every tag is local
 * (the column renders at 0 width, so a pure-local list stays pixel-identical),
 * true when any tag names a non-local environment.
 */
export function envColumnWanted(tags: Record<string, SessionEnvTag>): boolean {
	return Object.values(tags).some((t) => t.env !== LOCAL_ENV);
}

/** The resume decision for one selected session (decision 2: resume FIRST, then move). */
export type ResumePlan =
	| { action: "resume" }
	| { action: "switch-then-resume"; env: string }
	| { action: "ask"; env: string };

/**
 * The resume decision: a session whose environment equals the current one
 * resumes in place; one whose environment is KNOWN (configured, or `local`)
 * and differs switches then resumes to it; one whose environment is unknown
 * (a host no longer configured, or no configuration at all) asks — never a
 * silent cross-environment resume. A session with no tag is local: with a
 * remote current environment that is a switch-then-resume to local, and with
 * a local current environment (the unconfigured install) it resumes as today.
 */
export function resumePlanFor(tag: SessionEnvTag | undefined, current: string, knownEnvs: readonly string[]): ResumePlan {
	const env = tag?.env ?? LOCAL_ENV;
	if (env === current) return { action: "resume" };
	if (knownEnvs.includes(env)) return { action: "switch-then-resume", env };
	return { action: "ask", env };
}