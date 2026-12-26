# Subagent work categories — design

## Intent

Let the orchestrator choose a work category when delegating instead of naming a physical model. A category is an opt-in model-routing policy: it supplies the child's primary model and ordered fallback sequence through the existing `fallback/auto` router.

## Current behavior and integration point

`agent/extensions/subagent-herdr/index.ts` currently exposes `model` on the `subagent` tool. `spawnRun` sends that value through `admitSpawn` and `childFallbackChain` in `lib.ts`. An explicit model becomes a one-entry chain; an omitted model uses the agent markdown's `model` and `fallback_models`. The selected chain is passed to the child as `PI_FALLBACK_CHAIN`, while the child always launches on `fallback/auto`.

## Decisions

- Replace the public `model` parameter with optional `category`. Internal health-check spawns have no category and therefore retain their markdown default.
- Read an optional top-level `subagentCategories` object from `agent/settings.json` (with the existing settings project-overlay behavior). Each category is an object with an optional `description` and a required `chain` array. `chain` uses the existing settings chain grammar: strings or `{ "model": "provider/id", "thinking": "level" }` objects, with the first entry primary and later entries fallbacks.
- A matching category supplies the complete child chain. An unknown, blank, or omitted category uses the selected agent's markdown `model` + `fallback_models` exactly as today. A matching category with no usable chain entries is a configuration error and is refused before any pane or run directory is created, rather than silently ignoring a broken category.
- Category names are matched case-insensitively after trimming. Category descriptions and names are exposed to the orchestrator in the delegation guidance so it can choose by the kind of work.
- Reuse the existing chain canonicalization, deduplication, thinking pins, `PI_FALLBACK_CHAIN` handoff, and run metadata. Do not add a second router or a model classifier.
- Do not invent default category names or model assignments. The feature is opt-in; existing agent markdown defaults remain unchanged when no category is configured or selected.

## Approaches considered

1. **Explicit category plus automatic task classifier (rejected):** automatic classification would add another model call and failure mode. The orchestrator already chooses the agent and can choose the category directly.
2. **Keep direct `model` alongside category (rejected by the user):** the request replaces direct model selection with work-category selection.
3. **Separate `model` and `fallback` fields (rejected by the user):** a single `chain` reuses the established settings grammar and router semantics.
4. **Silently fall back for a malformed matching category (rejected):** unknown categories fall back as requested, but a present broken category should produce an actionable configuration error.

## Files expected to change

- `agent/extensions/subagent-herdr/index.ts` — public tool schema, category guidance, and spawn wiring.
- `agent/extensions/subagent-herdr/lib.ts` and `lib.test.ts` — pure category parsing/resolution and admission tests.
- `agent/extensions/subagent-herdr/wake.test.ts` — tool-level category chain and fallback integration coverage.
- `schemas/pi-settings.schema.json` — document and validate the new settings key.
- `docs/model-configuration.md` and the nested extension guidance — update the affected configuration/delegation documentation.
- `agent/settings.json` — no new default categories are required; preserve the user's existing edits.

## Verification

Add failing tests first for category selection, unknown/omitted category fallback, thinking pins, malformed category configuration, and the public tool wiring. Run the subagent-herdr suites and typecheck, then the repository's prescribed check gate if the environment supports it. A runtime quality pass will be requested after implementation.
