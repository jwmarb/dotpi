---
version: 1
slug: "scripts-pi-web-web-src-styles-css"
primary_target: "scripts/pi-web/web/src/styles.css"
related_targets: ["scripts/pi-web/web/src/components/WorkspaceShell.tsx","scripts/pi-web/web/src/components/Composer.tsx","scripts/pi-web/web/src/theme.ts","scripts/pi-web/web/assets/themes.css"]
---

## Scope

Full pi-web web shell in Operate mode, across desktop and mobile. Preserve the existing React/Vite frontend and Bun daemon.

## Audience and job

A personal operator supervising herdr-hosted Pi coding sessions: scan active runs, continue a conversation, control model/thinking, open files and Kanban, and drive a Bash/PowerShell terminal.

## Constraints

Preserve same-session control, herdr routes and API contracts, all existing theme ids and labels, security and remote fail-closed behavior, keyboard behavior, and mobile one-view navigation. Dark mode is required by the user. shadcn/Radix components are allowed. The craft bar is VS Code.

## Direction contract

- THESIS: The browser is a familiar IDE dashboard for supervising agent sessions; the category standard is committed without a decorative world.
- OWN-WORLD: Clean dark IDE surfaces, a conventional session rail, readable chat, and standard controls; no card catalog, port manifest, or editorial metaphor.
- STORY: The operator scans sessions, opens the active chat, and sends or steers a prompt with the same workflow as VS Code.
- FIRST VIEWPORT: Standard dark IDE shell with a session rail, active chat, and bottom composer; the Model dropdown opens as a floating anchored panel; Send is the theme's primary accent, not a mismatched blue.
- FORM: Canon chosen from the replacement roll; seed:7a147fbe4fc0ddf7; craft bar VS Code.
- FINISH: "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"

## Open decisions

None before implementation. Preserve security/remote fail-closed behavior, all 13 theme IDs, and same-session synchronization.
