# pi-web React workspace redesign — 2026-12-23

> **Status: draft for owner approval.** The owner selected the IDE-style workspace shell, nested herdr workspaces/tabs, and a Vite build. No product code has been changed.

## Intent and why

The current pi-web is a useful but dense vanilla-JS SPA: it exposes Pi sessions as a rail plus a separate tab strip, has no real terminal/file/workspace model, uses free-text model selection, and has mobile and overlay collisions visible in the captured GUI. The owner wants a friendlier desktop and mobile interface while retaining pi-web's ability to drive existing herdr-hosted Pi sessions.

This redesign replaces that frontend with React, React Router, Vite, and shadcn/ui, and organizes the interface around the owner's actual herdr workspace/window/pane model. It also addresses the nine requested changes: Kanban is not a separate tab; non-Pi panes are pure terminals; streaming is supported; LiteLLM models are a dropdown; the composer has Pi-like slash/command/skill completion; each Pi session has a file tree and terminal sidebar; pi-remote status is visible; browser tabs are workspaces containing Pi sessions and other terminal panes/tabs; and chat has a better-looking, more readable UI.

## Goals

- Provide a responsive IDE-style workspace shell that works at desktop and phone sizes without losing the existing session controls.
- Represent herdr's nested `workspace -> tab -> pane` hierarchy explicitly.
- Keep Pi chat, pure terminal panes, file browsing, and an interactive terminal sidebar in the appropriate places.
- Preserve live updates and input arbitration while making streaming and navigation feel continuous.
- Use shadcn/ui components and accessible, token-driven visual design rather than another ad-hoc DOM shell.
- Verify physical layout with browser screenshots at desktop and mobile sizes, not only with DOM tests.

## Non-goals and anti-goals

- Do not replace herdr, Pi, the TUI, or the existing daemon's role as the control plane.
- Do not add a separate Kanban tab or make Kanban a second writer of canonical board state.
- Do not show chat chrome, model controls, or a Pi composer for a non-Pi terminal pane.
- Do not expose LiteLLM credentials to browser JavaScript or put the root-equivalent access token in a route URL.
- Do not weaken enrollment, bind guards, the server-side control matrix, per-verb effects injection, or the existing herdr wire-contract tests.
- Do not create a second parser for session transcripts, skills, remote paths, tunnel state, or Kanban projections.
- Do not add unrelated git, media, diagram, or full IDE features as part of this request.

## Constraints and compatibility

- **The owner explicitly supersedes the earlier no-build constraint for this deliverable.** `docs/superpowers/specs/2026-12-23-pi-web-architecture-design.md` remains historical context; this request authorizes a Vite-generated static frontend. The production daemon remains Bun-based and serves built static assets; no Node server runtime is introduced.
- Keep the existing token/cookie enrollment flow, including `#enroll=` bootstrap and hash removal, authentication on every `/api/*` route, and the existing security model.
- Preserve the existing D10 control matrix, per-pane input queue/lease, stop/abort behavior, active-branch transcript semantics, and questionnaire proof requirements.
- herdr remains the source of workspace/tab/pane identity and session control. Existing socket/CLI contracts and their tests must not be silently reinvented.
- Reuse the existing remote path policy, tunnel state, session-environment tags, skill/agent grammars, and Kanban projection where applicable. A new adapter may cross those seams, but must not duplicate their parsing or write rules.
- Active chat streams and terminal buffers must survive workspace/tab navigation and the Kanban overlay. Use a bounded keep-alive/LRU policy for off-screen terminals rather than allowing unbounded browser memory growth.
- Use TDD for behavior changes, including focused failing tests before implementation and the relevant existing suites afterward. Update the repository gate for the new frontend typecheck/build scope.


## Builder-check resolutions

These are the orchestrator's compatibility calls, included for owner review:

1. The Terminal sidebar attaches to an existing non-Pi herdr terminal pane in the same workspace/cwd/host; if none exists, it is created through herdr `tab.create`, never as a second daemon-owned shell. Sidebar input uses the same per-pane queue/lease.
2. The left rail is workspace-scoped with herdr-tab sections, so cross-tab parent/child attribution remains visible. Selecting a child routes to its actual tab/pane; orphans route to their own pane and never to a parent.
3. Start Session keeps herdr's focused-workspace targeting. Browser route changes do not change herdr focus; after creation, navigate to the returned workspace/tab/pane.
4. The parent-only daemon lifetime is unchanged; pure-terminal and orphan views do not extend daemon lifetime.
5. The existing pending-questionnaire bell dropdown and opt-in webhook remain; the new badge only hides zero and improves presentation.
6. Existing `/api/sessions`, `/api/transcript`, and `/api/events` remain compatible; new workspace/file/terminal/catalog APIs are additive.

