/**
 * Sessions extension — /sessions command.
 *
 * Opens a modal listing previous sessions for the current project. Each
 * entry shows the session's first user message (truncated to
 * FIRST_MESSAGE_MAX_CHARS), its date, and message count. Type to filter the
 * list; Enter resumes the selected session, Esc closes the modal (clearing
 * the filter first when one is active).
 *
 * Data comes from pi's own `SessionManager.list()`, which already extracts
 * first messages, session names, and mtimes — no re-parsing of JSONL here.
 */
import { readdirSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import {
	type TUI,
	Key,
	matchesKey,
} from "@earendil-works/pi-tui";
import { LOCAL_ENV, currentEnv, currentEnvHost, publishEnvVar, setEnv } from "./lib/remote-env.js";
import { hostNames, remoteConfig } from "./lib/remote-tunnel.js";
import { cachedByWidth, frame, row } from "./lib/widget.js";
import {
	SESSION_ENV_CUSTOM_TYPE,
	SESSION_ENV_EVENT,
	encodeSessionEnvTag,
	envColumnWanted,
	envOfSessionFile,
	filterSessionsByEnv,
	indexKeyFor,
	readSessionEnvIndex,
	recoverTagFromSessionFile,
	resumePlanFor,
	writeSessionEnvIndex,
	writeSessionEnvTag,
	type SessionEnvTag,
} from "./lib/session-env.js";

/** Hard cap (characters) for the first-message preview in the list. */
export const FIRST_MESSAGE_MAX_CHARS = 200;

/**
 * Normalize a session preview for single-line display: strip control
 * characters (they render as nothing or garbage in a list row) and collapse
 * whitespace runs so the preview fits one line.
 */
export function normalizePreview(text: string): string {
	return text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Truncate a normalized preview to FIRST_MESSAGE_MAX_CHARS, appending "…"
 * when cut. Input is plain text (see normalizePreview), so a character
 * slice is safe here — no ANSI to preserve.
 */
export function truncatePreview(text: string): string {
	if (text.length <= FIRST_MESSAGE_MAX_CHARS) return text;
	return text.slice(0, FIRST_MESSAGE_MAX_CHARS) + "…";
}

/**
 * Format a session date for the list: `Sep 21 21:44` for the current year,
 * `Sep 21 '25 21:44` for other years.
 */
export function formatSessionDate(d: Date): string {
	const months = [
		"Jan", "Feb", "Mar", "Apr", "May", "Jun",
		"Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
	];
	const day = String(d.getDate()).padStart(2, "0");
	const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	const year = d.getFullYear();
	if (year !== new Date().getFullYear()) {
		return `${months[d.getMonth()]} ${day} '${String(year).slice(2)} ${time}`;
	}
	return `${months[d.getMonth()]} ${day} ${time}`;
}

/**
 * Fixed width of the date cell so the message column starts at the same
 * offset on every row (covers `● Sep 21 '25 21:44`).
 */
const DATE_CELL_WIDTH = 19;

/** Fixed width of the env-token cell; the cell is omitted entirely when only local (`envColumnWanted`). */
const ENV_TOKEN_WIDTH = 7;

/**
 * Fit a cell to its fixed width: pad a short value, truncate a long one with
 * an ellipsis — `padEnd` alone lets an over-long value (a host name past
 * ENV_TOKEN_WIDTH) push the row's columns out of alignment.
 */
function fitCell(text: string, width: number): string {
	if (text.length <= width) return text.padEnd(width);
	return text.slice(0, Math.max(0, width - 1)) + "…";
}

/**
 * The row's environment token: the environment's name (`local` or a host
 * name). A legacy session reads `local`, like a tagged one — the `legacy`
 * flag marks the assumption, it does not change the token.
 */
export function envTokenCell(tag: SessionEnvTag): string {
	return tag.env;
}

/**
 * The modal's title. With no environment context (`envActive` false — a
 * pure-local or unconfigured list) it is byte-identical to the pre-feature
 * title; with one it names the scope in view — the current environment, or
 * `all` when Ctrl-A is on — and keeps the count grammar (`(N)`, or `(F/T)`
 * while a search or the environment filter narrows it).
 */
export function sessionsTitleText(
	filtered: number,
	total: number,
	currentEnv: string,
	showAll: boolean,
	envActive: boolean,
	searching: boolean,
): string {
	if (!envActive) return `Sessions ${searching ? `(${filtered}/${total})` : `(${total})`}`;
	const scope = showAll ? "all" : currentEnv;
	const counts = searching || !showAll ? `(${filtered}/${total})` : `(${total})`;
	return `Sessions — ${scope} ${counts}`;
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

interface SessionsModalArgs {
	sessions: SessionInfo[];
	/** Path of the session currently open, marked with ● in the list. */
	currentPath: string | undefined;
	/** The per-session environment tags, keyed by session-file basename. */
	tags: Record<string, SessionEnvTag>;
	/** The current environment's name — the default view's filter. */
	currentEnv: string;
	/** Whether the list starts showing all environments (Ctrl-A's initial state). */
	showAllByDefault: boolean;
	tui: TUI;
	theme: Theme;
	done: (path: string | undefined) => void;
}

/**
 * Build the scrollable sessions-list modal component.
 *
 * State: a search filter (type to narrow), a selection index, and a list
 * scroll offset. The frame, row fitting and width-cached render all come
 * from `lib/widget.js` — this decides only what is shown.
 */
export function createSessionsModal({ sessions, currentPath, tags, currentEnv, showAllByDefault, tui, theme, done }: SessionsModalArgs) {
	let showAll = showAllByDefault;
	let filtered = baseList();
	let search = "";
	let selectedIndex = 0;
	let listScroll = 0;
	/**
	 * The overlay's render cache.
	 *
	 * Declared before `build` and assigned immediately after it, so no code
	 * path can reach `refresh()` before the assignment: `refresh` is called
	 * only from `handleInput`, which escapes only via the object returned
	 * at the end of this function.
	 */
	let viewer: { render: (width: number) => string[]; invalidate: () => void };

	function refresh(): void {
		viewer.invalidate();
		tui.requestRender();
	}

	/**
	 * The list before the search filter: the current environment's sessions, or
	 * all of them when Ctrl-A is on. A session with no tag is legacy local, so
	 * it belongs to the `local` environment only.
	 */
	function baseList(): SessionInfo[] {
		if (showAll) return sessions;
		return filterSessionsByEnv(sessions, tags, currentEnv);
	}

	/**
	 * Re-filter the list from the current search string. BOTH branches start
	 * from `baseList()` — the empty-search branch must not reset to the full
	 * list, or the environment filter would be silently dropped.
	 */
	function applySearch(): void {
		const base = baseList();
		if (!search) {
			filtered = base;
			return;
		}
		const q = search.toLowerCase();
		filtered = base.filter((s) => {
			const hay = (s.name ? `${s.name} ` : "") + normalizePreview(s.firstMessage);
			return hay.toLowerCase().includes(q);
		});
		if (selectedIndex >= filtered.length) {
			selectedIndex = Math.max(0, filtered.length - 1);
		}
	}

	/** Rows available for the list inside the overlay. */
	function visibleRows(): number {
		const rows = tui.terminal?.rows ?? 24;
		// The overlay is capped near 90% of terminal height; reserve chrome + hints.
		return Math.max(4, Math.floor(rows * 0.9) - 7);
	}

	/**
	 * Builds the overlay's lines for a given width. Measurement, padding and
	 * the border all belong to `lib/widget.js`; this decides only *what* is
	 * shown.
	 */
	function build(width: number): string[] {
		const innerW = Math.max(1, Math.floor(width) - 4);
		const body: string[] = [];
		// The environment context: the token column appears when any session is
		// non-local; the env-aware title/hint/empty-state when there is an
		// environment context at all. A pure-local or unconfigured list keeps
		// both false and renders byte-identically to the pre-feature modal.
		const envWanted = envColumnWanted(tags);
		const envActive = envWanted || currentEnv !== LOCAL_ENV;

		if (filtered.length === 0) {
			const msg = search
				? `No matches for "${search}"`
				: envActive && !showAll
					? `No previous sessions in the ${currentEnv} environment`
					: "No previous sessions for this project";
			body.push(theme.fg("muted", msg));
			body.push("");
			body.push(theme.fg("dim", " Esc close"));
			return frame(body, {
				title: "Sessions",
				width,
				styleTitle: (t) => theme.fg("accent", theme.bold(t)),
			});
		}

		const title = sessionsTitleText(filtered.length, sessions.length, currentEnv, showAll, envActive, Boolean(search));

		// Keep the selection in view.
		const visible = visibleRows();
		if (selectedIndex < listScroll) listScroll = selectedIndex;
		if (selectedIndex >= listScroll + visible) listScroll = selectedIndex - visible + 1;
		listScroll = Math.min(listScroll, Math.max(0, filtered.length - visible));

		const rows: string[] = [];
		for (let i = listScroll; i < Math.min(listScroll + visible, filtered.length); i++) {
			const s = filtered[i]!;
			const selected = i === selectedIndex;
			const isCurrent = s.path === currentPath;
			const date = (isCurrent ? "● " : "") + formatSessionDate(s.modified);
			const preview = truncatePreview(normalizePreview(s.firstMessage));
			const namePart = s.name
				? theme.fg("warning", `${s.name} — `)
				: "";
			const msgPart = theme.fg("text", preview);
			const bodyText = namePart + (selected ? theme.bold(msgPart) : msgPart);
			rows.push(
				row(
					[
						{ text: selected ? theme.fg("accent", "> ") : "  " },
						{ text: theme.fg("muted", fitCell(date, DATE_CELL_WIDTH)) },
						...(envWanted
							? [{ text: theme.fg("dim", fitCell(envTokenCell(envOfSessionFile(s.path, tags)), ENV_TOKEN_WIDTH)) }]
							: []),
						{ text: bodyText, flex: true, min: 10 },
						{ text: theme.fg("dim", ` ${s.messageCount}`) },
					],
					innerW,
				),
			);
		}
		while (rows.length < visible) rows.push("");
		body.push(...rows);

		if (search) {
			body.push(theme.fg("dim", ` filter: "${search}" · Esc clears`));
		}
		if (envActive) {
			body.push(theme.fg("dim", ` Ctrl-A ${showAll ? currentEnv : "all"}`));
		}
		body.push(theme.fg("dim", " ↑↓ navigate · PgUp/PgDn jump · Enter resume · Esc close"));

		return frame(body, {
			title,
			width,
			styleTitle: (t) => theme.fg("accent", theme.bold(t)),
		});
	}

	function handleInput(data: string): void {
		if (matchesKey(data, Key.up)) {
			selectedIndex = Math.max(0, selectedIndex - 1);
			refresh();
		} else if (matchesKey(data, Key.down)) {
			selectedIndex = Math.min(filtered.length - 1, selectedIndex + 1);
			refresh();
		} else if (matchesKey(data, Key.pageUp)) {
			const visible = visibleRows();
			selectedIndex = Math.max(0, selectedIndex - visible);
			refresh();
		} else if (matchesKey(data, Key.pageDown)) {
			const visible = visibleRows();
			selectedIndex = Math.min(filtered.length - 1, selectedIndex + visible);
			refresh();
		} else if (matchesKey(data, Key.enter)) {
			const selected = filtered[selectedIndex];
			done(selected ? selected.path : undefined);
		} else if (matchesKey(data, Key.escape)) {
			if (search) {
				search = "";
				applySearch();
				refresh();
			} else {
				done(undefined);
			}
		} else if (matchesKey(data, Key.ctrl("c"))) {
			done(undefined);
		} else if (matchesKey(data, Key.backspace)) {
			search = search.slice(0, -1);
			applySearch();
			refresh();
		} else if (matchesKey(data, Key.ctrl("a"))) {
			// Ctrl-A toggles the environment scope: the current environment's
			// sessions, or all of them. Plain `a` stays in the search filter.
			showAll = !showAll;
			applySearch();
			refresh();
		} else {
			// Anything else printable goes into the search filter.
			const clean = data.replace(/[\x00-\x1f\x7f]/g, "");
			if (clean) {
				search += clean;
				applySearch();
				refresh();
			}
		}
	}

	// The cache is keyed on the render width, so a horizontal resize rebuilds
	// rather than serving lines measured against the old terminal.
	viewer = cachedByWidth(build);

	// `build` also sizes its row slice from the terminal *height*
	// (visibleRows), which the width-keyed cache cannot see. pi re-renders on
	// a height change but does not invalidate, so a taller terminal would
	// keep the old row count until the next keypress. Track it here and drop
	// the cached draw ourselves.
	let lastRows = tui.terminal?.rows;

	return {
		render: (width: number) => {
			const rows = tui.terminal?.rows;
			if (rows !== lastRows) {
				lastRows = rows;
				viewer.invalidate();
			}
			return viewer.render(width);
		},
		handleInput,
		invalidate: () => viewer.invalidate(),
	};
}

// ---------------------------------------------------------------------------
// Environment tagging (plan 2026-12-13-session-env)
// ---------------------------------------------------------------------------

/**
 * The context of the most recent `session_start` — the `SESSION_ENV_EVENT`
 * listener stamps the live session through it (the event payload carries no
 * ctx). Module-level: the start handler and the listener share it.
 */
let capturedCtx: ExtensionContext | undefined;

/** The session dir's live `.jsonl` basenames — the sidecar row's pruning set. */
function liveSessionKeys(sessionDir: string): string[] {
	try {
		return readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return [];
	}
}

/**
 * Tag the live session with its environment: append the `pi-session-env`
 * custom entry (the AUTHORITY, which lands with the session's first message)
 * and write the `.session-env.json` sidecar row (the CACHE). INERT without a
 * `remoteAgent` config — an unconfigured install keeps no sidecar, writes no
 * entry, and shows no UI change.
 *
 * `appendCustomEntry` is not on the `ReadonlySessionManager` Pick the context
 * is typed with (the documented gap, `model-fallback/footer.ts:147`): it is
 * reached through a narrow cast behind a `typeof` guard, so a future pi that
 * drops it degrades to the sidecar instead of taking the session down.
 */
export function tagLiveSessionEnv(ctx: ExtensionContext, env: string, host: string | undefined): void {
	if (remoteConfig() === undefined) return; // inert without configuration
	const file = ctx.sessionManager.getSessionFile();
	const dir = ctx.sessionManager.getSessionDir();
	const tag: SessionEnvTag = { env, at: new Date().toISOString() };
	if (host !== undefined) tag.host = host;
	const sm = ctx.sessionManager;
	const append = (sm as unknown as { appendCustomEntry?: (customType: string, data?: unknown) => string }).appendCustomEntry;
	if (typeof append === "function") {
		append.call(sm, SESSION_ENV_CUSTOM_TYPE, encodeSessionEnvTag(tag));
	}
	if (file === undefined) return; // no session file yet: no key, nothing to cache
	writeSessionEnvTag(dir, indexKeyFor(file), tag, liveSessionKeys(dir));
}

/**
 * Backfill the sidecar index before listing (plan task 5): recover the tag
 * for each session the index has no row for — the last `pi-session-env`
 * entry in the file's tail wins; a file with no entry is legacy local. ONE
 * read, the misses filled in memory, ONE write (W5): the old per-miss rewrite
 * was O(N²) synchronous I/O on the /sessions open path — a few hundred full
 * rewrites plus a tail read per session on first use. The index stays atomic
 * and dead keys (session files gone) are pruned against the listing through
 * `writeSessionEnvIndex`. An existing row is left alone: the backfill fills
 * misses, it does not reconcile.
 */
export function backfillSessionEnvIndex(sessionDir: string, sessions: readonly { path: string }[]): void {
	const liveKeys = sessions.map((s) => indexKeyFor(s.path));
	const index = readSessionEnvIndex(sessionDir);
	let dirty = false;
	for (const s of sessions) {
		const key = indexKeyFor(s.path);
		if (index.sessions[key]) continue; // already cached — the backfill fills misses only
		index.sessions[key] = recoverTagFromSessionFile(s.path) ?? { env: LOCAL_ENV, legacy: true };
		dirty = true;
	}
	if (dirty) writeSessionEnvIndex(sessionDir, index, liveKeys);
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

/**
 * Register the sessions extension with the pi agent.
 *
 * Adds the `/sessions` command, which lists previous sessions for the
 * current project in a modal — each entry previewing the session's first
 * user message (truncated to 200 characters) — and resumes the selected
 * session on Enter.
 *
 * @param pi - The pi extension API.
 */
export default function (pi: ExtensionAPI) {
	// The environment tag's touch points (plan task 2): every session start
	// (every reason), every shutdown (the sweep — the session being LEFT is
	// stamped with the environment being left, last touch wins), and every
	// environment move pi-remote announces. All INERT without a remoteAgent
	// config (tagLiveSessionEnv returns immediately).
	pi.on("session_start", (_event, ctx) => {
		capturedCtx = ctx;
		tagLiveSessionEnv(ctx, currentEnv(), currentEnvHost());
	});
	pi.on("session_shutdown", (_event, ctx) => {
		tagLiveSessionEnv(ctx, currentEnv(), currentEnvHost());
	});
	pi.events?.on(SESSION_ENV_EVENT, (data: unknown) => {
		if (capturedCtx === undefined) return;
		const payload = data as { env?: unknown; host?: unknown } | undefined;
		const env = typeof payload?.env === "string" ? payload.env : currentEnv();
		const host = typeof payload?.host === "string" ? payload.host : currentEnvHost();
		tagLiveSessionEnv(capturedCtx, env, host);
	});

	pi.registerCommand("sessions", {
		description: "List previous sessions (first message preview) and resume one",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("Session list needs the interactive UI", "warning");
				return;
			}

			let sessions: SessionInfo[];
			try {
				sessions = await SessionManager.list(ctx.cwd);
			} catch {
				ctx.ui.notify("Could not read the session list", "error");
				return;
			}

			const currentPath = ctx.sessionManager.getSessionFile();
			// The environment context (plan task 4): the session tags + the
			// current environment + whether to start in show-all. INERT without a
			// config: tags stay empty, the environment is local, and the modal
			// renders byte-identically to the pre-feature list.
			const cfg = remoteConfig();
			// The environment a session-facing consumer acts on is the CONFIG's
			// (W1): the slot's lazy seed reads the raw PI_REMOTE_ENV — unvalidated
			// until initEnv, which only a configured install runs — so an
			// unconfigured install launched with the var set (the realistic path:
			// pi started from inside a configured session's bash inherits the
			// published var) must still read local. The axis's "no config ⇒ local"
			// rule, the same one envFromConfig applies.
			const env = cfg ? currentEnv() : LOCAL_ENV;
			const sessionDir = ctx.sessionManager.getSessionDir();
			// Backfill the sidecar before listing (plan task 5): recover the tag
			// for each session the index has no row for, so the modal's tags (and
			// the resume decision below) see every session's environment.
			if (cfg) backfillSessionEnvIndex(sessionDir, sessions);
			const tags: Record<string, SessionEnvTag> = cfg ? readSessionEnvIndex(sessionDir).sessions : {};
			const showAllByDefault = !cfg;
			const selected = await ctx.ui.custom<string | undefined>(
				(tui, theme, _kb, done) =>
					createSessionsModal({ sessions, currentPath, tags, currentEnv: env, showAllByDefault, tui, theme, done }),
				{
					overlay: true,
					overlayOptions: { anchor: "center", width: "85%", maxHeight: "90%" },
				},
			);

			if (!selected) return;
			if (selected === currentPath) {
				ctx.ui.notify("Already in this session", "info");
				return;
			}
			// The resume decision (plan task 5, decision 2): the session's
			// environment vs the current one. `resume` — today's path.
			// `switch-then-resume` — resume FIRST, then move the environment to
			// it (switching first would stamp the session being left with the
			// destination). `ask` — the environment is unknown (a host no longer
			// configured, or no configuration); never a silent cross-environment
			// resume.
			const tag = tags[indexKeyFor(selected)];
			const knownEnvs = cfg ? [LOCAL_ENV, ...hostNames()] : [];
			const plan = resumePlanFor(tag, env, knownEnvs);
			if (plan.action === "ask") {
				// The text names what is unknown: a tag whose environment no config
				// knows. An untagged session reads local — the assumption; the W1 gate
				// above keeps that from reaching the ask, but the wording stays true
				// for any caller that resumes with an empty known set.
				const subject = plan.env === LOCAL_ENV ? "no environment tag (assumed local)" : `the "${plan.env}" environment`;
				const ok = await ctx.ui.confirm(
					"Unknown session environment",
					`This session was conducted in ${subject}, which is no longer a known environment. Resume it anyway?`,
				);
				if (!ok) return;
			} else if (plan.action === "switch-then-resume") {
				// The move rides the replacement itself. `pi` and the command `ctx`
				// are STALE once switchSession has torn the old session down (pi's
				// contract: post-replacement work goes into withSession, and the ctx
				// it hands over is the NEW session's live context) — so nothing here
				// touches them after the call. The slot is per-process module state
				// and PI_REMOTE_ENV is published for the descendants; pi-remote's own
				// session_start re-seeds from the published var, so no event is
				// needed for the routing to follow. The resumed session is re-tagged
				// with the destination HERE — last touch wins over the session_start
				// stamp for the environment being left — so the tag never lies about
				// the session it marks.
				const { cancelled } = await ctx.switchSession(selected, {
					withSession: async (newCtx) => {
						setEnv(plan.env);
						publishEnvVar();
						tagLiveSessionEnv(newCtx, plan.env, plan.env === LOCAL_ENV ? undefined : plan.env);
						newCtx.ui.notify(`Resumed in the ${plan.env} environment`, "info");
					},
				});
				if (cancelled) {
					ctx.ui.notify("Session switch cancelled", "warning");
					return;
				}
				return;
			}
			// resume (and the confirmed ask): today's path — switch, no move.
			const { cancelled } = await ctx.switchSession(selected);
			if (cancelled) {
				ctx.ui.notify("Session switch cancelled", "warning");
			}
		},
	});
}
