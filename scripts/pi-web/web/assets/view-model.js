/**
 * view-model — the SPA's pure reducers, browser-side.
 *
 * No DOM, no fetch, no timers: every export is a pure function over plain
 * data, so `scripts/pi-web/view-model.test.ts` imports this `.js` directly
 * under `bun test` and pins the whole decision surface without a browser.
 *
 * The rules these reducers encode are the server's, not re-derived ones:
 *
 *   - **the control×state matrix arrives with the payload.** `GET /api/sessions`
 *     answers `{panes:[{pane,status,label,name,cwd,sessionPath,pending,busy,
 *     controls}]}` where `controls` is F1's `allowedControls({status,pending})`
 *     table verbatim (D10). The UI renders those verdicts; it never recomputes
 *     them, and it renders every 409/422 `reason` the server returns.
 *   - **the tree is grouped client-side** because the shipped sessions payload
 *     is a flat pane list — no `ownerPane` rides on it. `groupSessions` applies
 *     the D3 classification (path markers, then the run-id name grammar) and
 *     nests children under parents by the best attribution the payload carries:
 *     an explicit `ownerPane` when one is ever added, else a *unique* cwd match
 *     (ambiguous or missing → the D3 rule: orphans, never top level).
 *   - **pending is JSONL-primary, never `blocked`** (Phase A: 0/20 detections —
 *     every open questionnaire read `working`). The payload's `pending` flag is
 *     that JSONL signal; `blocked` is rendered as a status, nothing else.
 *   - **the bell counts PARENTS** with children rolled up (D1: no alert storm) —
 *     and mirrors the count into `document.title` and the favicon.
 *
 * Two grammars are restated here because the no-build SPA cannot import the
 * repo's TS modules; each points at its one source of truth:
 *
 *   - the run-id grammar mirrors `RUN_ID_PATTERN` in
 *     `agent/extensions/lib/run-identity.ts` (the one mint);
 *   - the questionnaire tool name mirrors `QUESTIONNAIRE_TOOL` in
 *     `agent/extensions/lib/prompt-inputs.ts` (the module that owns it).
 *
 * @module scripts/pi-web/web/assets/view-model
 */

// ---------------------------------------------------------------------------
// Classification (D3) — mirrors scripts/pi-web/sessions.ts's rules
// ---------------------------------------------------------------------------

/** Session-directory markers, slash-normalised (the snapshot uses `\` on win32). */
const PARENT_MARKER = "/agent/sessions/";
const CHILD_MARKER = "/agent/subagent-runs/";

/**
 * The run-id grammar, applied to the trailing segment of a herdr agent name/
 * label (`worker-sub-b545` and `worker sub-b545` both tail as `sub-b545`).
 * Mirrors `RUN_ID_PATTERN` (`agent/extensions/lib/run-identity.ts`) — the one
 * mint; restated only because the no-build SPA cannot import TS.
 */
const RUN_ID_TAIL = /sub-[0-9a-f]{4}$/;

const norm = (p) => (typeof p === "string" ? p.replaceAll("\\", "/").toLowerCase() : "");

/** The trailing run id of a name/label, or undefined. Same tail rule as sessions.ts. */
export function runIdFromName(name) {
	if (!name) return undefined;
	const tail = name.split(/[\-\s]+/).slice(-2).join("-");
	return RUN_ID_TAIL.test(tail) ? tail : undefined;
}

/**
 * One pane's role: parent by session path, child by path or name tail, else
 * `none` (a shell pane, herdr's side pane — appears in no group). Mirrors
 * `classifyPane` in scripts/pi-web/sessions.ts.
 */
export function classifyPane(pane) {
	const path = norm(pane && pane.sessionPath);
	if (path.includes(CHILD_MARKER)) {
		return { role: "child", runId: runIdFromName(pane.sessionPath && pane.sessionPath.split(/[\\/]/).pop()?.replace(/\.jsonl$/, "")) ?? runIdFromName(pane.name) ?? runIdFromName(pane.label) };
	}
	if (path.includes(PARENT_MARKER)) return { role: "parent" };
	const nameRunId = runIdFromName(pane.name) ?? runIdFromName(pane.label);
	if (nameRunId) return { role: "child", runId: nameRunId };
	return { role: "none" };
}

// ---------------------------------------------------------------------------
// Tree grouping (D3) — parents top level, children nested, orphans collapsible
// ---------------------------------------------------------------------------

/**
 * Group the flat `/api/sessions` pane list into the hierarchy tree.
 *
 * Attribution order for a child (the shipped payload carries no `ownerPane`,
 * so the grouping key degrades gracefully):
 *
 *   1. an explicit `ownerPane` on the pane (forward-compat: the day the daemon
 *      adds the D3 key to the payload, nesting keys on it with no client change);
 *   2. a **unique** cwd match against live parents (normalised, case-insensitive
 *      — win32 paths). Ambiguous (two parents share the cwd) or missing → the
 *      D3 rule: **orphans, never top level**.
 *
 * @param panes - the payload's `panes` array (one entry per snapshot pane).
 * @returns `{parents, orphans}` where each parent is `{pane, children}`; panes
 *   classified `none` (shells, side panes) appear in neither group.
 */
export function groupSessions(panes) {
	const list = Array.isArray(panes) ? panes : [];
	const parents = [];
	const children = [];
	const byPaneId = new Map();
	const parentsByCwd = new Map();
	const AMBIGUOUS = Symbol("ambiguous-cwd");

	for (const pane of list) {
		const { role } = classifyPane(pane);
		if (role === "parent") {
			const node = { pane, children: [] };
			parents.push(node);
			byPaneId.set(pane.pane, node);
			const cwd = norm(pane.cwd).replace(/\/+$/, "");
			if (cwd) parentsByCwd.set(cwd, parentsByCwd.has(cwd) ? AMBIGUOUS : node);
		} else if (role === "child") {
			children.push(pane);
		}
	}

	const orphans = [];
	for (const pane of children) {
		const explicit = typeof pane.ownerPane === "string" && byPaneId.has(pane.ownerPane) ? byPaneId.get(pane.ownerPane) : undefined;
		const cwd = norm(pane.cwd).replace(/\/+$/, "");
		const cwdEntry = cwd ? parentsByCwd.get(cwd) : undefined;
		const cwdMatch = cwdEntry && cwdEntry !== AMBIGUOUS ? cwdEntry : undefined;
		const host = explicit ?? cwdMatch;
		if (host) host.children.push(pane);
		else orphans.push(pane);
	}

	return { parents, orphans };
}