## Approaches considered

### A — IDE-style nested workspace shell (selected)

Top-level workspace tabs represent herdr `workspace_id` values. Inside the active workspace, secondary navigation represents herdr `tab_id` values. A workspace-scoped left rail lists Pi sessions and pure terminal panes, grouped by herdr tab; the center is either streaming Pi chat or a full terminal; a right utility sidebar contains Files and Terminal for the active Pi session. Kanban opens as a workspace-scoped slide-over.

**Why selected:** it matches the owner's nested workspace choice and the requirement for a terminal beside each Pi session. It avoids the permanent four-column layout's width problem and the bottom-terminal drawer's vertical-space problem.

### B — Permanent four-column split (rejected)

Left panes, files, chat, and terminal are all visible simultaneously. It is useful on very wide monitors but cannot preserve a usable chat reading column and terminal width at 1440px.

### C — Activity bar + bottom terminal (rejected)

A far-left activity bar switches one sidebar and a bottom drawer holds the terminal. It preserves horizontal chat width but starves vertical space on 900px-high screens, hides the pane list while browsing files, and does not put the terminal beside the Pi session.

### Build approaches

- **Vite build output served by the existing Bun daemon (selected by the owner):** normal React/Vite/shadcn development and production build, with static assets served by the current security boundary.
- **Preserve the old no-build SPA:** rejected by the owner for this request because it cannot provide the requested React/Vite/shadcn architecture without a separate compatibility layer.

## Decided interface design

### Workspace and pane navigation

- Use React Router routes of the form `/w/:workspaceId/t/:tabId/p/:paneId`. `/` redirects to the first available workspace/tab/pane; unknown or stale identifiers produce an actionable empty state rather than a blank screen.
- The top desktop bar contains workspace tabs, one per herdr workspace. A secondary herdr-tab strip appears only when the active workspace has multiple tabs. On mobile, workspace and herdr-tab selection live together in one pane-switcher sheet to avoid stacked navigation bars.
- The left rail is collapsible and workspace-scoped, with herdr-tab sections so cross-tab parent/child attribution remains visible. It has separate **Pi Sessions** and **Terminals** groups and preserves the existing orphan group. Selecting a child routes to its actual tab/pane; an orphan routes to its own pane, never to a parent. Each row exposes status with text/icon as well as color, cwd basename, and a remote-host chip only when applicable.
- The center stage is route-driven. A Pi pane renders the chat workspace; a non-Pi pane renders only a minimal terminal header and the terminal canvas. There is no chat transcript, model picker, thinking control, or Pi composer in the pure-terminal mode.
- The right utility sidebar is Pi-session-scoped and collapsible/resizable. Below 1600px it is tabbed **Files | Terminal**; at wider sizes an optional vertical split is available. Files are rooted at the session cwd and support read-only preview. Terminal attaches to an existing non-Pi herdr terminal pane in the same workspace/cwd/host, or to one created through herdr; it is not a second daemon-owned shell and remains mounted when hidden.
- Kanban is a query-controlled slide-over (`?kanban=open`) over the current workspace route, not a route tab. It consumes the existing read-only Kanban projection/pane through a verified adapter and never takes ownership of board mutations. Closing it leaves chat and terminal connections mounted.

### Chat and composer

- Retain the active-branch transcript and existing questionnaire/tool-result semantics, but render a polished reading experience: a centered reading column, grouped consecutive tool activity, clear pending/error states, lazy syntax highlighting, and an actionable empty state.
- Stream incremental transcript updates over the authenticated event channel, with replay/reconnect and sticky-bottom behavior. Upward scrolling disengages auto-follow and reveals **Jump to latest**. Do not announce every token through `aria-live`; announce only coarse lifecycle events in a dedicated live region.
- The composer is a shadcn/ui surface with an auto-growing textarea, compact model/thinking controls, a visible `/` trigger, and legal Abort/Send actions. Model selection is a searchable Combobox populated from a server-side LiteLLM catalog, with a custom-model fallback if the catalog is unavailable.
- Slash completion is portaled above the composer so it is not clipped. It groups commands and skills, shows descriptions/parameter hints, and supports arrows, Tab, Enter, and Escape while retaining textarea focus through `aria-activedescendant`.
- Toasts move away from the composer: top-right on desktop and top-center on mobile. The zero attention badge is hidden; only actual pending work produces a badge. The existing pending-questionnaire bell dropdown and opt-in webhook remain intact.

