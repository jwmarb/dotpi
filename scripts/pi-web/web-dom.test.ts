/**
 * Tests for scripts/pi-web/web/assets/app.js — the F2 SPA's shell — driven
 * through a minimal DOM shim: boot → fetchSessions → connectEvents (SSE) →
 * fetchTranscript → renderTranscript, including the INCREMENTAL append path a
 * live session rides.
 *
 * Adopted from a throwaway DOM-shim smoke (its markdown/XSS/copy/meta checks
 * are kept, adapted to the shipped markup) and extended to pin the reviewer's
 * critical finding: a tool card painted "pending" must repaint "done" IN PLACE
 * when its tool_result arrives on a later append — the result folded into the
 * card, never a separate row, no duplicate nodes, nothing else rebuilt, scroll
 * stable. Two results in one batch paint two cards flipping in one pass.
 *
 * Determinism notes (this runs inside the grouped `bun test scripts/pi-web/`):
 *   - boot()'s 30 s poll is a stubbed setInterval: no interval handle survives.
 *   - The SSE stream enqueues its one `append` frame synchronously and then
 *     stays open on a pending read — a promise, not a handle, so nothing keeps
 *     the runner alive. The refetch it schedules rides the app's own 600 ms
 *     setTimeout, which the bounded `until` polls below observe; no fixed sleeps.
 *   - Globals are installed in beforeAll and restored descriptor-exact in
 *     afterAll, so no shim leaks into the other suites of the grouped run.
 *
 * Run from the repo root: `bun test scripts/pi-web/web-dom.test.ts`
 * (auto-discovered by scripts/check.sh).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

// ---------------------------------------------------------------- DOM shim
class DomNode {}

/**
 * The shim's focus: `document.activeElement`. Real enough for the paint seam's
 * focus reset (a detached focused subtree blurs) and restore (a repaint puts
 * focus back on the entry's first control).
 */
let activeElement: El | null = null;

