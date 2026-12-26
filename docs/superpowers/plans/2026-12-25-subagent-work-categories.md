# Subagent Work Categories Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the public `subagent` tool’s optional `model` override with an optional `category`, resolved from top-level `subagentCategories` settings through the existing model-fallback chain machinery.

**Architecture:** Add a pure category parser/resolver beside `subagent-herdr`, reusing `model-fallback/lib.ts`’s `parseChainReport` and `formatChainItem`. Admission will select either the matching category’s complete chain or the existing agent-markdown chain before `spawnRun` creates a run directory. A small `dynamic-prompt.ts` change is necessary because its forced prompt reads `systemPromptOptions.promptGuidelines`, not tool guideline arrays; the subagent tool will still own the public schema and generic category guidance.

**Tech Stack:** TypeScript, Bun tests, TypeBox, JSON Schema.

**Spec:** `C:\Users\diept\.pi\docs\superpowers\specs\2026-12-25-subagent-work-categories-design.md`

## Goal

Replace direct model selection with opt-in work-category routing while preserving unknown/blank/omitted-category and system-health-check defaults.

## Assumptions

- For a matching category whose `chain` array contains a mixture of valid and invalid entries, follow the existing `parseChainReport` leniency: drop invalid entries, deduplicate, and use the remaining entries. Refuse the category when no usable entries remain, matching the spec’s explicit “no usable chain entries” rule.
- Category names that collide after trimming and case-folding are ambiguous. Refuse the selected category as a configuration error; do not silently choose one duplicate. Blank configured keys are not advertised or selectable.
- Guidance lists usable configured categories only. Malformed categories are refused when selected rather than advertised as usable.
- `dynamic-prompt.ts` is included because its forced prompt otherwise bypasses the subagent tool’s `promptGuidelines`. No change is needed in `prompt-inputs.ts`.

## Global Constraints

- Public `subagent` parameters contain optional `category?: string`; `model` is removed from the public schema and execute whitelist. Do not add a compatibility alias.
- Read settings only through `agent/extensions/lib/settings.ts`’s `readSettingsKey(key, cwd)`. Preserve its whole-key project-overlay behavior.
- The only chain parser is `agent/extensions/model-fallback/lib.ts`: use `parseChainReport`, `formatChainItem`, and `FALLBACK_MODEL_REF`; do not write another model-reference grammar or router.
- A matching category supplies the complete child `PI_FALLBACK_CHAIN`. Unknown, blank, or omitted categories call the existing `childFallbackChain(undefined, agent)` path, preserving the selected agent markdown’s `model` + `fallback_models`.
- Internal health-check spawns omit `category` and therefore retain their markdown defaults, even when a same-named category is configured or malformed.
- A matching malformed/empty category returns an actionable error before `mkdirSync`, run registration, or pane creation.
- Category matching is trim + case-insensitive. Guidance exposes trimmed configured names and descriptions; do not invent default categories.
- Do not edit `agent/settings.json` or any agent markdown defaults. Preserve all unrelated uncommitted changes, especially the existing diff in `agent/settings.json`.
- Keep `RunRecord.model`, `RunRecord.fallbackChain`, `buildChildEnv`, `buildChildArgv`, and the `fallback/auto` launch behavior unchanged.

## Review Focus

1. Matching malformed category versus unknown category fallback — Tasks 1–3.
2. Health-check markdown defaults with a configured/malformed same-named category — Tasks 2–3.
3. Project `.pi/settings.json` whole-object overlay for both routing and guidance — Tasks 3–4.
4. Thinking pins, deduplication, invalid entries, and router-self entries — Tasks 1 and 3.
5. Actual forced-prompt guidance, absent-config behavior, and stale public-`model` documentation — Tasks 4 and 6.

## Plan

### Task 1: Pure category parsing, resolution, and guidance

**Files:**
- Create: `agent/extensions/subagent-herdr/categories.ts`
- Modify: `agent/extensions/subagent-herdr/lib.ts` — re-export the pure API for admission/tests; do not change `childFallbackChain` yet.
- Test: `agent/extensions/subagent-herdr/lib.test.ts` — add a `describe("subagentCategories")` block near the existing `childFallbackChain` block at line 1387.

**Interfaces:**
```ts
export function resolveSubagentCategory(
  category: string | undefined,
  rawCategories: unknown,
): { chain?: string[]; error?: string };

export function subagentCategoryGuidance(rawCategories: unknown): string[];
```

Private parser in `categories.ts`:
```ts
interface SubagentCategoryEntry {
  name: string;
  description?: string;
  chain?: string[];
  error?: string;
}

function parseSubagentCategoryEntries(raw: unknown): {
  entries: SubagentCategoryEntry[];
  shapeError?: string;
};
```

