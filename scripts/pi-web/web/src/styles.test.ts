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

  test("Task 12 utility, terminal, kanban, toast and viewport styles", () => {
    expect(css).toContain("@media (max-width: 1599px)");
    expect(css).toContain("@media (min-width: 1600px)");
    expect(css).toContain(".utility-sidebar");
    expect(css).toContain(".utility-panel");
    expect(css).toContain(".terminal-touch");
    expect(css).toContain(".kanban-overlay");
    expect(css).toContain(".toast-region");
    expect(css).toContain(".stage-host");
    expect(css).toMatch(/\.workspace-shell\s*\{[^}]*height:\s*var\(--app-height,\s*100dvh\)/);
    expect(css).toMatch(/\.terminal-touch[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.toast-region\s*\{[^}]*top[^}]*right:/);
    expect(css).toMatch(/@media \(max-width: 767px\)[^}]*\.toast-region[^}]*left:\s*50%/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(css).toMatch(/\.utility-sidebar[^}]*min-height:\s*0/);
    expect(css).toContain("@import \"../assets/themes.css\"");
  });
  test("rework: real xterm CSS, viewport offset, and wide-split panel display", () => {
    expect(css.startsWith('@import "../node_modules/@xterm/xterm/css/xterm.css";')).toBe(true);
    const shell = /\.workspace-shell\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(shell).toContain("min-height: 0");
    expect(shell).not.toContain("min-height: 100dvh");
    expect(shell).toContain("position: relative");
    expect(shell).toContain("top: var(--app-offset-top, 0px)");
    expect(css).toMatch(/\.utility-sidebar\.utility-wide\.split \.utility-panel\s*\{[^}]*display:\s*block/);
    expect(css).toMatch(/\.utility-sidebar\.utility-wide:not\(\.split\) \.utility-panel\[hidden\]/);
    expect(css).toMatch(/\.utility-panel\[hidden\]\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.stage-host\[inert\]\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.terminal-evicted\s*\{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.terminal-evicted button\s*\{[^}]*min-height:\s*44px/);
    const wide = css.slice(css.lastIndexOf("@media (min-width: 1600px)"));
    expect(wide).toMatch(/\.pi-composition\.split\s*\{[^}]*flex-direction:\s*row/);
    expect(wide).toMatch(/\.pi-composition\.split \.pi-chat-view[^}]*flex:\s*1/);
    expect(wide).toMatch(/\.pi-composition\.split \.utility-sidebar[^}]*flex:\s*1/);
  });
  test("canon layer: no Card Catalog remnants, primary accent and model panel", () => {
    expect(css).not.toContain("--catalog-");
    expect(css).not.toContain(".catalog-");
    expect(css).not.toContain("Card Catalog");
    expect(css).not.toMatch(/manila|oak|guide-red/i);
    const btnPrimary = /\.btn-primary\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(btnPrimary).toContain("var(--accent)");
    expect(btnPrimary).toContain("var(--accent-contrast)");
    expect(btnPrimary).not.toContain("#245bce");
    expect(css).toMatch(/\.model-panel\s*\{[^}]*position:\s*fixed/);
    expect(css).toMatch(/\.composer-secondary\.is-collapsed\s*\{[^}]*display:\s*none/);
    expect(css).toContain(".rail-item");
    expect(css).toContain(".topbar-tools");
    expect(css).toContain(".chat-header");
    expect(css).toContain(".utility-shell-entry");
    expect(css).toContain(".terminal-enlarge");
    expect(css).toContain(".utility-sidebar.utility-enlarged");
    expect(css).toContain('@import "../assets/themes.css"');
    expect(css.indexOf('@import "../assets/themes.css"')).toBeLessThan(css.indexOf("/* Mobile-first shell"));
  });
  test("rework: chevron, mobile topbar scroll, and narrow model panel", () => {
    expect(css).toMatch(/summary \.chevron\s*\{[^}]*display:\s*inline-block/);
    expect(css).toMatch(/details\[open\] > summary \.chevron\s*\{[^}]*rotate\(180deg\)/);
    expect(css).not.toMatch(/\n\.topbar\s*\{[^}]*overflow:\s*visible/);
    expect(css).toMatch(/@media \(max-width: 767px\)\s*\{[^}]*\.topbar\s*\{[^}]*overflow-x:\s*auto/);
    // Inline JS width/max-height must win: no layout-viewport min/max
    // constraints on .model-panel may fight the visual-viewport sizing.
    const modelPanel = /\.model-panel\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(modelPanel).not.toContain("min-width");
    expect(modelPanel).not.toContain("max-width");
    expect(modelPanel).not.toContain("max-height");
    const btnPrimary = /\.btn-primary\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(btnPrimary).toContain("color: var(--accent-contrast)");
    expect(css).toContain(".composer-send");
  });
  test("btn-primary and composer-send consume accent tokens", () => {
    const btnPrimary = /\.btn-primary\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(btnPrimary).toContain("background: var(--accent)");
    expect(btnPrimary).toContain("border-color: var(--accent)");
    expect(btnPrimary).toContain("color: var(--accent-contrast)");
    expect(css).toMatch(/\.composer-send-row \.btn-primary\s*\{[^}]*flex:\s*0 0 auto/);
  });
});
