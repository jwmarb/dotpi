# Pi-web architecture deepening — 2026-12-23

> **Status:** approved through the architecture-review conversation; the user accepted the advisor’s four remaining recommendations after reviewing the visual report.

## Intent

Deepen the recent pi-web modules so behavior has one owner, tests cross one seam, and the no-build SPA does not maintain a second decision rule.

## Accepted design

- **Wave 1 — small, file-disjoint changes**
  - **C5:** keep `PLACEHOLDER_INDEX` and its missing-UI fallback; remove only the duplicated JSDoc line in `scripts/pi-web/server.ts`.
  - **C3:** remove `TranscriptCache.status()` and its unused counters from `scripts/pi-web/transcript-cache.ts`; adjust its tests only as required to remove counter assertions while preserving behavioral cache coverage where practical.
  - **C6:** add happy-path argv-shape pins for all 11 `cliArgsFor` verbs in `scripts/pi-web/herdr-socket.test.ts`. Invalid-input coverage was in the cancelled questionnaire and is not an approved requirement; leave it deferred.
- **Wave 2 — server contract, then daemon wiring**
  - **C2:** emit `role: "parent" | "child" | "none"` on every `SessionRow`; keep optional `ownerPane` only for live-parented children and omit `runId`. Make `buildSessionsPayload` consume one `classify` result rather than discarding role information. Remove the SPA’s duplicate classifier and cwd fallback; missing role/owner attribution is an orphan. Update the exact row-key contract tests and SPA fixtures.
  - **C1:** extract a `createControls` composition module for the eight control closures and their shared helpers, including `verifiedSwitch`. Preserve each verb’s existing effects interface; do not replace them with one shared effects bag. Use the existing `seams.now` for the queue clock. Leave socket lifecycle, SSE, snapshot/transcript caches, bridge eviction, webhook, token handling, and server binding in `daemon.ts`.
- **Wave 3 — client fixtures, then paint extraction**
  - **C7:** add checked-in JSON fixtures under `scripts/pi-web/fixtures/` for questionnaire, key, and branch cases. Consume the same fixtures from server and SPA tests; do not add a generated build step or runtime fetch requirement.
  - **C4:** extract paint and node-cache state into a plain browser ES module, `scripts/pi-web/web/assets/transcript-view.js`, behind a factory/paint seam. Leave fetch, SSE, and timers in `app.js`. Reset open cards and focus on full rebuilds; preserve the existing incremental in-place repaint behavior covered by `web-dom.test.ts`.

## Constraints

- Preserve the no-build SPA: no generated asset build step and no TypeScript import from browser code.
- Preserve per-verb effects-object injection and existing herdr wire-contract tests; do not add herdr, disk, or clock port abstractions.
- Do not restructure `layout.ts`, `run-lifecycle.ts`, `release-ledger.ts`, or introduce a shared `lib/git.ts`.
- Use TDD: each production change needs a failing test observed before the implementation, followed by a green focused run and the relevant broader suite.
- Work on `refactor/pi-web-architecture-2026-12-23`; leave pre-existing dirty `agent/agents/advisor.md`, `agent/agents/worker.md`, and `agent/settings.json` untouched.
- Verify each card with its focused tests and the relevant pi-web suite; run the repository gate before final completion claims.

## Approaches considered

- **One shared daemon effects bag:** rejected because it contradicts the standing effects-object rulings.
- **Generated JSON/build step for SPA fixtures:** rejected because the SPA is intentionally no-build; checked-in JSON fixtures are sufficient for the test drift guard.
- **Full `app.js` extraction:** rejected in favor of paint/node-cache scope only, leaving fetch and timers in place.
- **Client-side attribution fallback:** rejected because it can re-parent a server-classified orphan.

## Review focus

- Exact `SessionRow` key-set changes and orphan fixtures must remain explicit; no silent role/runId drift.
- C1 must retain every existing daemon herdr call and subscription assertion while moving composition.
- Queue lease expiry must use the injected clock without adding a new port.
- C4 must preserve incremental append/repaint behavior while changing full-rebuild focus/open-card semantics deliberately.
- C7 fixtures must be readable by both test runtimes and must not become a browser build dependency.
