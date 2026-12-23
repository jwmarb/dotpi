/**
 * Tests for scripts/pi-web/keys.ts — the frozen keymap (spikes §Step 4).
 *
 * Table-driven, and every table row is run through the pure TUI model
 * (`runProgram` — ask-user.ts's `handleInput` encoded), so a program is only
 * correct if it *lands* the answer in the model, not merely if it spells the
 * measured keystrokes. The cases mirror the C1–C8 measurements:
 *
 *   - single question (C1), 3 questions mixed (C2), answer index 0 (no `down`);
 *   - the Submit tab gets its own Enter (C2/C6), gated on `allAnswered()`;
 *   - cancel = one `esc` → cancelled (C4);
 *   - allowOther: `down`×(L−1) lands on "Type something." → inputMode → send_text
 *     → Enter → wasCustom (C3);
 *   - **idempotence**: `up`×L is a stateless canonicaliser — twice in a row from
 *     any start index is safe (C7), the property that makes D6's fail-loud
 *     affordable.
 *
 * Run from the repo root: `bun test scripts/pi-web/keys.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
	applyKey,
	KEY,
	KEY_TOKENS,
	allowOtherOf,
	allAnswered,
	cancelProgram,
	initialTuiState,
	isMulti,
	keyProgramFor,
	normalise,
	rowSpan,
	runProgram,
	submitTabIndex,
	tabTo,
	targetProgram,
	totalTabs,
	validateAnswers,
} from "./keys.js";
import type { AnswerTarget, KeymapQuestion, KeySegment, TuiState } from "./keys.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const opt = (label: string) => ({ value: label.toLowerCase().replace(/\s+/g, "-"), label });
const q = (id: string, labels: string[], allowOther?: boolean): KeymapQuestion => ({
	id,
	options: labels.map(opt),
	...(allowOther === undefined ? {} : { allowOther }),
});

const SINGLE: KeymapQuestion[] = [q("q1", ["Red opt", "Green opt", "Blue opt"])]; // 3 + Other → L=4 (C1)
const MULTI: KeymapQuestion[] = [q("q1", ["A1", "A2", "A3"]), q("q2", ["B1", "B2"]), q("q3", ["C1", "C2", "C3", "C4"])];

const flatKeys = (segments: readonly KeySegment[]): string[] =>
	segments.flatMap((s) => (s.kind === "keys" ? s.keys : [`<text:${s.text}>`]));

describe("the frozen token set", () => {
	test("the nine measured spellings, lowercase, in one place", () => {
		expect(KEY_TOKENS).toEqual(["up", "down", "left", "right", "tab", "shift+tab", "enter", "esc", "escape"]);
	});
});

describe("derived constants (ask-user semantics spelled once)", () => {
	test("L counts the Other row; allowOther defaults to true (ask-user's `!== false`)", () => {
		expect(rowSpan(SINGLE[0]!)).toBe(4); // C1: 3 options + other → L=4
		expect(rowSpan(q("x", ["a", "b", "c"], false))).toBe(3);
		expect(allowOtherOf(q("x", ["a"]))).toBe(true);
	});
	test("isMulti / totalTabs / submitTabIndex follow ask-user's isMulti, +1, length", () => {
		expect(isMulti(SINGLE)).toBe(false);
		expect(isMulti(MULTI)).toBe(true);
		expect(totalTabs(MULTI)).toBe(4); // 3 questions + Submit
		expect(submitTabIndex(MULTI)).toBe(3);
	});
});

describe("single question (C1)", () => {
	test("option i = up×L down×i enter — and the model lands the answer", () => {
		const program = keyProgramFor(SINGLE, [{ option: 2 }]);
		expect(flatKeys(program)).toEqual(["up", "up", "up", "up", "down", "down", "enter"]);
		const state = runProgram(SINGLE, program);
		expect(state.submitted).toBe(true); // single-question Enter submits immediately (C1)
		expect(state.answers.get("q1")).toMatchObject({ value: "blue-opt", label: "Blue opt", index: 3, wasCustom: false });
	});

	test("answer index 0 sends NO `down` (the canonicaliser alone suffices)", () => {
		const program = keyProgramFor(SINGLE, [{ option: 0 }]);
		expect(flatKeys(program)).toEqual(["up", "up", "up", "up", "enter"]);
		expect(state1(SINGLE, program).answers.get("q1")).toMatchObject({ index: 1 });
	});

	test("the program is ONE keys segment — the C8 fast path (whole program, one socket call)", () => {
		const program = keyProgramFor(SINGLE, [{ option: 1 }]);
		expect(program).toHaveLength(1);
		expect(program[0]!.kind).toBe("keys");
	});
});

describe("multi-question (C2/C6)", () => {
	test("3 questions mixed: (up×L down×t enter)×N, then the Submit Enter", () => {
		const answers: AnswerTarget[] = [{ option: 1 }, { option: 1 }, { option: 0 }];
		const program = keyProgramFor(MULTI, answers);
		expect(flatKeys(program)).toEqual([
			// q1: L=4 → up×4 down×1 enter | q2: L=3 → up×3 down×1 enter | q3: L=5 → up×5 enter | Submit enter
			"up", "up", "up", "up", "down", "enter",
			"up", "up", "up", "down", "enter",
			"up", "up", "up", "up", "up", "enter",
			"enter",
		]);
		const state = runProgram(MULTI, program);
		expect(state.submitted).toBe(true);
		expect(state.answers.get("q1")).toMatchObject({ index: 2 });
		expect(state.answers.get("q2")).toMatchObject({ index: 2 });
		expect(state.answers.get("q3")).toMatchObject({ index: 1 });
	});

	test("the Submit tab is reached by the last answer, and its Enter is the trailing leg", () => {
		const answers: AnswerTarget[] = [{ option: 0 }, { option: 0 }, { option: 0 }];
		const program = keyProgramFor(MULTI, answers);
		const last = program[program.length - 1]!;
		expect(last).toEqual({ kind: "keys", keys: [KEY.enter] });
		// Without the trailing leg the widget sits on "Ready to submit" unanswered (C2).
		const noSubmit = runProgram(MULTI, program.slice(0, -1));
		expect(noSubmit.submitted).toBe(false);
		expect(noSubmit.currentTab).toBe(submitTabIndex(MULTI));
		expect(allAnswered(MULTI, noSubmit)).toBe(true);
		// With it, submitted:
		expect(runProgram(MULTI, program).submitted).toBe(true);
	});

	test("allAnswered() gates the program: a missing answer is refused before any keystroke", () => {
		// ask-user's Enter-on-Submit needs every answer; sending an un-answered program is C6's corruption class.
		expect(validateAnswers(MULTI, [{ option: 0 }, { option: 0 }])).toMatch(/allAnswered/);
		expect(() => keyProgramFor(MULTI, [{ option: 0 }, { option: 0 }])).toThrow(/allAnswered/);
	});

	test("an out-of-range option is refused (a `down`×N beyond the rows is a shift waiting to happen)", () => {
		expect(validateAnswers(SINGLE, [{ option: 3 }])).toMatch(/outside 0…2/); // row 3 is the Other row, not an option
		expect(validateAnswers(SINGLE, [{ option: -1 }])).toMatch(/outside/);
	});
});

describe("allowOther (C3)", () => {
	test("up×L down×(L−1) enter → text → enter; the model lands a wasCustom answer", () => {
		const program = keyProgramFor(SINGLE, [{ other: "purple-ish web answer" }]);
		expect(flatKeys(program)).toEqual([
			"up", "up", "up", "up", "down", "down", "down", // down×(L−1) = 3 → "4. Type something."
			"enter",
			"<text:purple-ish web answer>",
			"enter",
		]);
		const state = runProgram(SINGLE, program);
		expect(state.submitted).toBe(true);
		expect(state.answers.get("q1")).toMatchObject({ value: "purple-ish web answer", wasCustom: true });
	});

	test("allowOther:false removes the row — free text is refused, down cannot reach past the options", () => {
		const strict = [q("q1", ["Yes", "No"], false)];
		expect(validateAnswers(strict, [{ other: "x" }])).toMatch(/allowOther:false/);
		expect(targetProgram(strict[0]!, { option: 1 })).toEqual(["up", "up", "down"]); // L=2: the Other row is gone; the builder adds `enter` in keyProgramFor
	});
});

describe("cancel (C4)", () => {
	test("one `esc` → cancelled, no answers", () => {
		const state = runProgram(MULTI, [{ kind: "keys", keys: cancelProgram() }]);
		expect(cancelProgram()).toEqual(["esc"]); // the measured token
		expect(state.cancelled).toBe(true);
		expect(state.answers.size).toBe(0);
	});
	test("esc inside inputMode returns to the list — it does NOT cancel (ask-user's semantics)", () => {
		const program: KeySegment[] = [
			{ kind: "keys", keys: [...normalise(SINGLE[0]!), KEY.down, KEY.down, KEY.down, KEY.enter] }, // → inputMode
			{ kind: "keys", keys: [KEY.esc] },
		];
		const state = runProgram(SINGLE, program);
		expect(state.inputMode).toBe(false);
		expect(state.cancelled).toBe(false);
		expect(state.submitted).toBe(false);
	});
});

describe("idempotence (C7 — the canonicaliser property D6 is built on)", () => {
	test("up×L reaches 0 from ANY start index — and twice in a row is harmless", () => {
		for (const span of SINGLE.concat(MULTI)) {
			const L = rowSpan(span);
			for (let start = 0; start < L; start++) {
				let state = { ...initialTuiState(), optionIndex: start };
				for (const _ of normalise(span)) state = step(state, span); // first pass
				expect(state.optionIndex).toBe(0);
				for (const _ of normalise(span)) state = step(state, span); // second pass
				expect(state.optionIndex).toBe(0);
			}
		}
	});
	test("consecutive normalise() programs compose: the answer is the same as a single run", () => {
		const program = keyProgramFor(SINGLE, [{ option: 2 }]);
		const once = runProgram(SINGLE, program);
		const keys = (program[0] as Extract<KeySegment, { kind: "keys" }>).keys;
		const doubled: KeySegment[] = [{ kind: "keys", keys: [...normalise(SINGLE[0]!), ...normalise(SINGLE[0]!), ...keys] }];
		const twice = runProgram(SINGLE, doubled);
		expect(twice.answers.get("q1")).toEqual(once.answers.get("q1"));
	});
});

describe("tabTo (exported for completeness; questionnaire.ts never calls it)", () => {
	test("Tab wraps: the shortest forward leg, modulo the tab count", () => {
		expect(tabTo(0, 3, 4)).toEqual(["tab", "tab", "tab"]); // Q1 → Submit
		expect(tabTo(3, 0, 4)).toEqual(["tab"]); // Submit → Q1 wraps
		expect(tabTo(2, 2, 4)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Shared fixtures (fixtures/keys.json) — the same checked-in JSON the SPA suite
// (view-model.test.ts) reads; test-only, never fetched or built.
// ---------------------------------------------------------------------------

const kFixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "keys.json"), "utf8")) as {
	_source: string;
	cases: { name: string; questions: KeymapQuestion[]; answers: AnswerTarget[]; expectedKeys: string[] }[];
};

describe("shared fixtures: keyProgramFor against fixtures/keys.json", () => {
	test("every case: the answers validate, and the program spells expectedKeys through the model", () => {
		for (const c of kFixture.cases) {
			expect(validateAnswers(c.questions, c.answers), c.name).toBeNull();
			expect(flatKeys(keyProgramFor(c.questions, c.answers)), c.name).toEqual(c.expectedKeys);
			expect(runProgram(c.questions, keyProgramFor(c.questions, c.answers)).submitted, c.name).toBe(true);
		}
	});

	test("the fixture's options carry the required explicit string value (KeymapQuestion)", () => {
		for (const c of kFixture.cases) {
			for (const q of c.questions) {
				for (const o of q.options) {
					expect(typeof o.value, `${c.name}/${q.id}`).toBe("string");
					expect(o.value.length, `${c.name}/${q.id}`).toBeGreaterThan(0);
				}
			}
		}
	});

	test("every case: the model records the answered option's value/label/index — not just the program", () => {
		for (const c of kFixture.cases) {
			const state = runProgram(c.questions, keyProgramFor(c.questions, c.answers));
			expect(state.submitted, c.name).toBe(true);
			for (let i = 0; i < c.questions.length; i++) {
				const q = c.questions[i]!;
				const a = c.answers[i]!;
				const recorded = state.answers.get(q.id);
				expect(recorded, `${c.name}/${q.id}`).toBeDefined();
				if ("other" in a) {
					expect(recorded, `${c.name}/${q.id}`).toMatchObject({ value: a.other, wasCustom: true });
				} else {
					const opt = q.options[a.option]!;
					expect(recorded, `${c.name}/${q.id}`).toMatchObject({ value: opt.value, label: opt.label, index: a.option + 1, wasCustom: false });
				}
			}
		}
	});

	test("single-option: ONE keys segment — the C8 fast path", () => {
		const c = kFixture.cases.find((x) => x.name === "single-option")!;
		const program = keyProgramFor(c.questions, c.answers);
		expect(program).toHaveLength(1);
		expect(program[0]).toEqual({ kind: "keys", keys: c.expectedKeys });
	});

	test("multi: the trailing Submit enter is a SEPARATE segment — without it the widget sits unanswered (C2)", () => {
		const c = kFixture.cases.find((x) => x.name === "multi")!;
		const program = keyProgramFor(c.questions, c.answers);
		expect(program[program.length - 1]).toEqual({ kind: "keys", keys: [KEY.enter] });
		const noSubmit = runProgram(c.questions, program.slice(0, -1));
		expect(noSubmit.submitted).toBe(false);
		expect(allAnswered(c.questions, noSubmit)).toBe(true);
	});

	test("allow-other: keys → text → keys, and the model lands a wasCustom answer", () => {
		const c = kFixture.cases.find((x) => x.name === "allow-other")!;
		const program = keyProgramFor(c.questions, c.answers);
		expect(program.map((s) => s.kind)).toEqual(["keys", "text", "keys"]);
		const other = (c.answers[0] as { other: string }).other;
		expect(program[1]).toEqual({ kind: "text", text: other });
		const state = runProgram(c.questions, program);
		expect(state.submitted).toBe(true);
		expect(state.answers.get(c.questions[0]!.id)).toMatchObject({ value: other, wasCustom: true });
	});
});

// --- model helpers ----------------------------------------------------------

function state1(questions: KeymapQuestion[], segments: KeySegment[]) {
	return runProgram(questions, segments);
}

/** One `up` step through the model, so the idempotence loop uses the shipped semantics, not a re-implementation. */
function step(state: TuiState, question: KeymapQuestion): TuiState {
	return applyKey([question], state, KEY.up);
}
