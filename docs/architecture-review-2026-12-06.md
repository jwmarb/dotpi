# Architecture review — outcome (2026-12-06)

This file is the lasting record of this review. The visual report was
`/tmp/architecture-review-20261206-210758.html`, a scratch file that is not kept.
Earlier records are `architecture-review-2026-10.md`, `-10-14.md`, `-10-17.md`,
`-10-31.md` and `-11-22.md`. Their rulings still hold and nothing here re-litigates
one of them: no herdr/disk/clock ports were added, the effects-object shape is still
the house way to inject a dependency, `layout.ts`, `run-lifecycle.ts` and
`release-ledger.ts` were not restructured, and no shared `lib/git.ts` appeared.

This repo has **no `CONTEXT.md` and no `docs/adr/`** — both were removed
(`1993878`, `a784c57`). These review files are the ruling record.

## Process

Scoped by churn since 11-22: 30 commits, hottest in `on-halt` (new since the last
review), with standing churn in `subagent-herdr`, `kanban`, `model-fallback` and
the `lib/` layer. Three `explorer` recons ran, one per area.

**Every claim from every briefing was re-measured before it entered the report, and
six did not survive.** That is not a footnote, it is the review's main finding about
this process — see "Claims that did not survive measurement" below.

Two rounds of `stress-test-thinking` settled ten decisions. The user took all seven
candidates. Work landed as one branch, `refactor/deepen-2026-12-06`, planner and
worker per cluster, serialized rather than parallel: both clusters that add a
`lib/` module append a row to the same `## lib/` table, and `lib/module-graph.test.ts`
is red by construction on a half-landed module, so concurrent workers would each have
seen the other's failure.

## Candidates and rulings

| # | Candidate | Ruling |
|---|---|---|
| C1 | **The run record's identity grammar had no owning module.** `RUN_ID_PATTERN` and `CARD_ID_PATTERN` were each minted verbatim twice (`rundir.ts:88`/`:940`, `kanban/lib.ts:91`/`:98`). The card pairing was held in place by a test in a *third* file; the run pairing — the path guard — was pinned by nothing | Done. `lib/run-identity.ts` owns both, imports nothing, and all seven consumers import the value. `kanban/AGENTS.md`'s purity rule was rewritten to name `lib/` instead of "nothing" — that rule was the *cause* of the duplication, not an obstacle to the fix. The tautological mint-vs-mint test is deleted; its table moved to `lib/run-identity.test.ts` as a contract |
| C2 | **The runs-dir trust gate was spelled twice.** `loadRegistry` hand-rolled `readdir` + `readFileSync` + a gate, with a comment saying it was "mirroring `readRunRecordFromDisk`" | Done, with a regression. `loadRegistry` now delegates to the existing dir-first scan. It dropped the directory-type clause — see the security finding below |
| C3 | **`on_halt`'s interface was wider than any caller.** `Watchdog.active()` had zero production consumers, and the `watches` Map's only *read* was `active()` | Done. The method and the Map are gone; complexity vanishes under the deletion test. `retainedChars()`, `truncateOutput` and `watchIdFor` were kept |
| C4 | **The two wait-tools each carried their own copy of the same rule.** `validateTimeout` duplicated character-for-character; `MAX_TIMEOUT_SECONDS` was one exported name meaning 86 400 *and* 3600 | Done. `lib/wait-budget.ts` owns three pure rules, the limit arriving as a parameter. The `details: {}` render guard was deliberately left with its tool — it is a pi-runtime fact, not a wait rule |
| C5 | **`on_halt` restated its own constants in model-facing prose.** `86400` and `5 s` were hand-typed beside the constants that own them | Done, for `on-halt` and — after review — for `sleep.ts` too |
| C6 | **The prompt restates the guard's rule, and the pin is one-sided** | **Dropped. The premise was false.** See below |
| C7 | **Three `lib/` modules have one importer each** | **Left alone.** Measured as internal seams the suite reaches, not shallow modules |

## Claims that did not survive measurement

Recorded because the next review will be told the same things by the same briefings.

1. **"`readRunRecordFromDisk` is id-first, so its largest consumer copied the gate."**
   False. `listRunCandidates` (`rundir.ts:607`) *is* a dir-first scan and it does go
   through the reader. `allRunCandidates` is not a second scan either — it delegates.
   Only `loadRegistry` hand-rolled one. C2 was narrower and easier than reported.
2. **"Both suites re-assert the same timeout messages."** False. Every assertion in
   `lib/on-halt.test.ts:38-46` and all eight in `lib/sleep.test.ts:7-44` was a bare
   `.toThrow()`. **No test in the repo asserted those strings.** The duplication was
   therefore *more* dangerous than claimed, and `lib/wait-budget.test.ts` is now the
   first place they are pinned.
3. **"Add a test that forbids the numeral."** Unsatisfiable as specced. Interpolated
   prose *contains* the number by construction, so `not.toContain("86400")` on a
   rendered string is self-contradictory. Resolved as a source-text scan.
4. **C6's premise — "nothing pins the prompt/guard pair."** False. `kanban/lib.test.ts:352`
   pins `nudgeFor`'s wording and `:369-381` additionally asserts the offered
   dispositions agree with `SETTLE_DISPOSITION` — a *stronger* pin than the prompt side
   at `lib/dynamic-prompt.test.ts:595`. The two wordings differ by design. There was
   nothing to strengthen.