### Mobile and accessibility

- Mobile uses a single top-level switcher, then a per-Pi-session **Chat | Files | Term** segmented view. Pure terminals get a compact touch accessory bar above the keyboard.
- Use `100dvh` and `visualViewport` handling so the composer and upward completion popover remain visible with the OS keyboard. Inputs remain at least 16px and touch targets at least 44px.
- Provide a documented way to leave an xterm.js region (for example `Ctrl+Shift+Esc` or `F6`), visible focus, semantic landmarks, and keyboard-operable shadcn widgets.
- Bind status and semantic colors to the existing theme tokens, preserve the contrast gate, and respect reduced motion.

## Backend and integration work

The frontend cannot be completed as a cosmetic swap. The following server contracts are required, with protocol verification before implementation where the current record is incomplete:

1. **Workspace projection:** extend the daemon's snapshot projection with workspaceId, tabId, terminalId, agentKind, cwd, labels, and non-Pi pane membership. Existing row fields and control behavior remain compatible; tests are updated additively.
2. **Streaming:** provide incremental transcript deltas and terminal output over authenticated SSE, retaining the replay ring and reconnect behavior. If herdr does not provide a suitable output delta, use the verified `pane.read`/output-event seam and incremental JSONL tailing rather than repeated whole-transcript fetches.
3. **LiteLLM catalog:** add an authenticated server-side catalog endpoint using the existing LiteLLM response/model parsing and secret handling. The browser receives model IDs/metadata only, never credentials. Preserve a custom model ID path on failure.
4. **Files:** add authenticated read-only list/read endpoints rooted at the active session cwd. Remote sessions must use the existing pi-remote path policy/tunnel operations; no second path mapper is allowed.
5. **Terminals:** add authenticated terminal read/input/output endpoints for pure panes and the sidebar. The sidebar targets an existing non-Pi herdr terminal pane (or one created through herdr), reuses herdr's verified `pane.read`, `pane.send_text`, and `pane.send_keys`/CLI Enter behavior, and shares the existing injection queue. Verify the exact output subscription/read protocol in an approved spike before coding against it.
6. **pi-remote status:** expose host/state metadata using the existing session-environment and tunnel-state readers. Do not invent a second remote-status source.
7. **Kanban:** consume the existing read-only projection or pane through a narrow adapter. Canonical Kanban state remains owned by the orchestrator extension.
8. **Completions:** provide a server-side command/skill catalog using the existing skill/agent grammars and a verified Pi command metadata source. Do not maintain a divergent browser-side parser.

## File and delivery shape

- Use `scripts/pi-web/web/` as the Vite frontend root, with React source under `src/` and build output under `web/dist/`. Update `webDistDir()` and the static server to serve that output, including an explicit non-API SPA fallback for React Router routes while preserving `/api/*`, `/healthz`, enrollment, and static-file path checks.
- Keep daemon/server changes under `scripts/pi-web/` and reuse existing extension libraries through their established seams. Do not change the gated launcher's startup/import contract unless a test proves it necessary.
- Update `docs/pi-web.md` and the relevant architecture/design records to describe the new build and API contracts. Do not include unrelated dirty files in the design commit.

## Verification required before completion

- Focused TDD suites for every new reducer/API/terminal/streaming behavior, the existing pi-web suite, frontend typecheck/build, and the repository's full check gate.
- Browser screenshots and computed-layout checks at 1440x900, 1280x800, 1920x1080, and 390x844; include chat, pure terminal, Files/Terminal sidebar, Kanban overlay, LiteLLM picker, slash completion, toast, and virtual-keyboard states.
- Verify no toast/composer overlap, no zero badge, no clipped popovers, no horizontal overflow, usable touch targets, keyboard escape from terminals, and no per-token live-region flooding.
- Prove that streaming continues across Kanban open/close and that terminal buffers survive navigation without unbounded retention.
- Run runtime verification in a suitable container if Docker and a prebuilt image are available; otherwise report the verification as inconclusive rather than claiming it ran.

## Left to the builder

Dependency versions, component composition, bundle splitting, the exact terminal output protocol spike, completion-catalog metadata source, Kanban projection discovery, and the concrete remote/file adapter implementation are implementation details. They must be resolved from the existing code and measured behavior, not by guessing at undocumented herdr or LiteLLM APIs. Any question that changes the owner-selected interface or security behavior goes back to the owner; the rest is the builder's call.
