/**
 * keys — the frozen questionnaire keymap (Phase A step 4, spikes §Step 4).
 *
 * D6's canonicalisation program, expressed over `ask-user.ts` semantics and
 * frozen by the C1–C8 measurements. Two halves, both pure:
 *
 * 1. **The token set herdr accepts** (measured, identical on both channels,
 *    lowercase): `up down left right tab shift+tab enter esc escape`. These
 *    spellings are law — an unrecognised token is `invalid_key`, and a dropped
 *    Enter inside the TUI is a *shift*, not a lost keystroke (C7).
 * 2. **The tap → keystroke programs**, derived from the tool-call's structured
 *    `arguments.questions[]`, never from a terminal scrape:
 *
 *    | tap | program |
 *    |---|---|
 *    | option *i*, 1 question | `up`×L `down`×*i* `enter` |
 *    | option *i*, N questions | (`up`×L `down`×*t* `enter`)×N, then `enter` on Submit |
 *    | "Other" free text | `up`×L `down`×(L−1) `enter` → send_text → `enter` |
 *    | cancel | `esc` |
 *
 *    with `L = options.length + 1` when `allowOther` (the "Type something."
 *    row **is a selectable row** — C1/C3), and `allowOther` defaults to true
 *    (ask-user: `allowOther: q.allowOther !== false`).
 *
 * `up`×L is a **stateless canonicaliser**: Up/Down clamp (no wrap), so L Ups
 * reach index 0 from *any* start index (C7: 8 consecutive Ups from an unknown
 * index landed on 0), and two consecutive normalise programs are harmless.
 * That measured property is why D6 can fail loud instead of blind-retry.
 *
 * The `tabTo` leg of the design (Tab×totalTabs) is exported for completeness
 * and **never called** (spikes §Step 4 › surprises #2: `up`×L normalises with
 * no tab knowledge; one fewer class of shift corruption). Tab wraps — the
 * inverse of Up/Down — and the model encodes that too.
 *
 * The second half is a pure model of `ask-user.ts`'s `handleInput`
 * (`initialTuiState` + `applyKey` + `runProgram`) — clamp-not-wrap, Enter on
 * `isOther` → `inputMode`, Escape in `inputMode` → back to the list, Escape
 * elsewhere → `cancelled: true`, `allAnswered()` gating Enter-on-Submit,
 * single-question answers submit immediately, multi-question auto-advance to
 * the Submit tab. The suite runs every program through this model, so the
 * mapping lives in exactly one place: this file.
 *
 * @module scripts/pi-web/keys
 */

// ---------------------------------------------------------------------------
// The frozen token set (spikes §Step 4: "These are step 16's spellings, frozen")
// ---------------------------------------------------------------------------

export const KEY = {
	up: "up",
	down: "down",
	left: "left",
	right: "right",
	tab: "tab",
	shiftTab: "shift+tab",
	enter: "enter",
	esc: "esc",
	escape: "escape",
} as const;

export type KeyToken = (typeof KEY)[keyof typeof KEY];

/** Every token herdr accepts on both channels, as measured. `esc` is the canonical cancel. */
export const KEY_TOKENS: readonly KeyToken[] = [
	KEY.up,
	KEY.down,
	KEY.left,
	KEY.right,
	KEY.tab,
	KEY.shiftTab,
	KEY.enter,
	KEY.esc,
	KEY.escape,
];

// ---------------------------------------------------------------------------
// The question shape (structural: ask-user's `Question`, from the tool call's arguments)
// ---------------------------------------------------------------------------

export interface KeymapOption {
	readonly value: string;
	readonly label: string;
	readonly description?: string;
}

export interface KeymapQuestion {
	readonly id: string;
	readonly label?: string;
	readonly prompt?: string;
	readonly options: readonly KeymapOption[];
	/** ask-user's default is true (`allowOther: q.allowOther !== false`) — the same default lives here, once. */
	readonly allowOther?: boolean;
}

/** The effective `allowOther`, ask-user's default spelled once. */
export const allowOtherOf = (q: KeymapQuestion): boolean => q.allowOther !== false;

/** The TUI's selectable rows for a question: the options, plus "Type something." when allowOther. */
export const rowLabels = (q: KeymapQuestion): string[] =>
	[...q.options.map((o) => o.label), ...(allowOtherOf(q) ? ["Type something."] : [])];

/** `L` — the row count the canonicaliser repeats over (options + the Other row). */
export const rowSpan = (q: KeymapQuestion): number => q.options.length + (allowOtherOf(q) ? 1 : 0);

/** ask-user's `isMulti` / `totalTabs` / Submit-tab index, spelled once. */
export const isMulti = (questions: readonly KeymapQuestion[]): boolean => questions.length > 1;
export const totalTabs = (questions: readonly KeymapQuestion[]): number => questions.length + 1;
export const submitTabIndex = (questions: readonly KeymapQuestion[]): number => questions.length;

