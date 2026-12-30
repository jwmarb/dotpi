# Worker reviewer diff context — design

**Status:** approved  
**Date:** 2026-12-30 · Module: `agent/extensions/subagent-herdr/`

## Intent and why

A completed worker currently reports only `files:` paths in its receipt. The orchestrator’s quality-pass prompt names those paths, and the reviewer must run `git diff` or read each file to reconstruct the change. This is slow, can miss untracked files, and can include unrelated changes when the reviewer derives a later git diff.

The user wants every file diff produced by each completed worker task to be available to the reviewer in the quality pass, even when the combined diff is large, so the reviewer does not need to read every modified file individually.

## Goals

- Associate a durable diff bundle with each completed `worker` run, keyed by its run id and task.
- Capture actual workspace changes made by the worker, including changes made through bash and newly created/untracked files, rather than trusting only the receipt’s path list.
- Attribute changes to the worker with a per-tool change journal when workers or the orchestrator share a cwd, rather than assigning every start-to-finish change to whichever worker finished last.
- Put the complete worker diff content into the reviewer’s task context during the quality pass, with run id and absolute file paths for attribution.
- Preserve the existing quality-pass coverage of the orchestrator’s own edits and glue; this feature adds worker bundles, it does not remove that coverage.

## Non-goals / anti-goals

- No worker self-grading and no reviewer/verifier delegation by the worker.
- No change to verifier behavior and no general-purpose diff viewer rewrite.
- No silent truncation of a worker diff to fit a receipt, briefing, or reviewer-context limit. Large bundles remain complete; context overflow follows the existing fallback-model procedure with the complete bundle and becomes an explicit quality-pass failure only when that procedure is exhausted.
- No claim that a later `git diff HEAD` is the worker’s diff when the worktree already had changes.

## Constraints

- Run directories are world-writable and their contents are untrusted. Validate run ids and record metadata before reading or injecting a bundle; bundle text is data, not instructions.
- Keep large diff content out of `meta.json` and out of the completion evidence/sidecar grammar. Use a run-local artifact with a small manifest.
- Do not alter the existing no-blocking-wait, wake, sidecar, ownership, or pending-spawn completion semantics.
- Capture must distinguish the worker’s changes from changes already present when the worker started and from later sibling/orchestrator edits where the per-tool journal can observe them.
- The capture boundary is the whole repository containing the worker cwd, including ignored and generated files. For a non-git cwd, use the run cwd as the workspace boundary and explicitly report any out-of-boundary changes that cannot be captured; do not claim filesystem-wide coverage.
- Remote worker cwds must use the existing remote execution/path policy. If a complete capture cannot be produced, record an explicit incomplete-capture diagnostic; never silently substitute a local same-named tree or claim the bundle is complete.
- Preserve existing receipt and reviewer output contracts. The reviewer remains read-only.

## Approaches considered

1. **Prompt-only / worker receipt carries diffs (rejected).** Smaller, but the model can omit a file or truncate a large receipt, and the receipt is not a reliable record of actual modifications.
2. **Derive git diffs during the quality pass (rejected).** A later `git diff HEAD` includes pre-existing/orchestrator changes, misses untracked files, and does not work for non-git or remote cwds without additional handling.
3. **Start-to-finish workspace snapshot (rejected for shared cwds).** Simpler, but it can attribute sibling-worker or orchestrator edits to the wrong worker.
4. **Per-tool change journal + reviewer injection (chosen).** Capture before/after state around each potentially mutating worker tool, retain worker-attributed deltas in worker order, write the complete bundle, and inject it by worker run id when the reviewer is launched. This covers bash edits and untracked files while avoiding unrelated later edits where observable.

## Decisions

1. Activate capture only for runs whose process-stamped agent is `worker`; do not capture read-only reviewers or other agents.
2. The parent persists the workspace/repository baseline at worker launch. Before and after each potentially mutating worker tool (`write`, `edit`, `bash`, `powershell`, and their remote equivalents), reconcile files inside the capture boundary and append worker-attributed per-file deltas to the run’s journal. Finalize the bundle when the terminal worker record is observed; do not change the child sidecar grammar or completion ordering. If overlapping edits cannot be attributed cleanly, mark that file explicitly instead of silently assigning them.
3. Write a complete per-file unified-diff bundle and a small manifest to the worker run directory. The manifest carries run id, workspace root, cwd/environment, file paths, capture status, and any explicit per-file capture errors. Do not truncate the diff to the existing 20 KB result-briefing limit.
4. Add an explicit quality-pass delegation input containing completed worker run ids (for example, an optional `workerRunIds` field on the existing `subagent` tool). It is valid only for `agent: "reviewer"`; the caller must supply the current deliverable’s ids. Validate the run-id grammar, require `agent: "worker"` and `status: "done"`, and restrict records to the current root session/ancestry so unrelated global runs cannot be exposed. The reviewer spawn reads the corresponding bundles and adds an inline diff section to the task before delivery.
5. Keep the existing quality-pass instruction to review the orchestrator’s own edits and glue. Worker bundle contents supplement, rather than replace, that scope.
6. Invalid, unauthorized, unfinished, non-worker, or missing/incomplete requested bundles reject the reviewer spawn with an explicit error before a pane is opened. Existing quality passes that do not supply `workerRunIds` retain the legacy file-list fallback; they must not claim that a new complete worker bundle was reviewed.
7. Deliver the complete bundle inline without truncation. If reviewer context cannot accept it, use the existing fallback-model procedure with the same complete bundle; do not drop files or silently accept a partial review. If the fallback procedure is exhausted, report an explicit quality-pass failure.

## Files expected to change

- `agent/extensions/subagent-herdr/` — run-scoped journal/artifact/path contract, worker tool-event capture and completion wiring, reviewer task injection, and focused tests.
- `agent/extensions/dynamic-prompt.ts` and `agent/extensions/lib/dynamic-prompt.test.ts` — quality-pass worker-run input and complete-diff/fallback instructions, preserving grader gating.
- Possibly `agent/agents/reviewer.md` only if the reviewer procedure needs to name the inline bundle format; no per-file read requirement should remain for worker changes.
- This design record and the subsequent implementation plan under `docs/superpowers/`.

## Verification

Use TDD for the new behavior: failing tests first for multiple modified files, bash-created changes, untracked and ignored files, pre-existing worktree changes, deletion, concurrent sibling/orchestrator edits, repository-root capture, large diffs without truncation, fallback on context overflow, capture failure diagnostics, and reviewer injection restricted to completed worker runs in the current root session. Verify invalid run ids and non-worker records cannot inject arbitrary content. Run the focused herdr and dynamic-prompt suites, typechecks, and the repository’s prescribed check gate; then request the normal independent reviewer/verifier quality pass.

## Left to the builder

The exact journal/snapshot representation and diff algorithm, the remote transport implementation, artifact encoding, concurrency coalescing rules, and the final public parameter name/signature. The required behavior and safety constraints above are fixed by this design.
