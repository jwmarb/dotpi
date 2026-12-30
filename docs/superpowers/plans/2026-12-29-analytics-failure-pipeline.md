# Analytics Failure Pipeline Deepening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deepen the analytics failure pipeline so classification uses pre-capped cleaned error text, `FailureMetrics` exposes a sample-wide category aggregate, and both the HTML report and `/analytics` summary render that aggregate.

**Architecture:** Split sanitization into an internal uncapped-cleaning stage and a 240-character display cap. Compute an optional `failureCategory` while parsing, before display truncation, while retaining only sanitized error text on transcript entries. Aggregate root and child session category counts into `FailureMetrics.byCategory`, then render that read-only aggregate in the existing failure HTML section and the existing `/analytics` failure line.

**Tech Stack:** TypeScript, Bun, `bun:test`, existing analytics engine and pure string-based HTML renderer.

**Spec:** the user-approved 2026-12-29 grilling decisions are the design authority; no separate spec file exists

## Global Constraints

- Work in place on `master` at `c1f014f`; no worktree.
- Modify no file outside `/home/joseph/.pi`.
- Add no root `package.json` or `tsconfig.json`; use explicit test paths, never bare `bun test`.
- Add no shared `lib/git.ts` wrapper, herdr/disk/clock port, or new effects system.
- Preserve every non-failure analytics behavior: cost, model, opportunities, segments, sidecar, and task metrics.
- Do not add `rawErrorText` or `rawErrorMessage` to `TranscriptEntry`; parsed entries retain sanitized `errorText`/`errorMessage`, never raw content, details, or diffs.
- Keep `classifyFailure(input: { toolName?: string; stopReason?: string; rawStopReason?: string; errorText?: string }): FailureCategory` unchanged.
- Use TDD for every production behavior: failing test, expected red, minimal implementation, expected green.
- Run the final gate as `bash scripts/check.sh` unpiped; use `on_halt` for long commands rather than blocking bash.

## Review Focus

| Failure mode | Owning test |
|---|---|
| A timeout signal after character 240 is lost for a `tool_result` | Task 1, `a late timeout signal past the 240-char cap classifies from the pre-capped cleaned text` |
| A timeout signal after character 240 is lost for an assistant `errorMessage` | Task 1, assistant late-timeout test |
| A diff-only signal creates a false category while a pre-diff late signal is lost | Task 1, combined late-signal/diff guard assertions |
| A `tool_result` without `toolName` gets the wrong tool-gated category | Task 1, issuing-call resolution tests for `bash` and `edit` |
| Root/child category totals, report ordering, or summary sorting/capping drift apart | Task 2 root+child aggregate assertions; Task 3 HTML order assertions; Task 4 summary count/tie/cap assertions |

## Files

Modify:

- `agent/extensions/lib/analytics.ts`
- `agent/extensions/lib/analytics.test.ts`
- `agent/extensions/lib/analytics-report.ts`
- `agent/extensions/lib/analytics-report.test.ts`
- `agent/extensions/analytics.ts`
- `scripts/analytics-report.test.ts`
- `agent/extensions/lib/AGENTS.md`

Create: none.

### Task 1: Classify from pre-capped cleaned text at parse time

**Files:**
- Modify: `agent/extensions/lib/analytics.ts`
- Modify: `agent/extensions/lib/analytics.test.ts`

**Interfaces:**

- Consumes: `sanitizeErrorText`, `classifyFailure`, `mapMessage`, `summarizeEntriesFailures`, `ERROR_TEXT_PRE_SLICE_CHARS = 4096`, and `ERROR_TEXT_MAX_CHARS = 240`.
- Produces:
  - `failureCategory?: FailureCategory` on both the `message` and `tool_result` variants of `TranscriptEntry`.
  - Non-exported `function cleanErrorText(raw: string): string | undefined`.
  - Non-exported `function capErrorText(clean: string): string`.
  - Existing exported `sanitizeErrorText(raw: string): string | undefined`, with unchanged behavior.
  - Existing exported `classifyFailure` signature, unchanged.
  - `summarizeEntriesFailures` preferring `entry.failureCategory` over classification from capped text.
  - No raw error fields on `TranscriptEntry`.

