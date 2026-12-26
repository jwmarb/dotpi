/**
 * Tests for scripts/pi-web/web/assets/themes.css — the contrast gate.
 *
 * Every [data-theme] palette must stay legible: --text and --text-muted on --bg
 * at WCAG AA (4.5:1), --accent on --bg at 3:1 (the AA bar for UI components and
 * large text, which is where --accent lives). The palettes are copied verbatim
 * from agegr/pi-web (MIT — see THIRD-PARTY-NOTICES.md); the upstream's own e2e
 * holds every text token, accent included, to 4.5:1 on every surface, and the
 * copied values clear that too (the tightest accent-on-bg here is 6.06:1,
 * light) — this gate asserts the plan's thresholds, not stricter inventions.
 * Only a genuinely failing COPIED pair would justify a token fix; a failing
 * value in a NEW palette is a bug in the new palette.
 *
 * The luminance and contrast-ratio math mirrors the upstream's
 * app/status-color-contrast.test.mjs: sRGB channels linearised at the 0.04045
 * knee, ITU-R BT.709 weights, (L1 + 0.05) / (L2 + 0.05).
 *
 * Run from the repo root: `bun test scripts/pi-web/themes-contrast.test.ts`
 * (auto-discovered by scripts/check.sh).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { THEME_DARK_IDS, THEME_IDS, themeMetaColor } from "./web/assets/view-model.js";
import { THEME_DARK_IDS as SRC_DARK_IDS, THEME_IDS as SRC_IDS, THEME_LABELS, themeMetaColor as srcThemeMetaColor, validateThemeId } from "./web/src/theme.ts";

// ---------------------------------------------------------------------------
// Parsing — read the real stylesheet, no fixture
// ---------------------------------------------------------------------------

const css = readFileSync(join(import.meta.dir, "web", "assets", "themes.css"), "utf8")
	.replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * Every custom property declared inside each `[data-theme="<id>"]` block
 * (selector lists like `html[data-theme="x"], [data-theme="x"]` included).
 * Repeated blocks for one id merge with the later declarations winning — the
 * cascade order the browser applies at equal specificity.
 */
function themeVariables(): Map<string, Record<string, string>> {
	const themes = new Map<string, Record<string, string>>();
	for (const match of css.matchAll(/\[data-theme="([\w-]+)"\][^{]*\{([^}]*)\}/g)) {
		const vars = themes.get(match[1]!) ?? {};
		for (const [, name, value] of match[2]!.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
			vars[name!] = value!.trim();
		}
		themes.set(match[1]!, vars);
	}
	return themes;
}

const THEMES = themeVariables();

// ---------------------------------------------------------------------------
// WCAG — relative luminance and contrast ratio (upstream's math)
// ---------------------------------------------------------------------------

