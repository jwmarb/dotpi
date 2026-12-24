/**
 * Theme preference — restores the legacy `view-model.js` contract verbatim:
 * the 13 concrete ids in picker order, `auto` as the OS-following absence of
 * a choice, the `pi-web.theme` localStorage key, the dark subset driving
 * `html.dark`, and the `theme-color` meta sync. The pre-paint script in
 * index.html restates the same lists (pinned by themes-contrast.test.ts).
 */

export const THEME_IDS = [
  "light",
  "dark",
  "mist",
  "rose",
  "pine",
  "sand",
  "slate",
  "dusk",
  "lilac",
  "ember",
  "contrast-light",
  "contrast-dark",
  "zenburn",
] as const;

export type ThemeId = (typeof THEME_IDS)[number];

export const THEME_DARK_IDS: readonly ThemeId[] = ["dark", "pine", "slate", "dusk", "ember", "contrast-dark", "zenburn"];

export const THEME_KEY = "pi-web.theme";

export const THEME_LABELS: Record<ThemeId, string> = {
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

const THEME_META_COLORS: Record<ThemeId, string> = {
  light: "#ffffff",
  dark: "#1a1a1a",
  mist: "#f4f8f7",
  rose: "#fcf7f8",
  pine: "#19201f",
  sand: "#faf6ee",
  slate: "#161b26",
  dusk: "#1e1a24",
  lilac: "#f8f6fc",
  ember: "#1f1a16",
  "contrast-light": "#ffffff",
  "contrast-dark": "#000000",
  zenburn: "#3f3f3f",
};

export function validateThemeId(value: unknown): ThemeId | null {
  return typeof value === "string" && (THEME_IDS as readonly string[]).includes(value) ? (value as ThemeId) : null;
}

export function resolveTheme(pref: unknown, prefersDark: boolean): ThemeId {
  const id = validateThemeId(pref);
  if (id) return id;
  return prefersDark ? "dark" : "light";
}

export function themeMetaColor(theme: unknown): string {
  return typeof theme === "string" && Object.hasOwn(THEME_META_COLORS, theme) ? THEME_META_COLORS[theme as ThemeId] : "#1a1a1a";
}

export function currentThemePref(): string {
  try {
    return validateThemeId(localStorage.getItem(THEME_KEY)) ?? "auto";
  } catch {
    return "auto";
  }
}

function prefersDark(): boolean {
  try {
    return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

/** Apply `pref` ("auto" or a theme id): paint it, persist it, sync the meta and picker. */
export function applyTheme(pref: string): ThemeId {
  const theme = resolveTheme(pref, prefersDark());
  document.documentElement.dataset.theme = theme;
  document.documentElement.classList.toggle("dark", THEME_DARK_IDS.includes(theme));
  try {
    if (pref === "auto" || validateThemeId(pref)) localStorage.setItem(THEME_KEY, pref);
  } catch {
    // Storage blocked: the theme applies for this page only.
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", themeMetaColor(theme));
  const select = document.querySelector<HTMLSelectElement>("#theme-select");
  if (select && select.value !== pref) select.value = pref;
  return theme;
}

/** Initial resolve plus the OS-flip listener while the preference is "auto". */
export function initTheme(): () => void {
  applyTheme(currentThemePref());
  let mq: MediaQueryList | undefined;
  try {
    mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : undefined;
  } catch {
    mq = undefined;
  }
  const handler = () => {
    if (currentThemePref() === "auto") applyTheme("auto");
  };
  mq?.addEventListener?.("change", handler);
  return () => mq?.removeEventListener?.("change", handler);
}