- [ ] **Step 1: Write the failing tests**

  In `agent/extensions/lib/analytics.test.ts`, add these tests and assertions:

  ```ts
  // Failed toolResult: the diff follows the late timeout signal.
  const raw = "x".repeat(250) + " timeout\ndiff --git a/f b/f\n+timeout";
  // Parse a failed toolResult whose content text is `raw`.
  expect(entry.failureCategory).toBe("timeout");
  expect(entry.errorText).toHaveLength(240);
  expect(entry.errorText?.endsWith("…")).toBe(true);
  expect(JSON.stringify(entry)).not.toContain("diff --git");
  expect(summarizeEntriesFailures([entry], meta).byCategory).toEqual({ timeout: 1 });

  // A separate short diff-only result must remain "other".
  expect(diffOnlyEntry.failureCategory).toBe("other");
  expect(diffOnlyEntry.errorText).toBe("boom [diff omitted]");

  // Assistant errorMessage: "x".repeat(250) + " timeout", stopReason "error".
  expect(entry.failureCategory).toBe("timeout");
  expect(entry.errorMessage).toHaveLength(240);
  expect(summarizeEntriesFailures([entry], meta).byCategory).toEqual({ timeout: 1 });

  // Assistant toolCall "bash", then tool_result with only toolCallId "c1".
  expect(entry).not.toHaveProperty("toolName");
  expect(entry.failureCategory).toBe("command_exit");

  // Assistant toolCall "edit", then tool_result with only toolCallId "c1".
  expect(entry).not.toHaveProperty("toolName");
  expect(entry.failureCategory).toBe("edit_mismatch");

  // Hand-built assistant entry: stored category beats sanitized-text fallback.
  const stored: TranscriptEntry = {
    kind: "message", ts: T(5), role: "assistant", stopReason: "error",
    errorMessage: "model exploded", failureCategory: "timeout",
  };
  expect(summarizeEntriesFailures([stored], meta).byCategory).toEqual({ timeout: 1 });

  // Hand-built entry without failureCategory must retain fallback behavior.
  const fallback: TranscriptEntry = {
    kind: "tool_result", ts: T(2), toolName: "read", isError: true,
    errorText: "Path not found: /missing",
  };
  expect(summarizeEntriesFailures([fallback], meta).byCategory).toEqual({ not_found: 1 });
  ```

- [ ] **Step 2: Verify the tests fail for the expected reason**

  Run:

  ```sh
  bun test agent/extensions/lib/analytics.test.ts -t "late timeout signal past the 240-char cap"
  bun test agent/extensions/lib/analytics.test.ts -t "resolves the issuing call for classification"
  bun test agent/extensions/lib/analytics.test.ts -t "prefers a stored failureCategory"
  ```

  Expected failure: `failureCategory` is `undefined`; the late tool and assistant signals roll up as `other`; the stored-category test rolls up as `model_error`. The diff-only and fallback assertions are guards within tests that also fail on the new behavior.

- [ ] **Step 3: Implement the minimal parser/classification change**

  In `agent/extensions/lib/analytics.ts`:

  - Move the existing internal predicate, with its exact current signature  
    `const isAssistantError = (entry: { stopReason?: string; rawStopReason?: string; errorMessage?: string }): boolean`, above `mapMessage`.
  - Implement `cleanErrorText(raw)` with the current pre-slice, ANSI removal, diff cut, redaction, whitespace collapse, empty-input `undefined`, non-string `undefined`, and try/catch behavior.
  - Implement `capErrorText(clean)` as the current 240-character cap with `…`.
  - Make exported `sanitizeErrorText(raw)` return `cleanErrorText(raw)` capped by `capErrorText`.
  - Add optional `failureCategory?: FailureCategory` to the `message` and `tool_result` union variants.
  - Thread a local `callNameById: Map<string, string>` through `parseTranscript` → `mapEntry` → `mapMessage`; populate it from assistant `toolCalls`.
  - For an error `tool_result`, classify using `classifyFailure({ toolName: effectiveToolName, errorText: clean })`, where `effectiveToolName = toolName ?? callNameById.get(toolCallId)`. Store only the capped `errorText`; do not store a resolved `toolName`.
  - For an assistant error, classify using `classifyFailure({ stopReason, rawStopReason, errorText: cleanErrorMessage })` only when `isAssistantError` is true.
  - In `summarizeEntriesFailures`, use `entry.failureCategory ?? classifyFailure(...)` for assistant and tool errors; keep defensive excerpt sanitization.