// ---------------------------------------------------------------------------
// D3 collapse default + persisted "show subagents" toggle
// ---------------------------------------------------------------------------

/** D3 default: subagent rows stay collapsed until the owner asks for them. */
export const SUBAGENTS_DEFAULT = false;

/** localStorage key for the persisted "show subagents" toggle (D3). */
export const SUBAGENTS_TOGGLE_KEY = "pi-web.show-subagents";

/** Parse the persisted toggle: absent → the default; anything but "1" → false. */
export function parseSubagentsToggle(stored) {
	if (stored === null || stored === undefined) return SUBAGENTS_DEFAULT;
	return stored === "1";
}

/** Serialise the toggle for localStorage ("1" | "0"). */
export function serializeSubagentsToggle(show) {
	return show ? "1" : "0";
}

/**
 * Order the tree for the list: parents whose sessions need the owner first
 * (pending questionnaire, self or rolled up), then by status rank
 * (working > blocked > idle > done > unknown), then by name, then by pane id —
 * deterministic so the list never jumps between renders. Children keep their
 * payload order (the snapshot's pane order).
 */
export function orderTree(grouped) {
	const rank = { working: 0, blocked: 1, idle: 2, done: 3, unknown: 4 };
	const attention = (node) => node.pane.pending === true || node.children.some((c) => c.pending === true);
	const byName = (a, b) => String(a.pane.label || a.pane.name || "").localeCompare(String(b.pane.label || b.pane.name || "")) || String(a.pane.pane).localeCompare(String(b.pane.pane));
	const parents = [...grouped.parents].sort((a, b) => Number(attention(b)) - Number(attention(a)) || (rank[a.pane.status] ?? 4) - (rank[b.pane.status] ?? 4) || byName(a, b));
	const orphans = [...grouped.orphans].sort((a, b) => String(a.label || a.name || "").localeCompare(String(b.label || b.name || "")) || String(a.pane).localeCompare(String(b.pane)));
	return { parents, orphans };
}

// ---------------------------------------------------------------------------
// Attention — the bell (D1): parents only, children roll up, no alert storm
// ---------------------------------------------------------------------------

/**
 * The bell's dropdown entries: one per PARENT whose session is waiting for the
 * owner — its own pending questionnaire (`pending`, self) or any child's, which
 * **rolls up** into a single parent entry (`via: "child"`, with the count).
 * Orphan pendings are not bell entries: the count is over parents (D1), and an
 * orphan's pending is still visible on its tree node.
 */
export function attentionList(grouped) {
	const entries = [];
	for (const node of grouped.parents) {
		const pendingChildren = node.children.filter((c) => c.pending === true).length;
		if (node.pane.pending === true) entries.push({ pane: node.pane, via: "self", pendingChildren });
		else if (pendingChildren > 0) entries.push({ pane: node.pane, via: "child", pendingChildren });
	}
	return entries;
}

/** The badge count: one per awaiting PARENT, children rolled up (never per child). */
export function badgeCount(grouped) {
	return attentionList(grouped).length;
}

/** `document.title` mirror of the badge (D1): `(3) pi-web`, or plain `pi-web`. */
export function documentTitle(badge) {
	return badge > 0 ? `(${badge}) pi-web` : "pi-web";
}

/**
 * The favicon mirror (D1): a small inline-SVG data URI — a bell, plus a red
 * count bubble when the badge is non-zero. Pure string building; the app swaps
 * it into `<link rel="icon">`.
 */
export function faviconDataUri(badge) {
	const bell =
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
		'<path d="M16 3c-1 0-1.8.8-1.8 1.8v1.1C10.6 6.9 8 10 8 13.7v5.1l-2 3.4c-.4.7.1 1.6.9 1.6h18.2c.8 0 1.3-.9.9-1.6l-2-3.4v-5.1c0-3.7-2.6-6.8-6.2-7.8V4.8C17.8 3.8 17 3 16 3z" fill="#64748b"/>' +
		'<circle cx="16" cy="26.5" r="2.4" fill="#64748b"/>';
	const bubble =
		badge > 0
			? '<circle cx="25" cy="7" r="6.4" fill="#dc2626"/><text x="25" y="10.2" font-family="system-ui,sans-serif" font-size="9" font-weight="700" text-anchor="middle" fill="#fff">' +
			  (badge > 9 ? "9+" : String(badge)) +
			  "</text>"
			: "";
	return "data:image/svg+xml," + encodeURIComponent(bell + bubble + "</svg>");
}

// ---------------------------------------------------------------------------
// busyInfo chip (D7) — "in use at the terminal"
// ---------------------------------------------------------------------------

/**
 * The composer's arbitration chip from the payload's per-pane `busy`
 * (`queue.ts`'s `busyInfo`): null when the pane is idle, else the text to show.
 * A terminal-activity lease is the human at the keyboard (D7: "the human wins");
 * a machine lease mid-inject is reported with the queue depth.
 */
export function busyChip(pane) {
	const busy = pane && pane.busy;
	if (!busy || busy.busy !== true) return null;
	if (busy.reason === "terminal-activity") return { text: "in use at the terminal", kind: "terminal" };
	const depth = Number(busy.queueDepth) || 0;
	return { text: depth > 0 ? `pane busy — ${depth} queued` : "pane busy — inject in flight", kind: "machine" };
}

// ---------------------------------------------------------------------------
// Control×state rendering (D10) — from the payload's matrix, never re-derived
// ---------------------------------------------------------------------------

const CONTROL_NAMES = ["prompt", "steer", "answer", "cancel", "abort", "model", "thinking", "start", "stop", "forceClose"];

/**
 * The UI's rendering decisions for one pane, read **straight from the payload's
 * `controls` matrix** (F1's `allowedControls` table, shipped per pane). The view
 * never recomputes legality — it maps verdicts to button states and carries the
 * server's `reason` for the disabled tooltips and the 409/422 surfaces.
 *
 * `stop.needsConfirm` follows D5: the confirm sheet is for `working` (the
 * matrix's own stop reason says so); idle/done stop is a single tap.
 */
