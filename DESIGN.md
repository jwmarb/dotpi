---
name: pi-web
description: Canonical IDE workspace for herdr-hosted Pi sessions.
colors:
  background: "#1a1a1a"
  panel: "#242424"
  hover: "#2e2e2e"
  selected: "#383838"
  border: "#454545"
  text: "#e8e8e8"
  text-muted: "#b7b7b7"
  text-dim: "#a4a4a4"
  accent: "#a4c2f4"
  accent-hover: "#c3d8fa"
  accent-contrast: "#182234"
  user-bg: "#292929"
  assistant-bg: "#1a1a1a"
  tool-bg: "#222222"
  danger: "#ff8a8a"
  warning: "#fbbf24"
  success: "#4ade80"
typography:
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.45
  label-mono:
    fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, ui-monospace, monospace"
    fontSize: "12px"
    fontWeight: 700
    lineHeight: 1.4
  brand:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "17px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0.02em"
rounded:
  panel: "10px"
  rail-item: "8px"
  status-chip: "4px"
  compact-control: "2px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "18px"
  xl: "26px"
components:
  rail-item:
    backgroundColor: "{colors.background}"
    textColor: "{colors.text}"
    rounded: "{rounded.rail-item}"
    padding: "6px 8px"
  rail-item-selected:
    backgroundColor: "{colors.selected}"
    textColor: "{colors.text}"
    rounded: "{rounded.rail-item}"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-contrast}"
    rounded: "{rounded.panel}"
    padding: "8px 14px"
  composer:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text}"
    rounded: "{rounded.panel}"
    padding: "6px"
  model-panel:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text}"
    rounded: "{rounded.panel}"
    padding: "4px"
  chat-header:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text}"
    rounded: "{rounded.status-chip}"
    padding: "0 18px"
  sheet-panel:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text}"
    rounded: "{rounded.panel}"
    padding: "16px"

---

# Design System: pi-web

## Overview

**Creative North Star: "The Workspace Standard"**

pi-web is a category-standard IDE dashboard for a personal operator supervising herdr-hosted Pi sessions. It keeps the familiar web IDE shell: a topbar for workspace and tab navigation, a dense session rail, a readable chat transcript as the main reading surface, a compact composer at the bottom, and a utility sidebar for Files and Terminal. The craft bar is VS Code.

This is a deliberate canon direction, not a decorative visual world. Conventions are embraced without irony: standard controls, standard navigation, clear hierarchy, dense-but-readable data, and predictable keyboard behavior. The only distinctive gesture is precision: every control uses the active theme's semantic tokens, and the Model picker floats as an anchored panel rather than disturbing the composer.

**Key Characteristics:**
- Clean dark IDE surfaces with semantic theme tokens.
- A conventional session rail with status, cwd, remote, and waiting indicators.
- One primary Send action using `--accent` and `--accent-contrast`.
- A floating, keyboard-accessible Model dropdown anchored to its button.
- All 13 theme ids remain intact; light and dark themes share the same structure.

## Colors

The interface uses the existing semantic theme tokens. The dark default is listed above; every color is overridden by each `[data-theme]` block in `web/assets/themes.css`. No separate catalog token layer exists.