- [ ] **Step 4: Migrate existing strict parser expectations**

  Update the existing `toStrictEqual` expectations in `analytics.test.ts`:

  - Failed tool results with `"boom..."`, `"details boom"`, and `"plain text"` gain `failureCategory: "other"`.
  - Assistant `a1` and `a2` gain `failureCategory: "model_error"`.
  - Assistant `a3` gains `failureCategory: "other"`.
  - Assistant `a4` remains without `failureCategory`.

- [ ] **Step 5: Verify green**

  Run the Step 2 commands, then:

  ```sh
  bun test agent/extensions/lib/analytics.test.ts
  ```

  Expected pass: all tests pass, including unchanged `sanitizeErrorText` tests and non-failure analytics tests.

- [ ] **Step 6: Commit**

  ```sh
  git add agent/extensions/lib/analytics.ts agent/extensions/lib/analytics.test.ts
  git commit -m "fix(analytics): classify failures before text truncation"
  ```

### Task 2: Add the sample-wide `FailureMetrics.byCategory` aggregate

**Files:**
- Modify: `agent/extensions/lib/analytics.ts`
- Modify: `agent/extensions/lib/analytics.test.ts`
- Modify: `agent/extensions/lib/analytics-report.test.ts`

**Interfaces:**

- Consumes: every root and child `SessionFailureSummary.byCategory`, `CategoryCounts`, `mergeCountsInto`, and `orderedByCategory`.
- Produces:
  - Required `FailureMetrics.byCategory: Partial<Record<FailureCategory, number>>`.
  - Existing internal signature, unchanged:  
    `function failureMetricsOf(rootSummaries: readonly SessionFailureSummary[], childSummaries: readonly SessionFailureSummary[]): FailureMetrics`.
  - Aggregate contract: sum tool and assistant errors across all root and child summaries, omit zero counts, and emit in `FAILURE_CATEGORY_ORDER`.

- [ ] **Step 1: Write the failing assertions**

  Under `describe("computeMetrics failure rollups")`, add:

  ```ts
  // Existing root failure fixture.
  expect(metrics.failures.byCategory).toEqual({
    not_found: 1, command_exit: 1, model_error: 1,
  });

  // Existing root + child failure fixture.
  expect(metrics.failures.byCategory).toEqual({
    permission: 1, not_found: 1, validation: 1,
    command_exit: 1, model_error: 2,
  });

  // Existing clean fixture.
  expect(metrics.failures.byCategory).toEqual({});
  ```

  Add `byCategory: {}` to the hand-built `FailureMetrics` literals in `analytics.test.ts` and to `zeroFailures` in `analytics-report.test.ts`.

- [ ] **Step 2: Verify red**

  ```sh
  bun test agent/extensions/lib/analytics.test.ts -t "computeMetrics failure rollups"
  ```

  Expected failure: `metrics.failures.byCategory` is `undefined`.

- [ ] **Step 3: Implement the aggregate**

  In `failureMetricsOf`, create one `CategoryCounts` map, merge every `summary.byCategory` from `[...rootSummaries, ...childSummaries]`, and return `byCategory: orderedByCategory(allByCategory)` alongside `totals`.

- [ ] **Step 4: Verify green**

  ```sh
  bun test agent/extensions/lib/analytics.test.ts -t "computeMetrics failure rollups"
  bun test agent/extensions/lib/analytics.test.ts
  ```

  Expected pass: exact root, root+child, and clean aggregates pass; all existing tests remain green.