export function controlViews(pane) {
	const controls = (pane && pane.controls) || {};
	const view = (name) => {
		const d = controls[name];
		return { enabled: !!(d && d.allowed === true), reason: d && typeof d.reason === "string" ? d.reason : "not offered for this pane" };
	};
	const status = pane && pane.status;
	return {
		status: typeof status === "string" ? status : "unknown",
		pending: pane && pane.pending === true,
		composer: view("prompt"),
		steer: view("steer"),
		answer: view("answer"),
		cancel: view("cancel"),
		abort: view("abort"),
		model: view("model"),
		thinking: view("thinking"),
		start: view("start"),
		stop: { ...view("stop"), needsConfirm: status === "working" },
		forceClose: view("forceClose"),
		/** Every matrix verdict, for a debug/diagnostics line (rendered verbatim). */
		raw: CONTROL_NAMES.reduce((acc, name) => ((acc[name] = view(name)), acc), {}),
	};
}

/**
 * The one-line summary of a server refusal, rendered verbatim from the response
 * body: 409 `{error:"control-not-allowed", control, reason}` and 422
 * `{error:<code>, reason}` both carry `reason` as the UI-facing sentence.
 */
export function refusalText(body) {
	if (!body || typeof body !== "object") return "the server refused the action";
	if (typeof body.reason === "string" && body.reason) return body.reason;
	if (typeof body.error === "string" && body.error) return body.error;
	return "the server refused the action";
}

// ---------------------------------------------------------------------------
// SSE — frame parsing (pure) and event → view-state reducers
// ---------------------------------------------------------------------------

/**
 * Parse SSE wire text into frames. The daemon's frames carry `id:` (the replay
 * ring's id — a reconnect resends it as `Last-Event-ID`), `event:` and one or
 * more `data:` lines; a blank line ends a frame. Comment lines (`:` prefix, the
 * stream's open heartbeat) are skipped. Pure: the fetch loop lives in app.js.
 *
 * @returns `{frames, rest}` — `rest` is the unparsed tail (a frame split across
 *   chunks), to be prepended to the next chunk.
 */
export function parseSSE(text) {
	const frames = [];
	const blocks = text.split("\n\n");
	const rest = blocks.pop() ?? "";
	for (const block of blocks) {
		if (!block.trim()) continue;
		let event = "message";
		let id;
		const data = [];
		for (const line of block.split("\n")) {
			if (line.startsWith(":")) continue;
				const idx = line.indexOf(":");
				if (idx < 0) continue;
				const field = line.slice(0, idx);
				let value = line.slice(idx + 1);
				if (value.startsWith(" ")) value = value.slice(1);
				if (field === "event") event = value;
				else if (field === "id") id = value;
				else if (field === "data") data.push(value);
		}
		if (data.length === 0 && id === undefined && event === "message") continue;
		frames.push({ ...(id !== undefined ? { id } : {}), event, data: data.join("\n") });
	}
	return { frames, rest };
}

/**
 * The lifecycle shape of a raw herdr event name, or null for a routine push:
 * `status` (the pane's agent status may have moved — the tree re-renders),
 * `exit` (the pane may be gone — the session list must re-fetch), or null (no
 * view change needed). The daemon publishes `pane.*` event names; the shapes
 * here are the ones that invalidate the view.
 */
export function activityShapeFromEvent(name) {
	if (typeof name !== "string" || !name) return null;
	if (/status_changed|detected|not_found/.test(name)) return "status";
	if (/exited|closed/.test(name)) return "exit";
	return null;
}

/**
 * Reduce one SSE frame into the view state (immutable). The daemon publishes:
 *
 *   - `status` `{pane, status, label}` — a refresh's per-pane status reading.
 *     The pane's status/label update; when the **status** changed, the pane is
 *     stamped as recently-active (the tree's "last activity" — the shipped
 *     payload carries no server-side activity timestamp, so the client observes
 *     transitions);
 *   - `herdr` `{event, pane}` — a raw herdr push (`pane.agent_status_changed`,
 *     `pane_exited`, `pane_closed`, …). Lifecycle names mark the pane dirty so
 *     the app re-fetches sessions (and the transcript when it is the selected
 *     pane); anything else is noted without a re-fetch;
 *   - `append` `{pane, kind}` — the daemon's tailer saw the session's transcript
 *     GROW (or a compaction rewrote it). The open transcript is stale: the pane is
 *     marked dirty so the app refetches it. Metadata only — never the new text,
 *     which arrives on the refetch (W7);
 *   - `ready` / anything else — recorded (connection state), no state change.
 *
 * @param state - `{panes: {[paneId]: pane}, selected, dirtyPanes: Set-like array, lastEventId, connected, herdrEvent}`
 * @returns the next state (a new object; inputs untouched).
 */
export function applyEvent(state, frame) {
	const next = { ...state, dirtyPanes: [...(state.dirtyPanes || [])] };
	const event = frame && frame.event;
	if (frame && frame.id !== undefined) next.lastEventId = frame.id;
	if (event === "ready") {
		next.connected = true;
		return next;
	}
	if (event === "status") {
		let payload;
		try {
			payload = JSON.parse(frame.data);
		} catch {
			return next; // a malformed frame is noted, never thrown
		}
		const paneId = payload && payload.pane;
		if (typeof paneId !== "string" || !paneId) return next;
		const prev = next.panes[paneId];
		const status = typeof payload.status === "string" ? payload.status : prev ? prev.status : "unknown";
		const label = typeof payload.label === "string" ? payload.label : prev ? prev.label ?? "" : "";
		const changed = !prev || prev.status !== status;
		next.panes = { ...next.panes, [paneId]: { ...(prev || { pane: paneId }), status, label, ...(changed ? { lastActivity: Date.now() } : prev && prev.lastActivity ? { lastActivity: prev.lastActivity } : {}) } };
		if (changed && !next.dirtyPanes.includes(paneId)) next.dirtyPanes.push(paneId);
		return next;
	}
	if (event === "append") {
		// W7: the transcript grew under a cached parse. Mark the pane dirty so the
		// app refetches the sessions row and, when it is the selected pane, the
		// transcript itself. The payload carries no transcript text.
		let payload;
		try {
			payload = JSON.parse(frame.data);
		} catch {
			return next; // a malformed frame is noted, never thrown
		}
		const paneId = payload && typeof payload.pane === "string" ? payload.pane : "";
		if (paneId && !next.dirtyPanes.includes(paneId)) next.dirtyPanes.push(paneId);
		return next;
	}
	if (event === "herdr") {
		let payload;
		try {
			payload = JSON.parse(frame.data);
		} catch {
			return next;
		}
		const name = payload && typeof payload.event === "string" ? payload.event : "";
		const paneId = payload && typeof payload.pane === "string" ? payload.pane : "";
		next.herdrEvent = name;
		// Lifecycle pushes mean the tree (and maybe the open transcript) is stale.
		const shape = activityShapeFromEvent(name);
		if (shape && paneId && !next.dirtyPanes.includes(paneId)) next.dirtyPanes.push(paneId);
		return next;
	}
	next.connected = event === "ready" ? true : next.connected;
	return next;
}