- [ ] **Step 1: Write the failing pure tests.** Import `resolveSubagentCategory` and `subagentCategoryGuidance` from `./lib.js` and add these cases:
  - `"matches trimmed case-insensitive names and canonicalizes the complete chain"`: configured key `"  Fast Lane  "` with `chain: ["a/primary", { model: "b/fallback", thinking: "high" }, "A/PRIMARY"]`; input `" fast lane "` must return `{ chain: ["a/primary", "b/fallback|high"] }`.
  - `"uses the existing dropped-entry, pin, and router rules"`: a chain containing `"fallback/auto"`, `"bad ref:"`, `"c/valid|low"`, and `"C/VALID|high"` must return `{ chain: ["c/valid|low"] }`; an invalid `thinking` value must retain the model but drop only the pin, as `parseChainReport` does.
  - `"returns no selection for unknown blank or omitted categories"`: unknown name, `"   "`, and `undefined` must each return `{}`.
  - `"refuses each malformed matching category"`: table-test missing/non-array `chain`, `chain: []`, only invalid entries, only `fallback/auto`, `null` category value, non-string `description`, unknown category fields, and duplicate normalized names. Every result must have an `error` containing `subagentCategories.<name>` and no `chain`.
  - `"does not let unrelated malformed entries change unknown fallback"`: with a malformed `broken` entry, an unknown requested name still returns `{}`.
  - `"rejects a malformed top-level value only for a nonblank selection"`: non-object `subagentCategories` produces an error for a nonblank name but `{}` for blank/omitted input.
  - `"renders configured guidance without inventing defaults"`: valid categories produce bullets containing their trimmed names and descriptions; missing/empty settings produce `[]`; malformed entries are not advertised as usable.
- [ ] **Step 2: Verify the tests fail.**
  ```sh
  bun test agent/extensions/subagent-herdr/lib.test.ts -t "subagentCategories"
  ```
  Expected: FAIL because the new exports/tests do not exist.
- [ ] **Step 3: Implement the minimal pure module.** In new `categories.ts`, parse only the documented category object shape. Use `parseChainReport` for each required array, exclude `FALLBACK_MODEL_REF` case-insensitively, and map surviving entries through `formatChainItem`. Return `{}` for unknown/blank/omitted selection and `{ error }` for a matching malformed/ambiguous entry. Implement `subagentCategoryGuidance` as one bullet per usable category, formatted as `Work category \`<trimmed-name>\` — <description>` when a description exists, otherwise `Work category \`<trimmed-name>\``; append that it supplies the child’s complete `PI_FALLBACK_CHAIN`. Re-export both functions from `lib.ts` so the tests and later admission code use one API.
- [ ] **Step 4: Verify the new tests pass and existing chain tests remain green.**
  ```sh
  bun test agent/extensions/subagent-herdr/lib.test.ts -t "subagentCategories"
  bun test agent/extensions/subagent-herdr/lib.test.ts -t "childFallbackChain"
  ```
  Expected: both PASS.

### Task 2: Category-aware spawn admission

**Files:**
- Modify: `agent/extensions/subagent-herdr/lib.ts` — `SpawnAdmissionRequest` at line 1202 and `admitSpawn` at line 1246.
- Test: `agent/extensions/subagent-herdr/lib.test.ts` — the `req` helper at line 3922 and `describe("admitSpawn")` at line 3900.

**Interfaces:**
```ts
export interface SpawnAdmissionRequest {
  agent: string;
  task: string;
  cwd: string;
  category?: string;
  subagentCategories?: unknown;
  origin: SpawnOrigin;
}
```

Remove `model?: string` from this admission request. Keep `childFallbackChain(requested, agent)` and all of its existing pure tests as internal helper coverage; public delegation no longer calls it with a requested model.

- [ ] **Step 1: Write the failing admission tests.** Change only the `req` helper to accept `category` and `subagentCategories`, then add:
  - A matching `" FAST "` request returns `ok: true` with `chain: ["cat/a", "cat/b|low"]`, proving the category replaces rather than appends to the agent chain.
  - Unknown, blank, and omitted categories each return the existing agent chain. Use the existing `healthcheck` roster entry with `fallbackModels: ["qwen/qwen3.8-27b"]` and assert `["openai/gpt-5.6-sol", "qwen/qwen3.8-27b"]`.
  - A matching malformed category returns `{ ok: false, error: expect.stringContaining("subagentCategories.<name>") }`.
  - A `system-health-check` request with no `category` and a malformed same-named configured category still returns `ok: true` with the existing healthcheck markdown chain `["openai/gpt-5.6-sol", "qwen/qwen3.8-27b"]`.
  - Replace only the old admission test `"an unusable explicit model is the caller's to fix"` with the malformed-category equivalent. Leave the `childFallbackChain` explicit-model tests unchanged.