/** One comma-separated selector part: `tag`, `tag[attr]`, or `[attr="v"]`. */
function matchesSelector(node: El, part: string) {
	const m = /^([a-zA-Z][\w-]*)?((?:\[[^\]]+\])*)$/.exec(part.trim());
	if (!m) return false;
	if (m[1] && node.nodeName !== m[1].toUpperCase()) return false;
	for (const attr of m[2] ? m[2].match(/\[[^\]]+\]/g) ?? [] : []) {
		const inner = attr.slice(1, -1);
		const eq = inner.indexOf("=");
		const key = eq >= 0 ? inner.slice(0, eq) : inner;
		const want = eq >= 0 ? inner.slice(eq + 1).replace(/^["']|["']$/g, "") : null;
		const have = node.getAttribute(key);
		if (want === null ? have === null : have !== want) return false;
	}
	return true;
}
class TextNode extends DomNode {
	_text: string;
	parentNode: El | TextNode | null = null;
	constructor(text: string) {
		super();
		this.nodeName = "#text";
		this.nodeType = 3;
		this._text = String(text);
	}
	get textContent() {
		return this._text;
	}
	set textContent(v: string) {
		this._text = String(v);
	}
}

class El extends DomNode {
	tagName: string;
	nodeName: string;
	nodeType = 1;
	children: (El | TextNode)[] = [];
	attributes: Record<string, string> = {};
	style: Record<string, string> = {};
	dataset: Record<string, string> = {};
	listeners: Record<string, ((ev: unknown) => void)[]> = {};
	_text = "";
	_classes = new Set<string>();
	parentNode: El | TextNode | null = null;
	hidden = false;
	value = "";
	disabled = false;
	title = "";
	placeholder = "";
	open = false;
	scrollTop = 0;
	scrollHeight = 0;
	clientHeight = 0;
	content: unknown = null; // <template> only

	constructor(tag: string) {
		super();
		this.tagName = tag;
		this.nodeName = tag.startsWith("#") ? tag : tag.toUpperCase();
	}
	get className() {
		return [...this._classes].join(" ");
	}
	set className(v: string) {
		this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
	}
	get classList() {
		const self = this;
		return {
			add: (...c: string[]) => c.forEach((x) => self._classes.add(x)),
			remove: (...c: string[]) => c.forEach((x) => self._classes.delete(x)),
			contains: (c: string) => self._classes.has(c),
			toggle: (c: string, force?: boolean) => {
				const want = force === undefined ? !self._classes.has(c) : !!force;
				if (want) self._classes.add(c);
				else self._classes.delete(c);
				return want;
			},
		};
	}
	get textContent() {
		return this._text + this.children.map((c) => c.textContent).join("");
	}
	set textContent(v: string) {
		this._text = String(v);
	}
	get firstElementChild() {
		return this.children[0] ?? null;
	}
	append(...kids: (El | TextNode)[]) {
		for (const kid of kids) {
			if (kid instanceof El && kid.nodeName === "#fragment") {
				for (const child of [...kid.children]) this.append(child);
				kid.children = [];
				continue;
			}
			this.children.push(kid);
			kid.parentNode = this;
		}
	}
	replaceChildren() {
		this._blurInside(); // blur BEFORE the parents are nulled — contains() walks parentNode
		for (const c of this.children) c.parentNode = null;
		this.children = [];
	}
	setAttribute(k: string, v: string) {
		this.attributes[k] = String(v);
	}
	getAttribute(k: string) {
		return this.attributes[k] ?? null;
	}
	removeAttribute(k: string) {
		delete this.attributes[k];
	}
	addEventListener(type: string, fn: (ev: unknown) => void) {
		(this.listeners[type] ??= []).push(fn);
	}
	dispatch(type: string, ev: unknown = {}) {
		for (const fn of this.listeners[type] ?? []) fn(ev);
	}
	focus() {
		activeElement = this;
	}
	/** Real DOM containment: is `node` this node or one of its descendants? */
	contains(node: El | TextNode | null) {
		let n = node;
		while (n) {
			if (n === this) return true;
			n = n.parentNode;
		}
		return false;
	}
	/** Detaching the focused subtree blurs it — the rebuild path's focus reset. */
	_blurInside() {
		if (activeElement && (activeElement === this || this.contains(activeElement))) activeElement = null;
	}
	showModal() {
		this.open = true;
	}
	close() {
		this.open = false;
	}
	/** Real detachment — a no-op would hang the toasts' trim loop. */
	remove() {
		const p = this.parentNode;
		if (!p) return;
		this._blurInside();
		const ix = p.children.indexOf(this);
		if (ix >= 0) p.children.splice(ix, 1);
		this.parentNode = null;
	}
	/** The DOM swap the append path's card repaint rides on. */
	replaceWith(...nodes: (El | TextNode)[]) {
		const p = this.parentNode;
		if (!p) return;
		this._blurInside();
		const ix = p.children.indexOf(this);
		if (ix < 0) return;
		p.children.splice(ix, 1, ...nodes);
		this.parentNode = null;
		for (const n of nodes) n.parentNode = p;
	}
	/** A real clone: classes, attributes, text, and (deep) the subtree. */
	cloneNode(deep = false) {
		const copy = new El(this.tagName);
		copy._classes = new Set(this._classes);
		copy.attributes = { ...this.attributes };
		copy._text = this._text;
		copy.open = this.open;
		if (deep) for (const child of this.children) copy.append(child.cloneNode(true));
		return copy;
	}
	/**
		 * The first descendant matching any comma-separated part of `sel` — the
		 * subset app.js's focus restore needs: a tag name, optionally with
		 * `[attr]` / `[attr="value"]` presence-or-value tests.
		 */
	querySelector(sel: string) {
		const parts = String(sel).split(",");
		const out: El[] = [];
		const walk = (n: El) => {
			for (const child of n.children) {
				if (!(child instanceof El)) continue;
				if (parts.some((p) => matchesSelector(child, p))) out.push(child);
				walk(child);
			}
		};
		walk(this);
		return out[0] ?? null;
	}
	// test helper: every descendant (and self's children) matching pred
	queryAll(pred: (n: El) => boolean, out: El[] = []) {
		for (const child of this.children) {
			if (child instanceof El) {
				if (pred(child)) out.push(child);
				child.queryAll(pred, out);
			}
		}
		return out;
	}
}

// ---------------------------------------------------------------- fixtures
const ASSISTANT_TEXT = [
	"# Title",
	"",
	"some **bold** and `code` and [bad](javascript:alert(1)) and [good](https://ok.example/x)",
	"",
	"- [ ] todo",
	"- [x] done",
	"",
	"> quoted line",
	"",
	"| a | b |",
	"| --- | --- |",
	"| 1 | 2 |",
	"",
	"---",
	"",
	"```ts",
	"const x = 1;",
	"```",
	"",
	"1. one",
	"2. two",
].join("\n");

/** A real ISO ts — exercises metaLine's short local time (HH:MM). */
const ISO_TS = "2026-12-18T10:30:00.000Z";

// Paint 1: the assistant turns' calls are UNANSWERED — both cards pending —
// plus one orphan tool_result (no matching call in the payload) and one empty
// assistant turn (meta-only row). The tail is the last entry, so paint 2's
// appended results extend the window purely at the tail (the append path).
const ENTRIES = [
	{ kind: "compaction", ts: "t0", id: "e0", tokensBefore: 99 },
	{ kind: "message", role: "user", ts: "t1", id: "e1", text: "# not a heading\n<img src=x onerror=alert(1)>" },
	{ kind: "message", role: "assistant", ts: "t2", id: "e2", model: "qwen/qwen4", durationMs: 4200, text: ASSISTANT_TEXT, toolCalls: [{ id: "c1", name: "bash", arguments: { command: "ls -la" } }] },
	{ kind: "message", role: "assistant", ts: "t3", id: "e6", toolCalls: [{ id: "c2", name: "read", arguments: { file: "C:\\x\\notes.txt" } }] },
	// One assistant turn with TWO calls (c3, c4): both results land in the same
	// batch below — the multi-result-per-entry path.
	{ kind: "message", role: "assistant", ts: "t4", id: "e9", toolCalls: [{ id: "c3", name: "grep", arguments: { pattern: "x" } }, { id: "c4", name: "find", arguments: { pattern: "y" } }] },
	{ kind: "message", role: "assistant", ts: ISO_TS, id: "e4" },
	{ kind: "tool_result", ts: "t8", id: "e8", toolCallId: "cX", toolName: "bash", content: "ORPHAN_OUT", durationMs: 5, isError: true },
];
const PAYLOAD = { session: "sess-1", entries: ENTRIES, compaction: 0, pending: false };
// Paint 2: ONE batch with FOUR results — c1, c2, and BOTH calls (c3, c4) of the
// same entry (the multi-result-per-entry case) — plus a new user turn. Pure
// tail-extension of PAYLOAD, index by index.
const PAYLOAD2 = {
	session: "sess-1",
	entries: [
		...ENTRIES,
		{ kind: "tool_result", ts: "t5", id: "e3", toolCallId: "c1", toolName: "bash", content: "RESULT_C1", durationMs: 12 },
		{ kind: "tool_result", ts: "t6", id: "e7", toolCallId: "c2", toolName: "read", content: "RESULT_C2", durationMs: 34 },
		{ kind: "tool_result", ts: "t9", id: "e10", toolCallId: "c3", toolName: "grep", content: "RESULT_C3", durationMs: 5 },
		{ kind: "tool_result", ts: "t10", id: "e11", toolCallId: "c4", toolName: "find", content: "RESULT_C4", durationMs: 6 },
		{ kind: "message", role: "user", ts: "t7", id: "e5", text: "second wave" },
	],
	compaction: 0,
	pending: false,
};

const PANE = {
	pane: "w1:p1",
	status: "idle",
	role: "parent", // C2: the server's verdict rides the row; the SPA only reads it
	label: "pi",
	name: "pi-a1b2",
	cwd: "C:\\x",
	sessionPath: "C:\\x\\s.jsonl",
	pending: false,
	busy: { busy: false, reason: "idle", queueDepth: 0 },
	controls: {},
};

// ------------------------------------------------------------------- shim
const byId = new Map<string, El>();
let metaColorEl: El;
const copied: string[] = [];
let transcriptCalls = 0;

const json = (payload: unknown, status = 200) => ({ status, ok: status === 200, json: async () => payload });

/**
 * The SSE stream: ONE `append` frame for the selected pane, enqueued
 * synchronously — the daemon's growth signal with no timer behind it. The
 * stream then stays open on a pending read: the app's reader loop suspends on
 * a promise (no handle), so the runner can exit. The frame drives
 * scheduleRefresh/scheduleTranscript, which refetch; the second fetch returns
 * the EXTENDED payload, so renderTranscript must take the incremental path.
 */
const sseBody = new ReadableStream({
	start(controller) {
		controller.enqueue(new TextEncoder().encode("event: append\ndata: {\"pane\":\"w1:p1\",\"kind\":\"append\"}\n\n"));
	},
});

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
function overrideGlobal(name: string, value: unknown) {
	savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
}
function restoreShim() {
	for (const [name, desc] of savedGlobals) {
		if (desc === undefined) delete (globalThis as Record<string, unknown>)[name];
		else Object.defineProperty(globalThis, name, desc);
	}
	savedGlobals.clear();
}

function installShim() {
	metaColorEl = new El("meta");
	const store = new Map([["pi-web.selected", "w1:p1"]]);

	const documentShim = {
		createElement: (tag: string) => new El(tag),
		createTextNode: (s: string) => new TextNode(s),
		createDocumentFragment: () => new El("#fragment"),
		getElementById: (id: string) => {
			if (!byId.has(id)) byId.set(id, new El("div"));
			return byId.get(id)!;
		},
		// The stable theme-color meta lets the test pin app.js's meta sync;
		// every other selector is a throwaway (only .tree-head is queried).
		querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? metaColorEl : new El("div")),
		addEventListener: () => {},
		documentElement: new El("html"),
		body: new El("body"),
		get activeElement() {
			return activeElement;
		},
		title: "",
	};
	const tabTpl = new El("template");
	// The real #tab-tpl row (index.html): a button carrying a [data-dot] span and
	// a [data-label] span, so the clone's querySelector finds real descendants.
	const tabBtn = new El("button");
	tabBtn.className = "tab";
	const tabDot = new El("span");
	tabDot.className = "dot";
	tabDot.setAttribute("data-dot", "");
	const tabLabel = new El("span");
	tabLabel.className = "tab-label";
	tabLabel.setAttribute("data-label", "");
	tabBtn.append(tabDot, tabLabel);
	tabTpl.content = { firstElementChild: tabBtn };
	byId.set("tab-tpl", tabTpl);

	overrideGlobal("Node", DomNode);
	overrideGlobal("document", documentShim);
	overrideGlobal("window", { matchMedia: () => ({ matches: true, addEventListener: () => {} }), innerHeight: 800 });
	overrideGlobal("localStorage", {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, String(v)),
		removeItem: (k: string) => void store.delete(k),
	});
	overrideGlobal("navigator", { clipboard: { writeText: (s: string) => (copied.push(s), Promise.resolve()) } });
	overrideGlobal("location", { hash: "", pathname: "/", search: "" });
	overrideGlobal("history", { replaceState: () => {} });
	overrideGlobal("requestAnimationFrame", (fn: () => void) => (fn(), 0));
	overrideGlobal("fetch", async (url: unknown) => {
		const u = String(url);
		if (u === "/api/sessions") return json({ panes: [PANE] });
		if (u.startsWith("/api/transcript")) {
			transcriptCalls++;
			return json(transcriptCalls === 1 ? PAYLOAD : PAYLOAD2);
		}
		if (u === "/api/events") return { status: 200, ok: true, body: sseBody };
		return json(null, 404);
	});
	// boot()'s 30 s poll is the one timer that must never run in a test: the
	// stub leaves no interval handle behind (setTimeout stays real — the
	// app's own refresh debounce is what the `until` polls below observe).
	overrideGlobal("setInterval", () => 0);
}

