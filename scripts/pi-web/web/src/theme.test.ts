import { afterEach, describe, expect, test, vi } from "vitest";
import { applyTheme, currentThemePref, initTheme, resolveTheme, THEME_DARK_IDS, THEME_IDS, THEME_KEY, themeMetaColor, validateThemeId } from "./theme";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.classList.remove("dark");
});

describe("theme helpers", () => {
  test("exactly the 13 concrete ids plus auto, in legacy order", () => {
    expect(THEME_IDS).toEqual(["light", "dark", "mist", "rose", "pine", "sand", "slate", "dusk", "lilac", "ember", "contrast-light", "contrast-dark", "zenburn"]);
    expect(THEME_KEY).toBe("pi-web.theme");
    expect(THEME_DARK_IDS).toEqual(["dark", "pine", "slate", "dusk", "ember", "contrast-dark", "zenburn"]);
  });

  test("validate/resolve: only the 13 ids pass; auto and junk follow the OS", () => {
    expect(validateThemeId("mist")).toBe("mist");
    expect(validateThemeId("auto")).toBeNull();
    expect(validateThemeId("LIGHT")).toBeNull();
    expect(validateThemeId(null)).toBeNull();
    expect(resolveTheme("auto", true)).toBe("dark");
    expect(resolveTheme("auto", false)).toBe("light");
    expect(resolveTheme("junk", true)).toBe("dark");
    expect(resolveTheme("rose", true)).toBe("rose");
    expect(themeMetaColor("pine")).toBe("#19201f");
    expect(themeMetaColor("nope")).toBe("#1a1a1a");
  });

  test("applyTheme paints, toggles dark, persists, and syncs theme-color", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    document.head.insertAdjacentHTML("beforeend", '<meta name="theme-color" content="#000000">');
    applyTheme("pine");
    expect(document.documentElement.dataset.theme).toBe("pine");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem(THEME_KEY)).toBe("pine");
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#19201f");
    applyTheme("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
  });

  test("auto follows the OS and persists auto", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    applyTheme("auto");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("auto");
  });

  test("initTheme re-applies auto on OS change but respects an explicit pick", () => {
    let handler: ((e: { matches: boolean }) => void) | undefined;
    let dark = false;
    vi.stubGlobal("matchMedia", () => ({
      get matches() { return dark; },
      addEventListener: (_: string, fn: typeof handler) => { handler = fn; },
      removeEventListener: vi.fn(),
    }));
    const cleanup = initTheme();
    expect(document.documentElement.dataset.theme).toBe("light");
    dark = true;
    handler?.({ matches: true });
    expect(document.documentElement.dataset.theme).toBe("dark");
    applyTheme("rose");
    dark = false;
    handler?.({ matches: false });
    expect(document.documentElement.dataset.theme).toBe("rose");
    cleanup();
  });

  test("currentThemePref falls back to auto for missing or invalid storage", () => {
    expect(currentThemePref()).toBe("auto");
    localStorage.setItem(THEME_KEY, "bogus");
    expect(currentThemePref()).toBe("auto");
    localStorage.setItem(THEME_KEY, "dusk");
    expect(currentThemePref()).toBe("dusk");
  });
});
