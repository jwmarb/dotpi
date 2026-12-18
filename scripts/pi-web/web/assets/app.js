/**
 * app.js — the F2 SPA's shell: fetch/SSE wiring + DOM rendering on top of the
 * pure reducers in view-model.js. No framework, no build step: this file is
 * served verbatim at `/assets/app.js` (the F1 server's static set is exactly
 * `/`, `/index.html`, `/assets/*`).
 *
 * Contract notes (all verified against scripts/pi-web/{http,daemon}.ts):
 *
 *   - Auth is the HttpOnly cookie the `/api/enroll` exchange sets. Any `/api/*`
 *     401 (including the EventSource failing its handshake) opens the enroll
 *     sheet; a successful exchange re-bootstraps. The token never touches JS.
 *   - SSE rides `EventSource('/api/events')`: same-origin cookies go
 *     automatically, and the browser's auto-reconnect replays `Last-Event-ID`
 *     through the daemon's ring — no manual reconnect, no missed frames.
 *   - **The routes F1 ships** are prompt / answer / cancel / abort / model / thinking /
 *     session/start / session/stop. The matrix carries `steer` and `forceClose` with
 *     **no HTTP route** (verified: `CONTROL_ROUTES` in http.ts). The UI is honest
 *     about it: Steer renders disabled with that reason, and force-close uses stop's
 *     `force:true`. The questionnaire's Cancel is its own verb (#7/D6): one `esc` →
 *     `cancelled:true` via /api/cancel — NOT the stop pipeline, which would terminate
 *     a healthy session to cancel one questionnaire. No 404s, no fake affordances.
 *   - Every control call renders the server's refusal verbatim (`refusalText`):
 *     409 `{error:"control-not-allowed", control, reason}`, 422
 *     `{error:<code>, reason}`. One toast per failure.
 *   - All payload data reaches the DOM through `textContent` — the transcript,
 *     labels, and reasons are untrusted strings, and this file has no
 *     raw-HTML sink for a reason.
 *
 * @module scripts/pi-web/web/assets/app
 */
import * as VM from "./view-model.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
	panes: {}, // paneId -> payload pane (sessions) + client stamps (lastActivity)
	selected: localStorage.getItem("pi-web.selected") || "",
	dirtyPanes: [],
	lastEventId: undefined,
	connected: false,
};

const ui = {
	grouped: { parents: [], orphans: [] },
	transcript: null, // {session, entries, compaction, pending} | null
	transcriptLoading: false,
	transcriptError: "",
	qOpenFor: new Set(), // `${paneId}::${toolCallId}` — the modal auto-opens once per questionnaire
	gateOpen: false,
	busyCalls: new Set(), // control names in flight (anti-double-tap)
	transcriptStart: undefined, // lazy earlier-entries window start (D9)
	keepScroll: undefined, // scroll preservation across a reveal
	transcriptNodes: new Map(), // Phase C: entry key → rendered node, reused across rebuilds
	transcriptNodesScope: "", // the `${session}|${start}` the node cache belongs to
	transcriptEntryNodes: new Map(), // payload index → the node drawn for it; the append path's in-place repaints key off this
	transcriptEntryKeys: new Map(), // payload index → the transcriptNodes key that node is cached under (retire exactly this key)
	transcriptShown: null, // Phase C: what the DOM currently shows (the append guard)
	orphansOpen: false, // the one collapsible orphans group (D3)
	sseAbort: undefined, // AbortController for the SSE reader loop
};

let refreshTimer = 0;
let transcriptTimer = 0;

const $ = (id) => document.getElementById(id);

/** Tiny DOM builder. Text always via textContent — payload strings are untrusted. */
function el(tag, props = {}, kids = []) {
	const n = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") n.className = v;
		else if (k === "text") n.textContent = v;
		else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
		else n.setAttribute(k, v === true ? "" : String(v));
	}
	for (const kid of [].concat(kids)) {
		if (kid === null || kid === undefined || kid === false) continue;
		n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
	}
	return n;
}

// ---------------------------------------------------------------------------
// The API surface (routes exactly as http.ts ships them)
// ---------------------------------------------------------------------------