- [ ] **Step 5: Commit**

  ```sh
  git add agent/extensions/lib/analytics.ts agent/extensions/lib/analytics.test.ts agent/extensions/lib/analytics-report.test.ts
  git commit -m "feat(analytics): aggregate failure categories"
  ```

### Task 3: Render `By category` in the generated HTML report

**Files:**
- Modify: `agent/extensions/lib/analytics-report.ts`
- Modify: `agent/extensions/lib/analytics-report.test.ts`
- Modify: `scripts/analytics-report.test.ts`

**Interfaces:**

- Consumes: `Metrics.failures.byCategory`, `Metrics.failures.totals`, and the existing `failuresSection(metrics: Metrics): string` internal renderer.
- Produces:
  - Existing exported `renderReport(metrics, opportunities, diff, proxyHost?): string`, unchanged in signature.
  - Exact non-empty output contract: `<h3>By category</h3>` immediately after the totals paragraph and before `<h3>By tool</h3>`, followed by a `Category` / `Count` table with rows such as `<tr><td>timeout</td><td>2</td></tr>` in `FAILURE_CATEGORY_ORDER`.
  - Exact empty-nonzero output contract: `<h3>By category</h3>` followed by `<p>No failure categories recorded.</p>`.
  - The all-zero early return remains `<h2>Failures &amp; errors</h2>\n<p>No failures or errors recorded in this sample.</p>`.

- [ ] **Step 1: Write the failing tests**

  In `analytics-report.test.ts`, set:

  ```ts
  metrics.failures.byCategory = {
    timeout: 2, not_found: 1, command_exit: 1, model_error: 1, other: 4,
  };
  ```

  Then assert:

  ```ts
  expect(section).toContain("<h3>By category</h3>");
  expect(section.indexOf("<h3>By category</h3>"))
    .toBeLessThan(section.indexOf("<h3>By tool</h3>"));
  expect(section).toContain("<tr><td>timeout</td><td>2</td></tr>");
  expect(section).toContain("<tr><td>not_found</td><td>1</td></tr>");
  expect(section).toContain("<tr><td>command_exit</td><td>1</td></tr>");
  expect(section).toContain("<tr><td>model_error</td><td>1</td></tr>");
  expect(section).toContain("<tr><td>other</td><td>4</td></tr>");
  ```

  Add a nonzero-call/zero-error case asserting `No failure categories recorded.`.

  In `scripts/analytics-report.test.ts`, extend the existing child-failure test with:

  ```ts
  expect(result.metrics.failures.byCategory).toEqual({
    command_exit: 1, model_error: 1,
  });
  expect(html).toContain("<h3>By category</h3>");
  expect(html).toContain("<tr><td>command_exit</td><td>1</td></tr>");
  expect(html).toContain("<tr><td>model_error</td><td>1</td></tr>");
  ```

- [ ] **Step 2: Verify red**

  ```sh
  bun test agent/extensions/lib/analytics-report.test.ts
  bun test scripts/analytics-report.test.ts
  ```

  Expected failure: the new HTML assertions fail because `<h3>By category</h3>` is absent; the driver’s aggregate assertion already passes from Task 2.

- [ ] **Step 3: Implement the renderer**

  In `failuresSection`, filter `Object.entries(metrics.failures.byCategory)` to positive counts. Render the exact empty sentence or category/count table described above, inserted between the totals paragraph and `<h3>By tool</h3>`. Do not change `allZero`.

- [ ] **Step 4: Verify green**

  ```sh
  bun test agent/extensions/lib/analytics-report.test.ts
  bun test scripts/analytics-report.test.ts
  ```

  Expected pass: category rows, ordering, empty-category sentence, zero-failure behavior, and generated driver HTML all pass.

- [ ] **Step 5: Commit**

  ```sh
  git add agent/extensions/lib/analytics-report.ts agent/extensions/lib/analytics-report.test.ts scripts/analytics-report.test.ts
  git commit -m "feat(analytics): report failure categories"
  ```

### Task 4: Render categories in `/analytics` and sync the module KB

**Files:**
- Modify: `agent/extensions/analytics.ts`
- Modify: `agent/extensions/lib/analytics.test.ts`
- Modify: `agent/extensions/lib/AGENTS.md`

