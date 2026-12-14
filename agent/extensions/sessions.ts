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
import { currentEnv, currentEnvHost } from "./lib/remote-env.js";
import { remoteConfig } from "./lib/remote-tunnel.js";
import { cachedByWidth, frame, row } from "./lib/widget.js";
import {
	SESSION_ENV_CUSTOM_TYPE,
	SESSION_ENV_EVENT,
	encodeSessionEnvTag,
	indexKeyFor,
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

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

interface SessionsModalArgs {
	sessions: SessionInfo[];
	/** Path of the session currently open, marked with ● in the list. */
	currentPath: string | undefined;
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
export function createSessionsModal({ sessions, currentPath, tui, theme, done }: SessionsModalArgs) {
	let filtered = sessions;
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

	/** Re-filter the list from the current search string. */
	function applySearch(): void {
		if (!search) {
			filtered = sessions;
			return;
		}
		const q = search.toLowerCase();
		filtered = sessions.filter((s) => {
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

		if (filtered.length === 0) {
			const msg = search
				? `No matches for "${search}"`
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

		const title = search
			? `Sessions (${filtered.length}/${sessions.length})`
			: `Sessions (${sessions.length})`;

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
						{ text: theme.fg("muted", date.padEnd(DATE_CELL_WIDTH)) },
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
			const selected = await ctx.ui.custom<string | undefined>(
				(tui, theme, _kb, done) =>
					createSessionsModal({ sessions, currentPath, tui, theme, done }),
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
			const { cancelled } = await ctx.switchSession(selected);
			if (cancelled) {
				ctx.ui.notify("Session switch cancelled", "warning");
			}
		},
	});
}