// ---------------------------------------------------------------------------
// Transcript rendering decisions (D9) — pure over the parsed entries
// ---------------------------------------------------------------------------

/** The questionnaire tool name. Mirrors `QUESTIONNAIRE_TOOL` (`agent/extensions/lib/prompt-inputs.ts`); restated only because the no-build SPA cannot import TS. */
const QUESTIONNAIRE_TOOL = "questionnaire";

/**
 * Describe one transcript entry for the renderer (D9). The payload's entries are
 * `analytics.ts`'s union: `session`, `model_change`, `message` (user prose /
 * assistant tool calls / system), `tool_result`, `compaction`, `custom`, and
 * `unknown` — which is where `thinking_level_change` / `context_edit` land (the
 * repo's one parser records them as unknown with the raw line). Tool calls and
 * thinking-ish records are **collapsed by default**; the compaction entry is
 * the visible boundary.
 *
 * @returns `{kind, ...renderFields, collapsed}` — `kind` is one of
 *   `boundary | user | assistant | system | tool-result | model | session |
 *   custom | collapsed-record`.
 */
export function describeEntry(entry) {
	if (!entry || typeof entry !== "object") return { kind: "collapsed-record", collapsed: true, text: "" };
	const ts = typeof entry.ts === "string" ? entry.ts : "";
	switch (entry.kind) {
		case "compaction":
			return { kind: "boundary", collapsed: false, ts, text: "context compacted" };
		case "session":
			return { kind: "session", collapsed: false, ts, text: "session", cwd: typeof entry.cwd === "string" ? entry.cwd : undefined };
		case "model_change":
			return { kind: "model", collapsed: false, ts, text: `${entry.provider}/${entry.modelId}` };
		case "custom":
			return { kind: "custom", collapsed: true, ts, text: `custom: ${entry.customType}` };
		case "tool_result":
			return {
				kind: "tool-result",
				collapsed: true,
				ts,
				text: "tool result",
				durationMs: typeof entry.durationMs === "number" ? entry.durationMs : undefined,
				toolCallId: typeof entry.toolCallId === "string" ? entry.toolCallId : undefined,
				toolName: typeof entry.toolName === "string" ? entry.toolName : undefined,
				resultText: typeof entry.content === "string" ? entry.content : "",
				isError: typeof entry.isError === "boolean" ? entry.isError : undefined,
				diff: typeof entry.diff === "string" ? entry.diff : undefined,
				contentTruncated: entry.contentTruncated === true,
			};
		case "message": {
			const role = typeof entry.role === "string" ? entry.role : "unknown";
			if (role === "user") return { kind: "user", collapsed: false, ts, text: typeof entry.text === "string" ? entry.text : "" };
			if (role === "system") return { kind: "system", collapsed: true, ts, text: typeof entry.text === "string" && entry.text ? entry.text : "system message" };
			// assistant (or anything else that is not user/system): prose and
			// thinking are in the payload (the one parser keeps them for
			// assistant); the tool calls render collapsed by default.
			const calls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];
			return {
				kind: "assistant",
				collapsed: calls.length > 0,
				ts,
				text: typeof entry.text === "string" ? entry.text : "",
				thinking: typeof entry.thinking === "string" ? entry.thinking : undefined,
				toolCalls: calls.map((c) => ({ id: typeof c.id === "string" ? c.id : "", name: typeof c.name === "string" ? c.name : "?", arguments: c.arguments })),
				model: typeof entry.model === "string" ? entry.model : undefined,
				durationMs: typeof entry.durationMs === "number" ? entry.durationMs : undefined,
				stopReason: typeof entry.stopReason === "string" ? entry.stopReason : undefined,
			};
		}
		case "unknown": {
			// `thinking_level_change` / `context_edit` / anything the parser did
			// not map: sniff the raw line for a label, stay collapsed.
			let label = "record";
			let detail = "";
			try {
				const rec = JSON.parse(entry.line);
				if (rec && typeof rec.type === "string") {
					label = rec.type.replaceAll("_", " ");
					if (rec.thinkingLevel !== undefined) detail = `thinking: ${rec.thinkingLevel}`;
					else if (typeof rec.modelId === "string") detail = `${rec.provider ?? ""}/${rec.modelId}`.replace(/^\//, "");
				}
			} catch {
				detail = "unparsable line (never repaired — the tailer's warning is the honest report)";
			}
			return { kind: "collapsed-record", collapsed: true, ts, text: label, detail };
		}
		default:
			return { kind: "collapsed-record", collapsed: true, ts, text: String(entry.kind) };
	}
}

/**
 * The compaction boundary marker positions for the renderer (D9): the index of
 * the **last** `compaction` entry in the branch (everything before it is text
 * the owner was told was summarised away — the app collapses it behind the
 * boundary), or `-1` when the branch has none. Mirrors
 * `compactionBoundaryIndex` in scripts/pi-web/branch.ts.
 */
export function boundaryIndex(entries) {
	const list = Array.isArray(entries) ? entries : [];
	for (let i = list.length - 1; i >= 0; i--) {
		if (list[i] && list[i].kind === "compaction") return i;
	}
	return -1;
}

