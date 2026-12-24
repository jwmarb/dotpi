import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const css = readFileSync("src/styles.css", "utf8");

describe("styles.css compatibility", () => {
  test("desktop bars are hidden below 768px and shown at/above it", () => {
    expect(css).toMatch(/\.workspace-tabs\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.tab-strip\s*\{[^}]*display:\s*none/);
    const wide = css.slice(css.indexOf("@media (min-width: 768px)"));
    expect(wide).toMatch(/\.workspace-tabs,[^}]*display:\s*block/);
    expect(wide).toMatch(/\.tab-strip[^}]*display:\s*block/);
  });

  test("component styles restored: status-dot, bell, btn, sheet-head, theme-select", () => {
    expect(css).toMatch(/\.status-dot\s*\{/);
    expect(css).toMatch(/\.status-dot\.status-working|\.status-working\s*\{/);
    expect(css).toMatch(/\.bell-wrap\s*\{/);
    expect(css).toMatch(/\.btn\s*\{/);
    expect(css).toMatch(/\.btn-primary\s*\{/);
    expect(css).toMatch(/\.sheet-head\s*\{/);
    expect(css).toMatch(/\.theme-select\s*\{/);
  });

  test("bell-count ink is --bg, not white on dark --danger", () => {
    const block = /\.bell-count\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(block).toContain("color: var(--bg");
    expect(block).not.toContain("color: #fff");
  });

  test("nav and sheet links get explicit 44px dimensions", () => {
    const block = /\.workspace-tabs a,[^}]*\}/.exec(css)?.[0] ?? "";
    expect(block).toContain("min-height: 44px");
    expect(block).toContain(".sheet-panel a");
    expect(block).toContain(".tab-strip a");
  });
});