### Primary
- **Accent** (#a4c2f4): primary buttons, active tabs, working status, and focus rings.
- **Accent Hover** (#c3d8fa): hover state for primary controls.
- **Accent Contrast** (#182234): text on accent fills.

### Neutral
- **Background** (#1a1a1a): main chat and stage ground.
- **Panel** (#242424): topbar, composer, model panel, and dialog surfaces.
- **Hover / Selected** (#2e2e2e / #383838): rail and control state backgrounds.
- **Border** (#454545): full borders on panels and controls.
- **Text / Text Muted / Text Dim** (#e8e8e8 / #b7b7b7 / #a4a4a4): reading ink and secondary data.

### Semantic
- **Danger** (#ff8a8a), **Warning** (#fbbf24), **Success** (#4ade80): state colors on dark surfaces; light themes use their darker token set.

### Named Rules
**The Token-Only Rule.** Use semantic theme tokens for every surface, border, and text color. Never hardcode a blue or gray that bypasses the active theme.

**The Contrast Rule.** Primary button text must meet 4.5:1 against both the accent and accent-hover colors in all 13 themes.

## Typography

**Body:** System UI stack for fast, native-feeling controls and readable prose. **Label Mono:** JetBrains Mono / Fira Code / Consolas / ui-monospace for ids, status labels, timestamps, and code-adjacent metadata.

### Hierarchy
- **Brand** (700, 17px): the `pi-web` wordmark.
- **Body** (400, 14px, 1.45 line-height): chat prose, rail labels, and form text.
- **Label-Mono** (700, 10–12px, uppercase where space is tight): status chips and metadata.
- **Input** (16px minimum): textareas and inputs prevent mobile zoom.

## Layout

The shell is a bounded vertical composition: a topbar, an optional tab strip, then a grid with the session rail and the stage. The Chat pane is a flex column with a header, a scroll-contained Transcript, and a non-scrolling Composer. Chat content uses the theme's `--chat-content-max-width` (820px by default).

Breakpoints are 768px for desktop rail/tab layout and 1600px for the optional utility split. Below 768px the rail is hidden, the workspace/tab switcher becomes a sheet, and the Chat | Files | Term segmented control is the primary per-pane navigation. The utility sidebar caps at 42% height / 380px when expanded on desktop; the enlarged terminal overlays the composition while the chat remains mounted and inert.

Spacing follows a compact rhythm: 4px for control gaps, 8px for row padding, 12px for composer padding, 18px for stage gutters, and 26px for transcript breathing room. Safe-area bottom padding is preserved on the composer.

## Elevation & Depth

The category standard is mostly flat; hierarchy comes from borders, surface steps, and overlay layering rather than decorative shadows.

**Shadow Vocabulary**
- **Panel / popover:** `0 10px 30px rgb(0 0 0 / 35%)` — the floating Model panel and sheets.
- **Overlays:** sheets and the Kanban slide-over own their own borders and shadows above the shell; the enlarged terminal sits at z-index 40, below bell menu (70), sheets (80/81), and toasts (60).

## Shapes

Corners are controlled and conventional: 10px on standard controls, panels, and dialogs; 8px on session rail items; 4px on status chips; 2px on compact composer controls; 999px on topbar workspace pills. Borders are full 1px strokes; avoid one-sided decorative bars.

## Components

**Topbar** — Standard IDE chrome with the `pi-web` wordmark, workspace tabs, tab strip, Kanban toggle, theme select, and notifications bell. Topbar controls inherit the active theme's border and text tokens; mobile preserves horizontal scrolling.

**Session Rail** — A dense list of `.rail-item` links with a status dot, session title, cwd, remote chip, waiting chip, and right-aligned status. The active item uses `--bg-selected`; hover uses `--bg-hover`.

**Chat Header** — A 52px flex header with the session title on the left and a bordered status chip on the right.

**Transcript** — The only scrolling reading region. Markdown, code blocks, tool cards, thinking blocks, and user messages use the standard `.codeblock`, `.toolcard`, `.thinking`, and component styles in `assets/components.css`. Tool cards keep a visible disclosure affordance.

**Composer** — A panel containing the prompt textarea and one control row: Model, Thinking, More, Abort, and Send. Send is the single primary action and uses `--accent` / `--accent-contrast`. More opens a collapsed secondary row for New session, Stop session, and Force close. Refusal reasons stay visible in a compact line.

**Model Picker** — A portal-backed floating panel anchored to the Model button, clamped to the viewport, opening above or below based on available space. Supports outside click, Escape, Tab/blur dismissal, Arrow/Home/End/Enter navigation, and hidden/inert-ancestor cleanup.

**Utility Sidebar** — Pi-session-scoped Files and Terminal panels. Radix Tabs expose an active tab fill; both panels stay mounted with `forceMount` and hidden/inert state. Files use standard file-tree styles; Terminal has one enlarge control in the utility header and re-fits xterm on resize.

**Overlays** — Sheets and the Kanban board use modal semantics, focus containment, Escape dismissal, and overlap-safe background inertness. The Kanban board is read-only.

**Buttons** — `btn` base with `btn-primary`, `btn-ghost`, and `btn-danger` variants. Minimum touch size is 44px; desktop composer controls compact to 32px. Focus-visible rings follow the theme accent.

## Do's and Don'ts

### Do:
- **Do** use semantic theme tokens for every surface and state.
- **Do** keep the transcript as the only scrolling reading region and keep the composer in view.
- **Do** preserve all 13 theme ids/labels and the existing `--bg`/`--text`/`--accent` theme values.
- **Do** keep the composer's primary Send action singular and contrast-checked.
- **Do** keep the Model picker as a floating anchored portal with keyboard and outside-click dismissal.
- **Do** keep standard accessible names and 44px touch targets.
- **Do** make the enlarged terminal an in-browser overlay using the existing herdr runtime.

### Don't:
- **Don't** reintroduce decorative world metaphors or catalog/manila/oak styling.
- **Don't** hardcode a primary button color outside the active theme tokens.
- **Don't** render the Model list inline in the composer or let it float over a hidden/inert chat.
- **Don't** unmount the terminal panels when switching tabs; keep `forceMount` and hidden/inert state.
- **Don't** invent a shell picker: the terminal channel uses the host default shell through herdr `tab.create`.
- **Don't** add raster imagery; this system ships no raster assets, so no raster provenance is required.
