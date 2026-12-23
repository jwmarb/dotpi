/**
 * transcript-view.js — the SPA transcript's paint seam: every DOM builder the
 * transcript needs, the node cache that lets an append repaint in place, and
 * the two paint modes (full rebuild / incremental append).
 *
 * Split out of app.js so the shell keeps one owner for fetch, SSE, and timers
 * while the paint rules live here. No-build: this file is served verbatim at
 * `/assets/transcript-view.js` and imports only its sibling view-model.js —
 * never TypeScript, never a generated bundle.
 *
 * Ownership (all of it PRIVATE to the factory — nothing leaks through the
 * paint options or the return value):
 *   - the lazy earlier-entries window `start`,
 *   - the scroll offset a reveal must restore (`keepScroll`),
 *   - the three node caches and the shown-entry append guard.
 * app.js hands a payload in and gets back only which mode ran.
 *
 * The two modes, deliberately different:
 *   - A FULL REBUILD clears the node cache, so every row is a fresh node: open
 *     tool cards come back closed and focus inside the box is dropped. A moved
 *     window or a changed session rebuilds; so does any payload that is not a
 *     pure tail extension.
 *   - An APPEND paints only the new tail and repaints any paired card whose
 *     result landed, IN PLACE: open cards, focus, unchanged-node identity, and
 *     the scroll all survive.
 *
 * No fetch, no SSE, and no timers of the shell's own. The single setTimeout is
 * the code-block Copy button's 1.5 s label revert, injected through effects so
 * a test can drive it deterministically.
 *
 * @module scripts/pi-web/web/assets/transcript-view
 */
import * as VM from "./view-model.js";

// The document / frame scheduler / label timer are INSTANCE-SCOPED: each view
// binds its own inside the factory, with defaults that resolve against
// globalThis at use time — so a second view's effects never reach the first
// view's paint (or the exported el()), and a module imported before a DOM shim
// installs `document` still works once it is there.

/** Tiny DOM builder. Text always via textContent — payload strings are untrusted. */
export function el(tag, props = {}, kids = []) {
	return elIn(globalThis.document, tag, props, kids); // the standalone helper reads the global directly — never a view's injected document
}

/** The same builder over an explicit document — the instance seam every internal builder rides. */
function elIn(doc, tag, props = {}, kids = []) {
	const n = doc.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") n.className = v;
		else if (k === "text") n.textContent = v;
		else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
		else n.setAttribute(k, v === true ? "" : String(v));
	}
	for (const kid of [].concat(kids)) {
		if (kid === null || kid === undefined || kid === false) continue;
		n.append(kid instanceof Node ? kid : doc.createTextNode(String(kid)));
	}
	return n;
}

/** JSON for a card's argument preview; an unserialisable value says so. */
function safeJson(value, indent) {
	try {
		return JSON.stringify(value, null, indent) ?? "";
	} catch {
		return "[unserialisable]";
	}
}

// ---------------------------------------------------------------------------
// Markdown rendering — DOM builders over the pure view-model helpers. Every
// text node is built through el()/textContent: there is no raw-HTML sink
// anywhere in this file, so payload strings can never become markup.
// ---------------------------------------------------------------------------

