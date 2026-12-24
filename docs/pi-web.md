# pi-web — drive herdr-hosted pi sessions from a browser

Operator guide. Verified against herdr 0.9.3 (protocol 22), bun 1.4.3, Windows 11 on 2026-12-17.
Line refs move; grep before quoting. The owner documents are the design
(`docs/superpowers/specs/2026-12-16-pi-web-design.md`, decisions D1–D11), the build record
(`docs/superpowers/plans/2026-12-16-pi-web-plan.md`), the measurements
(`docs/pi-web-spikes.md`), and the herdr wire record (`docs/pi-web-herdr-protocol.md`). This
guide points at those; it never restates them.

## §1 What it is

A token-guarded, mobile-first web app — a **second frontend** to the same sessions, not a copy:
an action taken in the browser shows up in the herdr pane and vice versa. It lists every
herdr-hosted pi session as a hierarchy tree (parents top level, subagent children nested under
their parent), streams each session's active-branch transcript, and drives it — prompts,
questionnaire answers, abort, model switch, start, stop — through herdr's socket API with a CLI
fallback. It appears on its own when a parent session starts and disappears when none remain.

| Piece | Where |
|---|---|
| Launcher (gated, auto-loaded extension) | `agent/extensions/pi-web/index.ts` — its rules: `agent/extensions/pi-web/AGENTS.md` |
| Daemon + HTTP/SSE server + web UI + CLI | `scripts/pi-web/` (dependency-free; each module's header owns its rule) |
| Config (gitignored state dir) | `agent/pi-web/config.json` — template: `agent/pi-web/config.example.json` |
| State (pid/heartbeat/token/enroll-codes/log) | `agent/pi-web/` (gitignored) |

## §2 Starting the daemon

**Automatic.** The launcher fires one detached spawn on `session_start` with reason `startup`,
gated to an interactive TUI and to non-child sessions (subagent children bail). It costs pi
nothing: no await, no network, no herdr call, every failure swallowed. Single instance is the
daemon's own claim (a pid+heartbeat lock in the state dir; a second spawn exits silently, a stale
lock is reclaimed).

