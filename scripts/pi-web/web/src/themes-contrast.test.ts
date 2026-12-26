import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { THEME_IDS } from "./theme";

const css = readFileSync("assets/themes.css", "utf8");

function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(first: string, second: string): number {
  const l1 = relativeLuminance(first);
  const l2 = relativeLuminance(second);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractVar(block: string, name: string): string | null {
  const match = new RegExp(`--${name}\\s*:\\s*(#[0-9a-fA-F]{6})`).exec(block);
  return match ? match[1] : null;
}

function themeBlock(id: string): string | null {
  const blockRegex = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(css)) !== null) {
    const selector = match[1];
    const body = match[2];
    if (!selector.includes(`data-theme="${id}"`)) continue;
    if (!/--accent\s*:/.test(body)) continue;
    return body;
  }
  return null;
}

describe("themes.css accent contrast", () => {
  test("themes.css contains no --catalog- tokens", () => {
    expect(css).not.toContain("--catalog-");
  });

  test("accent and accent-hover reach 4.5:1 against accent-contrast in every theme", () => {
    expect(THEME_IDS).toHaveLength(13);
    for (const id of THEME_IDS) {
      const block = themeBlock(id);
      expect(block, `theme block for ${id}`).not.toBeNull();
      const accent = extractVar(block!, "accent");
      const accentHover = extractVar(block!, "accent-hover");
      const accentContrast = extractVar(block!, "accent-contrast");
      expect(accent, `${id} --accent`).not.toBeNull();
      expect(accentHover, `${id} --accent-hover`).not.toBeNull();
      expect(accentContrast, `${id} --accent-contrast`).not.toBeNull();
      expect(contrastRatio(accent!, accentContrast!), `${id} accent vs accent-contrast`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accentHover!, accentContrast!), `${id} accent-hover vs accent-contrast`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