const MD_HEADING_RE = /^(#{1,6})\s+(.*)$/;
const MD_HR_RE = /^\s{0,3}((?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const MD_BULLET_RE = /^[*+-]\s+(.*)$/;
const MD_ORDERED_RE = /^\d{1,9}[.)]\s+(.*)$/;
const MD_QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const MD_TASK_RE = /^\[([ xX])\]\s+(.*)$/;

/** view-model inline tokens → DOM nodes. An href comes only from safeUrl. */
function inlineSpans(line, ctx) {
	const nodes = [];
	for (const tok of VM.inlineTokens(line)) {
		if (tok.type === "code") nodes.push(elIn(ctx.doc, "code", { class: "md-inline-code", text: tok.text }));
		else if (tok.type === "bold") nodes.push(elIn(ctx.doc, "strong", { text: tok.text }));
		else if (tok.type === "em") nodes.push(elIn(ctx.doc, "em", { text: tok.text }));
		else if (tok.type === "link" && tok.href) nodes.push(elIn(ctx.doc, "a", { href: tok.href, target: "_blank", rel: "noopener noreferrer", text: tok.text }));
		else nodes.push(ctx.doc.createTextNode(tok.text)); // plain text — and unsafe links: inert label, no anchor
	}
	return nodes;
}

/** One pipe table inside its scrollable frame. */
function tableNode(headerLine, bodyLines, ctx) {
	const headRow = elIn(ctx.doc, "tr", {}, VM.splitRow(headerLine).map((cell) => elIn(ctx.doc, "th", { dir: "auto" }, inlineSpans(cell, ctx))));
	const table = elIn(ctx.doc, "table", {}, [elIn(ctx.doc, "thead", {}, [headRow])]);
	if (bodyLines.length > 0) {
		const tbody = elIn(ctx.doc, "tbody");
		for (const line of bodyLines) {
			tbody.append(elIn(ctx.doc, "tr", {}, VM.splitRow(line).map((cell) => elIn(ctx.doc, "td", { dir: "auto" }, inlineSpans(cell, ctx)))));
		}
		table.append(tbody);
	}
	return elIn(ctx.doc, "div", { class: "md-table-wrap" }, [table]);
}
/**
 * The block grammar over one prose run: headings, one-level lists (task items
 * as drawn spans, never inputs), blockquote, pipe tables, hr, paragraphs.
 * Every text-carrying block gets dir="auto", so RTL prose reads correctly
 * without the renderer guessing.
 */
function proseBlockNodes(text, ctx) {
	const lines = text.split("\n");
	const nodes = [];
	let para = [];
	const flushPara = () => {
		if (para.length === 0) return;
		nodes.push(elIn(ctx.doc, "p", { dir: "auto" }, inlineSpans(para.join("\n"), ctx)));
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
			nodes.push(elIn(ctx.doc, `h${heading[1].length}`, { dir: "auto" }, inlineSpans(heading[2], ctx)));
			i++;
			continue;
		}
		if (MD_HR_RE.test(line)) {
			flushPara();
			nodes.push(elIn(ctx.doc, "hr"));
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
			nodes.push(tableNode(headerLine, body, ctx));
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
			nodes.push(elIn(ctx.doc, "blockquote", {}, [elIn(ctx.doc, "p", { dir: "auto" }, inlineSpans(inner.join("\n"), ctx))]));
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
					kids.push(elIn(ctx.doc, "span", { class: `task-check${done ? " done" : ""}`, text: done ? "✓" : "" }));
					kids.push(...inlineSpans(task[2], ctx));
				} else {
					kids.push(...inlineSpans(m[1], ctx));
				}
				items.push(elIn(ctx.doc, "li", { dir: "auto" }, kids));
				i++;
			}
			nodes.push(elIn(ctx.doc, bullet ? "ul" : "ol", anyTask ? { class: "md-task-list" } : {}, items));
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
function markdownNode(text, ctx) {
	const frag = ctx.doc.createDocumentFragment();
	for (const part of VM.splitFences(typeof text === "string" ? text : "")) {
		if (part.kind === "code") {
			frag.append(codeBlockNode(part.lang, part.text, ctx));
			continue;
		}
		for (const node of proseBlockNodes(part.text, ctx)) {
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
function codeBlockNode(lang, source, ctx) {
	const head = elIn(ctx.doc, "div", { class: "codeblock-head" });
	head.append(elIn(ctx.doc, "span", { class: "codeblock-lang", text: lang || "text" }));
	if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
		const btn = elIn(ctx.doc, "button", { class: "codeblock-copy", type: "button", text: "Copy", "aria-label": "Copy code to clipboard" });
		const flash = (label) => {
			btn.textContent = label;
			ctx.later(() => {
				btn.textContent = "Copy";
			}, 1500);
		};
		btn.addEventListener("click", () => {
			navigator.clipboard.writeText(source).then(() => flash("Copied"), () => flash("Copy failed"));
		});
		head.append(btn);
	}
	return elIn(ctx.doc, "div", { class: "codeblock" }, [head, elIn(ctx.doc, "pre", { class: "codeblock-body" }, [elIn(ctx.doc, "code", { text: source })])]);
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
function metaLine(d, doc) {
	const bits = [];
	if (d.model) bits.push(d.model);
	const dur = VM.formatDuration(d.durationMs);
	if (dur) bits.push(dur);
	const calls = Array.isArray(d.toolCalls) ? d.toolCalls.length : 0;
	if (calls > 0) bits.push(`${calls} tool call${calls > 1 ? "s" : ""}`);
	if (d.ts) bits.push(shortTime(d.ts));
	if (bits.length === 0) return null;
	return elIn(doc, "div", { class: "entry-meta", text: bits.join(" · ") });
}

// ---------------------------------------------------------------------------
// Tool cards, thinking blocks, diff lines — the reference's MessageView
// vocabulary in vanilla DOM: a <details> card per tool call, state-tinted by
// whether its result has arrived. Every node goes through el()/textContent:
// payload strings never become markup.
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
function thinkingNode(d, ctx) {
	const preview = thinkingPreview(d.thinking);
	const dur = VM.formatDuration(d.durationMs);
	const summary = elIn(ctx.doc, "summary", {
		"aria-label": `thinking: ${preview || "…"}`,
		"aria-expanded": "false",
	}, [
		elIn(ctx.doc, "span", { class: "thinking-label", text: "thinking" }),
		preview ? elIn(ctx.doc, "span", { class: "thinking-preview", dir: "auto", text: `· ${preview}` }) : null,
		dur ? elIn(ctx.doc, "span", { class: "thinking-dur", text: `· ${dur}` }) : null,
		elIn(ctx.doc, "span", { class: "thinking-chev", "aria-hidden": "true", text: "▾" }),
	]);
	const node = elIn(ctx.doc, "details", { class: "thinking" }, [summary, elIn(ctx.doc, "div", { class: "md" }, [markdownNode(d.thinking, ctx)])]);
	node.addEventListener("toggle", () => summary.setAttribute("aria-expanded", node.open ? "true" : "false"));
	return node;
}

/**
 * A unified diff as marked lines (VM.splitDiffLines), coloured per mark by
 * components.css: added/removed tinted with --diff-added-bg/--diff-removed-bg
 * and --success/--danger, hunk headers with the accent, context plain. An
 * empty diff is no block at all.
 */
function diffNode(diffText, doc) {
	const lines = VM.splitDiffLines(diffText);
	if (lines.length === 0) return null;
	const markClass = { "+": "added", "-": "removed", "@@": "hunk", " ": "context" };
	return elIn(doc, "div", { class: "diff" }, lines.map((l) => elIn(doc, "div", { class: `diff-line ${markClass[l.mark]}`, text: l.text || "\u00a0" })));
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
function toolCardNode(call, result, doc) {
	const d = result ? VM.describeEntry(result) : null;
	const state = d ? (d.isError === true ? "error" : "done") : "pending";
	const preview = VM.toolCallPreview(call.name, call.arguments);
	const dur = d ? VM.formatDuration(d.durationMs) : "";
	const summary = elIn(doc, "summary", {
		"aria-label": `tool call ${call.name}${preview ? `: ${preview}` : ""} — ${state === "pending" ? "running" : state === "error" ? "failed" : "completed"}`,
		"aria-expanded": "false",
	}, [
		elIn(doc, "span", { class: "toolcard-name", text: call.name }),
		preview ? elIn(doc, "span", { class: "toolcard-preview", dir: "auto", text: preview }) : null,
		dur ? elIn(doc, "span", { class: "toolcard-dur", text: dur }) : null,
		elIn(doc, "span", { class: "toolcard-chev", "aria-hidden": "true", text: "▾" }),
	]);
	const body = [];
	const args = safeJson(call.arguments, 2);
	if (args) body.push(elIn(doc, "pre", { class: "toolcard-args", text: args }));
	if (d) {
		if (d.resultText) body.push(elIn(doc, "pre", { class: "toolcard-result", text: d.resultText }));
		if (d.contentTruncated) body.push(elIn(doc, "div", { class: "toolcard-note", text: "output truncated" }));
		const diff = diffNode(d.diff, doc);
		if (diff) body.push(diff);
	}
	const card = elIn(doc, "details", { class: "toolcard", "data-state": state }, [summary, ...body]);
	card.addEventListener("toggle", () => summary.setAttribute("aria-expanded", card.open ? "true" : "false"));
	return card;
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

/** Was focus inside this node? `doc` is the view's own document (the shim exposes activeElement). */
function containsActive(node, doc) {
	const active = doc ? doc.activeElement : null;
	return !!active && active !== doc.body && typeof node.contains === "function" && node.contains(active);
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
			return elIn(ctx.doc, "div", { class: "boundary" }, [elIn(ctx.doc, "span", { text: d.text })]);
		case "user":
			// User text is plain: pre-wrap, NO markdown pass (matches the
			// reference's user bubble — a pasted `#` is a `#`, not a heading).
			return elIn(ctx.doc, "div", { class: "entry user" }, [elIn(ctx.doc, "div", { class: "body", dir: "auto", text: d.text }), metaLine(d, ctx.doc)]);
		case "assistant": {
			const calls = d.toolCalls || [];
			const meta = metaLine(d, ctx.doc);
			const prose = d.text ? elIn(ctx.doc, "div", { class: "md" }, [markdownNode(d.text, ctx)]) : null;
			// Thinking collapses into its own block, and every tool call becomes
			// a card paired with its tool_result from the payload
			// (VM.pairToolResults) — a call whose result has not arrived yet
			// draws pending, the reference's neutral pre-result state.
			const thinking = d.thinking ? thinkingNode(d, ctx) : null;
			const cards = calls.map((c) => toolCardNode(c, ctx && ctx.results ? ctx.results.get(c.id) : undefined, ctx.doc));
			// An assistant turn with neither prose, thinking, nor calls renders
			// nothing (or the meta line alone when there is a timestamp to show).
			if (!prose && !thinking && cards.length === 0) return meta;
			return elIn(ctx.doc, "div", { class: "entry assistant" }, [meta, thinking, prose, ...cards].filter(Boolean));
		}
		case "tool-result": {
			// A result whose call drew a card in this paint is consumed by it —
			// the card IS the row now. Orphans (no matching call in the payload,
			// or the matching call sits before the rendered window) still render
			// their own row — named, with the result text and an error flag, so
			// the row is never an empty shell.
			if (ctx && typeof d.toolCallId === "string" && ctx.results.has(d.toolCallId) && ctx.carded.has(d.toolCallId)) return null;
			const label = [d.toolName, d.resultText].filter((s) => typeof s === "string" && s.length > 0).join(" — ");
			return elIn(ctx.doc, "details", { class: "collapse entry" }, [
				elIn(ctx.doc, "summary", { text: `tool result${d.toolName ? ` · ${d.toolName}` : ""}${typeof d.durationMs === "number" ? ` · ${VM.formatDuration(d.durationMs)}` : ""}${d.isError === true ? " · error" : ""}` }),
				elIn(ctx.doc, "div", { class: "body", dir: "auto", text: label || d.toolCallId || "" }),
			]);
		}
		case "system":
			return elIn(ctx.doc, "details", { class: "collapse entry" }, [elIn(ctx.doc, "summary", { text: "system" }), elIn(ctx.doc, "div", { class: "body", text: d.text })]);
		case "model":
			return elIn(ctx.doc, "div", { class: "entry model" }, [elIn(ctx.doc, "div", { class: "body", text: `model → ${d.text}` })]);
		case "session":
			return elIn(ctx.doc, "div", { class: "entry session" }, [elIn(ctx.doc, "div", { class: "body", text: `session${d.cwd ? ` · ${d.cwd}` : ""}` })]);
		case "custom":
			return elIn(ctx.doc, "details", { class: "collapse entry" }, [elIn(ctx.doc, "summary", { text: d.text }), elIn(ctx.doc, "div", { class: "body", text: d.detail || "" })]);
		default:
			return elIn(ctx.doc, "details", { class: "collapse entry" }, [elIn(ctx.doc, "summary", { text: d.text }), elIn(ctx.doc, "div", { class: "body", text: d.detail || safeJson(entry) })]);
	}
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

// ---------------------------------------------------------------------------
// The factory: one view owns the window, the scroll offset, and the node cache
// ---------------------------------------------------------------------------

/**
 * @param {object} [effects]
 * @param {Document} [effects.document] — the document to build in (default: globalThis.document, resolved at use time).
 * @param {(fn: () => void) => unknown} [effects.requestAnimationFrame] — the frame the scroll restore rides (default: globalThis.requestAnimationFrame).
 * @param {(fn: () => void, ms: number) => unknown} [effects.setTimeout] — the Copy button's label revert (default: globalThis.setTimeout).
 * @returns {{paint: (box: Element, transcript: object, options: object) => {mode: "append"|"rebuild"}, reset: () => void, clearShown: () => void}}
 */
export function createTranscriptView(effects = {}) {
	const fx = effects && typeof effects === "object" ? effects : {};
	// Instance-scoped seams: per view, never module state. The defaults resolve
	// against globalThis AT USE TIME, so a view created before a DOM shim
	// installs `document` still works once it is there.
	const doc = () => (fx.document ? fx.document : globalThis.document);
	const scheduleFrame = (fn) => (typeof fx.requestAnimationFrame === "function" ? fx.requestAnimationFrame(fn) : globalThis.requestAnimationFrame(fn));
	const scheduleLater = (fn, ms) => (typeof fx.setTimeout === "function" ? fx.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms));

	// --- private state: none of this leaves the factory -----------------------
	const nodes = new Map(); // entry key → rendered node, reused across appends
	const byIndex = new Map(); // payload index → the node drawn for it (in-place repaints key off this)
	const byKey = new Map(); // payload index → the key that node is cached under (retire exactly this one)
	let shown = null; // what the DOM currently shows — the append guard
	let paintedSession; // the session the window and cache belong to
	let start; // the lazy earlier-entries window start (D9)
	let keepScroll; // the scroll offset a reveal must restore

	/** Forget everything: a pane switch, or a box that is no longer ours. */
	function reset() {
		nodes.clear();
		byIndex.clear();
		byKey.clear();
		shown = null;
		paintedSession = undefined;
		start = undefined;
		keepScroll = undefined;
	}

	/** The DOM was replaced under us (a state line): the append guard AND the pending scroll restore forget it. */
	function clearShown() {
		shown = null;
		keepScroll = undefined;
	}

	/** Render one payload entry — or reuse its cached node — and append it. */
	function appendEntryNode(box, entries, i, ctx) {
		const key = transcriptNodeKey(entries[i], i, ctx);
		let node = nodes.get(key);
		if (!node) {
			node = entryNode(entries[i], ctx);
			if (!node) return;
			nodes.set(key, node);
		}
		box.append(node);
		byIndex.set(i, node); // index → node: repaintPairedCard replaces a card in place
		byKey.set(i, key); // the exact cache key it was stored under — the repaint retires this one
	}

	/**
	 * The append path's pairing half: a newly appended tool_result whose call
	 * already drew a card repaints that card IN PLACE — pending → done. Without
	 * this the card would stay "pending" forever: appendEntryNode only paints
	 * the new indices, and the result itself is consumed by the card (entryNode
	 * returns null for it), so nothing on screen would change when it lands.
	 *
	 * The card's node key folds the pairing (transcriptNodeKey), so the stale key
	 * — the one the pending node is cached under — is deleted and the rebuilt node
	 * cached under the new one; the old DOM node is replaced via replaceWith and
	 * the index → node map follows it. Several results in one batch each repaint
	 * their own card; a second result for an already-repaired call simply repaints
	 * it again with the fuller pairing.
	 */
	function repaintPairedCard(entries, resultIndex, ctx, windowStart) {
		const entry = entries[resultIndex];
		if (!entry || entry.kind !== "tool_result") return;
		const id = typeof entry.toolCallId === "string" ? entry.toolCallId : "";
		if (!id || !ctx.carded.has(id)) return; // an orphan result renders its own row instead
		// The call's assistant entry sits inside the rendered window — carded is
		// built from exactly [windowStart, entries.length) — so the scan finds it.
		let j = -1;
		for (let k = windowStart; k < resultIndex; k++) {
			const cand = entries[k];
			if (cand && cand.kind === "message" && Array.isArray(cand.toolCalls) && cand.toolCalls.some((c) => c && c.id === id)) {
				j = k;
				break;
			}
		}
		if (j < 0) return;
		const oldNode = byIndex.get(j);
		if (!oldNode) return; // the call drew no node in this window — nothing to repaint
		// Retire the key the node was ACTUALLY cached under (index → key). Removing
		// just this id from the pairing map would miss the key when two results for
		// the same entry land in one batch (the other slot is already "1" there), so
		// the recorded key is the only reliable retirement. Same-batch call+result:
		// the card was appended already-paired, so old === new and nothing swaps.
		const oldKey = byKey.get(j);
		const newKey = transcriptNodeKey(entries[j], j, ctx);
		if (oldKey !== undefined && oldKey === newKey) return;
		const newNode = entryNode(entries[j], ctx);
		if (!newNode) return; // defensive: an entry with tool calls always draws a node
		// A repaint must not throw away what the reader was looking at: an open
		// tool card stays open, and focus inside the entry is put back.
		restoreOpenCards(oldNode, newNode);
		const hadFocus = containsActive(oldNode, doc());
		if (oldKey !== undefined) nodes.delete(oldKey);
		nodes.set(newKey, newNode);
		byKey.set(j, newKey);
		byIndex.set(j, newNode);
		oldNode.replaceWith(newNode);
		if (hadFocus) focusFirstControl(newNode);
	}

	/**
	 * Paint `transcript` into `box`.
	 *
	 * @param {Element} box the transcript container
	 * @param {{session?: string, entries?: unknown[], compaction?: number}} transcript the payload
	 * @param {{pane?: string, atBottom?: boolean, onLoadEarlier?: (nextStart: number) => void}} options
	 * @returns {{mode: "append"|"rebuild"}} which path ran
	 */
	function paint(box, transcript, options = {}) {
		const o = options && typeof options === "object" ? options : {};
		const pane = o.pane;
		const atBottom = o.atBottom === true;
		const onLoadEarlier = typeof o.onLoadEarlier === "function" ? o.onLoadEarlier : null;
		const t = transcript && typeof transcript === "object" ? transcript : {};
		const entries = Array.isArray(t.entries) ? t.entries : [];
		const total = entries.length;
		const { index: cut, beforeWindow } = VM.boundaryFor(entries, t.compaction);
		const session = typeof t.session === "string" ? t.session : "";

		// A DIFFERENT session's payload re-windows from the tail; an
		// append-driven refetch of the same session keeps its window — that is
		// what lets the incremental path run, and it keeps a "Load earlier"
		// window from collapsing under the next SSE frame.
		if (paintedSession !== undefined && paintedSession !== session) start = undefined;
		paintedSession = session;
		if (!Number.isInteger(start) || start < 0 || start > total) start = VM.initialWindow(total).start;
		if (cut >= 0 && cut < start) start = cut; // never hide the boundary behind the window

		// Phase D pairing: index the payload's tool results by toolCallId (the
		// whole array, not the window — a call can sit outside the rendered
		// slice while its result is inside it), and mark the calls whose card
		// this paint actually draws: a window that opens between a call and its
		// result leaves the earlier call without a card here, so its result must
		// still render standalone rather than vanish as "consumed".
		const results = VM.pairToolResults(entries);
		const carded = new Set();
		for (let i = start; i < total; i++) {
			const e = entries[i];
			if (e && e.kind === "message" && Array.isArray(e.toolCalls)) {
				for (const c of e.toolCalls) if (c && typeof c.id === "string" && c.id) carded.add(c.id);
			}
		}
		const ctx = { results, carded, doc: doc(), later: scheduleLater };

		// The incremental path. When the previous paint drew this same
		// pane/session over the same window and the same boundary, and the new
		// payload is a pure tail-extension of it, paint only the new tail. The
		// alternative — rebuilding every visible entry on every SSE frame — is
		// the performance trap this guards.
		if (shown && shown.pane === pane && shown.session === session && shown.start === start && shown.cut === cut && shown.beforeWindow === beforeWindow && keepScroll === undefined) {
			const verdict = VM.transcriptAppend(shown.entries, entries, start);
			if (verdict.mode === "append") {
				for (let i = verdict.from; i < total; i++) {
					appendEntryNode(box, entries, i, ctx);
					// A tool_result appended for a call this window already painted
					// repaints that card in place — pending → done. The result itself
					// draws nothing: the card IS its row.
					repaintPairedCard(entries, i, ctx, start);
				}
				shown = { pane, session, entries, start, cut, beforeWindow };
				if (atBottom) scheduleFrame(() => {
					box.scrollTop = box.scrollHeight;
				});
				return { mode: "append" };
			}
		}

		// Full rebuild. The node cache dies with the DOM it described, so every
		// row is a fresh node: open tool cards come back closed and focus inside
		// the box is dropped with the subtree that held it.
		nodes.clear();
		byIndex.clear();
		byKey.clear();
		box.replaceChildren();
		if (start > 0) {
			const more = start;
			box.append(
				elIn(ctx.doc, "button", {
					type: "button",
					class: "btn ghost load-earlier",
					text: `Load earlier entries (${more} more in this payload)`,
					onclick: () => {
						const keep = box.scrollHeight - box.scrollTop;
						start = VM.earlierStart(start);
						keepScroll = keep;
						if (onLoadEarlier) onLoadEarlier(start);
					},
				}),
			);
		}
		if (beforeWindow) {
			box.append(elIn(ctx.doc, "div", { class: "muted", text: "context was compacted earlier in this branch — that boundary is outside the loaded payload." }));
		}
		if (cut >= 0) {
			const pre = entries.slice(start, cut);
			if (pre.length > 0) {
				const preBody = elIn(ctx.doc, "div", { class: "body" });
				for (let i = start; i < cut; i++) appendEntryNode(preBody, entries, i, ctx);
				box.append(elIn(ctx.doc, "details", { class: "collapse" }, [elIn(ctx.doc, "summary", { text: `${pre.length} earlier entries — before the last compaction` }), preBody]));
			}
			const c = entries[cut];
			box.append(elIn(ctx.doc, "div", { class: "boundary", role: "separator", "aria-label": "compaction boundary" }, [elIn(ctx.doc, "span", { text: `context compacted${c && c.tokensBefore ? ` · ${c.tokensBefore} tokens before` : ""}` })]));
		}
		for (let i = cut >= 0 ? cut + 1 : start; i < total; i++) appendEntryNode(box, entries, i, ctx);
		shown = { pane, session, entries, start, cut, beforeWindow };
		if (keepScroll !== undefined) {
			const keep = keepScroll;
			keepScroll = undefined;
			scheduleFrame(() => {
				box.scrollTop = box.scrollHeight - keep;
			});
		} else if (atBottom) {
			scheduleFrame(() => {
				box.scrollTop = box.scrollHeight;
			});
		}
		// Otherwise the owner is reading history: leave the scroll where it is.
		return { mode: "rebuild" };
	}

	return { paint, reset, clearShown };
}