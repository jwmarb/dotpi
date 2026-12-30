# docs — tracked human documentation: one living guide and a set of dated records

`docs/` is where the repo explains itself to a human: exactly one living page
(`model-configuration.md`) beside dated records of decisions (`architecture-review-*.md`),
design (`superpowers/specs/`), execution plans (`superpowers/plans/`) and measured probes
(`superpowers/notes/`). Nothing here is loaded by pi at runtime — the code and its tests are
the authority; these documents record intent and history and are snapshots of their date.
Tracked status is live-tree state: verify it with `git ls-files docs/` and `git status --porcelain -- docs/`.

## WHERE TO LOOK

| File / dir | What it is |
|---|---|
| `model-configuration.md` | The only living guide: how models are configured across the session/router, the subagent chain and pi-blackhole workers. `:3` warns it was verified against pi 1.4.0 on 2026-11-02 — line refs drift, grep before quoting |
| `architecture-review-YYYY-MM-DD.md` | One file per review; the ruling record that replaced the removed `CONTEXT.md`/`docs/adr/`. Each opens by naming earlier records and asserting their rulings still hold; `architecture-review-2026-10.md` is dated 2026-10-02 inside (:1) |
| `superpowers/specs/YYYY-MM-DD-<topic>-design.md` | Design specs written by the `brainstorming` skill (`-design` suffix mandatory). Header may carry `Date: … · Module: …`; several carry none in their first lines |
| `superpowers/plans/YYYY-MM-DD-<feature-name>.md` | Implementation plans from `writing-plans`: the full template has a "For agentic workers" callout, `**Goal:**`, `### Task N:` with `- [ ]` steps — template drift is common, so do not assume every plan has all three |
| `superpowers/notes/YYYY-MM-DD-<topic>.md` | Measured probe findings, cited by plan task numbers (one file today) |

If a file is untracked, treat it as a draft and check `git status` / `git ls-files` before citing it as committed.

## CONVENTIONS

- Only `model-configuration.md` is **living**; every `architecture-review-*.md` and
  everything under `superpowers/` is a **dated record** — never treat it as current inventory.
- Superseded content stays in place; later removals are annotated at the top as a dated
  blockquote (`2026-11-01-nested-subagent-completion-design.md:3`), not rewritten.
- New plan/spec/note → `docs/superpowers/{plans,specs,notes}/` with a `YYYY-MM-DD-` prefix
  (the paths the vendored superpowers skills mandate). New review →
  `docs/architecture-review-YYYY-MM-DD.md`. Guide edits → `model-configuration.md`.
- Visual reports (`/tmp/*.html`) are scratch and deliberately not kept.

## ANTI-PATTERNS

- Quoting a line anchor from any dated record as current fact — the code moved since.
- Editing a past spec or review to match today; add a dated note instead.
- Citing `docs/adr/` or `CONTEXT.md` — removed (`architecture-review-2026-12-06.md:11`).
- Treating `architecture-review-2026-10-31.md`'s `quant-prompt.ts` / `lib/profiles.test.ts`
  as live files (its lines 3–7 flag them as since-deleted).