// ---------------------------------------------------------------------------
// The programs (tap → keystrokes)
// ---------------------------------------------------------------------------

/** An answer target: a numeric option index (0-based), or free text on the Other row. */
export type AnswerTarget = { option: number } | { other: string };

const isOtherTarget = (t: AnswerTarget): t is { other: string } => "other" in t;

/** `up`×L — the stateless canonicaliser (clamp-to-0 makes it idempotent, C7-measured). */
export function normalise(q: KeymapQuestion): KeyToken[] {
	return Array<KeyToken>(rowSpan(q)).fill(KEY.up);
}

/** The row index an answer targets: its option index, or the last row for free text. */
export function rowIndexFor(q: KeymapQuestion, target: AnswerTarget): number {
	return isOtherTarget(target) ? rowSpan(q) - 1 : target.option;
}

/** Why an answer set cannot be sent, or null. The Submit gate: `allAnswered()` is the length check, the range check is per row. */
export function validateAnswers(questions: readonly KeymapQuestion[], answers: readonly AnswerTarget[]): string | null {
	if (isMulti(questions) && answers.length !== questions.length) {
		return `allAnswered() gates Enter-on-Submit: ${answers.length} answers for ${questions.length} questions`;
	}
	if (!isMulti(questions) && answers.length !== 1) return `a single question takes exactly one answer, got ${answers.length}`;
	for (let i = 0; i < questions.length; i++) {
		const q = questions[i]!;
		const t = answers[i];
		if (!t) return `question ${i} (${q.id}) has no answer`;
		if (isOtherTarget(t)) {
			if (!allowOtherOf(q)) return `question ${i} (${q.id}) has allowOther:false — no free-text row exists`;
		} else if (!Number.isInteger(t.option) || t.option < 0 || t.option >= q.options.length) {
			return `question ${i} (${q.id}): option index ${t.option} is outside 0…${q.options.length - 1}`;
		}
	}
	return null;
}

/** The program for one question: `up`×L, `down`×i, `enter`. Answer 0 sends no `down`. */
export function targetProgram(q: KeymapQuestion, target: AnswerTarget): KeyToken[] {
	return [...normalise(q), ...Array<KeyToken>(rowIndexFor(q, target)).fill(KEY.down)];
}

/**
 * The full tap program as send segments: contiguous `keys` ride ONE
 * `pane.send_keys` call (spikes C8: the whole program in one socket call
 * delivered 7/7 — the fast path), and a free-text answer splits into
 * keys → text (`pane.send_text`) → keys, the C3-measured shape.
 */
export type KeySegment = { kind: "keys"; keys: KeyToken[] } | { kind: "text"; text: string };

export function keyProgramFor(questions: readonly KeymapQuestion[], answers: readonly AnswerTarget[]): KeySegment[] {
	const invalid = validateAnswers(questions, answers);
	if (invalid) throw new Error(`keyProgramFor: ${invalid}`);
	const segments: KeySegment[] = [];
	for (let i = 0; i < questions.length; i++) {
		const q = questions[i]!;
		const t = answers[i]!;
		const keys = [...targetProgram(q, t), KEY.enter];
		if (segments.length > 0 && segments[segments.length - 1]!.kind === "keys") {
			(segments[segments.length - 1] as { kind: "keys"; keys: KeyToken[] }).keys.push(...keys);
		} else {
			segments.push({ kind: "keys", keys });
		}
		if (isOtherTarget(t)) {
			segments.push({ kind: "text", text: t.other });
			segments.push({ kind: "keys", keys: [KEY.enter] });
		}
	}
	// Multi-question: the last answer lands on the Submit tab, and Submit needs its own Enter (C2/C6).
	if (isMulti(questions)) segments.push({ kind: "keys", keys: [KEY.enter] });
	return segments;
}

/** Cancel: one `esc` → ask-user submits `cancelled: true` (C4). */
export function cancelProgram(): KeyToken[] {
	return [KEY.esc];
}

/**
 * `Tab`×((target−current+total)%total) — Tab **wraps** (the inverse of Up/Down).
 * Exported for completeness; `questionnaire.ts` never calls it (spikes §Step 4
 * › surprises #2 — `up`×L normalises with no tab knowledge).
 */
export function tabTo(currentTab: number, targetTab: number, tabs: number): KeyToken[] {
	if (tabs <= 0) return [];
	return Array<KeyToken>(((targetTab - currentTab) % tabs + tabs) % tabs).fill(KEY.tab);
}

// ---------------------------------------------------------------------------
// The pure TUI model (ask-user.ts's handleInput, encoded — the suite's oracle)
// ---------------------------------------------------------------------------