5. **"The deletion greps must return nothing."** They cannot: the declaration *moves*
   to its owner. The real invariant is one mint tree-wide.
6. **A suggested `statSync(...).isDirectory()` for the symlink fix would not have
   worked.** For a symlink-to-directory, `stat.isDirectory()` is `true` and
   `lstat.isDirectory()` is `false`. The prescription would have admitted the link.

## The security finding

The review's one real defect, and it came from the grader rather than from the worker
or the orchestrator.

`loadRegistry` used to filter `readdirSync(..., { withFileTypes: true })` on
`e.isDirectory()`. That is d_type/lstat-based, so a **symlink** named `sub-ffff`
reported as a symlink and was skipped. The delegated scan filtered only on
`RUN_ID_PATTERN`, and the reader uses `readFileSync`, which **follows** the link.

Measured, before the fix:

```
HEAD admitted dirs        : []
branch admitted record ids: ["sub-ffff"]
```

A planted `sub-ffff -> <attacker dir>` carrying a `meta.json` entered `runs` with
every field attacker-chosen, and `saveMeta` then wrote `meta.json` *through* the link
via `dirFor` → `join(RUNS_DIR, runId)`, as the pi user. No traversal — the id is
pattern-checked — and the attacker already needs write access to the runs dir, which
is documented as writable by every pi process. Nothing caught it because **nothing had
ever pinned the directory-type clause.**

Fixed in `listRunCandidates`, not in `loadRegistry`, so the scan is symlink-resistant
for every reader — the load path, `allRunCandidates` and the settle pass. Repaired
with `lstatSync`, and pinned by a red→green regression test that also asserts a *real*
run dir beside the link still loads, so the fix cannot over-correct.

## Trade-offs accepted

- **C6 dropped rather than strengthened.** The friction was one-sided test coverage on
  prose that is already deliberately mirrored, commented as such, and pinned on both
  sides. Doing the work would have asserted a false premise.
- **C7 left alone.** Both modules have exactly one non-test importer, which matches the
  repo's own consumer definition. But production uses **1 of 5** exports in each; the
  other four are exercised only by the modules' own suites. That is an internal seam a
  test reaches, not a shallow module, and narrowing the interfaces would rewrite two
  suites to assert on steps instead of outcomes.
- **The clusters were serialized, not parallelised.** Slower, and it departs from what
  was settled in grilling, because the shared `## lib/` table and the module-graph gate
  make a half-landed `lib/` module red for whoever is not responsible for it.
- **A cosmetic blank line was reverted rather than kept.** Removing the double blank
  line the refactor left in `kanban/lib.ts` shifted every later line number in that
  file, invalidating anchors a worker had just re-measured. Anchor integrity outranked
  the tidy-up.

## Verification environment

```bash
# the gate — do NOT pipe it (see below)
bash scripts/check.sh
```

Docker is available. **The paths recorded in `architecture-review-2026-11-22.md` are
stale**: that record mounts `/home/joseph/Nextcloud/.pi` and states `~/.pi` is a symlink
to it. Neither is true — `~/.pi` is a real directory (inode 527195) and
`/home/joseph/Nextcloud/.pi` does not exist. `AGENTS.md`'s own note on that line says
it "has drifted twice — re-measure with `stat ~/.pi`"; it has now drifted a third time.

The container run that did work mounted `/home/joseph` at the identical in-container
path with `HOME=/home/joseph`. `HOME=/tmp` fails 11 tests: it hides the on-disk
skills/agents library, which `lib.test.ts` itself documents. No `ralph-verify/*` image
is prebuilt; `oven/bun:1.4.4` was pulled.

**Do not pipe the gate.** `bash scripts/check.sh | tail -N` reports `tail`'s exit
status, not the gate's. A failing gate was read as a pass during this review because of
it. Run it unpiped and read `$?`.

## Open observations

- **A 5-test delta between the host and the container is unexplained.** The host
  tallied 2192 before the fixes and the container 2187; both reported 0 fail and 46
  suites. It was chased and not closed: only `kanban/lib.test.ts` uses `test.each` in
  this repo, and its one count-varying case is `.skipIf(!sh)` over 8 values, not 5;
  `startup-fetch.test.ts` has no conditional test generation; `catimg` and `chafa` are
  both present. The gate's declared contract is its exit code and both environments
  exit 0, so the verdict stands — but the delta is recorded here rather than explained
  away. Whoever closes it should say how.
- **Line-anchor drift is endemic.** This refactor moved code under 26 anchors in three
  `AGENTS.md` files, and the sweep found three more the first pass missed. The house
  rule already forbids hand-maintained totals; a test that re-measures doc anchors the
  way `lib/module-graph.test.ts` re-measures the consumer table would retire the class.

## Final state

Branch `refactor/deepen-2026-12-06`, code in `036698f`. Gate green: **46 suites, 2197 pass,
0 fail**, all five typecheck scopes clean. Baseline before the work was 44 suites,
2189 pass, 0 fail.

`on_halt`'s model-facing strings are byte-identical to HEAD — proven by loading the
pre-refactor and post-refactor modules side by side and diffing them, not by reading
the diff. C5 changed the source so the numerals interpolate; the model reads exactly
the same sentence.