# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

A personal operator using a browser and phone to monitor and control herdr-hosted Pi sessions. This record is scoped to the pi-web application in `scripts/pi-web`, not the wider `.pi` dotfiles/agent workspace.

## Product Purpose

Let a personal operator drive the same herdr-hosted Pi sessions from a desktop or phone browser, with streaming transcripts and workspace/tab/pane navigation.

## Positioning

A second frontend for the same herdr-hosted Pi sessions, not a copy. Browser actions act on those sessions and stay synchronized with the herdr pane.

## Operating Context

Desktop and mobile web, used by one owner to supervise and operate their own agent sessions from a browser and phone.

## Capabilities and Constraints

- Scope is pi-web only; the wider `.pi` repository is out of scope for this record.
- Preserve same-session browser control and synchronization with the herdr pane.
- Open: the detailed security, remote-path, daemon-lifetime, and API-compatibility constraints were not re-confirmed in this interview; consult `docs/pi-web.md` before changing them.

## Brand Commitments

Existing product name: pi-web. Visual direction: The usual category standard (canon), chosen deliberately after a replacement-world roll; craft bar is VS Code. Embrace conventional IDE dashboard conventions without irony or smuggled quirk.

## Evidence on Hand

- `docs/pi-web.md` — operator guide for the browser frontend, enrollment, daemon lifecycle, and session controls.
- `docs/superpowers/specs/2026-12-23-pi-web-react-workspace-design.md` — approved workspace-shell direction and compatibility constraints.
- `scripts/pi-web/web/package.json` — React 19, Vite, React Router, and xterm frontend.
- `pi-verify-t13/` — live browser screenshots, layout measurements, and accessibility verification artifacts.

## Product Principles

- Same session, same control: browser and herdr pane must act on the same session state.
- Scope is the pi-web application, not the whole `.pi` repository.