export interface TuiAnswer {
	readonly value: string;
	readonly label: string;
	readonly wasCustom: boolean;
	/** 1-based, ask-user's `index` (the toolResult prints `${index}. ${label}`). */
	readonly index?: number;
}

/** ask-user's widget state: `currentTab`/`optionIndex`/`inputMode` + the answers. */
export interface TuiState {
	readonly currentTab: number;
	readonly optionIndex: number;
	readonly inputMode: boolean;
	readonly answers: ReadonlyMap<string, TuiAnswer>;
	readonly cancelled: boolean;
	readonly submitted: boolean;
}

export function initialTuiState(): TuiState {
	return { currentTab: 0, optionIndex: 0, inputMode: false, answers: new Map(), cancelled: false, submitted: false };
}

/** ask-user's `allAnswered()`. */
export function allAnswered(questions: readonly KeymapQuestion[], state: TuiState): boolean {
	return questions.every((q) => state.answers.has(q.id));
}

const withAnswers = (state: TuiState, id: string, answer: TuiAnswer): TuiState => {
	const answers = new Map(state.answers);
	answers.set(id, answer);
	return { ...state, answers };
};

/** ask-user's `advanceAfterAnswer`: single submits; multi advances, the last lands on the Submit tab. */
function advance(questions: readonly KeymapQuestion[], state: TuiState): TuiState {
	if (!isMulti(questions)) return { ...state, submitted: true, inputMode: false };
	const currentTab = state.currentTab < questions.length - 1 ? state.currentTab + 1 : questions.length;
	return { ...state, currentTab, optionIndex: 0, inputMode: false };
}

/**
 * One keystroke through ask-user's `handleInput`. A submitted/cancelled widget
 * absorbs every key (the real widget is gone — what lands then lands in the
 * composer, which is C1b's hazard, outside this model).
 */
export function applyKey(questions: readonly KeymapQuestion[], state: TuiState, token: KeyToken, pendingText?: string): TuiState {
	if (state.submitted || state.cancelled) return state;
	const multi = isMulti(questions);

	if (state.inputMode) {
		if (token === KEY.esc || token === KEY.escape) return { ...state, inputMode: false }; // back to the list
		if (token === KEY.enter) {
			const q = questions[state.currentTab];
			if (!q) return state;
			const trimmed = (pendingText ?? "").trim() || "(no response)";
			return advance(questions, withAnswers(state, q.id, { value: trimmed, label: trimmed, wasCustom: true }));
		}
		return state; // printable text arrives via send_text, modelled through `pendingText`
	}

	const q = questions[state.currentTab];
	if (multi && state.currentTab < totalTabs(questions)) {
		if (token === KEY.tab || token === KEY.right) return { ...state, currentTab: (state.currentTab + 1) % totalTabs(questions), optionIndex: 0 };
		if (token === KEY.shiftTab || token === KEY.left) return { ...state, currentTab: (state.currentTab - 1 + totalTabs(questions)) % totalTabs(questions), optionIndex: 0 };
	}

	if (state.currentTab === questions.length) {
		// Submit tab: Enter submits only when allAnswered() (ask-user's gate); Esc cancels.
		if (token === KEY.enter && allAnswered(questions, state)) return { ...state, submitted: true };
		if (token === KEY.esc || token === KEY.escape) return { ...state, cancelled: true };
		return state;
	}
	if (!q) return state;
	const rows = rowSpan(q);
	if (token === KEY.up) return { ...state, optionIndex: Math.max(0, state.optionIndex - 1) }; // clamp, no wrap (C7)
	if (token === KEY.down) return { ...state, optionIndex: Math.min(rows - 1, state.optionIndex + 1) };
	if (token === KEY.enter) {
		const index = state.optionIndex;
		if (index >= q.options.length) {
			// The Other row: Enter enters inputMode (C3: "Your answer:" appeared).
			return allowOtherOf(q) && index === q.options.length ? { ...state, inputMode: true } : state;
		}
		const opt = q.options[index]!;
		return advance(questions, withAnswers(state, q.id, { value: opt.value, label: opt.label, wasCustom: false, index: index + 1 }));
	}
	if (token === KEY.esc || token === KEY.escape) return { ...state, cancelled: true }; // submit(true)
	return state;
}

/** Run a segment program through the model. `pendingText` rides the key right after a text segment (the send_text → Enter shape). */
export function runProgram(questions: readonly KeymapQuestion[], segments: readonly KeySegment[], from: TuiState = initialTuiState()): TuiState {
	let state = from;
	let pendingText: string | undefined;
	for (const segment of segments) {
		if (segment.kind === "text") {
			pendingText = segment.text;
			continue;
		}
		for (const key of segment.keys) {
			state = applyKey(questions, state, key, pendingText);
			pendingText = undefined;
		}
	}
	return state;
}