// ------------------------------------------------------------ drive + wait
const box = () => byId.get("transcript")!;
const allNodes = (pred: (n: El) => boolean) => box().queryAll(pred);
const byClass = (c: string) => allNodes((n) => n._classes.has(c));
const byTag = (t: string) => allNodes((n) => n.nodeName === t);
const cards = () => byClass("toolcard");

/** Bounded poll: no fixed sleeps, no unref'd timers — a deadline or a throw. */
async function until(pred: () => boolean, what: string, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

interface Paint {
	childCount: number;
	scrollTop: number;
	kids: El[];
	cards: El[];
	text: string;
}
function snapshot(): Paint {
	return {
		childCount: box().children.length,
		scrollTop: box().scrollTop,
		kids: [...box().children],
		cards: cards(),
		text: box().textContent,
	};
}
/** Standalone tool-result rows: a top-level <details> summarised "tool result…". */
const resultRows = (paint: Paint) =>
	paint.kids.filter((k) => k instanceof El && k.nodeName === "DETAILS" && (k.firstElementChild?.textContent ?? "").startsWith("tool result"));

const cardText = (card: El, cls: string) => card.queryAll((n) => n._classes.has(cls))[0]?.textContent ?? "";

let firstPaint!: Paint;
let secondPaint!: Paint;

beforeAll(async () => {
	installShim();
	await import("./web/assets/app.js");
	await until(() => byClass("boundary").length === 1, "the first paint");
	firstPaint = snapshot();
	// The reader had the first card expanded when its result arrived: the
	// repaint must keep it open (and must not reset the reader's view).
	firstPaint.cards[0]!.open = true;
	// The SSE `append` frame drove the app's own 600 ms refetch: PAYLOAD2 —
	// both results + the new user turn — must ride the incremental path and
	// repaint the two pending cards in place.
	await until(() => cards()[0]?.getAttribute("data-state") === "done", "the first card to repaint done");
	secondPaint = snapshot();
});

afterAll(() => restoreShim());

// ------------------------------------------------- paint 1: the first render
describe("first paint — pending cards and the shipped markup", () => {
	test("draws the entry tree: boundary + six entry rows", () => {
		expect(firstPaint.childCount).toBe(7);
		expect(firstPaint.kids[0]?._classes.has("boundary")).toBe(true);
		expect(firstPaint.kids[1]?._classes.has("user")).toBe(true);
		expect(firstPaint.kids[2]?._classes.has("assistant")).toBe(true);
		expect(firstPaint.kids[3]?._classes.has("assistant")).toBe(true);
		expect(firstPaint.kids[4]?._classes.has("assistant")).toBe(true);
		expect(firstPaint.kids[5]?._classes.has("entry-meta")).toBe(true);
		expect(firstPaint.kids[6]?._classes.has("collapse")).toBe(true);
	});

	test("all four tool cards exist and are PENDING (no result in the payload yet)", () => {
		expect(firstPaint.cards.length).toBe(4);
		for (const card of firstPaint.cards) expect(card.getAttribute("data-state")).toBe("pending");
		expect(cardText(firstPaint.cards[0]!, "toolcard-name")).toBe("bash");
		expect(cardText(firstPaint.cards[1]!, "toolcard-name")).toBe("read");
		expect(cardText(firstPaint.cards[2]!, "toolcard-name")).toBe("grep");
		expect(cardText(firstPaint.cards[3]!, "toolcard-name")).toBe("find");
	});

	test("the three card-bearing turns are .entry.assistant; the empty turn is meta-only", () => {
		expect(byClass("assistant").length).toBe(3);
	});

	test("markdown: headings, bold, inline code, task list, quote, table, hr, lists", () => {
		expect(byTag("H1").length).toBe(1);
		expect(byTag("H1")[0]!.textContent).toContain("Title");
		expect(byTag("STRONG").length).toBe(1);
		expect(byTag("STRONG")[0]!.textContent).toBe("bold");
		expect(byClass("md-inline-code").length).toBe(1);
		expect(byClass("md-task-list").length).toBe(1);
		expect(byClass("task-check").length).toBe(2);
		expect(byClass("task-check").some((s) => s._classes.has("done") && s.textContent === "✓")).toBe(true);
		expect(byTag("BLOCKQUOTE").length).toBe(1);
		expect(byClass("md-table-wrap").length).toBe(1);
		expect(byTag("TH").length).toBe(2);
		expect(byTag("TD").length).toBe(2);
		expect(byTag("HR").length).toBe(1);
		expect(byTag("OL").length).toBe(1);
		expect(byTag("UL").length).toBe(1);
	});

	test("XSS is inert: no <img>, no <input> in prose, the payload string stays text", () => {
		expect(byTag("IMG").length).toBe(0);
		expect(byClass("md").every((md) => md.queryAll((n) => n.nodeName === "INPUT").length === 0)).toBe(true);
		expect(allNodes((n) => (n._text ?? "").includes("<img src=x onerror=alert(1)>")).length).toBe(1);
		expect(firstPaint.text.includes("(no prose in the payload)")).toBe(false);
	});

	test("exactly one anchor, and it is the safe URL; no unsafe href anywhere", () => {
		const anchors = byTag("A");
		expect(anchors.length).toBe(1);
		expect(anchors[0]!.getAttribute("href")).toBe("https://ok.example/x");
		expect(anchors[0]!.getAttribute("target")).toBe("_blank");
		expect(anchors[0]!.getAttribute("rel")).toBe("noopener noreferrer");
		expect(anchors.every((a) => !/^(javascript|data|vbscript):/i.test(a.getAttribute("href") ?? "") && !a.getAttribute("href")?.startsWith("//"))).toBe(true);
	});

	test("code block: lang label, body, and a working Copy button", () => {
		const blocks = byClass("codeblock");
		expect(blocks.length).toBe(1);
		expect(cardText(blocks[0]!, "codeblock-lang")).toBe("ts");
		expect(blocks[0]!.queryAll((n) => n.nodeName === "CODE")[0]!.textContent).toBe("const x = 1;");
		const copyBtns = byClass("codeblock-copy");
		expect(copyBtns.length).toBe(1);
		expect(copyBtns[0]!.nodeName).toBe("BUTTON");
		copyBtns[0]!.dispatch("click"); // the shim's clipboard records synchronously
		expect(copied.length).toBe(1);
		expect(copied[0]).toBe("const x = 1;");
	});

	test("meta lines: model · duration · calls, raw ts fallback, and HH:MM for a parseable ts", () => {
		const metas = byClass("entry-meta");
		expect(metas.length).toBeGreaterThanOrEqual(2);
		expect(metas.some((m) => m.textContent.includes("qwen/qwen4") && m.textContent.includes("4.2 s") && m.textContent.includes("1 tool call") && m.textContent.includes("t2"))).toBe(true);
		// "t2" is not a Date — the raw string survives. The ISO ts becomes a
		// short LOCAL time; compute the expectation the same way the app does.
		const d = new Date(ISO_TS);
		const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
		expect(firstPaint.kids[5]!.textContent).toBe(hhmm);
		expect(firstPaint.kids[5]!.textContent.includes("2026-12-18")).toBe(false);
	});

	test("user body keeps raw text (no markdown pass)", () => {
		expect(allNodes((n) => n._classes.has("body") && n.textContent.startsWith("# not a heading")).length).toBe(1);
	});

	test("the orphan tool result renders a named row — text, duration, error flag", () => {
		const rows = resultRows(firstPaint);
		expect(rows.length).toBe(1); // the orphan; the paired results are not rows
		expect(rows[0]!.firstElementChild?.textContent).toBe("tool result · bash · 5 ms · error");
		expect(rows[0]!.children[1]?.textContent).toBe("bash — ORPHAN_OUT");
	});

	test("app.js syncs the theme-color meta to the resolved theme", () => {
		// The shim prefers dark, the preference is "auto" → theme "dark" →
		// view-model's THEME_META_COLORS value for dark.
		expect(metaColorEl.getAttribute("content")).toBe("#1a1a1a");
	});

	test("composer: a refused matrix disables the prompt with the unavailable copy — no steer node", () => {
		// The fixture pane ships `controls: {}`: the D10 matrix refuses every
		// control, so the composer is disabled and carries the view-model's
		// fallback refusal ("not offered for this pane") as its title. Steer
		// moved to the ⋯ sheet — no btn-steer node is ever looked up.
		const prompt = byId.get("prompt")!;
		expect(prompt.disabled).toBe(true);
		expect(prompt.placeholder).toBe("Composer unavailable");
		expect(prompt.title).toBe("not offered for this pane");
		const send = byId.get("btn-send")!;
		expect(send.disabled).toBe(true);
		expect(send.title).toBe("not offered for this pane"); // setBtn's reason — unchanged
		expect(byId.has("btn-steer")).toBe(false);
	});
});

// --------------------------------------------- paint 2: the append + repaint
describe("append path — cards repaint in place when results land", () => {
	test("the append path fired (a second transcript fetch happened)", () => {
		expect(transcriptCalls).toBeGreaterThanOrEqual(2);
	});

	test("all four cards flipped pending → done, as NEW nodes carrying their result", () => {
		expect(secondPaint.cards.length).toBe(4); // no duplicate cards
		expect(secondPaint.cards[0]).not.toBe(firstPaint.cards[0]);
		expect(secondPaint.cards[1]).not.toBe(firstPaint.cards[1]);
		expect(secondPaint.cards[2]).not.toBe(firstPaint.cards[2]);
		expect(secondPaint.cards[3]).not.toBe(firstPaint.cards[3]);
		for (const card of secondPaint.cards) expect(card.getAttribute("data-state")).toBe("done");
		expect(cardText(secondPaint.cards[0]!, "toolcard-result")).toBe("RESULT_C1");
		expect(cardText(secondPaint.cards[0]!, "toolcard-dur")).toBe("12 ms");
		expect(cardText(secondPaint.cards[1]!, "toolcard-result")).toBe("RESULT_C2");
		expect(cardText(secondPaint.cards[1]!, "toolcard-dur")).toBe("34 ms");
		// the multi-call entry: BOTH of its cards flipped (two results, one entry)
		expect(cardText(secondPaint.cards[2]!, "toolcard-result")).toBe("RESULT_C3");
		expect(cardText(secondPaint.cards[2]!, "toolcard-dur")).toBe("5 ms");
		expect(cardText(secondPaint.cards[3]!, "toolcard-result")).toBe("RESULT_C4");
		expect(cardText(secondPaint.cards[3]!, "toolcard-dur")).toBe("6 ms");
		// the open card stayed open across the repaint; the closed one stayed closed
		expect(secondPaint.cards[0]!.open).toBe(true);
		expect(secondPaint.cards[1]!.open).toBe(false);
	});

	test("the results are NOT separate rows — the cards ARE their rows", () => {
		expect(resultRows(secondPaint).length).toBe(1); // still only the orphan
		expect(secondPaint.text.includes("RESULT_C1")).toBe(true);
		expect(secondPaint.text.includes("RESULT_C2")).toBe(true);
		expect(secondPaint.text.includes("RESULT_C3")).toBe(true);
		expect(secondPaint.text.includes("RESULT_C4")).toBe(true);
	});

	test("the repaint replaced the assistant nodes in place; everything else kept identity", () => {
		expect(secondPaint.childCount).toBe(firstPaint.childCount + 1); // exactly the new user turn
		expect(secondPaint.kids[0]).toBe(firstPaint.kids[0]); // boundary untouched
		expect(secondPaint.kids[1]).toBe(firstPaint.kids[1]); // user turn untouched
		expect(secondPaint.kids[2]).not.toBe(firstPaint.kids[2]); // c1's entry: replaced…
		expect(secondPaint.kids[3]).not.toBe(firstPaint.kids[3]); // c2's entry: replaced…
		expect(secondPaint.kids[4]).not.toBe(firstPaint.kids[4]); // c3+c4's entry: replaced once
		expect(secondPaint.kids[2]?._classes.has("assistant")).toBe(true); // …in place, same slot
		expect(secondPaint.kids[3]?._classes.has("assistant")).toBe(true);
		expect(secondPaint.kids[4]?._classes.has("assistant")).toBe(true);
		expect(secondPaint.kids[5]).toBe(firstPaint.kids[5]); // empty turn untouched
		expect(secondPaint.kids[6]).toBe(firstPaint.kids[6]); // orphan row untouched
	});

	test("the appended tail entry rendered; scroll stable; no window drift", () => {
		expect(secondPaint.kids[7]?._classes.has("user")).toBe(true);
		expect(secondPaint.text.includes("second wave")).toBe(true);
		expect(secondPaint.scrollTop).toBe(firstPaint.scrollTop); // the swap adds no scroll drift
		expect(byClass("boundary").length).toBe(1);
		expect(byClass("load-earlier").length).toBe(0);
	});
});

// ------------------------- C4: transcript-view.js — the paint/node-cache seam
/**
 * Three entries: a compaction boundary, a user row, and one assistant turn
 * carrying a single unanswered tool call. Painted through the factory directly
 * (not through app.js) so the rebuild/append contract is pinned at the seam.
 */
const VIEW_BASE = {
	session: "vsess",
	compaction: 0,
	pending: false,
	entries: [
		{ kind: "compaction", ts: "v0", id: "w0", tokensBefore: 5 },
		{ kind: "message", role: "user", ts: "v1", id: "w1", text: "go" },
		{ kind: "message", role: "assistant", ts: "v2", id: "w2", text: "working on it", toolCalls: [{ id: "vc1", name: "bash", arguments: { command: "ls" } }] },
	],
};
/** NOT a tail extension: the user row's id changed, so index 1 mismatches. */
const VIEW_REBUILD = { ...VIEW_BASE, entries: [VIEW_BASE.entries[0], { ...VIEW_BASE.entries[1], id: "w1b" }, VIEW_BASE.entries[2]] };
/** A pure tail extension of VIEW_REBUILD carrying the paired result for vc1. */
const VIEW_APPEND = { ...VIEW_BASE, entries: [...VIEW_REBUILD.entries, { kind: "tool_result", ts: "v3", id: "w3", toolCallId: "vc1", toolName: "bash", content: "VIEW_OUT", durationMs: 9 }] };

interface ViewVerdict {
	mode: "append" | "rebuild";
}
interface TranscriptView {
	paint(box: El, transcript: unknown, options: { pane: string; atBottom: boolean; onLoadEarlier?: (nextStart: number) => void }): ViewVerdict;
	reset(): void;
	clearShown(): void;
}

describe("transcript-view.js — a rebuild resets, an append preserves", () => {
	const viewBox = new El("div");
	let view: TranscriptView | null = null;
	/** The rows as the REBUILD left them — the append test's identity baseline. */
	let rebuiltRows: El[] = [];

	beforeAll(async () => {
		const mod = await import("./web/assets/transcript-view.js");
		view = mod.createTranscriptView({ requestAnimationFrame: (fn: () => void) => (fn(), 0) });
		activeElement = null;
		view.paint(viewBox, VIEW_BASE, { pane: "vp:1", atBottom: false });
	});

	test("a full rebuild closes the open card and drops focus out of the box", () => {
		const card = viewBox.queryAll((n) => n._classes.has("toolcard"))[0]!;
		expect(card.getAttribute("data-state")).toBe("pending");
		card.open = true;
		card.querySelector("summary")!.focus();
		expect(viewBox.contains(activeElement)).toBe(true);

		const verdict = view!.paint(viewBox, VIEW_REBUILD, { pane: "vp:1", atBottom: false });
		expect(verdict.mode).toBe("rebuild");

		const after = viewBox.queryAll((n) => n._classes.has("toolcard"))[0]!;
		expect(after).not.toBe(card); // the rebuild drew fresh nodes, cached or not
		expect(after.open).toBe(false); // …so the reader's open card came back closed
		expect(viewBox.contains(activeElement)).toBe(false); // focus was not carried over
		expect(document.activeElement).toBe(null); // the shim blurred the detached subtree
		// Capture the unchanged rows AFTER the cache-clearing rebuild and BEFORE
		// the append: they are the append test's identity baseline.
		rebuiltRows = [...viewBox.children] as El[];
		expect(rebuiltRows.length).toBe(3);
	});

	test("an append repaints the paired card in place, keeping focus, open state, and rows", () => {
		const card = viewBox.queryAll((n) => n._classes.has("toolcard"))[0]!;
		const entry = rebuiltRows[2]!; // the assistant row holding the card
		card.open = true;
		card.querySelector("summary")!.focus();
		expect(entry.contains(activeElement)).toBe(true);

		const verdict = view!.paint(viewBox, VIEW_APPEND, { pane: "vp:1", atBottom: false });
		expect(verdict.mode).toBe("append");

		const after = viewBox.queryAll((n) => n._classes.has("toolcard"))[0]!;
		expect(after).not.toBe(card); // the paired card is a NEW node…
		expect(after.getAttribute("data-state")).toBe("done"); // …carrying its result
		expect(after.open).toBe(true); // the reader's open card survived the repaint
		expect(viewBox.children.length).toBe(3); // the result is the card's row, not a new one
		expect(viewBox.contains(activeElement)).toBe(true); // focus came back inside the box
		expect((viewBox.children[2] as El).querySelector("summary")).toBe(activeElement); // on the repainted entry's first control
		// Unchanged rows kept their identity; only the paired entry was replaced.
		expect(viewBox.children[0]).toBe(rebuiltRows[0]);
		expect(viewBox.children[1]).toBe(rebuiltRows[1]);
		expect(viewBox.children[2]).not.toBe(rebuiltRows[2]);
		expect(viewBox.children[2]?._classes.has("assistant")).toBe(true); // …in the same slot
	});
});
// ------------- C4: instance isolation, the injected schedulers, keepScroll
/**
 * A second view must not reach the first view's seams: the document, frame
 * scheduler, and label timer are per view, and the exported el() keeps reading
 * globalThis.document. A module imported before a DOM shim installs
 * `document` must also work once it is there — the defaults resolve at use
 * time, never at import time.
 */
describe("transcript-view.js — views are isolated; the seams are per view", () => {
	/** An assistant turn whose markdown carries a plain-text token (a createTextNode call). */
	const MD_PAYLOAD = { session: "isoview", compaction: -1, entries: [{ kind: "message", role: "assistant", ts: "m0", id: "m0", text: "**bold** tail" }] };
	/** A pure tail extension of MD_PAYLOAD carrying a second plain-text assistant turn. */
	const MD_PAYLOAD2 = { session: "isoview", compaction: -1, entries: [...MD_PAYLOAD.entries, { kind: "message", role: "assistant", ts: "m1", id: "m1", text: "plain tail" }] };

	/** The custom document: every call it receives is ledgered. */
	const customDoc = {
		calls: [] as string[],
		createElement(tag: string) {
			customDoc.calls.push(`el:${tag}`);
			const e = new El(tag);
			e.setAttribute("doc", "custom");
			return e;
		},
		createTextNode(s: string) {
			customDoc.calls.push(`text:${s}`);
			return new TextNode(s);
		},
		createDocumentFragment() {
			customDoc.calls.push("frag");
			return new El("#fragment");
		},
		body: new El("body"),
		activeElement: null as El | null,
	};

	test("a second view's custom effects do not overwrite the first view or el()", async () => {
		const mod = await import("./web/assets/transcript-view.js");
		const view1 = mod.createTranscriptView({ requestAnimationFrame: (fn: () => void) => (fn(), 0) });
		const box1 = new El("div");
		view1.paint(box1, MD_PAYLOAD, { pane: "iso:1", atBottom: false });

		const frames: (() => void)[] = [];
		const view2 = mod.createTranscriptView({
			document: customDoc,
			requestAnimationFrame: (fn: () => void) => { frames.push(fn); },
			setTimeout: () => 0,
		});
		const box2 = new El("div");
		view2.paint(box2, MD_PAYLOAD, { pane: "iso:2", atBottom: true });

		// view2 painted through ITS OWN document: its markdown's plain-text
		// token went through the custom createTextNode, and its atBottom frame
		// rode the custom scheduler — queued, not run.
		expect(customDoc.calls.some((c) => c.startsWith("text:"))).toBe(true);
		// …and every ELEMENT went through the custom createElement too — the
		// document seam is threaded through the builders, not just text nodes.
		expect(customDoc.calls.some((c) => c.startsWith("el:"))).toBe(true);
		expect(frames.length).toBe(1);
		expect(box2.scrollTop).toBe(0);

		// The exported el() still reads globalThis.document — the helper is
		// untouched by the second view's construction.
		const probe = mod.el("div", { text: "probe" });
		expect(probe.textContent).toBe("probe");
		expect(probe.getAttribute("doc")).toBe(null);

		// view1 still paints through the GLOBAL document: its append draws the
		// new assistant turn's plain text through globalThis.document — nothing
		// new lands in the custom document's ledger — and its atBottom frame
		// rides the global scheduler, not view2's recorder.
		const before = customDoc.calls.length;
		box1.scrollHeight = 50;
		const verdict = view1.paint(box1, MD_PAYLOAD2, { pane: "iso:1", atBottom: true });
		expect(verdict.mode).toBe("append");
		expect(customDoc.calls.length).toBe(before);
		expect(frames.length).toBe(1);
		expect(box1.scrollTop).toBe(50);
	});

	test("a view created before the DOM shim installs document still works", async () => {
		const saved = globalThis.document;
		delete (globalThis as Record<string, unknown>).document;
		try {
			const mod = await import("./web/assets/transcript-view.js?pre-shim=1");
			// el() resolves globalThis.document at call time: with no document
			// installed it cannot build — and it must not have captured null
			// at import time.
			expect(() => mod.el("div")).toThrow();
			Object.defineProperty(globalThis, "document", { value: saved, writable: true, configurable: true, enumerable: true });
			const node = mod.el("div", { text: "late" });
			expect(node.textContent).toBe("late");
			const view = mod.createTranscriptView();
			const box = new El("div");
			const verdict = view.paint(box, MD_PAYLOAD, { pane: "iso:3", atBottom: false });
			expect(verdict.mode).toBe("rebuild");
			expect(box.children.length).toBe(1);
		} finally {
			Object.defineProperty(globalThis, "document", { value: saved, writable: true, configurable: true, enumerable: true });
		}
	});
});

describe("transcript-view.js — the Copy button's flash rides the injected scheduler", () => {
	test("a fake setTimeout captures the 1.5 s revert — no real timer is left behind", async () => {
		const mod = await import("./web/assets/transcript-view.js");
		const queued: { fn: () => void; ms: number }[] = [];
		const view = mod.createTranscriptView({
			setTimeout: (fn: () => void, ms: number) => { queued.push({ fn, ms }); return queued.length; },
			requestAnimationFrame: (fn: () => void) => (fn(), 0),
		});
		const box = new El("div");
		view.paint(box, { session: "copyflash", compaction: -1, entries: [{ kind: "message", role: "assistant", ts: "cp0", id: "cp0", text: "```js\ncode()\n```" }] }, { pane: "copy:1", atBottom: false });
		const btn = box.queryAll((n) => n._classes.has("codeblock-copy"))[0]!;
		expect(btn).toBeTruthy();
		btn.dispatch("click"); // the shim's clipboard records synchronously; the flash lands in a microtask
		await until(() => btn.textContent === "Copied", "the copied label");
		expect(queued.length).toBe(1);
		expect(queued[0]!.ms).toBe(1500);
		queued[0]!.fn(); // flush the fake scheduler: the label reverts
		expect(btn.textContent).toBe("Copy");
	});
});

describe("transcript-view.js — keepScroll over a >40-entry window", () => {
	/** 45 entries: the initial window is the last 40, so "Load earlier" reveals 5 more. */
	const LONG_ENTRIES = Array.from({ length: 45 }, (_, i) => ({ kind: "message", role: "user", ts: `L${i}`, id: `L${i}`, text: `entry ${i}` }));
	const LONG_PAYLOAD = { session: "longsess", entries: LONG_ENTRIES, compaction: -1, pending: false };

	test("Load earlier reveals the earlier chunk and restores the scroll offset", async () => {
		const mod = await import("./web/assets/transcript-view.js");
		const frames: (() => void)[] = [];
		const view = mod.createTranscriptView({ requestAnimationFrame: (fn: () => void) => { frames.push(fn); } });
		const box = new El("div");
		const revealed: number[] = [];
		view.paint(box, LONG_PAYLOAD, { pane: "lp:1", atBottom: false, onLoadEarlier: (next) => { revealed.push(next); view.paint(box, LONG_PAYLOAD, { pane: "lp:1", atBottom: false }); } });
		expect(box.queryAll((n) => n._classes.has("load-earlier")).length).toBe(1);
		box.scrollHeight = 900;
		box.scrollTop = 100;
		box.queryAll((n) => n._classes.has("load-earlier"))[0]!.dispatch("click");
		expect(revealed).toEqual([0]); // earlierStart(5) — the chunk is clamped at 0
		expect(frames.length).toBe(1); // the restore frame is queued, not run
		box.scrollTop = 0; // the DOM drifted under the restore
		frames[0]!();
		expect(box.scrollTop).toBe(100); // keep = 900 - 100 = 800; restored to scrollHeight - keep
	});

	test("clearShown drops a pending scroll restore", async () => {
		const mod = await import("./web/assets/transcript-view.js");
		const frames: (() => void)[] = [];
		const view = mod.createTranscriptView({ requestAnimationFrame: (fn: () => void) => { frames.push(fn); } });
		const box = new El("div");
		box.scrollHeight = 900;
		box.scrollTop = 100;
		view.paint(box, LONG_PAYLOAD, { pane: "lp:2", atBottom: false, onLoadEarlier: () => {} });
		box.queryAll((n) => n._classes.has("load-earlier"))[0]!.dispatch("click"); // keepScroll = 800, no re-paint followed
		view.clearShown(); // the DOM was replaced under the view — the guard AND the offset must forget
		box.scrollTop = 0;
		const verdict = view.paint(box, LONG_PAYLOAD, { pane: "lp:2", atBottom: false });
		expect(verdict.mode).toBe("rebuild");
		expect(frames.length).toBe(0); // no stale restore frame queued
		expect(box.scrollTop).toBe(0); // and the offset was not restored
	});
});