/**
 * Resolve the visible compaction boundary for a TRANSCRIPT PAYLOAD (D9).
 *
 * The daemon ships `compaction` as an index into the **uncapped** branch while
 * `entries` is `capTail(branch, max)` — so when the branch was clipped the
 * index no longer addresses the served slice. Trust the payload's index only
 * when it lands on an actual compaction entry in the slice; otherwise scan the
 * slice. Returns `{index, beforeWindow}` where `beforeWindow` means the branch
 * HAD a compaction whose marker fell outside the capped payload (the UI shows
 * "compaction happened earlier in the branch" rather than pretending none).
 */
export function boundaryFor(entries, compaction) {
	const list = Array.isArray(entries) ? entries : [];
	if (Number.isInteger(compaction) && compaction >= 0 && compaction < list.length && list[compaction] && list[compaction].kind === "compaction") {
		return { index: compaction, beforeWindow: false };
	}
	const index = boundaryIndex(list);
	if (index >= 0) return { index, beforeWindow: false };
	return { index: -1, beforeWindow: Number.isInteger(compaction) && compaction >= 0 };
}

/**
 * The lazy earlier-entries window over a capped payload (D9 "lazy scroll-up on
 * the capped initial payload"): the tail first, then chunks prepended as the
 * owner scrolls up. Pure arithmetic over indices — the renderer owns the DOM.
 */
export const EARLIER_CHUNK = 40;

/** `{start, total}` for the initial paint: the last `chunk` entries of `total`. */
export function initialWindow(total, chunk = EARLIER_CHUNK) {
	const n = Math.max(0, Number.isFinite(total) ? total : 0);
	const size = Math.max(1, chunk);
	return { start: Math.max(0, n - size), total: n };
}

/** The next window start after revealing one earlier chunk (clamped at 0). */
export function earlierStart(start, chunk = EARLIER_CHUNK) {
	return Math.max(0, Math.max(0, start) - Math.max(1, chunk));
}

// ---------------------------------------------------------------------------
// Questionnaire modal (D6) — detection, parsing, validation, payloads
// ---------------------------------------------------------------------------

/**
 * Parse `arguments.questions[]` defensively — the same shape rules as
 * `questionnaire.ts`'s `parseQuestions` (the options render from THIS structured
 * data, never a terminal scrape): an unusable shape yields `null` (the pane is
 * still owned — pending stays true — but there is nothing renderable to answer).
 */
export function parseQuestions(args) {
	const rec = args && typeof args === "object" && !Array.isArray(args) ? args : null;
	const raw = rec && rec.questions;
	if (!Array.isArray(raw) || raw.length === 0) return null;
	const questions = [];
	for (let i = 0; i < raw.length; i++) {
		const q = raw[i];
		if (!q || typeof q !== "object") return null;
		const id = typeof q.id === "string" && q.id ? q.id : `Q${i + 1}`;
		if (!Array.isArray(q.options)) return null;
		const options = [];
		for (const rawOpt of q.options) {
			if (!rawOpt || typeof rawOpt !== "object") return null;
			const label = typeof rawOpt.label === "string" ? rawOpt.label : undefined;
			if (label === undefined) return null;
			const value = typeof rawOpt.value === "string" ? rawOpt.value : label;
			const description = typeof rawOpt.description === "string" ? rawOpt.description : undefined;
			options.push({ ...(description !== undefined ? { description } : {}), label, value });
		}
		if (options.length === 0) return null;
		const allowOther = q.allowOther !== false; // ask-user's default, spelled once
		const label = typeof q.label === "string" && q.label ? q.label : `Q${i + 1}`;
		const prompt = typeof q.prompt === "string" ? q.prompt : undefined;
		questions.push({ ...(prompt !== undefined ? { prompt } : {}), allowOther, id, label, options });
	}
	return questions;
}

/**
 * Find the pending questionnaire on an active branch (D6, JSONL-primary): the
 * newest `message` entry carrying a `questionnaire` toolCall with **no matching
 * `tool_result`** by `toolCallId` — the same detection `questionnaire.ts` runs
 * server-side. Returns `{toolCallId, questions}` (questions `null` when the
 * arguments are unusable) or `null`.
 */
export function findPendingQuestionnaire(entries) {
	const list = Array.isArray(entries) ? entries : [];
	let pending = null;
	for (const entry of list) {
		if (!entry || entry.kind !== "message" || !Array.isArray(entry.toolCalls)) continue;
		for (const call of entry.toolCalls) {
			if (!call || call.name !== QUESTIONNAIRE_TOOL || typeof call.id !== "string") continue;
			const answered = list.some((e) => e && e.kind === "tool_result" && e.toolCallId === call.id);
			if (!answered) pending = { toolCallId: call.id, questions: parseQuestions(call.arguments) };
		}
	}
	return pending;
}

/**
 * Validate a selection set against the questions — the client mirror of
 * `keys.ts`'s `validateAnswers` (the server re-validates; 422 on mismatch).
 * Every question must be answered (ask-user's `allAnswered()` gate): an option
 * index in range, or free text when the question allows Other.
 *
 * @param questions - from `parseQuestions`.
 * @param answers - `[{option:number} | {other:string}]`, one per question, in order.
 * @returns the first problem as a sentence, or `null` when the set is submittable.
 */
export function validateAnswers(questions, answers) {
	const qs = Array.isArray(questions) ? questions : [];
	const as = Array.isArray(answers) ? answers : [];
	if (qs.length > 1 && as.length !== qs.length) return `allAnswered() gates Enter-on-Submit: ${as.length} answers for ${qs.length} questions`;
	if (qs.length === 1 && as.length !== 1) return `a single question takes exactly one answer, got ${as.length}`;
	for (let i = 0; i < qs.length; i++) {
		const q = qs[i];
		const t = as[i];
		if (!t || typeof t !== "object") return `question ${i} (${q.id}) has no answer`;
		if (typeof t.other === "string") {
			if (!q.allowOther) return `question ${i} (${q.id}) has allowOther:false — no free-text row exists`;
			if (!t.other.trim()) return `question ${i} (${q.id}): the free-text answer is empty`;
		} else if (!Number.isInteger(t.option) || t.option < 0 || t.option >= q.options.length) {
			return `question ${i} (${q.id}): option index ${t.option} is outside 0…${q.options.length - 1}`;
		}
	}
	return null;
}