function luminance(rgb: readonly number[]): number {
	const [r, g, b] = rgb.map((channel) => {
		const c = channel / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: readonly number[], b: readonly number[]): number {
	const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (high + 0.05) / (low + 0.05);
}

/** 3- or 6-digit hex to RGB; anything else is a loud failure, never a pass. */
function parseHex(value: string, theme: string, token: string): number[] {
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
	if (!hex) throw new Error(`${theme}: --${token} is not a hex color: ${value}`);
	const digits = hex[1]!.length === 3 ? [...hex[1]!].map((d) => d + d).join("") : hex[1]!;
	return digits.match(/../g)!.map((part) => parseInt(part, 16));
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/** fg token → minimum contrast ratio against --bg. 4.5:1 is WCAG AA for body
 * text; 3:1 is the AA bar for UI components, which is where --accent sits. */
const PAIRS: ReadonlyArray<{ fg: string; min: number }> = [
	{ fg: "text", min: 4.5 },
	{ fg: "text-muted", min: 4.5 },
	{ fg: "accent", min: 3 },
];

describe("themes.css contrast gate", () => {
	test("the file's [data-theme] blocks are exactly the 13 THEME_IDS", () => {
		expect([...THEMES.keys()].sort()).toEqual([...THEME_IDS].sort());
	});

	for (const id of THEME_IDS) {
		test(`${id}: text and muted on --bg meet 4.5:1, accent on --bg meets 3:1`, () => {
			const vars = THEMES.get(id);
			expect(vars, `${id}: no [data-theme="${id}"] block in themes.css`).toBeDefined();
			const bg = parseHex(vars!["bg"]!, id, "bg");
			for (const { fg, min } of PAIRS) {
				const value = vars![fg];
				expect(value, `${id}: --${fg} is not declared`).toBeDefined();
				const ratio = contrast(parseHex(value, id, fg), bg);
				expect(
					ratio,
					`${id}: --${fg} on --bg is ${ratio.toFixed(2)}:1, below the ${min}:1 threshold`,
				).toBeGreaterThanOrEqual(min);
			}
		});
	}
});

// ---------------------------------------------------------------------------
// The pre-paint script in index.html — pinned to the theme lists
// ---------------------------------------------------------------------------

/**
 * The inline script in index.html cannot import view-model.js; it restates the
 * 13 ids and the dark subset verbatim (its own comment says so). Nothing else
 * pins that restatement: a theme added to THEME_IDS would silently skip the
 * pre-paint validation and flash the wrong palette on reload. Read the real
 * file and hold the restatement to the source of truth.
 */
describe("index.html pre-paint theme script", () => {
	const html = readFileSync(join(import.meta.dir, "web", "index.html"), "utf8");
	// The one bare-<script> block in the head (the module script at the end of
	// body carries attributes and never matches).
	const inline = /<script>\s*([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";

	test("the inline script exists", () => {
		expect(inline).not.toHaveLength(0);
	});

	test("the inline script's validated id list equals THEME_IDS exactly", () => {
		const m = /if \(\[([^\]]*)\]\.includes\(s\)\)/.exec(inline);
		expect(m, "index.html's pre-paint script has no [...].includes(s) id list").not.toBeNull();
		const ids = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!).sort();
		expect(ids).toEqual([...THEME_IDS].sort());
	});

	test("the inline script's dark list equals THEME_DARK_IDS exactly", () => {
		// The validation array above quotes all 13 ids, so `toContain` on the whole
		// script proves nothing — extract the classList.toggle("dark", [...]) list
		// itself and diff it both ways against THEME_DARK_IDS.
		const m = /classList\.toggle\("dark",\s*\[([^\]]*)\]/.exec(inline);
		expect(m, "index.html's pre-paint script has no classList.toggle(\"dark\", [...]) list").not.toBeNull();
		const ids = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!).sort();
		expect(ids).toEqual([...THEME_DARK_IDS].sort());
	});

	test("the theme-color map mirrors themeMetaColor for every id", () => {
		// The inline script cannot import view-model.js, so it restates the 13
		// --bg values; this pins the restatement to the source of truth.
		const mc = /var mc = \{([^}]*)\}/.exec(inline)?.[1] ?? "";
		for (const id of THEME_IDS) {
			const m = new RegExp(`(?<![\\w-])"?${id}"?\\s*:\\s*"([^"]+)"`).exec(mc);
			expect(m, `index.html's pre-paint theme-color map has no entry for "${id}"`).not.toBeNull();
			expect(m![1], `index.html's theme-color for "${id}" drifted from themeMetaColor`).toBe(themeMetaColor(id));
		}
	});
});

// ---------------------------------------------------------------------------
// src/theme.ts (the new module) — all 13 mappings and the bell/danger pair
// ---------------------------------------------------------------------------

function blockVars(selector: RegExp): Record<string, string> {
	const vars: Record<string, string> = {};
	for (const m of css.matchAll(selector)) {
		for (const [, name, value] of m[1]!.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) vars[name!] = value!.trim();
	}
	return vars;
}

function dangerForTheme(id: string): string {
	const perTheme = THEMES.get(id);
	if (perTheme?.["danger"]) return perTheme["danger"]!;
	if ((SRC_DARK_IDS as readonly string[]).includes(id)) return blockVars(/html\.dark\s*\{([^}]*)\}/g)["danger"]!;
	return blockVars(/:root\s*\{([^}]*)\}/g)["danger"]!;
}

describe("src/theme.ts all-13 mappings and bell/danger contrast", () => {
	test("src/theme.ts THEME_IDS / THEME_DARK_IDS match the legacy lists exactly", () => {
		expect([...SRC_IDS].sort()).toEqual([...THEME_IDS].sort());
		expect([...SRC_DARK_IDS].sort()).toEqual([...THEME_DARK_IDS].sort());
		expect(SRC_IDS).toHaveLength(13);
	});

	test("every src/theme.ts id validates, has a label, and its meta color equals themes.css --bg", () => {
		for (const id of SRC_IDS) {
			expect(validateThemeId(id)).toBe(id);
			expect(THEME_LABELS[id]).toBeTruthy();
			expect(srcThemeMetaColor(id)).toBe(THEMES.get(id)?.["bg"], `${id}: meta color drifted from --bg`);
			expect(srcThemeMetaColor(id)).toBe(themeMetaColor(id));
		}
	});

	test(".bell-count --bg on --danger meets 4.5:1 for every theme", () => {
		const styles = readFileSync(join(import.meta.dir, "web", "src", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
		const bell = /\.bell-count\s*\{([^}]*)\}/.exec(styles)?.[1] ?? "";
		expect(bell).toContain("background: var(--danger");
		expect(bell).toContain("color: var(--bg");
		for (const id of SRC_IDS) {
			const bg = parseHex(THEMES.get(id)?.["bg"]!, id, "bg");
			const danger = parseHex(dangerForTheme(id), id, "danger");
			const ratio = contrast(bg, danger);
			expect(ratio, `${id}: .bell-count --bg on --danger is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
		}
});
});
// ---------------------------------------------------------------------------