- [ ] **Step 2: Verify the admission tests fail.**
  ```sh
  bun test agent/extensions/subagent-herdr/lib.test.ts -t "admitSpawn"
  ```
  Expected: FAIL because `admitSpawn` still reads `request.model` and ignores category configuration.
- [ ] **Step 3: Implement the minimal admission change.** Immediately after the existing lineage check and before any chain error is returned, call:
  ```ts
  const selected = resolveSubagentCategory(request.category, request.subagentCategories);
  ```
  Return `{ ok: false, error: selected.error }` when present. Otherwise use `selected.chain ?? childFallbackChain(undefined, agent)`. Preserve the existing “agent declares no usable model” error when that default chain is empty. Remove `request.model` references from comments/errors; do not alter roster or lineage checks.
- [ ] **Step 4: Verify admission and the full pure suite.**
  ```sh
  bun test agent/extensions/subagent-herdr/lib.test.ts -t "admitSpawn"
  bun test agent/extensions/subagent-herdr/lib.test.ts
  ```
  Expected: both PASS.

### Task 3: Public tool schema and spawn wiring

**Files:**
- Modify: `agent/extensions/subagent-herdr/index.ts` — `SpawnParams` at line 538, `spawnRun` at line 827, and the `subagent` registration/execute at lines 1287–1357.
- Test: `agent/extensions/subagent-herdr/wake.test.ts` — `freshExtensionWithDir`/`freshExtension` at lines 241/308, `spawnThroughTool` at line 362, the chain test at line 1394, the refusal test at line 1498, and the existing health-check flow at line 630.

**Interfaces:**
```ts
interface SpawnParams {
  agent: string;
  task: string;
  cwd?: string;
  category?: string;
  card?: string;
  origin: SpawnOrigin;
}
```

- [ ] **Step 1: Write the failing integration tests.**
  - Extend `freshExtensionWithDir(runs, settings?)` and `freshExtension(runs, settings?)` with an optional settings object written to `<temp-agent-dir>/settings.json` before `loadExtensionInDir`; existing callers remain unchanged.
  - Widen the `stubPi` tool-definition type to retain `parameters` and `promptGuidelines`.
  - Replace the explicit-model portion of `"a spawn hands its chain to the child's env and records it in meta.json"` with a configured category such as `Fast` whose chain is `["cat/primary", { model: "cat/fallback", thinking: "high" }]`. Call with `category: " fast "` and assert captured `PI_FALLBACK_CHAIN === "cat/primary,cat/fallback|high"`, `meta.model === "cat/primary"`, and `meta.fallbackChain === ["cat/primary", "cat/fallback|high"]`.
  - In the same test, call with an unknown category, a blank category, and no category; each must retain `PI_FALLBACK_CHAIN === "test/model"` and `meta.fallbackChain === ["test/model"]`.
  - Add a project-overlay test: global settings name a category with a global chain, while `<toolCtx.cwd>/.pi/settings.json` replaces the whole `subagentCategories` object with a project chain. Assert the project chain reaches `PI_FALLBACK_CHAIN`.
  - Add `"a malformed matching category is refused before any run dir or pane"` using `broken: { chain: [] }`. Assert `details.ok === false`, the error contains `subagentCategories.broken`, `paneCreates === 0`, and the runs directory is absent or empty.
  - Add a public-schema test asserting `parameters.properties.model` is absent, optional `category` is present and not required, and the existing `promptGuidelines` plus a generic category-selection bullet are retained.
  - Extend the existing stalled-notice health-check test with a configured same-named `healthcheck` category and capture the health check’s environment. Preserve its current assertions and additionally assert `PI_FALLBACK_CHAIN === "test/model"`.
- [ ] **Step 2: Verify the integration tests fail.**
  ```sh
  bun test agent/extensions/subagent-herdr/wake.test.ts -t "category"
  ```
  Expected: FAIL because the public schema still exposes `model`, category input is ignored, and malformed categories do not refuse before launch.