/**
 * Build the POST /api/answer body's `answers` from the modal's per-question
 * selections: `[{option:i} | {other:"text"}]`, one per question, in order —
 * the daemon hands these to the bridge's frozen keymap (`keys.ts`).
 */
export function answerPayload(questions, selections) {
	const qs = Array.isArray(questions) ? questions : [];
	const sels = Array.isArray(selections) ? selections : [];
	const answers = [];
	for (let i = 0; i < qs.length; i++) {
		const s = sels[i];
		if (s && typeof s.other === "string" && s.other.trim()) answers.push({ other: s.other });
		else if (s && Number.isInteger(s.option)) answers.push({ option: s.option });
	}
	return answers;
}

// ---------------------------------------------------------------------------
// Misc pure helpers
// ---------------------------------------------------------------------------

/** Relative "last activity" text for a tree node (the client-observed status transitions). */
export function formatAgo(timestamp, now) {
	if (!Number.isFinite(timestamp)) return "";
	const seconds = Math.max(0, Math.round(((now ?? Date.now()) - timestamp) / 1000));
	if (seconds < 10) return "just now";
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

/** Shorten a cwd for the tree node (the last two segments; full text stays in the title). */
export function shortCwd(cwd) {
	if (typeof cwd !== "string" || !cwd) return "";
	const parts = cwd.replaceAll("\\", "/").split("/").filter(Boolean);
	return parts.length <= 2 ? cwd : parts.slice(-2).join("/");
}

/** The display name for a pane node: label, then name, then a truncated pane id. */
export function paneLabel(pane) {
	if (!pane) return "";
	if (pane.label) return pane.label;
	if (pane.name) return pane.name;
	return String(pane.pane ?? "").slice(0, 12);
}

// ---------------------------------------------------------------------------
// Markdown & formatting (Phase C) — the pure helpers the DOM builders in
// app.js compose into nodes. DOM-free so `bun test` pins the renderer's whole
// decision surface; app.js builds every node through textContent only.
// ---------------------------------------------------------------------------

/** A fence line: 3+ backticks or tildes, with an optional info string. */
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Split a markdown blob into fenced-code and prose runs, in source order.
 * A fence opens on a line of 3+ backticks or tildes (the rest of the line is
 * the info string — the language tag) and closes on a line of the SAME
 * character at least the opening length with no info string. An unbalanced
 * fence runs to EOF: a half-written block in a streaming reply must still
 * render, and must not swallow the rest of the message.
 *
 * @returns `Array<{kind:"code"; lang:string; text:string} | {kind:"prose"; text:string}>`.
 */
export function splitFences(text) {
	const src = typeof text === "string" ? text : "";
	if (src === "") return [];
	const parts = [];
	let prose = [];
	let code = null; // {char, minLen, lang, lines}
	const flushProse = () => {
		if (prose.length > 0) {
			parts.push({ kind: "prose", text: prose.join("\n") });
			prose = [];
		}
	};
	const flushCode = () => {
		if (code) {
			parts.push({ kind: "code", lang: code.lang, text: code.lines.join("\n") });
			code = null;
		}
	};
	for (const line of src.split("\n")) {
		const m = FENCE_RE.exec(line);
		if (!code && m) {
			flushProse();
			code = { char: m[1][0], minLen: m[1].length, lang: m[2].trim(), lines: [] };
		} else if (code && m && m[1][0] === code.char && m[1].length >= code.minLen && m[2].trim() === "") {
			flushCode();
		} else if (code) {
			code.lines.push(line);
		} else {
			prose.push(line);
		}
	}
	flushProse();
	flushCode(); // unbalanced fence: the code runs to EOF
	return parts;
}

/**
 * The only URL shapes the renderer will ever put in an `href`: absolute
 * http/https/mailto. Everything else — `javascript:`, `data:`, `vbscript:`
 * (scheme-obfuscated variants included: the grammar below rejects them before
 * the URL parser can normalize tabs/newlines away), protocol-relative
 * `//host/path`, relative paths, fragments — is `null`, and the link renders
 * as inert label text.
 */
export function safeUrl(raw) {
	if (typeof raw !== "string") return null;
	const s = raw.trim();
	if (!s || s.startsWith("//")) return null;
	// A scheme must be present before parsing: relative paths, fragments and
	// protocol-relative URLs carry none, and a tab/newline-obfuscated scheme
	// does not match this grammar either — all rejected here, before URL ever
	// sees them.
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return null;
	let url;
	try {
		url = new URL(s);
	} catch {
		return null;
	}
	const proto = url.protocol.toLowerCase();
	return proto === "http:" || proto === "https:" || proto === "mailto:" ? url.href : null;
}

// The inline-token regexes, all STICKY (`y`): inlineTokens matches them at an
// explicit `lastIndex` (the `at` helper below) instead of re-slicing the source
// per character — identical matches, one pass instead of O(n²) slices.
const INLINE_CODE_RE = /(`+)([^`]+)\1(?!`)/y;
const INLINE_IMAGE_RE = /!\[([^\]]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"]*")?\s*\)/y;
const INLINE_LINK_RE = /\[([^\]]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))*)(?:\s+"[^"]*")?\s*\)/y;
const INLINE_BOLD_RE = /(\*\*|__)(?=\S)([\s\S]*?\S)\1/y;
const INLINE_EM_STAR_RE = /\*(?=\S)([^*]*?\S)\*/y;
const INLINE_EM_UNDER_RE = /_(?=\S)([^_]*?\S)_(?!\w)/y;

/**
 * Tokenize one line of inline markdown: code spans, images, links, bold,
 * emphasis, plain text — in that precedence (a code span's content is never
 * re-scanned for markup).
 *
 * `href` is present ONLY when `safeUrl` accepts the target: a link whose URL
 * is refused (`javascript:`, `data:`, …) keeps its token type and label but
 * carries no href, and app.js renders it as inert text — no anchor, no
 * handler. Images follow the same rule and render as their label (alt text,
 * falling back to the URL): this renderer never emits an `<img>`.
 *
 * @returns `Array<{type:"text"|"code"|"bold"|"em"|"link"; text:string; href?:string}>`.
 */
export function inlineTokens(line) {
	const src = typeof line === "string" ? line : "";
	const tokens = [];
	const push = (type, text, href) => {
		const last = tokens[tokens.length - 1];
		if (type === "text" && last && last.type === "text" && href === undefined) last.text += text;
		else tokens.push(href === undefined ? { type, text } : { type, text, href });
	};
	let i = 0;
	let buf = "";
	const flush = () => {
		if (buf) {
			push("text", buf);
			buf = "";
		}
	};
	// Sticky-flag matching at position i — the exact equivalent of the old
	// `RE.exec(src.slice(i))` per character, without the per-character slice.
	const at = (re) => {
		re.lastIndex = i;
		return re.exec(src);
	};

	while (i < src.length) {
		const c = src[i];
		let m;
		if (c === "`" && (m = at(INLINE_CODE_RE))) {
			flush();
			push("code", m[2]);
			i += m[0].length;
		} else if (c === "!" && (m = at(INLINE_IMAGE_RE))) {
			flush();
			push("link", m[1] || m[2], safeUrl(m[2]) ?? undefined);
			i += m[0].length;
		} else if (c === "[" && (m = at(INLINE_LINK_RE))) {
			flush();
			push("link", m[1], safeUrl(m[2]) ?? undefined);
			i += m[0].length;
		} else if ((c === "*" || c === "_") && (m = at(INLINE_BOLD_RE))) {
			flush();
			push("bold", m[2]);
			i += m[0].length;
		} else if (c === "*" && (m = at(INLINE_EM_STAR_RE))) {
			flush();
			push("em", m[1]);
			i += m[0].length;
		} else if (c === "_" && (i === 0 || !/\w/.test(src[i - 1])) && (m = at(INLINE_EM_UNDER_RE))) {
			flush();
			push("em", m[1]);
			i += m[0].length;
		} else {
			buf += c;
			i += 1;
		}
	}
	flush();
	return tokens;
}

