import { useState } from "react";
import { applyTheme, currentThemePref, THEME_IDS, THEME_LABELS } from "../theme";

/** Native <select> picker — keyboard-operable for free, like the legacy one. */
export function ThemePicker() {
  const [pref, setPref] = useState(() => currentThemePref());
  return (
    <>
      <label htmlFor="theme-select" className="sr-only">
        Color theme
      </label>
      <select
        id="theme-select"
        className="theme-select"
        aria-label="Color theme"
        value={pref}
        onChange={(event) => {
          applyTheme(event.target.value);
          setPref(event.target.value);
        }}
      >
        <option value="auto">System (auto)</option>
        {THEME_IDS.map((id) => (
          <option key={id} value={id}>
            {THEME_LABELS[id]}
          </option>
        ))}
      </select>
    </>
  );
}