- [ ] **Step 3: Implement the minimal wiring.**
  - Import `readSettingsKey` from `../lib/settings.js`.
  - Replace `SpawnParams.model` with `category`.
  - In `spawnRun`, read categories only for a tool-delegation origin with a safe string `baseCwdSafe`:
    ```ts
    const subagentCategories =
      params.origin.kind === "tool-delegation" && baseCwdSafe !== undefined
        ? readSettingsKey("subagentCategories", baseCwdSafe)
        : undefined;
    ```
    Pass `category: params.category` and `subagentCategories` into `admitSpawn`. The safe-origin guard preserves hostile health-check `cwd` handling and guarantees health checks do not parse category configuration.
  - Remove `model` from the TypeBox parameters and execute destructuring; add optional `category` with a description explaining complete-chain selection and unknown/blank/omitted fallback. Pass only the whitelisted `category` to `spawnRun`.
  - Add one generic category-selection bullet to the existing `promptGuidelines`; do not duplicate the configured inventory here.
  - Leave `spawnHealthCheckRun`, run-record construction, `buildChildEnv`, and `buildChildArgv` unchanged.
- [ ] **Step 4: Verify the integration tests and existing wake suite.**
  ```sh
  bun test agent/extensions/subagent-herdr/wake.test.ts -t "category"
  bun test agent/extensions/subagent-herdr/wake.test.ts
  ```
  Expected: both PASS.

### Task 4: Actual delegation-guidance inventory

**Files:**
- Modify: `agent/extensions/dynamic-prompt.ts` — existing `before_agent_start` handler at line 161 and its `promptInputs` call at lines 183–199; also the Model-column note at lines 584–585.
- Test: `agent/extensions/lib/dynamic-prompt.test.ts` — use the existing `startHandler`/`startAt` test harness and update only the Model-column wording assertion at lines 1097–1108.

**Interfaces:**
- Consume `subagentCategoryGuidance(rawCategories)` from new `./subagent-herdr/categories.js`.
- Consume existing `readSettingsKey("subagentCategories", ctx.cwd)` from `./lib/settings.js`.

- [ ] **Step 1: Write the failing prompt tests.**
  - Start the dynamic extension with `selectedTools: ["read", "subagent"]`, a global category, and a project `.pi/settings.json` containing a different whole `subagentCategories` object. Assert the returned forced prompt contains the project category’s trimmed name and description and not the shadowed global name.
  - Assert no category inventory appears when settings are absent, when `selectedTools` does not include `subagent`, or when the only category is malformed.
  - Update the existing Model-cell test to say the column shows the agent-markdown default and that `category` replaces the complete child chain; retain the existing assertion that `\|` is markdown-escaped and must be copied as `|`.
- [ ] **Step 2: Verify the prompt tests fail.**
  ```sh
  bun test agent/extensions/lib/dynamic-prompt.test.ts -t "work category"
  ```
  Expected: FAIL because the forced prompt has no configured category inventory.
- [ ] **Step 3: Implement the minimal guidance wiring.** In the existing `before_agent_start` handler, only when `opts.selectedTools?.includes("subagent")`, compute:
  ```ts
  const categoryGuidelines = subagentCategoryGuidance(
    readSettingsKey("subagentCategories", ctx.cwd),
  );
  ```
  Pass a copied `systemPromptOptions` object to `promptInputs` with:
  ```ts
  promptGuidelines: [...(opts.promptGuidelines ?? []), ...categoryGuidelines]
  ```
  Do not mutate the original event options and do not change `promptInputs` or `buildOrchestratorPrompt`. Update the Model-column note to remove the obsolete public `model:` override instruction.
- [ ] **Step 4: Verify prompt tests and the complete dynamic-prompt suite.**
  ```sh
  bun test agent/extensions/lib/dynamic-prompt.test.ts -t "work category"
  bun test agent/extensions/lib/dynamic-prompt.test.ts
  ```
  Expected: both PASS; no-configuration prompt tests remain unchanged.

### Task 5: Settings schema

**File:** `schemas/pi-settings.schema.json` — extension-owned `allOf[1].properties`.

- [ ] **Step 1: Add a failing schema-shape check.**
  ```sh
  bun -e 'const s=await Bun.file("schemas/pi-settings.schema.json").json(); const p=s.allOf?.[1]?.properties?.subagentCategories; if (!p || !p.additionalProperties?.required?.includes("chain") || !p.additionalProperties?.properties?.chain?.items?.$ref) throw new Error("missing subagentCategories chain schema"); console.log("schema ok");'
  ```
  Expected: FAIL with `missing subagentCategories chain schema`.
- [ ] **Step 2: Add `subagentCategories` without duplicating the chain grammar.** Define it as an object whose `additionalProperties` are category objects with `additionalProperties: false`, `required: ["chain"]`, optional string `description`, and required array `chain`. Reuse the existing settings chain item schema with:
  ```json
  { "$ref": "#/allOf/1/properties/modelFallback/anyOf/0/properties/chain/items" }
  ```
  Do not add a `default` or any default category. Update the schema description and `$comment` from four extension keys to five and include `subagentCategories` in the list.