/**
 * Split one pipe-table row into trimmed cells. The outer pipes are optional
 * (`a | b` and `| a | b |` are the same row); empty cells are kept, so the
 * column count survives a ragged row.
 */
export function splitRow(line) {
	let s = typeof line === "string" ? line.trim() : "";
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|")) s = s.slice(0, -1);
	return s.split("|").map((cell) => cell.trim());
}

/** True for a pipe-table delimiter row (`| --- | :--: |`), false for content. */
export function isTableRule(line) {
	if (typeof line !== "string") return false;
	const s = line.trim();
	if (!s) return false;
	const body = s.startsWith("|") ? s.slice(1) : s;
	const cells = (body.endsWith("|") ? body.slice(0, -1) : body).split("|");
	return cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/** "4.0" → "4": a meta line reads cleaner without a dead `.0` second. */
function trimTrailingZero(s) {
	return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/**
 * Human duration for meta lines and tool cards: sub-second in ms, under a
 * minute in tenths of a second, then `2m 08s` / `1h 02m`. Anything that is
 * not a finite non-negative number is `""` — a meta line never shows NaN.
 */
export function formatDuration(ms) {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	if (ms < 59_950) return `${trimTrailingZero((ms / 1000).toFixed(1))} s`;
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return `${minutes}m ${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** The one-line preview budget (~120 chars) for tool calls. */
const PREVIEW_MAX = 120;

/**
 * The one-line preview of a tool call: the argument that identifies it —
 * bash's command, a file tool's file (`file`, then `files[0].file`, then
 * `path`), grep/find's pattern, a questionnaire's first question's label —
 * with the first string-ish argument as the fallback. Whitespace is flattened
 * (a preview is one line) and the result truncated at ~120 chars. Missing or
 * unusable arguments give `""`: the preview degrades to silence, never to
 * `undefined`.
 */
export function toolCallPreview(name, args) {
	const rec = args && typeof args === "object" && !Array.isArray(args) ? args : null;
	if (!rec) return "";
	const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
	const tool = typeof name === "string" ? name : "";
	let value;
	if (tool === "bash") {
		value = str(rec.command);
	} else if (tool === "read" || tool === "write" || tool === "edit") {
		const first = Array.isArray(rec.files) && rec.files[0] && typeof rec.files[0] === "object" ? str(rec.files[0].file) : undefined;
		value = str(rec.file) ?? first ?? str(rec.path);
	} else if (tool === "grep" || tool === "find") {
		value = str(rec.pattern);
	} else if (tool === QUESTIONNAIRE_TOOL) {
		const q0 = Array.isArray(rec.questions) && rec.questions[0] && typeof rec.questions[0] === "object" ? rec.questions[0] : undefined;
		value = q0 ? str(q0.label) : undefined;
	}
	if (value === undefined) {
		for (const v of Object.values(rec)) {
			if (typeof v === "string" && v.trim()) {
				value = v.trim();
				break;
			}
			if (typeof v === "number" && Number.isFinite(v)) {
				value = String(v);
				break;
			}
		}
	}
	if (value === undefined) return "";
	const flat = value.replace(/\s+/g, " ");
	return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX)}…` : flat;
}

// ---------------------------------------------------------------------------
// Tool cards (Phase D) — pairing results to calls, and unified-diff parsing
// ---------------------------------------------------------------------------

/**
 * Pair the payload's tool results to the calls that issued them: one entry
 * per `tool_result` whose `toolCallId` matches a tool-call id carried by an
 * assistant message in `entries` (`toolCalls: [{id, …}]`).
 *
 * The map deliberately holds ONLY the paired results, so its misses ARE the
 * orphan signal: a result whose id matches no call in the slice — or that
 * carries no id at all — is absent, and the renderer draws those as their own
 * row. A call whose result is absent renders pending. On a duplicate id the
 * first result wins (the JSONL branch carries one result per call; a
 * duplicate would be a replay, and the first is the settled one).
 *
 * @param entries - the transcript payload's entries — the whole array, not
 *   the rendered window: a call can sit outside the window while its result
 *   is inside it.
 * @returns Map<toolCallId, tool_result entry>.
 */
export function pairToolResults(entries) {
	const list = Array.isArray(entries) ? entries : [];
	const callIds = new Set();
	for (const entry of list) {
		if (entry && entry.kind === "message" && Array.isArray(entry.toolCalls)) {
			for (const c of entry.toolCalls) {
				if (c && typeof c.id === "string" && c.id) callIds.add(c.id);
			}
		}
	}
	const paired = new Map();
	for (const entry of list) {
		if (!entry || entry.kind !== "tool_result") continue;
		const id = typeof entry.toolCallId === "string" ? entry.toolCallId : "";
		if (!id || !callIds.has(id)) continue;
		if (!paired.has(id)) paired.set(id, entry);
	}
	return paired;
}

/** One diff line's mark, per the reference's PatchTextView classification. */
function diffMarkOf(line) {
	if (line.startsWith("@@")) return "@@";
	if (line.startsWith("+") && !line.startsWith("+++")) return "+";
	if (line.startsWith("-") && !line.startsWith("---")) return "-";
	return " ";
}

/**
 * Parse a unified diff into marked lines for the renderer: each line keeps
 * its text verbatim (marker included) and gains a `mark` — `"@@"` for a hunk
 * header, `"+"`/`"-"` for added/removed lines (the `+++`/`---` file headers
 * are context), `" "` for everything else. An empty string — or anything
 * that is not a string — is no lines at all; a trailing newline is a
 * terminator, not a final empty line.
 *
 * @returns Array<{mark:"+"|"-"|" "|"@@"; text:string}>.
 */
export function splitDiffLines(text) {
	if (typeof text !== "string" || text === "") return [];
	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines.map((line) => ({ mark: diffMarkOf(line), text: line }));
}

/**
 * The identity key of a payload entry: its `id` when it carries one (the
 * parser keeps the JSONL record's id), else kind+ts. Two arrays whose keys
 * agree position-by-position are the same branch; any disagreement — a head
 * eviction under the 200-cap, a compaction rewrite, a same-length edit —
 * means the DOM no longer matches the data at its indices.
 */
function entryKeyOf(entry) {
	if (!entry || typeof entry !== "object") return "?";
	if (typeof entry.id === "string" && entry.id) return `id:${entry.id}`;
	return `${typeof entry.kind === "string" ? entry.kind : "?"}:${typeof entry.ts === "string" ? entry.ts : "?"}`;
}

/**
 * Append-or-rebuild for a transcript refetch (Phase C step 18 — the render
 * cost trap: 200 entries re-rendered per SSE frame otherwise).
 *
 * `prev` is the entries array the previous paint drew from, `next` the new
 * payload's entries, `start` the window start BOTH paints used — app.js
 * clears its node cache whenever the window moves, so an append is only ever
 * offered for an unmoved window. Append is allowed exactly when `next` is a
 * pure tail-extension of `prev`: never shorter, and every previous entry
 * still at its index by key.
 *
 * @returns `{mode:"append"; from:number}` — `from` is the index into `next`
 *   where the new entries begin (`next.length` when nothing grew: a
 *   zero-entry append is a no-op paint, not a rebuild) — or `{mode:"rebuild"}`.
 */
export function transcriptAppend(prev, next, start) {
	if (!Array.isArray(prev) || !Array.isArray(next)) return { mode: "rebuild" };
	if (!Number.isInteger(start) || start < 0) return { mode: "rebuild" };
	if (next.length < prev.length) return { mode: "rebuild" };
	for (let i = 0; i < prev.length; i++) {
		if (entryKeyOf(prev[i]) !== entryKeyOf(next[i])) return { mode: "rebuild" };
	}
	return { mode: "append", from: prev.length };
}

// ---------------------------------------------------------------------------
// Theme (Phase B) — the 13 palettes of themes.css, resolved without a DOM
// ---------------------------------------------------------------------------

/**
 * The 13 theme ids themes.css defines, in picker order. "auto" is NOT one of
 * them: it is the absence of a choice, resolved by `resolveTheme` — and by the
 * pre-paint script in index.html, which cannot import this module and restates
 * the list verbatim.
 */
export const THEME_IDS = [
	"light",
	"dark",
	"mist",
	"rose",
	"pine",
	"sand",
	"slate",
	"dusk",
	"lilac",
	"ember",
	"contrast-light",
	"contrast-dark",
	"zenburn",
];

/**
 * The subset that renders dark. themes.css hangs the lighter status colours
 * (--danger/--warning/--success) on `html.dark`, so whoever applies a theme
 * must toggle that class — this list is its single source.
 */
export const THEME_DARK_IDS = ["dark", "pine", "slate", "dusk", "ember", "contrast-dark", "zenburn"];

/** The localStorage key, namespaced like pi-web.selected / pi-web.show-subagents. */
export const THEME_KEY = "pi-web.theme";

/**
 * A stored preference is only ever one of the 13 ids — anything else (empty,
 * "auto", case variants, CSS/HTML-injection-ish strings, non-strings) is
 * `null`, and callers fall back to "auto".
 */
export function validateThemeId(value) {
	return typeof value === "string" && THEME_IDS.includes(value) ? value : null;
}

/**
 * Resolve a preference to a concrete theme: "auto" (and every unknown) follows
 * the OS; a valid id passes through untouched.
 */
export function resolveTheme(pref, prefersDark) {
	const id = validateThemeId(pref);
	if (id) return id;
	return prefersDark ? "dark" : "light";
}

/** Each theme's --bg, for <meta name="theme-color">. */
const THEME_META_COLORS = {
	light: "#ffffff",
	dark: "#1a1a1a",
	mist: "#f4f8f7",
	rose: "#fcf7f8",
	pine: "#19201f",
	sand: "#faf6ee",
	slate: "#161b26",
	dusk: "#1e1a24",
	lilac: "#f8f6fc",
	ember: "#1f1a16",
	"contrast-light": "#ffffff",
	"contrast-dark": "#000000",
	zenburn: "#3f3f3f",
};

/** The hex for <meta name="theme-color">; an unknown theme gets the dark default. */
export function themeMetaColor(theme) {
	return Object.hasOwn(THEME_META_COLORS, theme) ? THEME_META_COLORS[theme] : "#1a1a1a";
}