**Interfaces:**

- Consumes: `Metrics.failures.byCategory`, existing failure totals, `SUMMARY_FAILURE_CAP = 3`, and `analyticsSummary(metrics, diff, reportPath, written): string`.
- Produces:
  - Existing exported `analyticsSummary` signature, unchanged.
  - Exact failure-line suffix: ` · categories: <category> <count>, ...`.
  - Categories are positive entries sorted by count descending, then stable in `FAILURE_CATEGORY_ORDER`, capped at 3.
  - When top tools exist, the suffix follows the existing ` · top: ...` text; otherwise it follows the assistant-error count.
  - `Failures: none` is unchanged, and no `categories:` suffix appears when `byCategory` is empty.
  - `agent/extensions/lib/AGENTS.md` documents `failureCategory` and `FailureMetrics.byCategory`.

- [ ] **Step 1: Write the failing tests**

  In the existing top-tools summary fixture, set:

  ```ts
  byCategory: { not_found: 1, edit_mismatch: 3, other: 3 }
  ```

  Assert:

  ```ts
  expect(summary).toContain("categories: edit_mismatch 3, other 3, not_found 1");
  ```

  Add a capped/tie case with:

  ```ts
  byCategory: { other: 2, timeout: 3, permission: 1, not_found: 3, edit_mismatch: 1 }
  ```

  and assert:

  ```ts
  expect(summary).toContain("categories: timeout 3, not_found 3, other 2");
  expect(summary).not.toContain("permission 1");
  expect(summary).not.toContain("edit_mismatch 1");
  ```

  Assert that both the zero-error case and an errors-present/`byCategory: {}` case do not contain `categories:`.

- [ ] **Step 2: Verify red**

  ```sh
  bun test agent/extensions/lib/analytics.test.ts -t "analyticsSummary failures line totals root and child errors"
  bun test agent/extensions/lib/analytics.test.ts -t "analyticsSummary categories are capped at three"
  bun test agent/extensions/lib/analytics.test.ts -t "analyticsSummary failures line reads none"
  ```

  Expected failure: the new category assertions fail because `categories:` is absent; the zero-error assertions pass as guards.

- [ ] **Step 3: Implement the summary suffix**

  In `analyticsSummary`, compute positive `Object.entries(metrics.failures.byCategory)`, stable-sort by count descending, slice to `SUMMARY_FAILURE_CAP`, and append the exact ` · categories: ...` suffix only when failure totals are nonzero and the list is non-empty. Update the function documentation accordingly.

- [ ] **Step 4: Sync the KB**

  In `agent/extensions/lib/AGENTS.md`, update the `analytics.ts` row to state that `errorText`/`errorMessage` remain capped sanitized text, `failureCategory` is computed from pre-capped cleaned text, and `FailureMetrics.byCategory` is the root+child aggregate.

- [ ] **Step 5: Verify green**

  ```sh
  bun test agent/extensions/lib/analytics.test.ts -t "analyticsSummary failures line totals root and child errors"
  bun test agent/extensions/lib/analytics.test.ts -t "analyticsSummary categories are capped at three"
  bun test agent/extensions/lib/analytics.test.ts -t "analyticsSummary failures line reads none"
  bun test agent/extensions/lib/analytics.test.ts
  ```

  Expected pass: all summary assertions and the complete analytics suite pass.

- [ ] **Step 6: Commit**

  ```sh
  git add agent/extensions/analytics.ts agent/extensions/lib/analytics.test.ts agent/extensions/lib/AGENTS.md
  git commit -m "feat(analytics): summarize failure categories"
  ```

## Final Verification

Run the affected suites unpiped with explicit paths:

```sh
bun test agent/extensions/lib/analytics.test.ts agent/extensions/lib/analytics-report.test.ts scripts/analytics-report.test.ts
```

Run `git diff --check`, then launch `bash scripts/check.sh` unpiped through `on_halt` with timeout 600. End the turn and require the `[on_halt]` wake to report exit code 0 with no test, load, or typecheck failure.