- [ ] **Step 3: Verify the schema check passes.**
  ```sh
  bun -e 'const s=await Bun.file("schemas/pi-settings.schema.json").json(); const p=s.allOf?.[1]?.properties?.subagentCategories; if (!p || !p.additionalProperties?.required?.includes("chain") || !p.additionalProperties?.properties?.chain?.items?.$ref) throw new Error("missing subagentCategories chain schema"); console.log("schema ok");'
  ```
  Expected: `schema ok`.

### Task 6: Documentation and stale-comment synchronization

**Files:**
- Modify: `docs/model-configuration.md`
- Modify: `agent/extensions/subagent-herdr/AGENTS.md`
- Modify: `agent/AGENTS.md`
- Modify comments only: `agent/extensions/lib/agents.ts` at the explicit-model comments near lines 53–55 and 337–339.
- Do not modify: `agent/settings.json`, `agent/extensions/lib/settings.ts`, `agent/extensions/model-fallback/lib.ts`, or any `agent/agents/*.md`.

- [ ] **Step 1: Update the configuration guide.** In `docs/model-configuration.md`, update the §1 surface table, add the `subagentCategories.*.chain` row to the §3 grammar table, replace the §4 explicit-`model` paragraph with category selection/unknown/blank/omitted fallback and malformed-category preflight behavior, document the new key and whole-object project overlay in §§5/8, update recipe 4 in §9, and add the trim/case-folding and malformed-category pitfalls to §10. Use illustrative examples only; do not add default categories to the real settings excerpt.
- [ ] **Step 2: Update extension guidance.** In `agent/extensions/subagent-herdr/AGENTS.md`, add `categories.ts` to the module map and update the `lib.ts`/`childFallbackChain` convention to describe category resolution, the settings seam, health-check omission, and preflight refusal. In `agent/AGENTS.md`, replace the explicit delegation-`model` singleton-chain statement with the category/default behavior. In `agents.ts`, change only comments that currently claim the public delegation call accepts a model; leave parser behavior untouched.
- [ ] **Step 3: Verify documentation coverage and preservation.**
  ```sh
  grep -n "subagentCategories" schemas/pi-settings.schema.json docs/model-configuration.md agent/extensions/subagent-herdr/AGENTS.md agent/AGENTS.md
  grep -n "model: Type.Optional\\|params\\.model\\|request\\.model" agent/extensions/subagent-herdr/index.ts agent/extensions/subagent-herdr/lib.ts
  git diff -- agent/settings.json
  ```
  Expected: the first command finds the new key in all four files; the second finds no public `model` wiring; the settings diff is identical to its pre-plan baseline, including any pre-existing user edits.

## New Files

- `agent/extensions/subagent-herdr/categories.ts` — pure `subagentCategories` object parser, category resolver, and guidance formatter. It imports only the existing model-fallback chain grammar so `dynamic-prompt.ts` does not load the herdr runtime.

## Verification

Run from `C:\Users\diept\.pi` in the repo’s supported shell:

```sh
bun test agent/extensions/subagent-herdr/
bun test agent/extensions/lib/dynamic-prompt.test.ts
cd agent/extensions && subagent-herdr/node_modules/.bin/tsc -p tsconfig.json
cd agent/extensions/subagent-herdr && ./node_modules/.bin/tsc -p tsconfig.json
```

Expected: all tests and both typecheck scopes pass. The Bun suites are required because the extension tsconfig excludes `*.test.ts`.

Then run the repository gate where supported:

```sh
./scripts/check.sh
git diff --check
```

Expected: PASS. Also rerun the schema check from Task 5 and compare `git diff -- agent/settings.json` with the recorded pre-implementation diff; no new settings edit or default category may appear.

## Risks

- Removing public `model` is intentionally breaking for existing delegation callers; they must migrate to `category` or omit it. Legacy extra `model` properties are not forwarded by the new execute whitelist.
- Unknown-category fallback can hide a typo; the guidance inventory and schema documentation are the mitigation required by the design.
- The new lightweight category module must pass the repository’s source-load gate; do not instead import `subagent-herdr/index.ts` into `dynamic-prompt.ts`.
- The schema chain `$ref` depends on the existing `modelFallback` schema path; the Task 5 assertion must remain green.
- Existing uncommitted edits in target files and `agent/settings.json` must be preserved. Stage only intended hunks/files and never overwrite or reformat `agent/settings.json`.