async function api(path, body) {
	const res = await fetch(path, {
		method: body ? "POST" : "GET",
		credentials: "same-origin",
		headers: body ? { "content-type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	let payload = null;
	try {
		payload = await res.json();
	} catch {
		payload = null;
	}
	if (res.status === 401) openGate();
	return { status: res.status, payload };
}

async function control(route, body, btn) {
	if (ui.busyCalls.has(route)) return null; // one in-flight call per control
	ui.busyCalls.add(route);
	if (btn) btn.classList.add("busy");
	try {
		const { status, payload } = await api(route, body);
		if (status === 200) {
			toast(`${route} ok`, "info");
			scheduleRefresh(300);
			return payload;
		}
		toast(VM.refusalText(payload));
		scheduleRefresh(0); // the refusal means our matrix is stale — re-read it
		return null;
	} catch (err) {
		toast(`network error: ${String(err && err.message ? err.message : err)}`);
		return null;
	} finally {
		ui.busyCalls.delete(route);
		if (btn) btn.classList.remove("busy");
	}
}

// ---------------------------------------------------------------------------
// Boot + refresh loop (SSE-primary; a 30 s poll covers a wedged stream)
// ---------------------------------------------------------------------------

async function fetchSessions() {
	const { status, payload } = await api("/api/sessions");
	if (status !== 200 || !payload || !Array.isArray(payload.panes)) return;
	const next = {};
	for (const pane of payload.panes) {
		const prev = state.panes[pane.pane];
		next[pane.pane] = { ...pane, ...(prev && prev.lastActivity ? { lastActivity: prev.lastActivity } : {}) };
	}
	state.panes = next;
	state.dirtyPanes = [];
	if (state.selected && !next[state.selected]) {
		state.selected = "";
		localStorage.removeItem("pi-web.selected");
		ui.transcript = null;
	}
	render();
}

function scheduleRefresh(ms = 600) {
	clearTimeout(refreshTimer);
	refreshTimer = setTimeout(async () => {
		await fetchSessions();
		if (state.selected) scheduleTranscript(0);
	}, ms);
}

function scheduleTranscript(ms = 600) {
	clearTimeout(transcriptTimer);
	transcriptTimer = setTimeout(fetchTranscript, ms);
}

async function fetchTranscript() {
	const pane = state.panes[state.selected];
	if (!pane) return;
	// First paint shows the loading line; a refetch over an already-visible
	// transcript keeps it on screen (no flicker) and lets the incremental
	// render path run.
	if (!ui.transcript) {
		ui.transcriptLoading = true;
		ui.transcriptError = "";
		renderTranscript();
	}
	const key = pane.sessionPath || pane.pane;
	const { status, payload } = await api(`/api/transcript?session=${encodeURIComponent(key)}`);
	ui.transcriptLoading = false;
	if (status !== 200 || !payload || payload.error) {
		ui.transcript = null;
		ui.transcriptError = status === 401 ? "sign-in required" : `transcript unavailable (${VM.refusalText(payload)})`;
		renderTranscript();
		return;
	}
	const prevSession = ui.transcript && ui.transcript.session;
	ui.transcript = payload;
	// Re-window from the tail only for a DIFFERENT session's payload: an
	// append-driven refetch of the same session keeps its window — that is what
	// lets renderTranscript take the incremental path, and it keeps a
	// "Load earlier" window from collapsing under the next SSE frame.
	if (prevSession !== payload.session) ui.transcriptStart = undefined;
	renderTranscript();
	maybeOpenQuestionnaire();
}

// ---------------------------------------------------------------------------
// SSE — fetch-based reader: explicit backoff + Last-Event-ID replay (D9 ring)
// ---------------------------------------------------------------------------

let sseStarted = false;

function connectEvents() {
	if (sseStarted) return;
	sseStarted = true;
	const conn = $("conn");
	const setConn = (text, cls) => {
		conn.textContent = text;
		conn.className = `conn ${cls}`;
	};

	const loop = async () => {
		let backoff = 1000;
		for (;;) {
			try {
				const headers = {};
				if (state.lastEventId !== undefined) headers["last-event-id"] = String(state.lastEventId);
				const res = await fetch("/api/events", { headers, credentials: "same-origin", signal: ui.sseAbort?.signal });
				if (res.status === 401) {
					openGate();
					throw new Error("unauthorized");
				}
				if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
				state.connected = true;
				setConn("live", "live");
				backoff = 1000;
				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buf = "";
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					const { frames, rest } = VM.parseSSE(buf);
					buf = rest;
					for (const frame of frames) {
						const before = state.dirtyPanes.length;
						Object.assign(state, VM.applyEvent(state, frame));
						render();
						if (state.dirtyPanes.length > before) {
							scheduleRefresh();
							if (state.selected && state.dirtyPanes.includes(state.selected)) scheduleTranscript();
						}
					}
				}
				throw new Error("stream closed");
			} catch (err) {
				state.connected = false;
				setConn("reconnecting…", "down");
				await new Promise((r) => setTimeout(r, backoff));
				backoff = Math.min(backoff * 2, 30_000);
			}
		}
	};
	loop();
}

// ---------------------------------------------------------------------------
// Rendering — tree (D3), tabs (D1), bell (D1), transcript (D9), composer (D10)
// ---------------------------------------------------------------------------

function render() {
	ui.grouped = VM.orderTree(VM.groupSessions(Object.values(state.panes)));
	renderBell();
	renderTree();
	renderTabs();
	renderComposer();
	renderSurfaces();
	if (ui.transcript) renderTranscript();
}

function renderBell() {
	const badge = VM.badgeCount(ui.grouped);
	const bell = $("bell");
	const count = $("bell-count");
	count.hidden = badge === 0;
	count.textContent = String(badge);
	bell.classList.toggle("urgent", badge > 0);
	bell.setAttribute("aria-label", badge > 0 ? `${badge} session${badge > 1 ? "s" : ""} waiting for you` : "No sessions waiting");
	document.title = VM.documentTitle(badge);
	$("favicon").setAttribute("href", VM.faviconDataUri(badge));
	renderBellMenu(badge);
}

function renderBellMenu(badge) {
	const menu = $("bell-menu");
	menu.replaceChildren();
	if (badge === 0) {
		menu.append(el("div", { class: "bell-item muted", text: "Nothing is waiting for you." }));
		return;
	}
	for (const entry of VM.attentionList(ui.grouped)) {
		const via = entry.via === "self" ? "a questionnaire is open" : `${entry.pendingChildren} subagent${entry.pendingChildren > 1 ? "s" : ""} waiting`;
		menu.append(
			el(
				"button",
				{
					class: "bell-item",
					role: "menuitem",
					type: "button",
					onclick: () => {
						selectPane(entry.pane.pane);
						toggleBell(false);
					},
				},
				[el("span", { class: "name", text: VM.paneLabel(entry.pane) }), el("span", { class: "via", text: via })],
			),
		);
	}
}

function renderTree() {
	const tree = $("tree");
	tree.replaceChildren();
	if (ui.grouped.parents.length === 0 && ui.grouped.orphans.length === 0) {
		tree.append(el("p", { class: "muted", style: "padding:12px", text: "No sessions yet." }));
		return;
	}
	const showSubagents = VM.parseSubagentsToggle(localStorage.getItem(VM.SUBAGENTS_TOGGLE_KEY));
	const subagentCount = ui.grouped.parents.reduce((n, node) => n + node.children.length, 0);
	if (subagentCount > 0) {
		const toggle = el("input", { type: "checkbox", checked: showSubagents });
		toggle.addEventListener("change", () => {
			localStorage.setItem(VM.SUBAGENTS_TOGGLE_KEY, VM.serializeSubagentsToggle(toggle.checked));
			renderTree();
		});
		tree.append(el("label", { class: "tree-subagents-toggle" }, [toggle, el("span", { text: ` Show subagents (${subagentCount})` })]));
	}
	for (const node of ui.grouped.parents) {
		tree.append(rowFor(node.pane, false));
		if (node.children.length > 0) {
			if (showSubagents) {
				for (const child of node.children) tree.append(rowFor(child, true));
			} else {
				const pendingCount = node.children.filter((c) => c.pending === true).length;
				tree.append(
					el(
						"button",
						{
							type: "button",
							class: `tree-chip${pendingCount > 0 ? " pending" : ""}`,
							"aria-label": `Show ${node.children.length} subagent${node.children.length > 1 ? "s" : ""} of ${VM.paneLabel(node.pane)}`,
							onclick: () => {
								localStorage.setItem(VM.SUBAGENTS_TOGGLE_KEY, VM.serializeSubagentsToggle(true));
								renderTree();
							},
						},
						[el("span", { text: `▸ ${node.children.length} subagent${node.children.length > 1 ? "s" : ""}` }), pendingCount > 0 ? el("span", { class: "chip-wait", text: `${pendingCount} waiting for your answer` }) : null],
					),
				);
			}
		}
	}
	if (ui.grouped.orphans.length > 0) {
		const details = el("details", { class: "tree-orphans" });
		if (ui.orphansOpen) details.open = true;
		details.addEventListener("toggle", () => {
			ui.orphansOpen = details.open;
		});
		details.append(el("summary", { class: "tree-group", text: `Orphans (${ui.grouped.orphans.length})` }));
		for (const pane of ui.grouped.orphans) details.append(rowFor(pane, true));
		tree.append(details);
	}
}
function rowFor(pane, isChild) {
	const pending = pane.pending === true;
	const dot = el("span", { class: `dot ${pending ? "pending" : pane.status || "unknown"}`, "aria-hidden": "true" });
	const meta = el("span", { class: "meta" }, [
		el("span", { class: "name", text: VM.paneLabel(pane) }),
		pending
			? el("span", { class: "chip-wait", text: "waiting for your answer" })
			: pane.cwd
				? el("span", { class: "cwd", title: pane.cwd, text: VM.shortCwd(pane.cwd) })
				: null,
	]);
	const ago = el("span", { class: "ago", text: pending ? "waiting" : VM.formatAgo(pane.lastActivity) });
	return el(
		"button",
		{
			type: "button",
			class: `tree-row${isChild ? " child" : ""}${pending ? " pending" : ""}`,
			"aria-current": state.selected === pane.pane ? "true" : null,
			"aria-label": `${VM.paneLabel(pane)} — ${pending ? "questionnaire open" : pane.status}`,
			onclick: () => selectPane(pane.pane),
		},
		[dot, meta, ago],
	);
}

function renderTabs() {
	const bar = $("tabbar");
	bar.replaceChildren();
	const tpl = $("tab-tpl");
	// D1: the selected pane's group — the parent and its children — bell-first.
	const group = [];
	for (const node of ui.grouped.parents) {
		if (node.pane.pane === state.selected || node.children.some((c) => c.pane === state.selected)) {
			group.push(node.pane, ...node.children);
			break;
		}
	}
	const inOrphans = ui.grouped.orphans.find((p) => p.pane === state.selected);
	if (group.length === 0 && inOrphans) group.push(...ui.grouped.orphans);
	bar.hidden = group.length <= 1;
	const sorted = [...group].sort((a, b) => Number(b.pending === true) - Number(a.pending === true));
	for (const pane of sorted) {
		const tab = tpl.content.firstElementChild.cloneNode(true);
		tab.querySelector("[data-label]").textContent = VM.paneLabel(pane);
		const dot = tab.querySelector("[data-dot]");
		dot.className = `dot ${pane.pending === true ? "pending" : pane.status || "unknown"}`;
		tab.setAttribute("aria-selected", state.selected === pane.pane ? "true" : "false");
		tab.addEventListener("click", () => selectPane(pane.pane));
		bar.append(tab);
	}
}

/** Auto-scroll slack (px): "at the bottom" means within this of the end. */
const SCROLL_BOTTOM_SLOP = 24;

function renderTranscript() {
	const box = $("transcript");
	// Remember whether the owner was at the bottom BEFORE the DOM is touched:
	// a streaming refetch pins the scroll only in that case, and a reader in
	// the middle of history is never yanked back to the tail.
	const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= SCROLL_BOTTOM_SLOP;
	// An early return replaces the box with a state line — whatever the DOM
	// showed before is gone, so the append guard must forget it.
	const showStateLine = (node) => {
		ui.transcriptShown = null;
		box.replaceChildren();
		box.append(node);
	};
	if (!state.selected) {
		showStateLine(el("p", { class: "muted", text: "Select a session." }));
		return;
	}
	if (ui.transcriptLoading) {
		showStateLine(el("p", { class: "muted", text: "Loading…" }));
		return;
	}
	if (ui.transcriptError) {
		showStateLine(el("p", { class: "muted", text: ui.transcriptError }));
		return;
	}
	const t = ui.transcript;
	if (!t) {
		showStateLine(el("p", { class: "muted", text: "No transcript for this pane yet." }));
		return;
	}
	const entries = Array.isArray(t.entries) ? t.entries : [];
	const total = entries.length;
	if (total === 0) {
		showStateLine(el("p", { class: "muted", text: "Empty transcript." }));
		return;
	}
	const { index: cut, beforeWindow } = VM.boundaryFor(entries, t.compaction);
	let start = Number.isInteger(ui.transcriptStart) && ui.transcriptStart >= 0 && ui.transcriptStart <= total ? ui.transcriptStart : VM.initialWindow(total).start;
	if (cut >= 0 && cut < start) start = cut; // never hide the boundary behind the window
	ui.transcriptStart = start;

	// Phase D pairing: index the payload's tool results by toolCallId (the
	// whole array, not the window — a call can sit outside the rendered slice
	// while its result is inside it), and mark the calls whose card this paint
	// actually draws: a window that opens between a call and its result leaves
	// the earlier call without a card here, so its result must still render
	// standalone rather than vanish as "consumed".
	const results = VM.pairToolResults(entries);
	const carded = new Set();
	for (let i = start; i < entries.length; i++) {
		const e = entries[i];
		if (e && e.kind === "message" && Array.isArray(e.toolCalls)) {
			for (const c of e.toolCalls) if (c && typeof c.id === "string" && c.id) carded.add(c.id);
		}
	}
	const ctx = { results, carded };

	// The node cache is scoped to one (session, window): a moved window or a
	// changed session means the cached nodes belong to a different list.
	const scope = `${typeof t.session === "string" ? t.session : ""}|${start}`;
	if (ui.transcriptNodesScope !== scope) {
		ui.transcriptNodes.clear();
		ui.transcriptEntryNodes.clear(); // the index → node map dies with the cache
		ui.transcriptEntryKeys.clear();
		ui.transcriptNodesScope = scope;
	}

	// Phase C step 18 — the incremental path. When the previous paint drew
	// this same pane/session over the same window and the same boundary, and
	// the new payload is a pure tail-extension of it, paint only the new tail.
	// The alternative — rebuilding every visible entry on every SSE frame — is
	// the performance trap this guards.
	const shown = ui.transcriptShown;
	if (shown && shown.pane === state.selected && shown.session === t.session && shown.start === start && shown.cut === cut && shown.beforeWindow === beforeWindow && ui.keepScroll === undefined) {
		const verdict = VM.transcriptAppend(shown.entries, entries, start);
		if (verdict.mode === "append") {
			for (let i = verdict.from; i < entries.length; i++) {
				appendEntryNode(box, entries, i, ctx);
				// A tool_result appended for a call this window already painted
				// repaints that card in place — pending → done. The result itself
				// draws nothing: the card IS its row.
				repaintPairedCard(entries, i, ctx, start);
			}
			ui.transcriptShown = { pane: state.selected, session: t.session, entries, start, cut, beforeWindow };
			if (atBottom) requestAnimationFrame(() => {
				box.scrollTop = box.scrollHeight;
			});
			return;
		}
	}

	ui.transcriptEntryNodes.clear(); // the full paint redraws every window index — resync the map
	ui.transcriptEntryKeys.clear();
	box.replaceChildren();
	if (start > 0) {
		const more = start;
		box.append(
			el("button", {
				type: "button",
				class: "btn ghost load-earlier",
				text: `Load earlier entries (${more} more in this payload)`,
				onclick: () => {
					const keep = box.scrollHeight - box.scrollTop;
					ui.transcriptStart = VM.earlierStart(ui.transcriptStart);
					ui.keepScroll = keep;
					renderTranscript();
				},
			}),
		);
	}
	if (beforeWindow) {
		box.append(el("div", { class: "muted", text: "context was compacted earlier in this branch — that boundary is outside the loaded payload." }));
	}
	if (cut >= 0) {
		const pre = entries.slice(start, cut);
		if (pre.length > 0) {
			const preBody = el("div", { class: "body" });
			for (let i = start; i < cut; i++) appendEntryNode(preBody, entries, i, ctx);
			box.append(el("details", { class: "collapse" }, [el("summary", { text: `${pre.length} earlier entries — before the last compaction` }), preBody]));
		}
		const c = entries[cut];
		box.append(el("div", { class: "boundary", role: "separator", "aria-label": "compaction boundary" }, [el("span", { text: `context compacted${c && c.tokensBefore ? ` · ${c.tokensBefore} tokens before` : ""}` })]));
	}
	for (let i = cut >= 0 ? cut + 1 : start; i < entries.length; i++) appendEntryNode(box, entries, i, ctx);
	ui.transcriptShown = { pane: state.selected, session: t.session, entries, start, cut, beforeWindow };
	if (ui.keepScroll !== undefined) {
		const keep = ui.keepScroll;
		ui.keepScroll = undefined;
		requestAnimationFrame(() => {
			box.scrollTop = box.scrollHeight - keep;
		});
	} else if (atBottom) {
		requestAnimationFrame(() => {
			box.scrollTop = box.scrollHeight;
		});
	}
	// Otherwise the owner is reading history: leave the scroll where it is.
}

// ---------------------------------------------------------------------------
// Markdown rendering (Phase C) — DOM builders over the pure view-model
// helpers. Every text node is built through el()/textContent: there is no
// raw-HTML sink anywhere in this file, so payload strings can never become
// markup.
// ---------------------------------------------------------------------------

const MD_HEADING_RE = /^(#{1,6})\s+(.*)$/;
const MD_HR_RE = /^\s{0,3}((?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const MD_BULLET_RE = /^[*+-]\s+(.*)$/;
const MD_ORDERED_RE = /^\d{1,9}[.)]\s+(.*)$/;
const MD_QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const MD_TASK_RE = /^\[([ xX])\]\s+(.*)$/;

/** view-model inline tokens → DOM nodes. An href comes only from safeUrl. */
function inlineSpans(line) {
	const nodes = [];
	for (const tok of VM.inlineTokens(line)) {
		if (tok.type === "code") nodes.push(el("code", { class: "md-inline-code", text: tok.text }));
		else if (tok.type === "bold") nodes.push(el("strong", { text: tok.text }));
		else if (tok.type === "em") nodes.push(el("em", { text: tok.text }));
		else if (tok.type === "link" && tok.href) nodes.push(el("a", { href: tok.href, target: "_blank", rel: "noopener noreferrer", text: tok.text }));
		else nodes.push(document.createTextNode(tok.text)); // plain text — and unsafe links: inert label, no anchor
	}
	return nodes;
}

/** One pipe table inside its scrollable frame. */
function tableNode(headerLine, bodyLines) {
	const headRow = el("tr", {}, VM.splitRow(headerLine).map((cell) => el("th", { dir: "auto" }, inlineSpans(cell))));
	const table = el("table", {}, [el("thead", {}, [headRow])]);
	if (bodyLines.length > 0) {
		const tbody = el("tbody");
		for (const line of bodyLines) {
			tbody.append(el("tr", {}, VM.splitRow(line).map((cell) => el("td", { dir: "auto" }, inlineSpans(cell)))));
		}
		table.append(tbody);
	}
	return el("div", { class: "md-table-wrap" }, [table]);
}

/**
 * The block grammar over one prose run: headings, one-level lists (task items
 * as drawn spans, never inputs), blockquote, pipe tables, hr, paragraphs.
 * Every text-carrying block gets dir="auto", so RTL prose reads correctly
 * without the renderer guessing.
 */
function proseBlockNodes(text) {
	const lines = text.split("\n");
	const nodes = [];
	let para = [];
	const flushPara = () => {
		if (para.length === 0) return;
		nodes.push(el("p", { dir: "auto" }, inlineSpans(para.join("\n"))));
		para = [];
	};
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (!line.trim()) {
			flushPara();
			i++;
			continue;
		}
		const heading = MD_HEADING_RE.exec(line);
		if (heading) {
			flushPara();
			nodes.push(el(`h${heading[1].length}`, { dir: "auto" }, inlineSpans(heading[2])));
			i++;
			continue;
		}
		if (MD_HR_RE.test(line)) {
			flushPara();
			nodes.push(el("hr"));
			i++;
			continue;
		}
		// A pipe table: a row whose next line is the delimiter rule.
		if (line.includes("|") && i + 1 < lines.length && VM.isTableRule(lines[i + 1])) {
			flushPara();
			const headerLine = line;
			i += 2;
			const body = [];
			while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
				body.push(lines[i]);
				i++;
			}
			nodes.push(tableNode(headerLine, body));
			continue;
		}
		const quote = MD_QUOTE_RE.exec(line);
		if (quote) {
			flushPara();
			const inner = [quote[1]];
			i++;
			while (i < lines.length) {
				const next = MD_QUOTE_RE.exec(lines[i]);
				if (!next) break;
				inner.push(next[1]);
				i++;
			}
			nodes.push(el("blockquote", {}, [el("p", { dir: "auto" }, inlineSpans(inner.join("\n")))]));
			continue;
		}
		const bullet = MD_BULLET_RE.exec(line);
		const ordered = MD_ORDERED_RE.exec(line);
		if (bullet || ordered) {
			flushPara();
			const items = [];
			let anyTask = false;
			while (i < lines.length) {
				const m = bullet ? MD_BULLET_RE.exec(lines[i]) : MD_ORDERED_RE.exec(lines[i]);
				if (!m) break; // a different marker type ends the list
				const task = MD_TASK_RE.exec(m[1]);
				const kids = [];
				if (task) {
					anyTask = true;
					const done = task[1] !== " ";
					kids.push(el("span", { class: `task-check${done ? " done" : ""}`, text: done ? "✓" : "" }));
					kids.push(...inlineSpans(task[2]));
				} else {
					kids.push(...inlineSpans(m[1]));
				}
				items.push(el("li", { dir: "auto" }, kids));
				i++;
			}
			nodes.push(el(bullet ? "ul" : "ol", anyTask ? { class: "md-task-list" } : {}, items));
			continue;
		}
		para.push(line);
		i++;
	}
	flushPara();
	return nodes;
}

/**
 * Render markdown text into nodes: fences first (as code blocks), then the
 * block grammar over each prose run.
 * Images render as link labels (see inlineTokens): this never emits an <img>.
 */
function markdownNode(text) {
	const frag = document.createDocumentFragment();
	for (const part of VM.splitFences(typeof text === "string" ? text : "")) {
		if (part.kind === "code") {
			frag.append(codeBlockNode(part.lang, part.text));
			continue;
		}
		for (const node of proseBlockNodes(part.text)) {
			frag.append(node);
		}
	}
	return frag;
}

/**
 * A fenced code block: a header (language + Copy) over a wrapping <pre>. The
 * Copy button is OMITTED when the platform has no navigator.clipboard — a
 * button that cannot work is worse than none — and is a real <button>, so it
 * is Tab-reachable and never hover-gated.
 */
function codeBlockNode(lang, source) {
	const head = el("div", { class: "codeblock-head" });
	head.append(el("span", { class: "codeblock-lang", text: lang || "text" }));
	if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
		const btn = el("button", { class: "codeblock-copy", type: "button", text: "Copy", "aria-label": "Copy code to clipboard" });
		const flash = (label) => {
			btn.textContent = label;
			setTimeout(() => {
				btn.textContent = "Copy";
			}, 1500);
		};
		btn.addEventListener("click", () => {
			navigator.clipboard.writeText(source).then(() => flash("Copied"), () => flash("Copy failed"));
		});
		head.append(btn);
	}
	return el("div", { class: "codeblock" }, [head, el("pre", { class: "codeblock-body" }, [el("code", { text: source })])]);
}

/**
 * A payload ts to a short local time ("HH:MM"): the meta line is a glance, not
 * a log. Anything Date cannot parse stays the raw string — an odd ts still
 * shows something honest.
 */
function shortTime(ts) {
	const date = new Date(ts);
	if (Number.isNaN(date.getTime())) return ts;
	const pad = (n) => String(n).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The 11px dim meta line under a message: model · duration · tool-call count
 * · timestamp. Every piece is optional; the line is omitted entirely when
 * there is nothing to say.
 */
function metaLine(d) {
	const bits = [];
	if (d.model) bits.push(d.model);
	const dur = VM.formatDuration(d.durationMs);
	if (dur) bits.push(dur);
	const calls = Array.isArray(d.toolCalls) ? d.toolCalls.length : 0;
	if (calls > 0) bits.push(`${calls} tool call${calls > 1 ? "s" : ""}`);
	if (d.ts) bits.push(shortTime(d.ts));
	if (bits.length === 0) return null;
	return el("div", { class: "entry-meta", text: bits.join(" · ") });
}

// ---------------------------------------------------------------------------
// Tool cards, thinking blocks, diff lines (Phase D) — the reference's
// MessageView vocabulary in vanilla DOM: a <details> card per tool call,
// state-tinted by whether its result has arrived. Every node goes through
// el()/textContent: payload strings never become markup.
// ---------------------------------------------------------------------------

/** The first ~80 chars of a thinking block, one line, for the collapsed summary. */
function thinkingPreview(text) {
	const flat = String(text).replace(/\s+/g, " ").trim();
	return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

/**
 * A thinking block: collapsed by default, its summary the reference's
 * one-liner — `thinking · <first ~80 chars>` plus the turn's duration when
 * there is one — and its body the thinking text rendered as markdown.
 */
function thinkingNode(d) {
	const preview = thinkingPreview(d.thinking);
	const dur = VM.formatDuration(d.durationMs);
	const summary = el("summary", {
		"aria-label": `thinking: ${preview || "…"}`,
		"aria-expanded": "false",
	}, [
		el("span", { class: "thinking-label", text: "thinking" }),
		preview ? el("span", { class: "thinking-preview", dir: "auto", text: `· ${preview}` }) : null,
		dur ? el("span", { class: "thinking-dur", text: `· ${dur}` }) : null,
		el("span", { class: "thinking-chev", "aria-hidden": "true", text: "▾" }),
	]);
	const node = el("details", { class: "thinking" }, [summary, el("div", { class: "md" }, [markdownNode(d.thinking)])]);
	node.addEventListener("toggle", () => summary.setAttribute("aria-expanded", node.open ? "true" : "false"));
	return node;
}

/**
 * A unified diff as marked lines (VM.splitDiffLines), coloured per mark by
 * components.css: added/removed tinted with --diff-added-bg/--diff-removed-bg
 * and --success/--danger, hunk headers with the accent, context plain. An
 * empty diff is no block at all.
 */
function diffNode(diffText) {
	const lines = VM.splitDiffLines(diffText);
	if (lines.length === 0) return null;
	const markClass = { "+": "added", "-": "removed", "@@": "hunk", " ": "context" };
	return el("div", { class: "diff" }, lines.map((l) => el("div", { class: `diff-line ${markClass[l.mark]}`, text: l.text || "\u00a0" })));
}

/**
 * One tool call as a card (the reference's ToolCallBlock header in vanilla
 * DOM): a <details> whose summary is the tool name — tinted by state — its
 * one-line argument preview, the result's duration, and a chevron; whose body
 * is the pretty-printed arguments, the result text (with a truncation note),
 * and the diff lines when the result carries one.
 *
 * `result` is the paired tool_result entry (VM.pairToolResults) or undefined:
 * undefined renders data-state="pending" — the reference draws a call neutral
 * until its result lands — isError true renders "error", else "done".
 */
function toolCardNode(call, result) {
	const d = result ? VM.describeEntry(result) : null;
	const state = d ? (d.isError === true ? "error" : "done") : "pending";
	const preview = VM.toolCallPreview(call.name, call.arguments);
	const dur = d ? VM.formatDuration(d.durationMs) : "";
	const summary = el("summary", {
		"aria-label": `tool call ${call.name}${preview ? `: ${preview}` : ""} — ${state === "pending" ? "running" : state === "error" ? "failed" : "completed"}`,
		"aria-expanded": "false",
	}, [
		el("span", { class: "toolcard-name", text: call.name }),
		preview ? el("span", { class: "toolcard-preview", dir: "auto", text: preview }) : null,
		dur ? el("span", { class: "toolcard-dur", text: dur }) : null,
		el("span", { class: "toolcard-chev", "aria-hidden": "true", text: "▾" }),
	]);
	const body = [];
	const args = safeJson(call.arguments, 2);
	if (args) body.push(el("pre", { class: "toolcard-args", text: args }));
	if (d) {
		if (d.resultText) body.push(el("pre", { class: "toolcard-result", text: d.resultText }));
		if (d.contentTruncated) body.push(el("div", { class: "toolcard-note", text: "output truncated" }));
		const diff = diffNode(d.diff);
		if (diff) body.push(diff);
	}
	const card = el("details", { class: "toolcard", "data-state": state }, [summary, ...body]);
	card.addEventListener("toggle", () => summary.setAttribute("aria-expanded", card.open ? "true" : "false"));
	return card;
}

/**
 * The node-cache key: the entry's id when it carries one, else index+ts. An
 * assistant entry with tool calls folds in WHICH of its calls have their
 * result paired: a tool_result arriving on the append path flips a card from
 * pending to done, so that entry must miss the cache and repaint — while
 * every other entry keeps its cached node.
 */
function transcriptNodeKey(entry, i, ctx) {
	const id = entry && typeof entry === "object" && typeof entry.id === "string" ? entry.id : "";
	const base = id || `${i}:${entry ? entry.ts : ""}`;
	if (ctx && entry && entry.kind === "message" && Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0) {
		const paired = entry.toolCalls.map((c) => (ctx.results.has(c && typeof c.id === "string" ? c.id : "") ? "1" : "0")).join("");
		return `${base}|${paired}`;
	}
	return base;
}

/**
 * Render one payload entry — or reuse its cached node — and append it. An
 * entry that renders nothing (an assistant turn with no prose, thinking, and
 * no tool calls; a tool_result consumed by a card) is skipped and not cached:
 * a null node is not a node.
 * Every drawn node is also recorded in
 * ui.transcriptEntryNodes by payload index, so the append path can replace a
 * paired tool card's node in place when its result lands.
 */
function appendEntryNode(box, entries, i, ctx) {
	const key = transcriptNodeKey(entries[i], i, ctx);
	let node = ui.transcriptNodes.get(key);
	if (!node) {
		node = entryNode(entries[i], ctx);
		if (!node) return;
		ui.transcriptNodes.set(key, node);
	}
	box.append(node);
	ui.transcriptEntryNodes.set(i, node); // index → node: repaintPairedCard replaces a card in place
	ui.transcriptEntryKeys.set(i, key); // the exact cache key it was stored under — the repaint retires this one
}

/**
 * The append path's pairing half: a newly appended tool_result whose call
 * already drew a card repaints that card IN PLACE — pending → done. Without
 * this the card would stay "pending" forever: appendEntryNode only paints the
 * new indices, and the result itself is consumed by the card (entryNode
 * returns null for it), so nothing on screen would change when it lands.
 *
 * The card's node key folds the pairing (transcriptNodeKey), so the stale key
 * — the one the pending node is cached under — is deleted and the rebuilt node
 * cached under the new one; the old DOM node is replaced via replaceWith and
 * the index → node map follows it. Several results in one batch each repaint
 * their own card; a second result for an already-repaired call simply repaints
 * it again with the fuller pairing.
 */
function repaintPairedCard(entries, resultIndex, ctx, start) {
	const entry = entries[resultIndex];
	if (!entry || entry.kind !== "tool_result") return;
	const id = typeof entry.toolCallId === "string" ? entry.toolCallId : "";
	if (!id || !ctx.carded.has(id)) return; // an orphan result renders its own row instead
	// The call's assistant entry sits inside the rendered window — carded is
	// built from exactly [start, entries.length) — so the scan always finds it.
	let j = -1;
	for (let k = start; k < resultIndex; k++) {
		const cand = entries[k];
		if (cand && cand.kind === "message" && Array.isArray(cand.toolCalls) && cand.toolCalls.some((c) => c && c.id === id)) {
			j = k;
			break;
		}
	}
	if (j < 0) return;
	const oldNode = ui.transcriptEntryNodes.get(j);
	if (!oldNode) return; // the call drew no node in this window — nothing to repaint
	// Retire the key the node was ACTUALLY cached under (index → key). Removing
	// just this id from the pairing map would miss the key when two results for
	// the same entry land in one batch (the other slot is already "1" there), so
	// the recorded key is the only reliable retirement. Same-batch call+result:
	// the card was appended already-paired, so old === new and nothing swaps.
	const oldKey = ui.transcriptEntryKeys.get(j);
	const newKey = transcriptNodeKey(entries[j], j, ctx);
	if (oldKey !== undefined && oldKey === newKey) return;
	const newNode = entryNode(entries[j], ctx);
	if (!newNode) return; // defensive: an entry with tool calls always draws a node
	// A repaint must not throw away what the reader was looking at: an open
	// tool card stays open, and focus inside the entry is put back.
	restoreOpenCards(oldNode, newNode);
	const hadFocus = containsActive(oldNode);
	if (oldKey !== undefined) ui.transcriptNodes.delete(oldKey);
	ui.transcriptNodes.set(newKey, newNode);
	ui.transcriptEntryKeys.set(j, newKey);
	ui.transcriptEntryNodes.set(j, newNode);
	oldNode.replaceWith(newNode);
	if (hadFocus) focusFirstControl(newNode);
}

/** Every .toolcard <details> under a node, in document order (a child walk — no querySelector dependency). */
function toolCardsUnder(node) {
	const out = [];
	const walk = (n) => {
		for (const c of (n && n.children) || []) {
			if (c && c.classList && c.classList.contains("toolcard")) out.push(c);
			walk(c);
		}
	};
	walk(node);
	return out;
}

/** Carry each open tool card's state across a card repaint (same order — same entry). */
function restoreOpenCards(oldNode, newNode) {
	const before = toolCardsUnder(oldNode);
	const after = toolCardsUnder(newNode);
	for (let k = 0; k < Math.min(before.length, after.length); k++) {
		if (before[k].open) after[k].open = true;
	}
}

/** Was focus inside this node? (real DOM only — the shim has no activeElement) */
function containsActive(node) {
	const active = typeof document !== "undefined" ? document.activeElement : null;
	return !!active && active !== document.body && typeof node.contains === "function" && node.contains(active);
}

/** Put focus back on the repainted entry's first summary/control. */
function focusFirstControl(node) {
	if (!node || typeof node.querySelector !== "function") return;
	const target = node.querySelector("summary, button, a[href], [tabindex]");
	if (target && typeof target.focus === "function") target.focus();
}

function entryNode(entry, ctx) {
	const d = VM.describeEntry(entry);
	switch (d.kind) {
		case "boundary":
			return el("div", { class: "boundary" }, [el("span", { text: d.text })]);
		case "user":
			// User text is plain: pre-wrap, NO markdown pass (matches the
			// reference's user bubble — a pasted `#` is a `#`, not a heading).
			return el("div", { class: "entry user" }, [el("div", { class: "body", dir: "auto", text: d.text }), metaLine(d)]);
		case "assistant": {
			const calls = d.toolCalls || [];
			const meta = metaLine(d);
			const prose = d.text ? el("div", { class: "md" }, [markdownNode(d.text)]) : null;
			// Phase D: thinking collapses into its own block, and every tool
			// call becomes a card paired with its tool_result from the payload
			// (VM.pairToolResults) — a call whose result has not arrived yet
			// draws pending, the reference's neutral pre-result state.
			const thinking = d.thinking ? thinkingNode(d) : null;
			const cards = calls.map((c) => toolCardNode(c, ctx && ctx.results ? ctx.results.get(c.id) : undefined));
			// An assistant turn with neither prose, thinking, nor calls renders
			// nothing (or the meta line alone when there is a timestamp to show).
			if (!prose && !thinking && cards.length === 0) return meta;
			return el("div", { class: "entry assistant" }, [meta, thinking, prose, ...cards].filter(Boolean));
		}
		case "tool-result": {
			// A result whose call drew a card in this paint is consumed by it —
			// the card IS the row now. Orphans (no matching call in the payload,
			// or the matching call sits before the rendered window) still render
			// their own row — named, with the result text and an error flag, so
			// the row is never an empty shell.
			if (ctx && typeof d.toolCallId === "string" && ctx.results.has(d.toolCallId) && ctx.carded.has(d.toolCallId)) return null;
			const label = [d.toolName, d.resultText].filter((s) => typeof s === "string" && s.length > 0).join(" — ");
			return el("details", { class: "collapse entry" }, [
				el("summary", { text: `tool result${d.toolName ? ` · ${d.toolName}` : ""}${typeof d.durationMs === "number" ? ` · ${VM.formatDuration(d.durationMs)}` : ""}${d.isError === true ? " · error" : ""}` }),
				el("div", { class: "body", dir: "auto", text: label || d.toolCallId || "" }),
			]);
		}
		case "system":
			return el("details", { class: "collapse entry" }, [el("summary", { text: "system" }), el("div", { class: "body", text: d.text })]);
		case "model":
			return el("div", { class: "entry model" }, [el("div", { class: "body", text: `model → ${d.text}` })]);
		case "session":
			return el("div", { class: "entry session" }, [el("div", { class: "body", text: `session${d.cwd ? ` · ${d.cwd}` : ""}` })]);
		case "custom":
			return el("details", { class: "collapse entry" }, [el("summary", { text: d.text }), el("div", { class: "body", text: d.detail || "" })]);
		default:
			return el("details", { class: "collapse entry" }, [el("summary", { text: d.text }), el("div", { class: "body", text: d.detail || safeJson(entry) })]);
	}
}

function renderSurfaces() {
	const pane = state.panes[state.selected];
	const chip = VM.busyChip(pane);
	const busyChip = $("busy-chip");
	busyChip.hidden = !chip;
	busyChip.className = `busy-chip${chip && chip.kind === "terminal" ? " terminal" : ""}`;
	busyChip.replaceChildren();
	if (chip) {
		busyChip.append(el("span", { text: chip.text }));
	}
	const depth = pane && pane.busy && Number(pane.busy.queueDepth) > 0 ? Number(pane.busy.queueDepth) : 0;
	const strip = $("queue-strip");
	strip.hidden = depth === 0;
	strip.replaceChildren();
	if (depth > 0) strip.append(el("span", {}, [el("b", { text: String(depth) }), document.createTextNode(depth === 1 ? " prompt queued — it lands when the pane frees." : " prompts queued — they land when the pane frees.")]));
}

function renderComposer() {
	const pane = state.panes[state.selected];
	const v = pane ? VM.controlViews(pane) : null;
	const prompt = $("prompt");
	const enabled = !!v && v.composer.enabled;
	prompt.disabled = !enabled;
	prompt.placeholder = !pane ? "Select a session" : enabled ? "Message" : v.composer.reason;
	setBtn("btn-send", enabled, v ? v.composer.reason : "select a session first");
	// Steer: the matrix carries the control; F1 ships no /api/steer route. The
	// button renders the honest union of the two verdicts, never a fake 404.
	setBtn("btn-steer", false, "the F1 API ships no /api/steer route");
	setBtn("btn-abort", !!v && v.abort.enabled, v ? v.abort.reason : "select a session first");
	setBtn("btn-model", !!v && v.model.enabled, v ? v.model.reason : "select a session first");
	setBtn("btn-thinking", !!v && v.thinking.enabled, v ? v.thinking.reason : "select a session first");
	setBtn("btn-more", !!pane, "select a session first");
}

function setBtn(id, enabled, reason) {
	const b = $(id);
	b.disabled = !enabled;
	b.title = enabled ? "" : reason;
}

// ---------------------------------------------------------------------------
// Selection + tree drawer
// ---------------------------------------------------------------------------

function selectPane(paneId) {
	if (state.selected === paneId) return;
	state.selected = paneId;
	localStorage.setItem("pi-web.selected", paneId);
	ui.transcript = null;
	ui.transcriptError = "";
	ui.transcriptShown = null; // the DOM no longer shows the previous pane's entries
	ui.transcriptNodes.clear(); // node keys are per session — never reuse across panes
	ui.transcriptEntryNodes.clear(); // the index → node map dies with the cache
	ui.transcriptEntryKeys.clear();
	ui.transcriptNodesScope = "";
	closeTree();
	render();
	fetchTranscript();
}

function openTree() {
	if (window.matchMedia("(min-width: 768px)").matches) return;
	$("tree-panel").classList.add("open");
	$("tree-panel").removeAttribute("inert");
	$("tree-scrim").hidden = false;
	$("tree-toggle").setAttribute("aria-expanded", "true");
}
function closeTree() {
	$("tree-panel").classList.remove("open");
	if (!window.matchMedia("(min-width: 768px)").matches) $("tree-panel").setAttribute("inert", "");
	$("tree-scrim").hidden = true;
	$("tree-toggle").setAttribute("aria-expanded", "false");
}

/* The HTML ships the panel inert — the mobile drawer must not trap Tab while
   closed — but ≥768px shows it as a permanent rail, where inert would make
   the tree (and the theme picker in its head) unreachable. Keep the attribute
   in step with the viewport instead. */
const wideScreen = window.matchMedia("(min-width: 768px)");
function syncTreeInert() {
	const panel = $("tree-panel");
	if (wideScreen.matches) panel.removeAttribute("inert");
	else if (!panel.classList.contains("open")) panel.setAttribute("inert", "");
}
wideScreen.addEventListener("change", syncTreeInert);
syncTreeInert();

function toggleBell(force) {
	const menu = $("bell-menu");
	const open = force !== undefined ? force : menu.hidden;
	menu.hidden = !open;
	$("bell").setAttribute("aria-expanded", open ? "true" : "false");
}

// ---------------------------------------------------------------------------
// The questionnaire modal (D6)
// ---------------------------------------------------------------------------

function pendingFromTranscript() {
	const t = ui.transcript;
	if (!t || !Array.isArray(t.entries)) return null;
	return VM.findPendingQuestionnaire(t.entries);
}

function maybeOpenQuestionnaire() {
	const paneId = state.selected;
	if (!paneId || $("q-modal").open) return;
	const found = pendingFromTranscript();
	if (!found) return;
	const key = `${paneId}::${found.toolCallId}`;
	if (ui.qOpenFor.has(key)) return;
	ui.qOpenFor.add(key);
	if (!found.questions) {
		toast("a questionnaire is open with unusable arguments — the terminal shows what the web UI cannot render");
		return;
	}
	openQuestionnaire(found);
}

function openQuestionnaire(found) {
	const body = $("q-body");
	body.replaceChildren();
	const selections = [];
	const name = `q-${Date.now()}`;
	found.questions.forEach((q, qi) => {
		const sel = { option: -1, other: "" };
		selections.push(sel);
		const options = el("div", { class: "q-options" });
		const markSelected = () => {
			[...options.children].forEach((child, i) => child.classList.toggle("selected", sel.option === i));
		};
		q.options.forEach((opt, oi) => {
			const input = el("input", { type: "radio", name, value: String(oi) });
			const option = el(
				"label",
				{ class: "q-option" },
				[input, el("span", {}, [el("span", { class: "q-opt-label", text: opt.label }), opt.description ? el("span", { class: "q-opt-desc", text: ` — ${opt.description}` }) : null])],
			);
			input.addEventListener("change", () => {
				sel.option = oi;
				sel.other = "";
				otherInput.value = "";
				markSelected(qi);
			});
			options.append(option);
		});
		let otherInput = el("input", { type: "text", placeholder: "Other…", "aria-label": `Free-text answer for ${q.label}` });
		if (q.allowOther) {
			otherInput.addEventListener("input", () => {
				sel.other = otherInput.value;
				if (otherInput.value.trim()) {
					sel.option = -1;
					options.querySelectorAll("input").forEach((i) => (i.checked = false));
				}
				markSelected(qi);
			});
		}
		const qEl = el("fieldset", { class: "q-question", style: "border:none;padding:0;margin:14px 0" }, [
			el("legend", { class: "q-label", text: `${q.id}. ${q.label}` }),
			q.prompt ? el("p", { class: "q-prompt", text: q.prompt }) : null,
			options,
			q.allowOther ? el("div", { class: "q-other-row" }, [otherInput]) : null,
		]);
		body.append(qEl);
	});

	$("q-error").hidden = true;
	$("q-submit").disabled = false;
	const modal = $("q-modal");
	modal.dataset.pane = state.selected;
	// #6 (D6 fail-loud): the daemon latches a pane's modal DISABLED once a
	// delivery went unproven (a blind re-send is the C6/C7/C1b corruption
	// class). The latch rides the sessions row, so a reload/re-render opens
	// the modal already disabled instead of offering taps the server would
	// refuse.
	const row = state.panes[state.selected];
	if (row && row.modalDisabled === true) {
		$("q-submit").disabled = true;
		$("q-error").textContent = "a previous answer to this pane's questionnaire went unproven — the modal is disabled; answer at the terminal.";
		$("q-error").hidden = false;
	}
	modal.showModal();
	$("q-form").onsubmit = async (ev) => {
		ev.preventDefault();
		const answers = VM.answerPayload(found.questions, selections);
		const problem = VM.validateAnswers(found.questions, answers);
		const err = $("q-error");
		if (problem) {
			err.textContent = problem;
			err.hidden = false;
			return;
		}
		err.hidden = true;
		const { status, payload } = await api("/api/answer", { pane: modal.dataset.pane, answers });
		if (status === 200) {
			modal.close();
			toast("answer delivered", "info");
			scheduleRefresh(200);
			scheduleTranscript(600);
		} else {
			// The server's 422/409 sentence, verbatim, inside the modal.
			const unproven = payload && (payload.error === "unproven" || payload.error === "modal-disabled");
			if (unproven) {
				// D6 fail-loud: an unproven delivery latches the modal DISABLED. Never
				// blind-retry; the owner must answer at the terminal (or reopen).
				$("q-submit").disabled = true;
				err.textContent = `${VM.refusalText(payload)} — the modal is disabled; answer at the terminal.`;
			} else {
				err.textContent = VM.refusalText(payload);
			}
			err.hidden = false;
		}
	};
}

/**
 * The questionnaire's Cancel (#7): /api/cancel → the daemon's bridge sends ONE
 * `esc` — ask-user's cancel, which submits `cancelled:true` (the measured D6
 * verb, spikes §Step 4 C4). Behind its own confirm (D6). It is NOT the stop
 * pipeline: that would terminate a healthy session and discard an in-flight
 * turn to cancel one questionnaire.
 */
$("q-cancel-btn").addEventListener("click", () => {
	const modal = $("q-modal");
	const pane = modal.dataset.pane;
	modal.close();
	openConfirm(
		"Cancel the questionnaire?",
		"Sends Esc — ask-user's cancel: the questionnaire submits cancelled:true. The session keeps running; only this questionnaire is cancelled.",
		"Cancel questionnaire",
		async () => {
			await control("/api/cancel", { pane }, null);
		},
	);
});

// ---------------------------------------------------------------------------
// Confirm sheet (D5)
// ---------------------------------------------------------------------------

let confirmHandler = null;

function openConfirm(title, detail, yesLabel, onYes) {
	$("confirm-title").textContent = title;
	$("confirm-detail").textContent = detail;
	$("confirm-yes").textContent = yesLabel;
	confirmHandler = onYes;
	$("confirm-sheet").showModal();
}

$("confirm-form").addEventListener("submit", (ev) => {
	ev.preventDefault();
	const h = confirmHandler;
	confirmHandler = null;
	$("confirm-sheet").close();
	if (h) h();
});
$("confirm-no").addEventListener("click", () => {
	confirmHandler = null;
	$("confirm-sheet").close();
});

// ---------------------------------------------------------------------------
// Enrollment gate
// ---------------------------------------------------------------------------

function openGate() {
	if (ui.gateOpen) return;
	ui.gateOpen = true;
	$("gate-error").hidden = true;
	$("gate").showModal();
	$("gate-code").focus();
}

$("gate-form").addEventListener("submit", async (ev) => {
	ev.preventDefault();
	const code = $("gate-code").value.trim();
	const err = $("gate-error");
	if (!code) return;
	const { status, payload } = await api("/api/enroll", { code });
	if (status === 200) {
		ui.gateOpen = false;
		$("gate").close();
		$("gate-code").value = "";
		toast("enrolled", "info");
		await fetchSessions();
		connectEvents();
		return;
	}
	err.textContent = VM.refusalText(payload);
	err.hidden = false;
});
$("gate-later").addEventListener("click", () => {
	ui.gateOpen = false;
	$("gate").close();
});

// ---------------------------------------------------------------------------
// Composer + sheet wiring
// ---------------------------------------------------------------------------

const promptBox = $("prompt");

function promptText() {
	return promptBox.value.trim();
}

async function sendPrompt() {
	const text = promptText();
	if (!text || !state.selected) return;
	const ok = await control("/api/prompt", { pane: state.selected, text }, $("btn-send"));
	if (ok) {
		promptBox.value = "";
		autogrow();
	}
}

$("btn-send").addEventListener("click", () => sendPrompt());

promptBox.addEventListener("keydown", (ev) => {
	// Phase E: Enter sends only on a fine pointer (mouse/trackpad). On touch,
	// Enter is an ordinary key and inserts a newline — the on-screen keyboard
	// has no send-on-Enter convention, and a stray tap must not fire the
	// prompt. Shift+Enter never sends, on any pointer.
	if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && window.matchMedia("(pointer: fine)").matches) {
		ev.preventDefault();
		sendPrompt();
	}
});

promptBox.addEventListener("input", autogrow);
function autogrow() {
	promptBox.style.height = "auto";
	promptBox.style.height = `${Math.min(promptBox.scrollHeight, window.innerHeight * 0.4)}px`;
}

$("btn-abort").addEventListener("click", () => {
	if (!state.selected) return;
	openConfirm("Abort this run?", "Esc lands on the pane once, the server-side way (the run's cancelled flag is not guaranteed — D5).", "Abort", () => control("/api/abort", { pane: state.selected }, $("btn-abort")));
});

$("btn-steer").addEventListener("click", () => toast("no /api/steer route ships in F1"));

$("btn-model").addEventListener("click", () => openPick("Set model", "provider/modelId (the daemon sends it verbatim to model_set)", "model", async (value) => control("/api/model", { pane: state.selected, model: value }, $("btn-model"))));

$("btn-thinking").addEventListener("click", () => openPick("Set thinking level", "herdr's level string, e.g. off|minimal|low|medium|high|xhigh|max", "level", async (value) => control("/api/thinking", { pane: state.selected, level: value }, $("btn-thinking"))));

function openPick(title, detail, label, onSubmit) {
	$("pick-title").textContent = title;
	$("pick-detail").textContent = detail;
	$("pick-label").textContent = label;
	$("pick-input").value = "";
	$("pick-current").textContent = "current: the sessions payload carries no model/thinking field";
	$("pick-error").hidden = true;
	$("pick-sheet").showModal();
	$("pick-input").focus();
	$("pick-form").onsubmit = async (ev) => {
		ev.preventDefault();
		const value = $("pick-input").value.trim();
		if (!value) return;
		const ok = await onSubmit(value);
		if (ok) $("pick-sheet").close();
		else {
			$("pick-error").textContent = "the call was refused — see the toast";
			$("pick-error").hidden = false;
		}
	};
}
$("pick-cancel").addEventListener("click", () => $("pick-sheet").close());

// ⋯ — start / stop / force-close / diagnostics
$("btn-more").addEventListener("click", (ev) => {
	const pane = state.panes[state.selected];
	if (!pane) return;
	const v = VM.controlViews(pane);
	const sheet = el("dialog", { class: "sheet", "aria-labelledby": "more-title" });
	const form = el("form", { method: "dialog" }, [el("h2", { id: "more-title", text: VM.paneLabel(pane) })]);
	form.append(
		el("div", { class: "sheet-actions" }, [
			btnIn("btn primary", "New session", () => $("start-sheet").showModal()),
			btnIn("btn danger", "Stop session", () => {
				const go = () => control("/api/session/stop", { pane: pane.pane, confirmed: true }, null);
				if (v.stop.needsConfirm) openConfirm("Stop this session?", "D5: a working session opens this confirm first. The drain pipeline begins with Esc.", "Stop", go);
				else go();
			}),
		]),
	);
	form.append(
		el("div", { class: "sheet-actions" }, [
			btnIn("btn", "Force close", v.forceClose.enabled ? () => openConfirm("Force-close this pane?", "force:true — the session is closed without the drain pipeline (D5: never auto-fires).", "Force close", () => control("/api/session/stop", { pane: pane.pane, confirmed: true, force: true }, null)) : null, v.forceClose.reason),
			btnIn("btn ghost", "Diagnostics", () => openDiagnostics(pane, v)),
		]),
	);
	form.append(el("div", { class: "sheet-actions" }, [btnIn("btn", "Close", () => sheet.close())]));
	sheet.append(form);
	document.body.append(sheet);
	sheet.showModal();
	sheet.addEventListener("close", () => sheet.remove());
});

function btnIn(className, text, onclick, title) {
	return el("button", { class: className, type: "button", disabled: !onclick, title: title || "", onclick: onclick || undefined, text });
}

function openDiagnostics(pane, v) {
	const body = $("debug-body");
	body.replaceChildren();
	const rows = [
		["pane", pane.pane],
		["status", pane.status],
		["pending", String(pane.pending === true)],
		["busy", JSON.stringify(pane.busy)],
		["cwd", pane.cwd || "—"],
		["sessionPath", pane.sessionPath || "—"],
		["last activity", VM.formatAgo(pane.lastActivity) || "—"],
	];
	for (const [name, d] of Object.entries(v.raw)) rows.push([`control:${name}`, `${d.enabled ? "allowed" : "refused"} — ${d.reason}`]);
	const table = el("table", { class: "debug-table" });
	for (const [k, val] of rows) table.append(el("tr", {}, [el("td", { text: k }), el("td", { text: val })]));
	body.append(table);
	$("debug-sheet").showModal();
}
$("debug-cancel").addEventListener("click", () => $("debug-sheet").close());

$("start-cancel").addEventListener("click", () => $("start-sheet").close());
$("start-form").addEventListener("submit", async (ev) => {
	ev.preventDefault();
	const project = $("start-project").value.trim();
	const cwd = $("start-cwd").value.trim();
	const firstPrompt = $("start-prompt").value.trim();
	const err = $("start-error");
	if (!project || !cwd) {
		err.textContent = "project and cwd are both required";
		err.hidden = false;
		return;
	}
	const body = { project, cwd, ...(firstPrompt ? { firstPrompt } : {}) };
	const ok = await control("/api/session/start", body, $("start-submit"));
	if (ok) {
		$("start-sheet").close();
		$("start-project").value = "";
		$("start-cwd").value = "";
		$("start-prompt").value = "";
	} else {
		err.textContent = "the call was refused — see the toast";
		err.hidden = false;
	}
});

// ---------------------------------------------------------------------------
// Toasts — one visible line per failure, the server's reason verbatim
// ---------------------------------------------------------------------------

function toast(text, kind) {
	const box = $("toasts");
	const node = el("div", { class: `toast${kind === "info" ? " info" : ""}`, text });
	box.append(node);
	setTimeout(() => node.remove(), kind === "info" ? 2500 : 6000);
	while (box.children.length > 3) box.firstElementChild.remove();
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

function safeJson(value, indent) {
	try {
		return JSON.stringify(value, null, indent) ?? "";
	} catch {
		return "[unserialisable]";
	}
}

// Topbar + drawer events
$("tree-toggle").addEventListener("click", () => ($("tree-panel").classList.contains("open") ? closeTree() : openTree()));
$("tree-close").addEventListener("click", closeTree);
$("tree-scrim").addEventListener("click", closeTree);
$("bell").addEventListener("click", () => toggleBell());
document.addEventListener("click", (ev) => {
	if (!ev.target.closest(".bell-wrap")) toggleBell(false);
});
document.addEventListener("keydown", (ev) => {
	if (ev.key === "Escape" && !$("bell-menu").hidden) toggleBell(false);
});

// ---------------------------------------------------------------------------
// QR enrollment bootstrap (#5)
// ---------------------------------------------------------------------------

/**
 * The printed URL carries the one-time code in the hash (`#enroll=<code>`).
 * The phone that scans the QR must exchange the code for the cookie and
 * STRIP it — the code is a credential and the URL is history
 * (docs/pi-web.md §3). Without this the scan lands on an empty gate, and the
 * code stays in the URL.
 */
async function enrollFromHash() {
	const match = /^#enroll=(.+)$/.exec(location.hash);
	if (!match) return;
	let code;
	try {
		code = decodeURIComponent(match[1]);
	} catch {
		code = match[1];
	}
	// Strip FIRST: a credential must not sit in the URL/history, and a failed
	// exchange must not leave it there either (the code is single-use anyway).
	history.replaceState(null, "", location.pathname + location.search);
	let result;
	try {
		result = await api("/api/enroll", { code });
	} catch {
		// A NETWORK-level failure (fetch rejects — the daemon is down, the link
		// is not up yet) must not take boot() down with it: the boot IIFE would
		// reject before connectEvents() ever ran, leaving a dead page with no
		// gate and no stream. Open the gate and carry on — the owner signs in by
		// hand, and everything works once the daemon answers.
		openGate();
		return;
	}
	const { status, payload } = result;
	if (status === 200) {
		toast("enrolled", "info");
		return;
	}
	// A refused code: api() already opened the gate on the 401 — put the
	// server's reason in it rather than leaving a silently empty form.
	openGate();
	const err = $("gate-error");
	err.textContent = VM.refusalText(payload);
	err.hidden = false;
}

// ---------------------------------------------------------------------------
// Theme (Phase B) — resolve the saved palette, apply it, keep the picker synced
// ---------------------------------------------------------------------------

/** Human labels for the picker; "auto" is the reference's System entry. */
const THEME_LABELS = {
	light: "Light",
	dark: "Dark",
	mist: "Mist",
	rose: "Rose",
	pine: "Pine",
	sand: "Sand",
	slate: "Slate",
	dusk: "Dusk",
	lilac: "Lilac",
	ember: "Ember",
	"contrast-light": "Contrast (light)",
	"contrast-dark": "Contrast (dark)",
	zenburn: "Zenburn",
};

/** The stored preference, or "auto" when absent or not one of the 13 ids. */
function currentThemePref() {
	try {
		return VM.validateThemeId(localStorage.getItem(VM.THEME_KEY)) ?? "auto";
	} catch {
		return "auto"; // storage blocked: run on the OS preference, persist nothing
	}
}

/**
 * Apply `pref` ("auto" or a theme id): resolve it against the OS, paint it,
 * persist the preference, and sync the theme-color meta and the picker.
 */
function applyTheme(pref) {
	const theme = VM.resolveTheme(pref, window.matchMedia("(prefers-color-scheme: dark)").matches);
	document.documentElement.dataset.theme = theme;
	document.documentElement.classList.toggle("dark", VM.THEME_DARK_IDS.includes(theme));
	try {
		localStorage.setItem(VM.THEME_KEY, pref);
	} catch {
		// Storage blocked (private mode): the theme applies for this page; it
		// just does not survive reload — the pre-paint script falls back to auto.
	}
	const meta = document.querySelector('meta[name="theme-color"]');
	if (meta) meta.setAttribute("content", VM.themeMetaColor(theme));
	const select = $("theme-select");
	if (select && select.value !== pref) select.value = pref;
}

/** Initial resolve + the OS-flip listener while the preference is "auto". */
function initTheme() {
	applyTheme(currentThemePref());
	// One listener, re-reading storage on every OS flip: an explicit theme
	// picked later wins, "auto" keeps following the OS.
	window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
		if (currentThemePref() === "auto") applyTheme("auto");
	});
}

/** The picker: a native <select> in the tree head — keyboard-operable for free. */
function buildThemePicker() {
	const select = el("select", {
		id: "theme-select",
		class: "theme-select",
		"aria-label": "Color theme",
		onchange: () => applyTheme(select.value),
	});
	select.append(el("option", { value: "auto", text: "System (auto)" }));
	for (const id of VM.THEME_IDS) select.append(el("option", { value: id, text: THEME_LABELS[id] }));
	document.querySelector(".tree-head").append(select);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

(async function boot() {
	buildThemePicker(); // before applyTheme, so the picker exists to be synced
	initTheme();
	await enrollFromHash(); // the QR bootstrap: exchange #enroll= and strip the hash
	await fetchSessions();
	connectEvents();
	setInterval(fetchSessions, 30_000); // SSE-primary; this only catches a wedged stream
	if (state.selected) fetchTranscript();
})();