**Lifetime (D3).** The daemon counts **parent** sessions only — a subagent pane neither starts,
keeps alive, nor terminates it. At zero parents it exits after a 60 s grace (`graceMs`; insurance
for herdr's detection lag, and a parent appearing inside the window cancels the exit).

**Crash recovery.** The daemon writes nothing that needs repairing: kill -9 leaves only a stale
lock, and the next parent session's launcher re-checks and reclaims it — the respawn IS the gate
re-running.

**Manual control.**

```sh
bun scripts/pi-web/cli.ts serve             # start detached (already running ⇒ no-op)
bun scripts/pi-web/cli.ts status            # daemon pid, heartbeat, token, bind decision, live codes
bun scripts/pi-web/cli.ts stop              # SIGTERM → clean shutdown: lock dropped, server closed
bun scripts/pi-web/daemon.ts --selftest     # endpoint/config/auth/bind decisions; binds nothing,
                                            # touches no lock — safe beside a live daemon
```

At startup the daemon scrubs its environment (D8): pane-scoped identity (`HERDR_PANE_ID` and
friends), provider keys and session secrets are stripped; the endpoint (`HERDR_SOCKET_PATH`) and
the runtime floor survive. The endpoint ladder is env → lock file → CLI verbs
(`docs/pi-web-herdr-protocol.md` §1).

## §3 Enrolling a device (QR)

```sh
bun scripts/pi-web/cli.ts enroll            # --print-only skips the QR block
```

It mints a **single-use** enrollment code (120 s TTL) and prints
`http://<host>:<port>/#enroll=<code>` plus a terminal QR (half-block renderer over a vendored
encoder). The host is the first configured `interfaces` entry, or loopback when none is — the URL
is printed, never guessed. The phone scans it; the page exchanges the code for the long-lived
credential (`POST /api/enroll`) and the daemon sets it as an **HttpOnly cookie**
(`SameSite=Lax`, `Secure` under `lan-tls`); `history.replaceState` strips the code from the URL.
The token itself never appears in a QR, a URL, or a log — the code is the only credential that
travels, and consumed codes are persisted so a daemon restart cannot re-issue them.

`bun scripts/pi-web/cli.ts token` prints the access token directly (with its root-equivalent
warning); `--rotate` mints a new one and kills the old — every device must re-enroll.

## §4 Where it listens (D2)

Config lives in `agent/pi-web/config.json` (copy the template; a malformed file falls back to
defaults with one warning — it never blocks startup).

| `trust` | Bind | Notes |
|---|---|---|
| `"mesh"` (default) | the named Pangolin interface(s) in `interfaces`, plaintext HTTP | Accepted inside the Pangolin (WireGuard) tunnel — the owner's confirmed choice. Empty `interfaces` ⇒ loopback only (local development; unreachable from the phone). |
| `"lan-tls"` (opt-in) | the same named interfaces over HTTPS | **Refuses to start** without `tls.cert` + `tls.key`, and prints the elevated firewall step it needs (the daemon never runs it — that requires elevation): `New-NetFirewallRule -DisplayName "pi-web <port>" -Direction Inbound -Action Allow -Protocol TCP -LocalPort <port> -Profile Private` |

**The bind guard refuses every wildcard** (`0.0.0.0`, `::`, `*`, empty) in both modes: the token
drives pi's bash tool, so a token-guarded service on all interfaces is a network-exposed root.
Default port 8791.

## §5 Driving sessions

The tree nests children by the D3 attribution the daemon ships (`ownerPane` — the parent's pane
id from the run record's `meta.json`); a child whose owner is not a live parent lands in one
collapsible **orphans** group, never top level. Children are collapsed by default with a persisted
"show subagents" toggle. The transcript is the **active branch only** (leaf→root walk — an
abandoned branch never renders), with a visible compaction boundary and a capped initial payload
(`maxInitialEntries`, default 200) that lazy-loads older entries on scroll-up. The composer shows
an "in use at the terminal" chip when the per-pane injection queue (D7) is contended — terminal
typing and browser taps are serialised, not last-write-wins.

**The transcript is a reading surface, not a log dump.** The `/api/transcript` entries carry the
assistant turn whole — prose `text`, `thinking`, and each tool result's `content` (capped at
16 KB per result, flagged `contentTruncated` when clipped), `isError`, and `diff` for edit calls
— and the UI renders what actually happened. Assistant prose is markdown: headings, lists, pipe
tables, blockquotes, fenced code blocks with a language tag and an always-visible Copy button,
and links that survive only `http:`/`https:`/`mailto:` — everything else renders as inert text,
and no part of the frontend touches `innerHTML`. Tool calls collapse into cards
(pending/done/error states, formatted arguments, the result, added/removed diff lines) and
results render
inside their own card — an orphan result still stands alone; thinking is a collapsed details
block, never auto-expanded. Prose sits in a reading column (`--chat-content-max-width`, 820px)
at 14px/1.7.

**Themes.** Fourteen palettes — the 13 token palettes (`light`, `dark`, `mist`, `rose`, `pine`,
`sand`, `slate`, `dusk`, `lilac`, `ember`, `contrast-light`, `contrast-dark`, `zenburn`; adapted
from agegr/pi-web under MIT — `THIRD-PARTY-NOTICES.md`) plus `auto`, which follows
`prefers-color-scheme`. The picker is a native `<select>` in the tree panel head (not the `⋯`
sheet — that is pane-scoped and unreachable at zero panes); the choice persists under
`pi-web.theme` (localStorage) and is applied before first paint, so there is no flash.
`contrast-*` targets WCAG AAA; zenburn keeps its own colours with the dim text lifted to AA;
`scripts/pi-web/themes-contrast.test.ts` gates the token table (text/muted ≥ 4.5:1, accent ≥ 3:1
on `--bg`, every palette). Enter-to-send is gated to fine pointers — on touch, Enter inserts a
newline and the Send button sends.

**Not ported** from the reference's React app: file explorer/viewer, git panel, terminal, Prism
syntax highlighting (mono + code chrome carries the perceived value), mermaid/PlantUML/KaTeX and
media rendering, virtualisation (the payload caps at 200 entries anyway), and the
View-Transitions circular theme wipe.

Questionnaires (D6): pending detection is **JSONL-primary** — a `questionnaire` toolCall with no
matching toolResult (herdr never reported `blocked` for an open questionnaire: 0/20 measured).
The modal renders options from the structured tool-call arguments, never a terminal scrape;
delivery is **proven** by waiting for the matching toolResult. Unproven ⇒ fail loud and disable
the modal — no blind retry (a retry can double-submit into the next tab). The bell icon (D1)
counts pending **parents** with children rolled up (no alert storm), mirrored into the title and
favicon — pull-only in v1. The opt-in webhook is off by default; when on it POSTs metadata only
(`{session, pane, label, status, ts}` — never transcript text, never answers) on the edge
transition into a pending questionnaire.

Which controls are legal in which state (D10) is **enforced server-side** — every POST consults
the matrix first and answers 409 with the reason; the UI only renders the verdicts. Start (D4)
accepts **any path, always `--approve`** (the owner is trusted; the `projects` config entries are
picker conveniences, not an allowlist).

## §6 Stopping a session (D5 — measured)

herdr has no `agent stop`. Stop is a drain pipeline, and **Abort** (Esc only — `app.interrupt`)
stays a separate, lighter verb:

`Esc` (interrupt any running turn / cancel a pending questionnaire) → wait for herdr's own state
`idle`/`done` (not a fixed sleep) → `ctrl+d` (`app.exit`; runs `session_shutdown` cleanup) → poll
**≥20 s** for the agent to disappear → `pane.close`.

The pacing is measured, not guessed (`docs/pi-web-spikes.md` §Step 5): `ctrl+d` on an empty
editor is GO 20/20 but the exit surfaces in 12.5–15.4 s (median 14.4), so the post-`ctrl+d` grace
is ≥20 s and force-close is not offered before it elapses; one `ctrl+c ctrl+c` call is NO-GO
(10/20 — one effective tap per call), so the pair is **not** in the plan (if a future re-measure
flips it to GO, it runs as two calls with verification between). **Force-close is confirm-gated
and never auto-fires** — the executor has no timeout path that forces. Stop-while-`working` opens
a confirm sheet stating the current turn will be aborted; `idle`/`done` is a single tap. Before
declaring stopped, the last non-empty JSONL line is parsed: unparsable ⇒ a truncated-tail warning,
**never a repair** (the daemon has no write seam to session files at all — pi and herdr own the
writes).

## §7 Security model

- **The token is root-equivalent.** It drives pi's bash tool (= arbitrary command execution), and
  transcripts demonstrably carry credentials (a real questionnaire asked for an SSH password;
  another recorded a plaintext `sk-…` key). Treat it as an admin password.
- The token never sits in a URL after enrollment (HttpOnly cookie; the QR carries only the
  single-use 120 s code). Every `/api/*` route requires it; `web/` and `/healthz` are the only
  unauthenticated routes.
- **No secret logging.** Requests log as method + path + status; a redactor covers bearer tokens,
  cookies, enrollment codes, `sk-…` keys and password-shaped values in anything the daemon logs.
- The bind guard (§4) refuses wildcards; `lan-tls` refuses certless startup; the startup env scrub
  (§2) keeps the daemon from running as a pane-scoped child or leaking the parent's keys.

## §8 Caveats

- **Version skew is tolerated in v1 (D11).** `auto-update` mutates the checkout in place; a
  running daemon keeps the code it started with until it restarts (it re-reads code on restart).
  `/healthz` reports `daemonVersion` (and webhook failure counts) so skew is visible — to pick up
  new code, `cli.ts stop` and let the next parent start respawn (or `cli.ts serve`).
- **Dependency-free at runtime.** No `package.json`, no `node_modules` under `scripts/pi-web/`: bun builtins (`Bun.serve`, `node:net`, `node:fs`) plus vendored pure TypeScript only (the QR encoder, `vendor/qr.ts`, MIT-provenanced). There is no install step. The spawn argv is `[<bun>, scripts/pi-web/daemon.ts]`, never a `pi` program (`pi.exe` hangs as a JS runner; measured shape: `docs/pi-web-spikes.md` §Step 5b). **bun is required — node is not a runtime option**: node's type-stripping does not remap the daemon's `.js` specifiers to `.ts` (ERR_MODULE_NOT_FOUND), and the daemon serves with `Bun.serve`. Under a node-hosted pi the launcher resolves bun from PATH (kanban's `findBun()` precedent); no bun found ⇒ no spawn, logged, startup unaffected. Kanban is the one optional exception: its projection parser (`agent/extensions/kanban/lib.js`, which needs `@earendil-works/pi-tui`) is loaded lazily at request time, never at daemon startup. If that dependency is unavailable, `GET /api/kanban` degrades to an empty (`null`) result and every other API keeps working; the daemon still starts.
- **The mesh was disconnected at build time.** The exchange and the SSE stream are verified over
  loopback; the phone-over-mesh end-to-end pass is deferred to a mesh-up window (set this
  machine's Pangolin address in `interfaces` first).
- **Windows is the v1 target** (named pipe, detached spawn, firewall rule). Linux compatibility is
  a "if cheap" follow-on, not a commitment.
- SSE streams survive idle >10 s by construction: the `/api/events` route lifts Bun's default
  request timeout and replays a bounded ring on reconnect (`Last-Event-ID`); many clients
  (phone + laptop) share one stream fan-out. The event names on the stream are: **`ready`** (the
  stream opened — a comment frame that starts the browser reading), **`status`** (a pane's herdr
  status/label changed), **`append`** (a watched transcript grew — the UI refetches that pane's
  row and, when it is the selected pane, its transcript; the payload is pane id + growth kind,
  metadata only, never transcript text), and **`herdr`** (a raw herdr push, name canonicalised to
  its dotted form — both wire spellings route).

## References

- Design + decisions: `docs/superpowers/specs/2026-12-16-pi-web-design.md` · plan:
  `docs/superpowers/plans/2026-12-16-pi-web-plan.md`
- UI overhaul plan (Phase A–F: payload enrichment, themes, markdown, tool cards, chrome,
  attribution): `docs/superpowers/plans/2026-12-18-pi-web-ui-overhaul.md`
- Measurements (endpoint, push, keymap, stop pacing, runtime): `docs/pi-web-spikes.md`
- herdr protocol record (methods, framing, connection model, deviations):
  `docs/pi-web-herdr-protocol.md`
- Launcher rules (gates, import allowlist, spawn argv): `agent/extensions/pi-web/AGENTS.md`
- Config template with per-key annotations: `agent/pi-web/config.example.json`
