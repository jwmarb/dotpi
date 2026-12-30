/**
 * The fallback-chain state machine: which model answers the next request.
 *
 * ## The rule this encodes
 *
 * An error does not mean "ask the same model again, slower". It means "ask the
 * next model". So a chain `[primary, f1, f2]` is walked on error — primary
 * fails, f1 answers — and a **full lap of the chain counts as one retry**,
 * rather than each individual model costing one. When a fallback answers, the
 * next request goes back to the primary: the fallback covered one request, it
 * did not inherit the session.
 *
 * ## Why this is a pure module
 *
 * pi calls a virtual model's `route()` before every request and hands back
 * whatever `state` the last call returned (`docs/virtual-models.md`). That
 * makes the decision a pure function of (reason, state, chain) — so it lives
 * here, with tests, and `index.ts` only translates between pi's request shape
 * and these types. Nothing here imports pi.
 *
 * ## The two budgets
 *
 * pi's own retry counter increments on *every* failed request, so one lap of an
 * L-model chain spends L of pi's retries. That counter is not reachable from a
 * router, so the two budgets are reconciled by arithmetic instead:
 * {@link requiredPhysicalRetries} is what `settings.retry.maxRetries` must be
 * for {@link FallbackConfig.maxCycles} laps to actually be reachable, and
 * `index.ts` warns when the setting is too small. The *logical* budget here is
 * the authority: {@link advance} reports `exhausted` and the router fails the
 * request with {@link describeExhaustion} rather than lapping forever.
 *
 * @module model-fallback/lib
 */

/**
 * The thinking levels pi can select, in pi's order.
 *
 * Declared here rather than imported from `pi-ai` (`ModelThinkingLevel`):
 * this module stays pi-free, and `index.ts` hands the same list to
 * `registerVirtualModel`, so the registration typechecks against it — a
 * level pi renames or drops fails the build rather than drifting silently.
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** One of {@link THINKING_LEVELS}. */
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * One model in a chain, as the reference the human wrote.
 *
 * Deliberately *not* a split provider/id pair. pi's own resolver
 * (`core/model-resolver.js` `findExactModelReferenceMatch`) tries a canonical
 * `provider/id` match, then provider+id, then a bare-id match across providers
 * — which is the only reason `model: qwen/qwen3.8-27b` in an agent file works
 * at all, since that whole string is one litellm model *id*. Storing the
 * reference whole lets the same string mean the same model here as it does to
 * pi, instead of this module inventing a second, incompatible grammar.
 */
export interface ChainEntry {
	/** The reference exactly as written, e.g. `qwen/qwen3.8-27b`. */
	ref: string;
	/**
	 * Thinking level pinned for this model, when the entry was written as an
	 * object (`{ "model": "provider/id", "thinking": "high" }`).
	 *
	 * Applied at route time: a pinned level overrides the user's selected
	 * level for the requests this entry answers. Absent — the bare-string
	 * form — means the selection passes through, the only thing a string
	 * entry can do.
	 */
	thinking?: ThinkingLevel;
}

/**
 * Router state, carried by pi on the session branch between requests.
 *
 * Must stay JSON-serializable: pi stores it as a custom session entry, so it
 * survives compaction and follows forks (`docs/virtual-models.md`).
 */
export interface FallbackState {
	/** Chain index the next request uses. */
	index: number;
	/** Completed laps of the chain in the current failure burst. One lap = one retry. */
	cycles: number;
	/** Consecutive failed hand-backs to {@link FallbackState.home}. */
	probes: number;
	/**
	 * Chain index work returns to once a fallback has answered.
	 *
	 * Normally 0, the primary. It only moves when the primary has failed
	 * {@link FallbackConfig.maxProbes} hand-backs in a row, which is what stops
	 * a permanently dead primary from costing one failed request per turn
	 * forever.
	 */
	home: number;
	/**
	 * This request is a hand-back to {@link FallbackState.home} after a fallback
	 * answered, so its failure is a failed probe rather than an ordinary error.
	 */
	probing: boolean;
	/**
	 * The next request was forced by the gateway-upstream recovery
	 * ({@link upstreamHop}) rather than by pi's own retry. pi routes that request
	 * as a `continuation`, but the request before it failed, so the continuation
	 * branch must route to {@link FallbackState.index} and keep `cycles` instead
	 * of treating it as a success. Consumed (cleared) by that one request.
	 */
	forced?: boolean;
	/**
	 * Chain index the router is holding because the chosen model was at its
	 * global concurrency cap; cleared by a user turn, a retry, and a forced
	 * continuation.
	 *
	 * Set and cleared only by {@link applyConcurrency}: the {@link advance}
	 * branches never construct it, which is why it is deliberately absent from
	 * {@link sameState} — see there.
	 */
	sticky?: number;
}

/** Why pi is routing a request. Mirrors pi's `ModelRouteReason`. */
export type RouteReason = "user" | "continuation" | "retry" | "direct";

/** Tunables, from `settings.modelFallback`. */
export interface FallbackConfig {
	/**
	 * Laps of the chain allowed in one failure burst. Each lap is one logical
	 * retry, so this is the analogue of `settings.retry.maxRetries`.
	 */
	maxCycles: number;
	/**
	 * Consecutive failed hand-backs to the primary before work settles on the
	 * fallback that is actually answering.
	 */
	maxProbes: number;
}

export const DEFAULT_MAX_CYCLES = 10;
export const DEFAULT_MAX_PROBES = 2;

/** The provider and model id the fallback chain is registered under. */
export const FALLBACK_PROVIDER = "fallback";
export const FALLBACK_MODEL_ID = "auto";

/**
 * pi's `api` value for a virtual catalogue entry.
 *
 * Declared here because pi exports `VIRTUAL_MODEL_STATE_ENTRY` but **not**
 * `VIRTUAL_MODEL_API` or `isVirtualModel` from its public surface
 * (`dist/index.d.ts` line 28), while `resolve()` must be able to tell a virtual
 * model from a physical one — returning a virtual one to the router makes pi
 * fail every request. A test reads the literal back out of pi's own
 * `virtual-models.js` so this cannot drift silently.
 */
export const VIRTUAL_MODEL_API = "pi-virtual";

/** `fallback/auto` — what `--model` and `/model` name. */
export const FALLBACK_MODEL_REF = `${FALLBACK_PROVIDER}/${FALLBACK_MODEL_ID}`;

/** The env var a delegated child reads its chain from, when a parent sets one. */
export const CHAIN_ENV = "PI_FALLBACK_CHAIN";

/** The state a session starts from: the primary, no failures yet. */
export function initialState(): FallbackState {
	return { index: 0, cycles: 0, probes: 0, home: 0, probing: false };
}

/**
 * Normalise one model reference.
 *
 * A reference is kept **as written** rather than split into provider and id,
 * because on this repo's litellm gateway a model id contains slashes of its
 * own: `qwen/qwen3.8-27b` is one id under the provider `litellm`, and every
 * `agents/*.md` `model:`/`fallback_models:` key is written in exactly that
 * bare-id form. Splitting on the first slash would read it as provider `qwen`,
 * which does not exist — so resolution is delegated to
 * {@link ChainEntry.ref}'s consumer, which applies pi's own matching rules
 * (canonical `provider/id`, then provider+id, then bare id).
 *
 * A trailing `:level` is rejected rather than stripped: in the bare-string
 * form a level has no home — the object form (`{ "model": ..., "thinking":
 * ... }`) owns pins in `settings.json`, and the `ref|level` item form
 * ({@link parseChainItem}) owns them in agent files and env chains — so a
 * string carrying a `:` is a misunderstanding worth reporting.
 *
 * Commas and internal whitespace are also rejected: they are the transport
 * separators (env var token delimiter, frontmatter list delimiter), so a ref
 * containing them would be split by `parseChainEnv` and the round-trip
 * `join(",")` → `parseChainEnv` would be lossy.
 *
 * @param ref - A reference such as `qwen/qwen3.8-27b` or `litellm/gpt-4o`.
 * @returns The entry, or `undefined` when `ref` is not a usable reference.
 */
export function parseModelRef(ref: string): ChainEntry | undefined {
	const trimmed = ref.trim();
	if (!trimmed) return undefined;
	// A `:level` suffix has no home in a string; a pin lives in the object or `|level` item form.
	if (trimmed.includes(":")) return undefined;
	// A comma is the transport separator (env var, frontmatter list) and a space
	// is the env token separator — neither can appear inside a ref.
	if (trimmed.includes(",") || /\s/.test(trimmed)) return undefined;
	// A leading or trailing slash names nothing on either side of it.
	if (trimmed.startsWith("/") || trimmed.endsWith("/")) return undefined;
	return { ref: trimmed };
}

/**
 * Type guard for {@link ThinkingLevel}.
 *
 * Named so the idiom `typeof x === "string" && list.includes(x)` — the one
 * `subagent-herdr` and `kanban` already wrap in `is*` guards — does not recur
 * at every call site with a fresh cast.
 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Parse one chain item as written in an agent file's `model:`/
 * `fallback_models:` key or in {@link CHAIN_ENV}.
 *
 * An item is a bare reference, or a reference with a `|level` suffix pinning
 * the thinking level the entry's requests should use — the one grammar that
 * can cross every surface a chain appears on: `settings.json` uses the object
 * form, but agent frontmatter is a regex mini-grammar and the chain crosses
 * to a delegated child as an env string, so a text item form is the only
 * representation both accept. `|` was chosen because {@link parseModelRef}
 * rejects `:`, the legacy level separator, so the two forms cannot be
 * confused.
 *
 * The **first** `|` is structural: a ref containing a later `|` degrades to
 * its prefix when that suffix is not a valid level, which is the same
 * leniency as an object form with an invalid `thinking` — the reference is
 * clearly intended, and the selection's level is the honest fallback.
 *
 * The level is exact: one of {@link THINKING_LEVELS}, case-sensitive, no
 * trimming. An item's surrounding whitespace is trimmed (the env value is
 * split on whitespace, and frontmatter items are trimmed by their parser),
 * but `a/1| high` pins nothing — the compact `ref|level` form is the grammar.
 *
 * @param item - One item, e.g. `qwen/qwen3.8-27b` or `openai/gpt-5.6-sol|high`.
 * @returns The entry, or `undefined` when the item names no usable model.
 */
export function parseChainItem(item: string): ChainEntry | undefined {
	const trimmed = item.trim();
	if (!trimmed) return undefined;
	const bar = trimmed.indexOf("|");
	if (bar === -1) return parseModelRef(trimmed);
	const entry = parseModelRef(trimmed.slice(0, bar));
	if (!entry) return undefined;
	const level = trimmed.slice(bar + 1);
	if (isThinkingLevel(level)) entry.thinking = level;
	return entry;
}

/**
 * Parse one chain entry as written in `settings.json`'s `modelFallback.chain`.
 *
 * Two forms, one identity. A bare string is the reference exactly as
 * {@link parseModelRef} reads it; an object form
 * `{ "model": "provider/id", "thinking": "high" }` pins the thinking level
 * the entry's requests should use. The `model` value goes through the same
 * grammar as a string entry — same trimming, same rejections — so the two
 * forms cannot name the same model in two different ways, and a ref with a
 * `:level` suffix is rejected in both.
 *
 * A `|` inside a string stays part of the literal reference **here** — this
 * parser is shared. The `settings.json` load path rejects such strings
 * before calling it ({@link parseChainReport}); `ref|level` pins only in the
 * {@link parseChainItem} grammar.
 *
 * A `thinking` value is kept only when it is one of {@link THINKING_LEVELS}
 * exactly (case-sensitive, no trimming). Anything else — `"ultra"`, `"HIGH"`,
 * `7`, `null` — is dropped while the model is kept: the reference is clearly
 * intended, and the selection's level is the honest fallback, which is what
 * the bare-string form already does. Unknown properties are ignored.
 *
 * @param value - One element of the configured `chain` array.
 * @returns The entry, or `undefined` when the value names no usable model.
 */
export function parseModelEntry(value: unknown): ChainEntry | undefined {
	if (typeof value === "string") return parseModelRef(value);
	if (!value || typeof value !== "object") return undefined;
	const obj = value as Record<string, unknown>;
	const entry = parseModelRef(typeof obj.model === "string" ? obj.model : "");
	if (!entry) return undefined;
	const level = obj.thinking;
	if (isThinkingLevel(level)) {
		entry.thinking = level;
	}
	return entry;
}

/** The reference as written, which is what humans read and pi resolves. */
export function formatModelRef(entry: ChainEntry): string {
	return entry.ref;
}

/**
 * One entry as a human should read it: the reference, plus the pinned
 * thinking level when one was written.
 *
 * Distinct from {@link formatModelRef} on purpose: the ref is the identity —
 * dedup and resolution key on it — while the annotation is display. Mixing
 * the two would make the same model with two levels into two different
 * models, and the catalogue lookup would stop finding it.
 */
export function formatEntry(entry: ChainEntry): string {
	return entry.thinking === undefined ? entry.ref : `${entry.ref} (thinking: ${entry.thinking})`;
}

/**
 * One entry as written in an agent file or {@link CHAIN_ENV} — the transport
 * form {@link parseChainItem} reads back.
 *
 * Distinct from {@link formatEntry} on purpose: that one is for humans
 * (`` (thinking: X) `` reads well in a chat notice), while this one is the
 * machine form that round-trips through {@link parseChainItem}. Serialising
 * the pin anywhere else would drift from the grammar, the same reason the
 * parser lives here rather than at each call site.
 */
export function formatChainItem(entry: ChainEntry): string {
	return entry.thinking === undefined ? entry.ref : `${entry.ref}|${entry.thinking}`;
}

/**
 * The thinking level a routed request should use.
 *
 * A level pinned on the entry at `index` overrides `selected`; an unpinned
 * entry passes the selection through. `??` rather than `||`, so a pinned
 * `"off"` is honoured instead of falling through.
 *
 * Lives here — not inline in `index.ts` `route()` — because it is the one
 * decision in this feature that no state machine tests beside it: `route()`
 * must pass the **final** index, after its reachability walk skipped
 * unreachable entries. A lookup on the pre-walk index would leak a skipped
 * entry's level onto the model that actually answers, and that bug would be
 * hardest to notice on exactly the path that triggers it.
 *
 * @param chain - The chain as configured.
 * @param index - The chain index the request was routed to, post-walk.
 * @param selected - The user's selected level, the passthrough default.
 */
export function levelFor(
	chain: readonly ChainEntry[],
	index: number,
	selected: ThinkingLevel,
): ThinkingLevel {
	return chain[index]!.thinking ?? selected;
}

/**
 * Minimal structural view of a session entry, for display decisions.
 *
 * Keeps `lib.ts` pi-free: only the fields the router-state lookup reads.
 * `SessionEntry` (from pi) is structurally assignable to this, so a caller can
 * pass a branch straight in.
 */
export interface DisplayEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/**
 * Which model the UI should display for the current selection.
 *
 * `fallback` names the chain index the router will use next — i.e. the
 * physical model in use — with its effective level. `physical` names a
 * concrete non-router selection the user made directly.
 */
export type ModelDisplay =
	| { kind: "fallback"; index: number; level: ThinkingLevel }
	| { kind: "physical"; provider: string; modelId: string; level: ThinkingLevel };

/**
 * Decide which model to display.
 *
 * The **selection** is authoritative and comes from pi itself — `ctx.model` for
 * the model and `ctx.thinkingLevel` for the level. It is *not* inferred from
 * the session branch: the branch is a record of what was used, it lags the
 * selection, and it is not reconciled for non-router models at all. A session
 * on physical `A` that navigates to a branch whose last `model_change` is
 * physical `B` gets no new `model_change` (pi only records selections when one
 * side is a virtual model), so a branch-derived display would name `B`
 * indefinitely while `A` is selected.
 *
 * The branch is read for exactly one thing: the stored router state, which says
 * which chain index the router will use next. That index is clamped to the
 * chain and, given `isReachable`, walked forward to the first entry this machine
 * can actually serve — mirroring `route()`. Without that walk the display can
 * name an entry whose credentials are missing while every response actually
 * comes from further down the chain, and it would never self-correct, because
 * the stored index only moves when its state changes.
 *
 * Pass `selection: undefined` when no model is selected yet (startup): the
 * router is then assumed, and the display names the chain primary.
 *
 * Pure: no pi imports. Reuses {@link readVirtualModelState}, {@link levelFor}
 * and {@link isThinkingLevel}.
 */
export function computeDisplay(input: {
	entries: readonly DisplayEntry[];
	chain: readonly ChainEntry[];
	/** Provider id of the router. */
	provider: string;
	/** Model id of the router. */
	modelId: string;
	/** The current selection, from pi (`ctx.model`). Undefined before one exists. */
	selection?: { provider: string; modelId: string };
	/** The selected thinking level, from pi (`ctx.thinkingLevel`). */
	thinkingLevel?: string;
	/**
	 * Whether the chain entry at `index` can actually serve a request. When
	 * given, the returned index walks forward from the stored index to the
	 * first reachable entry, mirroring `route()`; when nothing is reachable the
	 * stored index is kept, so the caller still has something to display.
	 */
	isReachable?: (index: number) => boolean;
}): ModelDisplay {
	const selectedLevel: ThinkingLevel = isThinkingLevel(input.thinkingLevel) ? input.thinkingLevel : "off";
	const selection = input.selection;

	// A concrete physical selection is displayed as itself; only the router needs
	// to be resolved through the chain.
	if (selection && !(selection.provider === input.provider && selection.modelId === input.modelId)) {
		return {
			kind: "physical",
			provider: selection.provider,
			modelId: selection.modelId,
			level: selectedLevel,
		};
	}

	const state = readVirtualModelState<FallbackState>(input.entries, input.provider, input.modelId);
	const rawIndex = state?.index;
	const maxIndex = Math.max(0, input.chain.length - 1);
	const index =
		typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0
			? Math.min(rawIndex, maxIndex)
			: 0;

	// An empty chain has no entry to read a pinned level from, and `levelFor`
	// indexes `chain[0]!` — it would throw. Registration never produces an
	// empty chain, but this is an exported pure API and a caller passing one
	// should get a displayable answer, not a `TypeError` inside a render.
	if (input.chain.length === 0) return { kind: "fallback", index: 0, level: selectedLevel };

	const reachableIndex = walkToReachable(input.chain, index, input.isReachable);
	return { kind: "fallback", index: reachableIndex, level: levelFor(input.chain, reachableIndex, selectedLevel) };
}

/**
 * Walk forward from `start` to the first entry `isReachable` accepts.
 *
 * Mirrors the reachability walk in `route()`: forward from the chosen index,
 * wrapping once. Returns `start` unchanged when no predicate is given or no
 * entry is reachable, so a caller always gets a usable index.
 */
function walkToReachable(
	chain: readonly ChainEntry[],
	start: number,
	isReachable: ((index: number) => boolean) | undefined,
): number {
	if (!isReachable || chain.length === 0) return start;
	for (let i = 0; i < chain.length; i++) {
		const candidate = (start + i) % chain.length;
		if (isReachable(candidate)) return candidate;
	}
	return start;
}

/**
 * Build a chain from entries, dropping unusable and repeated ones.
 *
 * An entry is a bare reference string or a `{ model, thinking }` object
 * ({@link parseModelEntry}); both name the model by its reference, so
 * duplicates are detected on `entry.ref` alone, case-insensitively — the way
 * `index.ts` `resolve()` matches the catalogue — so a model that repeats an
 * earlier entry does not buy a second identical attempt, no matter what
 * level the later copy pins. The same rule the subagent launcher applies to
 * `fallback_models` (`subagent-herdr/lib.ts` `childFallbackChain`), first
 * occurrence winning.
 *
 * A **string containing `|`** is malformed here, not a `|level` pin —
 * {@link parseChainReport} drops it with the reason, which is where the
 * `settings.json` rejection of the pin form lives. The env and agent-file
 * grammar ({@link parseChainItem}) is where `ref|level` pins.
 *
 * @param entries - Entries in priority order; the first is the primary.
 * @returns The chain, possibly empty when nothing parsed.
 */
export function parseChain(entries: readonly unknown[]): ChainEntry[] {
	return parseChainReport(entries).chain;
}

/** One chain entry a parser rejected, as {@link parseChainReport} or {@link parseChainEnvReport} saw it. */
export interface DroppedEntry {
	/** The raw entry, exactly as configured. */
	input: unknown;
	/** Why it is not a chain entry, for the load-time warning. */
	reason: string;
}

/**
 * {@link parseChain}'s loop, reporting every entry it dropped.
 *
 * A **string containing `|`** is dropped, not parsed: this grammar's pin is
 * the object form `{ "model": "<ref>", "thinking": "<level>" }`, and the
 * `ref|level` suffix belongs to {@link parseChainItem} — the env/agent-file
 * grammar. Accepting the string form here would let one chain string mean
 * two things depending on which surface wrote it. Every other malformed
 * entry is reported too (non-strings, `:level` refs, leading or trailing
 * `/`); duplicates are not, because dedup is documented behaviour, not a
 * drop.
 */
export function parseChainReport(entries: readonly unknown[]): { chain: ChainEntry[]; dropped: DroppedEntry[] } {
	const chain: ChainEntry[] = [];
	const dropped: DroppedEntry[] = [];
	const seen = new Set<string>();
	for (const value of entries) {
		if (typeof value === "string" && value.includes("|")) {
			dropped.push({
				input: value,
				reason:
					`"|level" pins only in ${CHAIN_ENV}/agent-file items; in settings.json write ` +
					`{ "model": "<ref>", "thinking": "<level>" }`,
			});
			continue;
		}
		const entry = parseModelEntry(value);
		if (!entry) {
			dropped.push({ input: value, reason: "not a model reference" });
			continue;
		}
		pushUnique(chain, seen, entry);
	}
	return { chain, dropped };
}

/**
 * Parse a chain from a comma- or whitespace-separated env value.
 *
 * This is how a delegated child learns the chain its parent chose for it
 * ({@link CHAIN_ENV}); an unset or unparseable value yields an empty chain,
 * which callers treat as "no chain configured" rather than an error.
 *
 * Items go through {@link parseChainItem}, so an item may pin a thinking
 * level with the `ref|level` suffix — the same item syntax an agent file's
 * `model:`/`fallback_models:` uses, which is what keeps the two surfaces
 * interchangeable. Dedup is by ref, case-insensitively, first occurrence
 * winning, exactly as {@link parseChain} does for `settings.json`.
 * {@link parseChainEnvReport} is this function's loop, and also reports the
 * tokens it dropped.
 */
export function parseChainEnv(value: string | undefined): ChainEntry[] {
	return parseChainEnvReport(value).chain;
}

/**
 * {@link parseChainEnv}'s loop, reporting every token it dropped.
 *
 * A token {@link parseChainItem} rejects is reported with the reason, the way
 * {@link parseChainReport} reports a rejected `settings.json` entry. Empty
 * tokens are **not** drops: separators may repeat or trail, so `"a/1,"` is a
 * complete chain and must not start a warning over punctuation. Dedup is not a
 * drop either, and neither is an invalid `|level` pin — {@link parseChainItem}
 * degrades one to the bare ref on purpose, as in {@link parseChainReport}.
 */
export function parseChainEnvReport(value: string | undefined): { chain: ChainEntry[]; dropped: DroppedEntry[] } {
	if (!value) return { chain: [], dropped: [] };
	const chain: ChainEntry[] = [];
	const dropped: DroppedEntry[] = [];
	const seen = new Set<string>();
	for (const token of value.split(/[,\s]+/)) {
		// Repeated or trailing separators leave empty tokens. They carry no
		// intent to report, so they are skipped before parsing, not dropped.
		if (!token.trim()) continue;
		const entry = parseChainItem(token);
		if (!entry) {
			dropped.push({ input: token, reason: "not a model reference" });
			continue;
		}
		pushUnique(chain, seen, entry);
	}
	return { chain, dropped };
}

/**
 * Whether a chain needs the virtual router at all.
 *
 * Two entries (or more) need it to hop between models on failure; a
 * **single pinned entry** needs it too, because the route-time override in
 * {@link levelFor} is the only place a pin is applied — a session running its
 * one model directly would do so at the session's selected level and the pin
 * would be silently lost. One unpinned entry needs nothing **for the
 * settings source**: such a session launches on its own model exactly as
 * before this feature existed. The env source is the exception — see
 * {@link shouldRegisterRouter}: that process was launched on the router by its
 * parent, so even a single unpinned entry must register.
 * Takes the parsed chain, not the transport strings: a `ref|level` item has
 * no visible `thinking` property until {@link parseChainItem} has run, and
 * a length check on raw strings would misclassify the one-entry pin.
 */
export function isRoutable(chain: readonly ChainEntry[]): boolean {
	return chain.length >= 2 || chain.some((entry) => entry.thinking !== undefined);
}
/**
 * Whether the virtual router should be registered for a chain of a given source.
 *
 * The two sources differ in who made the commitment:
 *
 * - `"settings"` — the chain is the user's own `settings.json` configuration.
 *   Here {@link isRoutable} is the rule: a single *unpinned* model needs no
 *   router (nowhere to hop, no pin to apply), and registering one would
 *   publish a selectable `fallback/auto` that spends a logical cycle per
 *   failure with nowhere to hop — strictly worse than its absence, because
 *   pi's own retry already does that.
 *
 * - `"environment"` — the chain crossed in {@link CHAIN_ENV} from a parent
 *   that *already launched this process on `fallback/auto`* (the subagent
 *   launcher and the Ralph-loop gates). If the process does not register the
 *   router, that model reference is unresolvable and it dies on its first
 *   request — so any non-empty chain must register, a single unpinned entry
 *   included. The parent guarantees the chain is non-empty, so the router is
 *   never registered with nothing to serve.
 *
 * @param chain - The parsed chain.
 * @param source - Where the chain came from.
 * @returns Whether `fallback/auto` should be registered.
 */
export function shouldRegisterRouter(chain: readonly ChainEntry[], source: "settings" | "environment"): boolean {
	if (source === "environment") return chain.length > 0;
	return isRoutable(chain);
}

/** What {@link planRegistration} decided for this process. */
export interface RegistrationPlan {
	/** Whether `fallback/auto` should be registered at all. */
	register: boolean;
	/** The chain the router will serve; `[]` when {@link register} is false. */
	chain: ChainEntry[];
	/**
	 * Where the chain came from: `"environment"` for a non-empty
	 * {@link CHAIN_ENV} chain, `"settings"` for the `settings.json` chain, and
	 * `"none"` when the feature is switched off or no source yields an entry.
	 * It names the source that was *tried*, so it is only meaningful when
	 * {@link register} is true: an unroutable settings chain reports
	 * `"settings"` with `register: false`.
	 */
	source: "environment" | "settings" | "none";
	/** Load-time warnings for the caller to print, when there are any; one per line, joined by `\n`. */
	warning?: string;
}

/**
 * The whole "should this process register `fallback/auto`?" decision, as one
 * pure function: `index.ts` only reads settings and the env var, and acts on
 * the result.
 *
 * The branches, in the order they are taken, and why:
 *
 * 1. **The env chain is read first, before the disable check.** The parent's
 *    chain for this process wins over the settings switch: a process launched
 *    on `fallback/auto` with {@link CHAIN_ENV} set cannot resolve its model
 *    without the router, so `modelFallback.enabled: false` must not unregister
 *    a chain the parent already committed it to. It also wins over the
 *    settings chain: the launcher knows which agent is running here, and
 *    `settings.json` does not.
 * 2. **A set env value that does not fully parse warns, one of two ways.**
 *    When **nothing** parses it cannot serve: the settings.json chain is the
 *    fallback when there is one, and without one the session's own model
 *    selection decides silently — the warning names which of the two happens
 *    (it reads the settings chain even when the switch is off, exactly as the
 *    load path always has). When only **part** of it parses, the survivors
 *    register and {@link parseChainEnvReport}'s drops are named once, in the
 *    same warning slot, because no other process can see this process's value.
 *    An empty or wholly-malformed env value parses to nothing, so it cannot
 *    mask a valid settings chain: a non-empty env chain is what picks the
 *    source.
 * 3. **Disabled and no env chain registers nothing.** The switch governs
 *    exactly the sessions that got no chain from a parent.
 * 4. **Registration is source-dependent** — {@link shouldRegisterRouter} owns
 *    the threshold for both sources. The parent committed this process to the router (an env
 *    chain registers whenever it is non-empty), while a settings chain has
 *    committed nothing (a settings singleton without a pin needs no router;
 *    see {@link isRoutable}).
 *
 * @param input.settings - The raw `modelFallback` settings value (any shape).
 * @param input.envValue - The raw {@link CHAIN_ENV} value, `undefined` when unset.
 * @param input.envName - The env var's name, for the warning; defaults to {@link CHAIN_ENV}.
 */
export function planRegistration(input: {
	settings: unknown;
	envValue: string | undefined;
	envName?: string;
}): RegistrationPlan {
	const { settings, envValue, envName = CHAIN_ENV } = input;
	const { chain: envChain, dropped: envDropped } = parseChainEnvReport(envValue);
	const { chain: settingsChain, dropped, shapeError } = readChain(settings);
	let envWarning: string | undefined;
	if (envValue !== undefined && envChain.length === 0) {
		envWarning =
			`model-fallback: ${envName} is set to "${envValue}" but no entry parses; ` +
			(settingsChain.length > 0 ? "falling back to the settings.json chain" : "the router registers nothing");
	} else if (envDropped.length > 0) {
		// Part of the value parsed, so the chain still serves; the tokens it
		// lost are named once rather than vanishing into a shorter chain.
		envWarning = `model-fallback: ${envName} ${formatDroppedEntries(envDropped)}`;
	}
	// The settings chain only reaches the user when the env gave nothing: an
	// env-launched child runs on a parent's chain, and warning about the same
	// stale settings entries in every child would print the complaint once
	// per process. A switched-off feature's entries never load, so they stay
	// silent too. The silence is settings-only: the same stale entries reappear
	// in every child, whereas a {@link CHAIN_ENV} value arrives from this
	// process's parent, which cannot see what the child actually got — so this
	// is the only place a {@link CHAIN_ENV} drop can ever be reported.
	const settingsSilenced = envChain.length > 0 || isDisabled(settings);
	const dropWarning =
		!settingsSilenced && dropped.length > 0
			? `model-fallback: settings.json modelFallback.chain ${formatDroppedEntries(dropped)}`
			: undefined;
	const shapeWarning = !settingsSilenced && shapeError ? `model-fallback: settings.json ${shapeError}` : undefined;
	// Today at most one of the two is set — `readChain` reports a `shapeError`
	// instead of any drops, never both — so the join is future-proofing.
	const settingsWarning = [shapeWarning, dropWarning].filter(Boolean).join("\n") || undefined;
	const warning = [envWarning, settingsWarning].filter(Boolean).join("\n") || undefined;
	const withWarning = (plan: RegistrationPlan): RegistrationPlan => (warning ? { ...plan, warning } : plan);

	if (envChain.length > 0) {
		return withWarning({ register: shouldRegisterRouter(envChain, "environment"), chain: envChain, source: "environment" });
	}
	if (isDisabled(settings)) return withWarning({ register: false, chain: [], source: "none" });
	if (settingsChain.length === 0) return withWarning({ register: false, chain: [], source: "none" });
	return shouldRegisterRouter(settingsChain, "settings")
		? withWarning({ register: true, chain: settingsChain, source: "settings" })
		: withWarning({ register: false, chain: [], source: "settings" });
}

/**
 * Case-insensitive dedup by ref, first occurrence winning — the rule both
 * {@link parseChain} and {@link parseChainEnv} apply, so the two surfaces
 * cannot drift apart on what "the same model" means.
 */
function pushUnique(out: ChainEntry[], seen: Set<string>, entry: ChainEntry): void {
	const key = entry.ref.toLowerCase();
	if (seen.has(key)) return;
	seen.add(key);
	out.push(entry);
}

/**
 * The dropped-entry tail of a load-time warning: each entry as `"input" (reason)`, joined with a semicolon and
 * preceded by the count. {@link planRegistration} uses it for
 * both surfaces (`settings.json` and {@link CHAIN_ENV}) so their wordings
 * cannot drift apart.
 */
function formatDroppedEntries(dropped: readonly DroppedEntry[]): string {
	const n = dropped.length;
	return (
		`dropped ${n} entr${n === 1 ? "y" : "ies"}: ` +
		dropped.map((d) => `${JSON.stringify(d.input) ?? String(d.input)} (${d.reason})`).join("; ")
	);
}

/** Where {@link advance} says the next request should go. */
export type AdvanceResult =
	| {
			kind: "route";
			/** Chain index to use. Always a valid index of the chain. */
			index: number;
			/** State to hand back to pi, or `undefined` to keep the stored state. */
			state: FallbackState | undefined;
			/** Set when this request moved off the model the last one used. */
			hop?: { from: number; to: number; cycles: number };
	  }
	| {
			kind: "exhausted";
			/** Laps completed before giving up. */
			cycles: number;
	  };

export interface AdvanceInput {
	reason: RouteReason;
	/** Number of models in the chain. Must be >= 1. */
	chainLength: number;
	/** State pi carried over, or `undefined` on the first request of a branch. */
	state: FallbackState | undefined;
	config: FallbackConfig;
}

/**
 * Clamp restored state to the current chain.
 *
 * State outlives the configuration that produced it: it is stored on the
 * session branch, so resuming a session after the chain was shortened can
 * hand back an index that no longer exists. Clamping here keeps that a
 * non-event instead of an out-of-range route.
 */
function sanitize(state: FallbackState | undefined, chainLength: number): FallbackState {
	const base = state ?? initialState();
	const last = chainLength - 1;
	const clamp = (n: number) => (Number.isInteger(n) && n >= 0 ? Math.min(n, last) : 0);
	return {
		index: clamp(base.index),
		cycles: Number.isInteger(base.cycles) && base.cycles >= 0 ? base.cycles : 0,
		probes: Number.isInteger(base.probes) && base.probes >= 0 ? base.probes : 0,
		home: clamp(base.home),
		probing: base.probing === true,
		// Optional so states stored before `forced` existed, and every ordinary
		// state, keep their exact shape.
		...(base.forced === true ? { forced: true } : {}),
		// Same idiom for `sticky`: absent stays absent, present gets clamped.
		...(base.sticky !== undefined ? { sticky: clamp(base.sticky) } : {}),
	};
}

/**
 * Whether two states differ, so an unchanged state is not re-stored.
 *
 * `sticky` is deliberately **not** compared: every {@link advance} branch
 * constructs its next state without it, so comparing it would make
 * `sameState` false on every request whose carried state carries a sticky
 * index, and `advance` would then return a sticky-less state to be stored —
 * only {@link applyConcurrency}'s re-application of `sticky` repairs it.
 * Keeping the comparison sticky-free lets `advance` report "no change" and
 * leave the stored state (with its sticky) untouched, exactly as it does for
 * `forced` today. Any state this function emits is sticky-less on purpose;
 * `applyConcurrency` owns sticky.
 */
function sameState(a: FallbackState, b: FallbackState): boolean {
	return (
		a.index === b.index &&
		a.cycles === b.cycles &&
		a.probes === b.probes &&
		a.home === b.home &&
		a.probing === b.probing &&
		(a.forced === true) === (b.forced === true)
	);
}

/**
 * Decide which chain index answers the next request.
 *
 * The four reasons are genuinely different events, not shades of one:
 *
 * - `user` — a new human turn. Resets everything, including `home`: the primary
 *   is the model the human selected, so every turn gets a fresh attempt at it.
 *   The cost of a dead primary is bounded at one failed request per turn.
 * - `continuation` — the previous request succeeded. If a fallback answered it,
 *   the next request hands back to `home` and is marked `probing`. A success at
 *   `home` clears `probes`: the primary is healthy again.
 * - `retry` — the previous request failed. Step to the next model; wrapping past
 *   the end completes a lap and spends one logical retry. A failure while
 *   `probing` is a failed probe, and enough of them move `home` onto the model
 *   that is actually answering.
 * - `direct` — a request outside the agent loop (compaction summary, an
 *   extension's own model call). Routed to `home` and never allowed to mutate
 *   state, because pi discards state for `direct` anyway and letting a
 *   summarization failure spend the conversation's retry budget would make the
 *   budget mean two different things.
 *
 * @param input - Reason, chain length, carried state, and tunables.
 * @returns A route, or `exhausted` when the logical retry budget is spent.
 */
export function advance(input: AdvanceInput): AdvanceResult {
	const { reason, chainLength, config } = input;
	if (chainLength < 1) throw new Error("advance() needs a chain of at least one model.");
	const prior = sanitize(input.state, chainLength);

	const settle = (next: FallbackState, from: number): AdvanceResult => ({
		kind: "route",
		index: next.index,
		state: sameState(prior, next) ? undefined : next,
		...(next.index === from ? {} : { hop: { from, to: next.index, cycles: next.cycles } }),
	});

	if (reason === "direct") {
		// Deliberately no state: see the `direct` note above.
		return { kind: "route", index: prior.home, state: undefined };
	}

	if (reason === "user") {
		return settle(initialState(), prior.index);
	}

	if (reason === "continuation") {
		if (prior.forced) {
			// The request the gateway-upstream recovery forced (see `upstreamHop`).
			// The previous request did NOT succeed: it failed and was never retried
			// by pi, so the burst is still running. Route to the hop target and keep
			// `cycles` — zeroing it here would make the burst unbounded.
			return settle(
				{ index: prior.index, cycles: prior.cycles, probes: prior.probes, home: prior.home, probing: false },
				prior.index,
			);
		}
		if (prior.index !== prior.home) {
			// A fallback answered. Hand the next request back to the primary —
			// "try the original model against the new response".
			return settle(
				{ index: prior.home, cycles: 0, probes: prior.probes, home: prior.home, probing: true },
				prior.index,
			);
		}
		// `home` answered: the burst is over and the primary is trusted again.
		return settle(
			{ index: prior.index, cycles: 0, probes: 0, home: prior.home, probing: false },
			prior.index,
		);
	}

	// reason === "retry": the request from `prior.index` failed.
	//
	// A non-positive budget means "no laps allowed", so it must exhaust rather
	// than route — the wrap check below only fires when the chain actually wraps,
	// so on a multi-model chain `maxCycles: 0` would otherwise walk to the end of
	// the chain before noticing. `readConfig` already coerces 0 to the default, so
	// this is unreachable from settings; it is here because the alternative to a
	// cheap guard is an unbounded loop reachable by any future caller.
	if (config.maxCycles < 1) return { kind: "exhausted", cycles: prior.cycles };

	let probes = prior.probes;
	let home = prior.home;
	let cycles = prior.cycles;
	let index = prior.index + 1;
	if (index >= chainLength) {
		// A wrap completes a lap. The *first* lap runs at `cycles === 0`, so the
		// budget is spent once `cycles` reaches `maxCycles` — not once it exceeds
		// it. `>` allowed `maxCycles + 1` laps, which made the arithmetic in
		// {@link requiredPhysicalRetries} understate the physical retries needed by
		// one whole lap (measured: `maxCycles: 2` on a 2-model chain walked the
		// chain 3 times and wanted 6 retries where the formula promised 4).
		if (prior.cycles + 1 >= config.maxCycles) {
			return { kind: "exhausted", cycles: prior.cycles + 1 };
		}
		index = 0;
		cycles += 1;
	}

	if (prior.probing) {
		probes += 1;
		if (probes >= config.maxProbes && index !== prior.home) {
			// The primary has refused the work repeatedly. Stop offering it every
			// turn and let the model that answers own the session.
			home = index;
			probes = 0;
		}
	}

	return settle({ index, cycles, probes, home, probing: false }, prior.index);
}

/**
 * Why a chain entry cannot take a request.
 *
 * `model` — the entry's own global cap is reached. `group` — a group
 * containing the entry is at its shared cap; `name` and `inUse` are what the
 * status notice prints.
 */
export type ConcurrencyBlock =
	| { kind: "model"; limit: number }
	| { kind: "group"; name: string; limit: number; inUse: number };

/**
 * The in-flight count per group, keyed by group name.
 *
 * There is a key for **every** group — `0` when none of its members is in
 * use — and the result is `{}` when no groups are configured. Each count is
 * summed from the per-model lease counts the caller already holds (the one
 * `snapshotLeases` call, keyed by {@link concurrencyKeyFor}): one source of
 * truth, never a second lease namespace. A model that is a member of two
 * groups counts toward both.
 */
export function groupInUse(
	concurrency: ConcurrencyConfig,
	inUse: Readonly<Record<string, number>>,
): Record<string, number> {
	const groups = concurrency.groups ?? [];
	const out: Record<string, number> = {};
	for (const group of groups) {
		let count = 0;
		for (const model of group.models) count += inUse[concurrencyKeyFor(model)] ?? 0;
		out[group.name] = count;
	}
	return out;
}

/**
 * The groups that contain `ref`, in configuration order.
 *
 * Membership is by {@link concurrencyKeyFor} — trim and case, like the caps
 * keys — so a group written `A/1` contains the chain entry `a/1`.
 */
export function groupsForModel(concurrency: ConcurrencyConfig, ref: string): ConcurrencyGroup[] {
	const key = concurrencyKeyFor(ref);
	return (concurrency.groups ?? []).filter((group) => group.models.some((m) => concurrencyKeyFor(m) === key));
}

/**
 * The block that keeps `entry` from taking a request, `undefined` when it is
 * free.
 *
 * The rule is an AND: the entry is free only when it is under its own cap
 * **and** under every group's cap. The own cap is checked first — a model at
 * its own cap is blocked by it, whatever its groups say — then the groups in
 * configuration order, so the first full group is the one named.
 * `groupsInUse` defaults to {@link groupInUse} when omitted; a caller that
 * checks many entries (the rotation walk) passes the one it computed.
 */
export function concurrencyBlockFor(
	entry: ChainEntry,
	concurrency: ConcurrencyConfig,
	inUse: Readonly<Record<string, number>>,
	groupsInUse?: Record<string, number>,
): ConcurrencyBlock | undefined {
	const key = concurrencyKeyFor(entry.ref);
	const limit = concurrencyLimitFor(concurrency, entry.ref);
	if ((inUse[key] ?? 0) >= limit) return { kind: "model", limit };
	const groups = concurrency.groups;
	if (groups) {
		const sums = groupsInUse ?? groupInUse(concurrency, inUse);
		for (const group of groups) {
			if (!group.models.some((m) => concurrencyKeyFor(m) === key)) continue;
			const count = sums[group.name] ?? 0;
			if (count >= group.max) return { kind: "group", name: group.name, limit: group.max, inUse: count };
		}
	}
	return undefined;
}

/**
 * Walk forward from `start` to the first chain entry that is both usable and
 * under its caps — its own, and every group's: the AND rule in
 * {@link concurrencyBlockFor}.
 *
 * Mirrors {@link walkToReachable}: forward from the chosen index, wrapping
 * once. An entry is free when `isUsable` accepts it (default true) and
 * nothing caps it. When every entry is blocked the walk reports `all-at-cap`
 * with the start index: the caps are **soft** limits, so the caller routes
 * over the cap rather than waiting.
 *
 * A rotated result carries `blockedBy`, the block on the walk's start — the
 * reason the rotation was needed — for the status notice; a walk that found
 * room at its start has nothing to report and no `blockedBy`.
 */
export function pickFreeIndex(input: {
	chain: readonly ChainEntry[];
	start: number;
	concurrency: ConcurrencyConfig;
	inUse: Readonly<Record<string, number>>;
	isUsable?: (index: number) => boolean;
	/**
	 * Pre-computed {@link groupInUse} sums, threaded by {@link applyConcurrency}
	 * so one route pays the group pass once, not once per walk.
	 */
	groupsInUse?: Readonly<Record<string, number>>;
}): { kind: "free"; index: number; rotated: boolean; blockedBy?: ConcurrencyBlock } | { kind: "all-at-cap"; index: number } {
	const { chain, start, concurrency, inUse, isUsable } = input;
	const n = chain.length;
	if (n === 0) return { kind: "all-at-cap", index: start };
	const s = ((start % n) + n) % n;
	// The group sums cost one pass over the groups' members; pay it once,
	// before the walk, and only when groups exist — the no-groups path stays
	// exactly what it was.
	const groupsInUse =
		input.groupsInUse ?? (concurrency.groups ? groupInUse(concurrency, inUse) : undefined);
	const blocks = (entry: ChainEntry): ConcurrencyBlock | undefined =>
		concurrencyBlockFor(entry, concurrency, inUse, groupsInUse);
	let startBlock: ConcurrencyBlock | undefined;
	for (let i = 0; i < n; i++) {
		const index = (s + i) % n;
		const entry = chain[index]!;
		if (isUsable && !isUsable(index)) continue;
		const block = blocks(entry);
		if (block === undefined) {
			return {
				kind: "free",
				index,
				rotated: index !== s,
				blockedBy: index !== s ? startBlock : undefined,
			};
		}
		if (i === 0) startBlock = block;
	}
	return { kind: "all-at-cap", index: s };
}

/**
 * Layer the global concurrency caps onto an {@link advance} route decision.
 *
 * A rotation — routing off a capped model to the next free one — is **not a
 * failure**: it costs zero `cycles`, never touches `probes` or `forced`, and
 * must never surface as an assistant error, so it reuses the state
 * `advance()` computed, with `cycles`/`probes`/`home` exactly as `advance()`
 * set them. It only changes the index, and records `sticky` when the request
 * lands somewhere `advance()` did not aim.
 *
 * The rules, in order:
 *
 * - `direct` — pass `result` through: compaction and extension calls do not
 *   participate in the caps (no lease, no stickiness), which keeps a `direct`
 *   lease from being a guaranteed leak.
 * - `retry`, or a forced continuation — failure-driven routing drops the
 *   sticky index, because sticky must never re-ask a model that just failed;
 *   the walk starts at `result.index`.
 * - `continuation` (non-forced) with a prior sticky — the request stays on the
 *   sticky model while it is free, which **overrides `advance()`'s
 *   hand-back-to-`home`** and forces `probing: false` (the held model is not
 *   a probe); when the sticky model is capped, the walk starts from it.
 * - everything else — the walk starts at `result.index` (a `user` turn clears
 *   walk rotated**.
 * - `all-at-cap` — route to the walked start over the cap, sticky cleared.
 * - `rotate.blockedBy` records the block — own cap or group cap — the walk
 *   rotated off, so the status notice can say why; see
 *   {@link concurrencyBlockFor}.
 *
 * `sticky` is re-applied onto the state `advance()` returned (its branches
 * never carry it — see {@link sameState}), and a state object is
 * materialised when `advance()` returned `undefined` but the index or sticky
 * changed, so pi stores the state the request actually ran under.
 *
 * Clearing sticky obeys the same materialisation rule: every path that drops
 * the prior `sticky` (retry, forced continuation, all-at-cap, non-rotated)
 * materialises the state when `advance()` reported no change
 * (`result.state === undefined`) — otherwise pi stores the *stored* state
 * untouched and its stale `sticky` survives, suppressing every later
 * hand-back-to-`home`. The materialised state is the stored state with
 * `sticky` deleted: `base()` semantics, minus sticky.
 */
export function applyConcurrency(input: {
	reason: RouteReason;
	chain: readonly ChainEntry[];
	result: Extract<AdvanceResult, { kind: "route" }>;
	state: FallbackState | undefined;
	concurrency: ConcurrencyConfig;
	inUse: Readonly<Record<string, number>>;
	isUsable?: (index: number) => boolean;
}): { index: number; state: FallbackState | undefined; rotate?: { from: number; to: number; blockedBy?: ConcurrencyBlock } } {
	const { reason, chain, result, state, concurrency, inUse, isUsable } = input;

	if (reason === "direct") return { index: result.index, state: result.state };

	const prior = sanitize(state, chain.length);
	// The group sums once per route, shared by every walk and the sticky test.
	const groupsInUse = concurrency.groups ? groupInUse(concurrency, inUse) : undefined;
	const blocks = (entry: ChainEntry): ConcurrencyBlock | undefined =>
		concurrencyBlockFor(entry, concurrency, inUse, groupsInUse);
	const pick = (start: number) =>
		pickFreeIndex({ chain, start, concurrency, inUse, isUsable, groupsInUse });

	// The state `advance()` computed, or the stored state when `advance()`
	// reported no change — `advance`'s states never carry `sticky`, so the
	// sticky value is always set or dropped explicitly below.
	const base = (): FallbackState => result.state ?? prior;

	// The clearing paths below return `result.state` as-is when it exists;
	// when it is `undefined` (`advance` reported no change) and the prior state
	// carried a sticky, returning it would leave pi's stored state untouched
	// and the stale sticky would survive — see the docstring. Materialise the
	// no-change state with sticky dropped: the stored state, minus sticky.
	const cleared = (): FallbackState | undefined => {
		if (result.state !== undefined || prior.sticky === undefined) return result.state;
		const { sticky: _drop, ...rest } = prior;
		return rest;
	};

	// Failure-driven: `retry` and a forced continuation re-ask after a
	// failure, so the sticky index — a record of where a request *succeeded*
	// to sit — is cleared and the walk starts where `advance` aimed.
	if (reason === "retry" || (reason === "continuation" && prior.forced)) {
		const free = pick(result.index);
		if (free.kind === "all-at-cap") return { index: free.index, state: cleared() };
		if (!free.rotated) return { index: free.index, state: cleared() };
		return { index: free.index, state: { ...base(), sticky: free.index }, rotate: { from: result.index, to: free.index, blockedBy: free.blockedBy } };
	}

	if (reason === "continuation" && prior.sticky !== undefined) {
		const sticky = prior.sticky;
		const entry = chain[sticky];
		const freeSticky =
			entry !== undefined && (isUsable ? isUsable(sticky) : true) && blocks(entry) === undefined;
		if (freeSticky) {
			// Stay on the held model: override the hand-back-to-home and the
			// probe mark, keep everything else `advance` set.
			return { index: sticky, state: { ...base(), index: sticky, probing: false, sticky } };
		}
		// The held model capped: rotate from it. `all-at-cap` routes to
		// `result.index` over the cap, per the rule above, and clears sticky.
		const free = pick(sticky);
		if (free.kind === "all-at-cap") return { index: result.index, state: cleared() };
		return { index: free.index, state: { ...base(), sticky: free.index }, rotate: { from: sticky, to: free.index, blockedBy: free.blockedBy } };
	}

	// No sticky to keep (a `user` turn, an ordinary continuation, a first
	// request): walk from where `advance` aimed.
	const free = pick(result.index);
	if (free.kind === "all-at-cap") return { index: free.index, state: cleared() };
	if (!free.rotated) return { index: free.index, state: cleared() };
		return { index: free.index, state: { ...base(), sticky: free.index }, rotate: { from: result.index, to: free.index, blockedBy: free.blockedBy } };
}

/** The effects {@link reserveRoute} performs against the lease store. */
export interface ReserveEffects<L> {
	/** The current in-flight counts, keyed by {@link concurrencyKeyFor}. */
	snapshot: () => Readonly<Record<string, number>>;
	/** Try to hold one slot on `ref` under `limit`; `ok: false` when refused. */
	acquire: (ref: string, limit: number) => { ok: true; lease: L } | { ok: false };
}

/**
 * Turn a {@link pickFreeIndex} start index into a routed entry, reserving a
 * lease as we go: try the free entry the caps point at, and if the lease store
 * refuses it — another process took the slot between snapshot and acquire —
 * exclude it, re-read the counts, and walk again.
 *
 * Generic over the lease type so this module stays free of `concurrency.ts`;
 * the caller's {@link ReserveEffects} closes over the real lease store.
 *
 * The caps are **soft** (leases are soft): when every candidate is at its cap
 * on the current snapshot, nothing is acquired and the request goes to the
 * walk's start — `pickFreeIndex`'s own `all-at-cap` rule, the normalised
 * `start` — never the last reachable entry, and never a wait.
 *
 * Refused entries are excluded from later walks, so the loop ends after at
 * most `chain.length` acquires. **Re-snapshotting makes groups stricter, but
 * only on the contended path:** after a refusal the next walk sees the fresh
 * counts, so a member whose group has just filled is skipped. The acquire
 * walk this replaced ignored groups entirely. Group caps are still never
 * reserved — only per-model leases are.
 *
 * Assumes `start` names a reachable entry (the caller's reachability walk
 * guarantees it); refusals only exclude entries this loop already probed.
 * `start` is normalised into `[0, chain.length)` once, and that normalised
 * index is what both no-lease returns (all-at-cap, every acquire refused)
 * route to. An empty chain (`chain.length === 0`) has nothing to reserve:
 * it returns `start` unchanged with no lease and never calls `effects`. That
 * guard only keeps the pure function total: a caller cannot use an index into
 * an empty chain at all (index.ts reads `resolved[index]!` and
 * `chain[index]!.ref`), and never gets one — `planRegistration` registers only
 * a non-empty chain, so the caller's reachability walk always has an entry.
 */
export function reserveRoute<L>(input: {
	chain: readonly ChainEntry[];
	start: number;
	concurrency: ConcurrencyConfig;
	inUse: Readonly<Record<string, number>>;
	isUsable: (index: number) => boolean;
	effects: ReserveEffects<L>;
}): { index: number; lease?: L } {
	const { chain, concurrency, isUsable, effects } = input;
	const n = chain.length;
	if (n === 0) return { index: input.start };
	const start = ((input.start % n) + n) % n;
	let inUse = input.inUse;
	const refused = new Set<number>();
	for (let attempt = 0; attempt < n; attempt++) {
		const pick = pickFreeIndex({
			chain,
			start,
			concurrency,
			inUse,
			isUsable: (i) => isUsable(i) && !refused.has(i),
		});
		if (pick.kind === "all-at-cap") return { index: start };
		const entry = chain[pick.index]!;
		const acquired = effects.acquire(entry.ref, concurrencyLimitFor(concurrency, entry.ref));
		if (acquired.ok) return { index: pick.index, lease: acquired.lease };
		refused.add(pick.index);
		inUse = effects.snapshot();
	}
	// Every entry refused its acquire: the caps are soft, so route over them
	// to the start with no lease — the same shape as the `all-at-cap` return.
	return { index: start };
}

/**
 * The one-line notice for a concurrency rotation, for the status line only.
 *
 * Never an error message: `index.ts` shows it in the footer
 * (`ctx.ui.setStatus`) — pi's retry classifier never reads it. That is why,
 * unlike {@link describeExhaustion} and {@link describeNoneAvailable}, it
 * does not go through {@link sanitizeModelRef}. If it ever becomes an error
 * message, it must. A group `name` is user-authored settings text printed
 * verbatim under the same rule; if this line ever becomes an assistant error
 * message, the name must be sanitized with it.
 *
 * @param from - The chain entry the request rotated off.
 * @param to - The chain entry taking over.
 * @param blockedBy - The block the walk rotated off, when known: a model
 *   block prints the entry's own limit, a group block names the group and
 *   prints the shared count. `undefined` — or a model block with a
 *   non-finite limit — falls back to the short form: a rotation off an entry
 *   skipped for unreachability was not capped, and saying so would be a lie.
 */
export function describeConcurrencyHop(from: ChainEntry, to: ChainEntry, blockedBy: ConcurrencyBlock | undefined): string {
	if (blockedBy?.kind === "group") {
		return (
			`model-fallback: ${formatEntry(from)} is in concurrency group ${blockedBy.name} ` +
			`at its shared limit (${blockedBy.inUse}/${blockedBy.limit}), routing to ${formatEntry(to)}`
		);
	}
	if (blockedBy?.kind === "model" && Number.isFinite(blockedBy.limit)) {
		return `model-fallback: ${formatEntry(from)} is at its concurrency limit (${blockedBy.limit}), routing to ${formatEntry(to)}`;
	}
	return `model-fallback: routing to ${formatEntry(to)}`;
}

/**
 * `settings.retry.maxRetries` needed for `maxCycles` laps to be reachable.
 *
 * pi spends one of its own retries per failed request, so a lap of an L-model
 * chain costs L. A setting below this silently truncates the logical budget:
 * pi stops retrying mid-lap and the later models in the chain are never tried.
 */
export function requiredPhysicalRetries(chainLength: number, maxCycles: number): number {
	return Math.max(0, chainLength) * Math.max(0, maxCycles);
}

/**
 * The warning for a physical retry budget too small for the configured laps.
 *
 * Returns `undefined` when the budget is sufficient, so the caller can treat
 * "nothing to say" and "here is what to say" as the same shape.
 */
export function describeBudgetShortfall(
	chainLength: number,
	maxCycles: number,
	physicalMaxRetries: number,
): string | undefined {
	const required = requiredPhysicalRetries(chainLength, maxCycles);
	if (physicalMaxRetries >= required) return undefined;
	const reachable = Math.floor(physicalMaxRetries / Math.max(1, chainLength));
	return (
		`model-fallback: settings.retry.maxRetries is ${physicalMaxRetries}, but ${required} ` +
		`(${chainLength} models x ${maxCycles} cycles) is needed for the configured budget. ` +
		`Only ${reachable} full cycle(s) are reachable.`
	);
}

/** Marker that identifies this module's own exhaustion text. */
export const EXHAUSTION_MARKER = "model-fallback: chain exhausted";

/**
 * Whether an error string is one this module already produced.
 *
 * Needed because the exhaustion text is reported *as an assistant error*, so
 * the next failure's `lastError` would otherwise be the previous exhaustion
 * message — and the text nests one copy deeper per lap. Measured: three laps
 * produced three nested "Every model failed" blocks before this check existed.
 */
export function isOwnError(error: string | undefined): boolean {
	return !!error && error.includes(EXHAUSTION_MARKER);
}

/**
 * Substrings that make pi treat a message as retryable.
 *
 * A deliberate, small mirror of `RETRYABLE_PROVIDER_ERROR_PATTERN`
 * (`pi-ai/utils/retry.js`) used only to *reject* a fallthrough tag, never to
 * classify. The copy is safe because the `exhaustion messages are never
 * themselves retryable` suite asserts against pi's real classifier: if pi adds
 * a pattern this list misses, that test fails rather than the chain quietly
 * looping forever.
 */
const RETRY_KEYWORDS = [
	"overload",
	"demand",
	"rate",
	"limit",
	"many",
	"request",
	"unavail",
	"server",
	"internal",
	"error",
	"network",
	"connect",
	"refus",
	"lost",
	"closed",
	"fetch",
	"getaddrinfo",
	"notfound",
	"eai_again",
	"upstream",
	"reset",
	"socket",
	"hang",
	"time",
	"terminat",
	"websocket",
	"ended",
	"stream",
	"http2",
	"retry",
	"resourceexhausted",
	"subscription_sharing",
	"buffer",
	"provider",
];

/**
 * Render a model reference so it cannot make the message look retryable.
 *
 * A reference is printed for a human to read, so it is kept legible: only the
 * substrings that would trip pi's classifier are neutralised, by inserting a
 * zero-width-free marker (`·`) that breaks the match without hiding a
 * character. Digit runs that look like an HTTP status get the same treatment.
 *
 * This is not hypothetical paranoia: a chain entry named `timeout/model` or
 * `503/z` produced an exhaustion message pi then retried forever. The names in
 * this repo are all safe, which is exactly why it would have gone unnoticed
 * until someone added a model whose name happened to contain one of ~30 words.
 */
export function sanitizeModelRef(ref: string): string {
	let out = ref;
	// Longest-first so `connection` is handled before `connect`.
	for (const keyword of [...RETRY_KEYWORDS].sort((a, b) => b.length - a.length)) {
		const pattern = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
		out = out.replace(pattern, (m) => `${m[0]}·${m.slice(1)}`);
	}
	// Digit runs are chunked into PAIRS, which is provably sufficient and far more
	// readable than separating every digit.
	//
	// Why pairs are enough: every numeric atom in pi's
	// `RETRYABLE_PROVIDER_ERROR_PATTERN` is exactly **three** digits (`429`, `500`,
	// `502`, `503`, `504`, `520`, `524` — extracted from the live regex source and
	// pinned by a test), and pi matches them as **raw substrings with no word
	// boundary**. No run of two digits can contain a three-digit atom, so once
	// every run is ≤ 2 digits long the message cannot match on a number.
	//
	// Why not break only the first digit, which is what this did: the *tail* stayed
	// intact, so `20250520` became `2·0250520` — still containing `520`. That is not
	// a contrived name; pi's own resolver keys model aliasing on `/-\d{8}$/`
	// (`model-resolver.js` `isAlias`), making dated snapshot ids the convention for
	// Anthropic and OpenAI models, so pinning `claude-4-sonnet-20250520` in a chain
	// made exhaustion retryable and the budget unspendable. Found by review after
	// the keyword vector was already closed.
	return breakDigitRuns(out);
}

/**
 * Chunk every run of 3+ digits into pairs separated by `·`.
 *
 * Runs of one or two digits are left alone: they cannot contain a three-digit
 * atom, so they are already safe, and a model called `claude-4` should still
 * read as `claude-4`.
 */
function breakDigitRuns(text: string): string {
	return text.replace(/\d{3,}/g, (run) => (run.match(/\d{1,2}/g) ?? []).join("·"));
}

/** Words for small counts, so a cycle count never prints as `503`. */
const NUMBER_WORDS = [
	"zero",
	"one",
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
];

/**
 * A count rendered so it cannot be mistaken for an HTTP status.
 *
 * Small counts — every realistic `maxCycles` — become words; anything larger
 * gets its digits broken, because a literal `503` or `429` anywhere in the
 * message is enough for pi to retry it.
 */
export function spellNumber(n: number): string {
	if (Number.isInteger(n) && n >= 0 && n < NUMBER_WORDS.length) return NUMBER_WORDS[n]!;
	// Same pair-chunking rule as {@link sanitizeModelRef}, and for the same reason:
	// a first-digit-only break left `1429` as `1·429`, whose tail pi still matches.
	return breakDigitRuns(String(n));
}

/**
 * The error for a request where no chain entry is reachable at all.
 *
 * A second error path, and therefore a second instance of the same trap: it
 * prints the chain, so it needs {@link sanitizeModelRef} for exactly the reason
 * {@link describeExhaustion} does. Attacking it found 6 of 7 hostile refs made
 * it retryable while it lived as an inline template in `index.ts` — which is
 * the argument for the message living here, beside its test, rather than at the
 * throw site.
 *
 * Distinct from exhaustion on purpose: nothing was *tried*, so the remedy is to
 * fix the chain or the credentials, not to wait for a provider to recover.
 */
export function describeNoneAvailable(chain: readonly ChainEntry[]): string {
	const listed = chain.map((e) => `  - ${sanitizeModelRef(formatEntry(e))}`).join("\n");
	return (
		`${NONE_AVAILABLE_MARKER}: no model in the chain is reachable. Check the names in ` +
		`settings.modelFallback.chain and that each one's credentials are configured.\n${listed}`
	);
}

/** Marker for {@link describeNoneAvailable}, so it is recognisable in a log. */
export const NONE_AVAILABLE_MARKER = "model-fallback: chain unreachable";

/**
 * The error text for a burst that spent every lap.
 *
 * Names every model in the chain and the last provider error, because "the
 * model failed" on its own cannot distinguish one dead provider from a gateway
 * that is down for all of them — and those have different fixes.
 *
 * ## Why the wording is deliberately flat
 *
 * pi decides whether to retry by **regex over the error text**
 * (`pi-ai/utils/retry.js` `RETRYABLE_PROVIDER_ERROR_PATTERN`), which matches
 * things like `connection.?error`, `timeout` and `503`. Quoting the provider's
 * error verbatim therefore made this message itself look retryable, and pi
 * lapped the chain forever instead of stopping — a budget that cannot be
 * spent is not a budget. The provider error is summarised through
 * {@link sanitizeProviderError} so the cause is still legible while the
 * message as a whole reads as terminal.
 *
 * The **model names are a vector too**, which an attack on this function found
 * after the provider-error path was already sealed: a chain entry is printed
 * verbatim, so a model called `timeout/foo` or `503/bar` put a retry keyword in
 * the message by itself. Entries therefore go through
 * {@link sanitizeModelRef}. A name is not attacker-controlled here, but it is
 * *human*-controlled, and a chain whose exhaustion silently became unspendable
 * because of how a model was named is a trap worth closing.
 */
export function describeExhaustion(
	chain: readonly ChainEntry[],
	cycles: number,
	lastError: string | undefined,
): string {
	const tried = chain.map((e) => `  - ${sanitizeModelRef(formatEntry(e))}`).join("\n");
	// Spelled out rather than printed as a number: a count of 503 or 429 models
	// is absurd, but the regex does not know that.
	const laps = cycles === 1 ? "1 cycle" : `${spellNumber(cycles)} cycles`;
	return (
		`${EXHAUSTION_MARKER} after ${laps}. Every model below refused the request:\n${tried}\n` +
		`Cause: ${sanitizeProviderError(lastError)}`
	);
}

/**
 * Reduce a provider error to a short, non-retryable-looking summary.
 *
 * The words pi's retry classifier matches on are replaced rather than removed,
 * so a human still learns what happened while the enclosing message does not
 * re-trigger the retry it is reporting the end of. Replacement is one-way on
 * purpose: this text is for a person, not for re-parsing.
 */
export function sanitizeProviderError(error: string | undefined): string {
	if (!error) return "unknown";
	if (isOwnError(error)) return "every model in the chain failed";
	const firstLine = error.split("\n")[0]!.trim().slice(0, 200);
	if (!firstLine) return "unknown";
	// Classified, not rewritten: the original text is summarised into a category
	// so no retry keyword survives, instead of character-substituting the words
	// (which produced unreadable output and broke the moment pi added a pattern).
	const category = classifyProviderError(firstLine);
	return category ?? `provider reported a failure (${describeShape(firstLine)})`;
}

/**
 * Map a provider error to a short category, when one is recognisable.
 *
 * The categories cover what this gateway and its upstreams actually emit; an
 * unrecognised error falls through to {@link describeShape} rather than being
 * quoted, because quoting is what made the message retryable.
 */
function classifyProviderError(line: string): string | undefined {
	const l = line.toLowerCase();
	// Each phrase is checked against pi's own classifier by
	// `exhaustion messages are never themselves retryable` in lib.test.ts, which
	// imports `isRetryableAssistantError` rather than restating its patterns —
	// so a phrase that accidentally contains a retry keyword fails the suite
	// instead of silently making the chain loop forever.
	if (/\b5\d\d\b/.test(l) || /server.?error|internal.?error/.test(l)) {
		return "the provider failed on its own side";
	}
	if (/\b429\b|rate.?limit|too many requests|resourceexhausted/.test(l)) {
		return "the provider throttled this account";
	}
	if (/overloaded|high demand|unavailable/.test(l)) return "the provider had no capacity";
	if (/timed? ?out|timeout/.test(l)) return "the provider never answered in time";
	if (/connection|network|socket|fetch failed|econnrefused|enotfound|eai_again/.test(l)) {
		return "the request could not reach the provider";
	}
	if (/quota|billing|budget|insufficient/.test(l)) {
		return "the account has no remaining quota or credit";
	}
	if (/\b4\d\d\b|invalid|unexpected|unsupported|malformed/.test(l)) {
		return "the provider rejected the request as invalid";
	}
	if (/terminated|stream ended|did not get a response|upstream|reset before headers|websocket/.test(l)) {
		return "the response stream broke before it finished";
	}
	return undefined;
}

/**
 * A keyword-free description of an unrecognised error, for the fallthrough.
 *
 * Reports length and the leading token only, which is enough to tell two
 * different unknown failures apart in a transcript without reproducing text
 * whose wording decides whether pi retries. A token that itself looks retryable
 * is dropped rather than printed — `terminated` arriving as a whole error is
 * exactly the case that proved this necessary.
 */
function describeShape(line: string): string {
	const head = line.split(/[\s:]+/)[0]?.replace(/[^A-Za-z0-9_.-]/g, "") ?? "";
	const candidate = head.slice(0, 24);
	const lower = candidate.toLowerCase();
	const safe =
		candidate.length > 0 &&
		!/\d{3}/.test(candidate) &&
		!RETRY_KEYWORDS.some((keyword) => lower.includes(keyword));
	return `${safe ? candidate : "unlabelled"}, ${line.length} chars`;
}

/**
 * The one-line notice for a hop, for the transcript or the status line.
 *
 * Never an error message: `index.ts` shows it in the footer
 * (`ctx.ui.setStatus`) and, on the gateway-upstream path, as a visible
 * `custom_message` — neither is an assistant error, so pi's retry classifier
 * never reads it. That is why, unlike {@link describeExhaustion} and
 * {@link describeNoneAvailable}, it does not go through
 * {@link sanitizeModelRef}. If it ever becomes an error message, it must.
 *
 * @param from - Chain entry that failed, when known.
 * @param to - Chain entry taking over.
 * @param cycles - Laps completed so far, so a second lap is visible as one.
 */
export function describeHop(
	from: ChainEntry | undefined,
	to: ChainEntry,
	cycles: number,
): string {
	const lap = cycles > 0 ? ` (cycle ${cycles + 1})` : "";
	if (!from) return `model-fallback: routing to ${formatEntry(to)}${lap}`;
	return `model-fallback: ${formatEntry(from)} failed, routing to ${formatEntry(to)}${lap}`;
}

/** Read {@link FallbackConfig} from a loosely-typed settings blob. */
export function readConfig(raw: unknown): FallbackConfig {
	const obj = (raw ?? {}) as Record<string, unknown>;
	const positive = (value: unknown, fallback: number) =>
		typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
	return {
		maxCycles: positive(obj.maxCycles, DEFAULT_MAX_CYCLES),
		maxProbes: positive(obj.maxProbes, DEFAULT_MAX_PROBES),
	};
}

/**
 * Per-model global concurrency limits, from `settings.modelFallback.concurrency`.
 *
 * The limits are global across every pi process on this machine — the parent
 * session, subagent-herdr children, ralph-loop gate children — because they are
 * counted by file leases in a shared directory (`concurrency.ts`), not in
 * process memory.
 */
export interface ConcurrencyConfig {
	/** Per-model caps, keyed by {@link concurrencyKeyFor} (lower-cased ref). */
	limits: Record<string, number>;
	/** Cap for models without an explicit entry, when the `"*"` key was written. */
	defaultLimit?: number;
	/**
	 * Shared group budgets, in settings order.
	 *
	 * Absent when the settings named none: {@link readConcurrency} omits the
	 * key, so a config with no groups is indistinguishable from one written
	 * before groups existed (`toEqual(DEFAULT_CONCURRENCY)`).
	 *
	 * A group's cap is **soft**, like a per-model cap: it is read from the
	 * in-flight snapshot, never reserved, so a cross-process race may land the
	 * count over `max`. A model in `n` groups must satisfy all `n` caps **and**
	 * its own.
	 */
	groups?: readonly ConcurrencyGroup[];
}

/**
 * A shared in-flight budget over a set of models, from
 * `settings.modelFallback.groups`.
 *
 * The members are counted by summing the existing per-model lease counts —
 * one source of truth, never a second lease namespace — so there is no group
 * key on disk, no group lease, and no second `readdir`.
 */
export interface ConcurrencyGroup {
	/** The name as written, trimmed. User-authored settings text. */
	name: string;
	/**
	 * Member references, each through {@link parseModelRef}, with `"*"`
	 * rejected: it parses as an ordinary reference, and the default key would
	 * then become a phantom member. Deduped by {@link concurrencyKeyFor},
	 * first casing wins.
	 */
	models: string[];
	/** The group's global in-flight cap; a positive integer. */
	max: number;
}

/**
 * No caps configured: every model is unlimited.
 *
 * Frozen (both levels): {@link readConcurrency} returns this object directly,
 * so a caller mutation would poison the caps of every later session.
 */
export const DEFAULT_CONCURRENCY: ConcurrencyConfig = Object.freeze({ limits: Object.freeze({}) });

/** The limit of a model with no entry and no `"*"` default. */
export const UNLIMITED_CONCURRENCY = Number.POSITIVE_INFINITY;

/**
 * The key a model is looked up under in {@link ConcurrencyConfig.limits}.
 *
 * `ref.trim().toLowerCase()` — the same key rule as {@link pushUnique}'s dedup,
 * so a caps map written in any casing matches the chain entry it names.
 */
export function concurrencyKeyFor(ref: string): string {
	return ref.trim().toLowerCase();
}

/**
 * Read the concurrency configuration from a `modelFallback` settings blob.
 * Mirrors {@link readLimits} in leniency: a non-object `concurrency` value
 * yields {@link DEFAULT_CONCURRENCY} **when no groups parsed** — a groups-only
 * config is a real shape and survives a broken caps blob. Each entry is kept
 * only when its key
 * parses through {@link parseModelRef} (with `*` accepted as the special
 * default key) and its value is a positive integer. `groups` is parsed from
 * the same blob, independently of the per-entry caps: a malformed group
 * entry is dropped, never thrown, and never discards the already-parsed
 * `limits`. Never throws.
 */
export function readConcurrency(raw: unknown): ConcurrencyConfig {
	if (Array.isArray(raw) || raw == null) return DEFAULT_CONCURRENCY;
	const obj = raw as Record<string, unknown>;
	const blob = obj.concurrency;
	// Groups are read independently of the caps blob: a groups-only config
	// (no `concurrency` key at all) is a real shape and must not be dropped.
	const groups = parseConcurrencyGroups(obj.groups);
	const blobOk = !!blob && typeof blob === "object" && !Array.isArray(blob);
	if (!blobOk && groups.length === 0) return DEFAULT_CONCURRENCY;
	const limits: Record<string, number> = {};
	let defaultLimit: number | undefined;
	for (const [key, value] of Object.entries(blobOk ? (blob as object) : {})) {
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) continue;
		if (key === "*") {
			defaultLimit = value;
			continue;
		}
		const entry = parseModelRef(key);
		if (!entry) continue;
		limits[concurrencyKeyFor(entry.ref)] = value;
	}
	return {
		limits,
		...(defaultLimit === undefined ? {} : { defaultLimit }),
		...(groups.length > 0 ? { groups: Object.freeze(groups) } : {}),
	};
}

/**
 * Parse `settings.modelFallback.groups` — an array of objects, in settings
 * order.
 *
 * Lenient, never throws: an entry is kept only when it is a non-array
 * object, its `name` is a non-empty string (trimmed), its `max` is a
 * positive integer, and its `models` is a non-empty array of references that
 * parse through {@link parseModelRef} — with `"*"` rejected explicitly, since
 * it would parse as an ordinary reference and the default key would become a
 * phantom member. Members are deduped by {@link concurrencyKeyFor}, first
 * casing wins; a duplicate group name (compared the same way) keeps the
 * first.
 */
function parseConcurrencyGroups(blob: unknown): ConcurrencyGroup[] {
	if (!Array.isArray(blob)) return [];
	const groups: ConcurrencyGroup[] = [];
	const seenNames = new Set<string>();
	for (const value of blob) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const obj = value as Record<string, unknown>;
		const name = typeof obj.name === "string" ? obj.name.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim() : "";
		if (name === "") continue;
		if (typeof obj.max !== "number" || !Number.isInteger(obj.max) || obj.max <= 0) continue;
		if (!Array.isArray(obj.models)) continue;
		const models: string[] = [];
		const seenModels = new Set<string>();
		let valid = true;
		for (const model of obj.models) {
			if (typeof model !== "string") {
				valid = false;
				break;
			}
			const entry = parseModelRef(model);
			// `ref|level` is the *chain* grammar, a different parser: a member
			// written that way can never match a lease key, so the shared cap
			// would be silently looser than configured. Drop the group.
			if (!entry || model.includes("|")) {
				valid = false;
				break;
			}
			if (entry.ref === "*") continue; // the default key is not a member
			const key = concurrencyKeyFor(entry.ref);
			if (seenModels.has(key)) continue;
			seenModels.add(key);
			models.push(entry.ref);
		}
		if (!valid || models.length === 0) continue;
		// `name` is already control-stripped and trimmed above.
		const nameKey = concurrencyKeyFor(name);
		if (seenNames.has(nameKey)) continue;
		seenNames.add(nameKey);
		groups.push({ name, models: Object.freeze(models) as unknown as string[], max: obj.max });
	}
	// Frozen deeply enough to matter: the same objects are handed to every
	// route(), and "a caller mutation would poison the caps of every later
	// session" is the reason DEFAULT_CONCURRENCY freezes (see its comment).
	for (const group of groups) Object.freeze(group);
	return Object.freeze(groups) as ConcurrencyGroup[];
}

/**
 * The global in-flight cap for one model reference.
 *
 * An explicit entry wins over the `"*"` default; a model with neither is
 * {@link UNLIMITED_CONCURRENCY} — unlimited models never cap, so a caps map
 * that names some of the chain leaves the rest unaccounted.
 */
export function concurrencyLimitFor(config: ConcurrencyConfig, ref: string): number {
	return config.limits[concurrencyKeyFor(ref)] ?? config.defaultLimit ?? UNLIMITED_CONCURRENCY;
}

/**
 * Read the chain from a settings blob.
 *
 * Accepts `chain: ["provider/id", { "model": "...", "thinking": "high" }, ...]`
 * — a mix of bare references and level-pinning objects — and also a bare array
 * at the key so `modelFallback: ["a/b", "c/d"]` means what it looks like. Each
 * entry is parsed leniently ({@link parseChainReport}): malformed entries,
 * malformed `thinking` values, and *strings containing `|`* are dropped
 * without discarding their neighbours — a pin in this file is the object
 * form. Anything that is not an array yields an empty chain, which the
 * caller reads as "not configured".
 *
 * Returns `{ chain, dropped }`: every entry that did not become a chain
 * entry (a duplicate ref excepted — dedup is not a drop) is reported for
 * {@link planRegistration}'s load-time warning. A `chain` key that is
 * *present* but not an array (`{ chain: "a/1" }`) adds `shapeError`, so the
 * warning names the mistake instead of the chain vanishing silently; an
 * absent key is simply "not configured" and stays silent.
 */
export function readChain(raw: unknown): { chain: ChainEntry[]; dropped: DroppedEntry[]; shapeError?: string } {
	if (Array.isArray(raw)) return parseChainReport(raw);
	const obj = (raw ?? {}) as Record<string, unknown>;
	const chain = obj.chain;
	if (Array.isArray(chain)) return parseChainReport(chain);
	if (chain !== undefined) return { chain: [], dropped: [], shapeError: "modelFallback.chain must be an array" };
	return { chain: [], dropped: [] };
}

/** Whether the feature is switched off explicitly in settings. */
export function isDisabled(raw: unknown): boolean {
	if (Array.isArray(raw) || raw == null) return false;
	return (raw as Record<string, unknown>).enabled === false;
}

/**
 * Optional pre-first-response limits, from `contextWindow`/`maxTokens`.
 *
 * Returned as a partial object so the caller can spread it: an absent key must
 * stay absent rather than become `0`, since the two mean the same thing to pi
 * but only one of them is a claim this module is making.
 *
 * These cannot be derived from the chain: the model catalogue is not readable
 * at extension load time, which is when the virtual model is registered. They
 * only affect the context-usage readout before the first response — compaction
 * reads the physical model that answered — so they are opt-in.
 */
export function readLimits(raw: unknown): { contextWindow?: number; maxTokens?: number } {
	if (Array.isArray(raw) || raw == null) return {};
	const obj = raw as Record<string, unknown>;
	const positive = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
	const contextWindow = positive(obj.contextWindow);
	const maxTokens = positive(obj.maxTokens);
	return {
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(maxTokens === undefined ? {} : { maxTokens }),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Gateway-upstream failure detection (agent_before_settle recovery)
//
// pi's own `isRetryableAssistantError` (pi-ai/utils/retry.js) pattern-matches
// the assistant's errorMessage against a list of known transient phrases.
// LiteLLM's "Upstream request failed" 400 matches none of them, so pi settles
// the session instead of retrying — and the chain never gets a chance to hop.
// These helpers let the extension intercept that case at the
// `agent_before_settle` boundary and force a continuation on the next model.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Matches gateway/proxy errors where the *upstream* model failed, as opposed
 * to a genuine client-side 400 (malformed request, auth, context overflow).
 *
 * Case-insensitive. Covers LiteLLM's canonical phrasing and common variants.
 * Deliberately narrow: a broad match would move non-transient 400s to another
 * model, which cannot fix them.
 */
export const GATEWAY_UPSTREAM_FAILURE_PATTERN = /upstream[\s-]?(?:request[\s-]?)?failed/i;

/**
 * Whether an assistant error message indicates a gateway upstream failure
 * (the upstream model behind the proxy failed, not the request itself).
 *
 * @param errorMessage - The `errorMessage` string from a failed assistant message.
 * @returns `true` when the failure is upstream-side and a different model may succeed.
 */
export function isGatewayUpstreamFailure(errorMessage: string): boolean {
	// This module's own terminal errors are never a reason to hop again: the
	// boundary's loop safety rests on that, so it is structural rather than an
	// accident of how `sanitizeProviderError` happens to phrase a cause or how
	// `sanitizeModelRef` happens to break a model name.
	if (errorMessage.includes(EXHAUSTION_MARKER) || errorMessage.includes(NONE_AVAILABLE_MARKER)) return false;
	return GATEWAY_UPSTREAM_FAILURE_PATTERN.test(errorMessage);
}

/**
 * `customType` of the session entry pi stores router state in. Mirrors pi
 * 1.1.0's exported `VIRTUAL_MODEL_STATE_ENTRY`, kept local so this module stays
 * pi-free; `lib.test.ts` asserts the two are equal so a pi rename fails the
 * suite instead of silently reading nothing.
 */
export const VIRTUAL_MODEL_STATE_CUSTOM_TYPE = "pi.virtual-model-state";

/**
 * Read the latest router state for a given virtual model from session entries.
 *
 * Mirrors pi's internal `getVirtualModelState`: walks backward, returns the
 * `data.state` of the last matching entry, `undefined` when none matches.
 * Pass the **full branch** (`ctx.sessionManager.getBranch()`), which is what
 * the router reads — not the compaction-trimmed `contextEntries`, which can
 * drop the latest state entry and hand back a stale one.
 *
 * @param entries - Raw session entries, in branch order.
 * @param provider - Provider id of the virtual model (e.g. `"fallback"`).
 * @param modelId - Model id of the virtual model (e.g. `"auto"`).
 * @returns The stored state, or `undefined` if none found.
 */
export function readVirtualModelState<T = unknown>(
	entries: readonly { type: string; customType?: string; data?: unknown }[],
	provider: string,
	modelId: string,
): T | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_CUSTOM_TYPE) continue;
		const data = entry.data as { provider: string; modelId: string; state: unknown } | undefined;
		if (data?.provider === provider && data.modelId === modelId) {
			return data.state as T;
		}
	}
	return undefined;
}

/** Result of {@link upstreamHop}. */
export type UpstreamHopResult =
	| { kind: "hop"; state: FallbackState }
	| { kind: "exhausted"; cycles: number }
	| { kind: "noop" };

/**
 * Compute the router state after a gateway-upstream failure forces a hop.
 *
 * This is pi's own `retry` decision, taken where pi did not take it: the step
 * to the next model, the lap count and the probe accounting are exactly
 * {@link advance}'s `retry` branch. The one addition is `forced: true`. The
 * request the boundary then forces reaches the router as a `continuation`
 * (pi did not mark it a retry), and a plain continuation means "the previous
 * request succeeded" — it would hand back to `home` and zero `cycles`, which
 * both undoes the hop and makes the burst unbounded. `forced` tells that one
 * continuation to route to `index` and keep `cycles`; it is cleared there.
 *
 * @param input.state - Current router state (may be `undefined` on first request).
 * @param input.chainLength - Number of entries in the chain.
 * @param input.config - Chain tunables (`maxCycles`, `maxProbes`).
 * @returns The post-hop state, `exhausted` when the budget is spent, or `noop`
 *          when there is nowhere to hop (single-model chain).
 */
export function upstreamHop(input: {
	state: FallbackState | undefined;
	chainLength: number;
	config: FallbackConfig;
}): UpstreamHopResult {
	if (input.chainLength < 2) return { kind: "noop" };
	const result = advance({
		reason: "retry",
		chainLength: input.chainLength,
		state: input.state,
		config: input.config,
	});
	if (result.kind === "exhausted") return { kind: "exhausted", cycles: result.cycles };
	// With two or more models a retry always moves `index`, so `state` is set;
	// the fallback only satisfies the type.
	const next = result.state ?? { ...initialState(), index: result.index };
	return { kind: "hop", state: { ...next, forced: true } };
}

/** The smallest slice of a context message {@link upstreamRecovery} reads. */
export interface RecoveryMessage {
	role: string;
	stopReason?: string;
	errorMessage?: string;
}

/** What the `agent_before_settle` handler should do. See {@link upstreamRecovery}. */
export type UpstreamRecovery =
	| { kind: "settle" }
	| { kind: "exhausted"; cycles: number }
	| {
			kind: "hop";
			state: FallbackState;
			from: ChainEntry | undefined;
			to: ChainEntry;
			/** The hop wrapped the chain, so it re-asks models that already failed. */
			wrapped: boolean;
	  };

/**
 * The whole gateway-upstream decision, pure so its exits are testable.
 *
 * - `settle` — not this module's failure: the run's most recent assistant did
 *   not error, its error is not a gateway-upstream failure, or the chain has
 *   one model. Only the **most recent** assistant counts; an older retained
 *   400 is not this run's failure.
 * - `exhausted` — it is, but the cycle budget is spent.
 * - `hop` — force one more request with the stored `state`.
 *
 * @param input.messages - The boundary's context messages, oldest first.
 * @param input.state - Router state read from the full session branch.
 * @param input.chain - The chain.
 * @param input.config - Chain tunables.
 */
export function upstreamRecovery(input: {
	messages: readonly RecoveryMessage[];
	state: FallbackState | undefined;
	chain: readonly ChainEntry[];
	config: FallbackConfig;
}): UpstreamRecovery {
	let errorMessage: string | undefined;
	for (let i = input.messages.length - 1; i >= 0; i--) {
		const m = input.messages[i]!;
		if (m.role !== "assistant") continue;
		if (m.stopReason === "error") errorMessage = m.errorMessage;
		break;
	}
	if (!errorMessage || !isGatewayUpstreamFailure(errorMessage)) return { kind: "settle" };
	const hop = upstreamHop({ state: input.state, chainLength: input.chain.length, config: input.config });
	if (hop.kind === "noop") return { kind: "settle" };
	if (hop.kind === "exhausted") return hop;
	const prior = sanitize(input.state, input.chain.length);
	return {
		kind: "hop",
		state: hop.state,
		from: input.chain[prior.index],
		to: input.chain[hop.state.index]!,
		wrapped: hop.state.cycles > prior.cycles,
	};
}

/**
 * Ceiling on one gateway-upstream backoff.
 *
 * Kept short on purpose: during `agent_before_settle` there is no active run,
 * so `ctx.signal` is normally undefined and Esc is only honoured once the
 * handler returns (pi checks `_abortDuringBeforeSettle` afterwards). The cap is
 * therefore also the worst-case delay before Esc takes effect.
 */
export const MAX_UPSTREAM_DELAY_MS = 15_000;

/**
 * Backoff before a forced gateway-upstream request.
 *
 * Hopping to a model that has not failed yet is immediate, as pi's own retry
 * hop is worth no less. A **wrap** re-asks models that all just failed, so it
 * waits pi's retry backoff for the lap (`baseDelayMs * 2^(cycles-1)`, capped at
 * {@link MAX_UPSTREAM_DELAY_MS}) — without it a gateway that is down for a few
 * seconds burns every lap in one burst.
 *
 * @param baseDelayMs - `settings.retry.baseDelayMs` (pi's default is 2000).
 * @param cycles - Laps completed, after the wrap.
 * @param wrapped - Whether this hop wrapped the chain.
 */
export function upstreamDelayMs(baseDelayMs: number, cycles: number, wrapped: boolean): number {
	if (!wrapped || !(baseDelayMs > 0)) return 0;
	const delay = baseDelayMs * 2 ** Math.max(0, cycles - 1);
	return Math.min(Number.isFinite(delay) ? delay : MAX_UPSTREAM_DELAY_MS, MAX_UPSTREAM_DELAY_MS);
}

/**
 * The visible notice the gateway-upstream path appends before forcing a request.
 *
 * pi delivers it to the model as the latest **user** message, so it is written
 * to the model: a footer-style "X failed, routing to Y" invites a reply such as
 * "Noted." that ends the turn — the stall this path exists to prevent. Never an
 * assistant error, so pi's retry classifier never reads it.
 */
export function describeUpstreamHop(from: ChainEntry | undefined, to: ChainEntry): string {
	const was = from ? ` on ${formatModelRef(from)}` : "";
	return (
		`[model-fallback] The previous request${was} failed at the gateway and has been ` +
		`re-routed to ${formatModelRef(to)}. This is an automatic notice, not a new ` +
		`instruction: continue the task from where it left off.`
	);
}

/** The notice recorded when the gateway-upstream path settles on a spent budget. */
export function describeUpstreamExhausted(cycles: number): string {
	return `model-fallback: gateway-upstream failures exhausted the chain after ${spellNumber(cycles)} cycle(s); stopping.`;
}


/** Conservative reviewer-fit margin, approved with the byte estimator. */
export const REVIEWER_CONTEXT_FIT_SAFETY_MARGIN = 4096;

/**
 * Estimate a reviewer request as one token per UTF-8 byte of its canonical
 * request JSON. Serialization failure is terminal: an estimate is never
 * guessed from a partial or cyclic request.
 */
export function estimateReviewerRequestTokens(input: {
	systemPrompt: string;
	messages: unknown;
	tools: unknown;
}): number {
	if (typeof input.systemPrompt !== "string") throw new TypeError("reviewer system prompt must be a string");
	let canonical: string | undefined;
	try {
		canonical = JSON.stringify({
			systemPrompt: input.systemPrompt,
			messages: input.messages,
			tools: input.tools,
		});
	} catch (error) {
		throw new Error("model-fallback: reviewer request could not be estimated", { cause: error });
	}
	if (typeof canonical !== "string") {
		throw new Error("model-fallback: reviewer request could not be estimated");
	}
	return Buffer.byteLength(canonical, "utf8");
}

/**
 * Walk forward from `startIndex` and return the first usable entry whose
 * physical context window verifies the complete request plus the margin.
 * Unknown windows and unusable entries are skipped; no verified fit returns
 * `undefined` rather than treating an unknown window as unlimited capacity.
 */
export function firstFittingIndex(input: {
	startIndex: number;
	chainLength: number;
	isUsable: (index: number) => boolean;
	contextWindowOf: (index: number) => number | undefined;
	estimatedTokens: number;
	safetyMargin: number;
}): number | undefined {
	if (!Number.isInteger(input.chainLength) || input.chainLength < 1) {
		throw new TypeError("firstFittingIndex needs a positive chain length");
	}
	if (!Number.isInteger(input.startIndex)) throw new TypeError("startIndex must be an integer");
	if (!Number.isFinite(input.estimatedTokens) || input.estimatedTokens < 0) {
		throw new TypeError("estimatedTokens must be a non-negative number");
	}
	if (!Number.isFinite(input.safetyMargin) || input.safetyMargin < 0) {
		throw new TypeError("safetyMargin must be a non-negative number");
	}
	const n = input.chainLength;
	const start = ((input.startIndex % n) + n) % n;
	for (let offset = 0; offset < n; offset++) {
		const index = (start + offset) % n;
		if (!input.isUsable(index)) continue;
		const contextWindow = input.contextWindowOf(index);
		if (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) || contextWindow <= 0) continue;
		if (contextWindow >= input.estimatedTokens + input.safetyMargin) return index;
	}
	return undefined;
}

/** Terminal, non-retryable error when no chain entry can verifiably fit. */
export function describeReviewerContextFitExhausted(
	chain: readonly ChainEntry[],
	estimatedTokens: number,
): string {
	const listed = chain.map((entry) => `  - ${sanitizeModelRef(formatEntry(entry))}`).join("\n");
	return (
		`model-fallback: reviewer context fit exhausted; no model can fit the complete request ` +
		`(${spellNumber(estimatedTokens)} estimated tokens plus ${spellNumber(REVIEWER_CONTEXT_FIT_SAFETY_MARGIN)} token safety margin). ` +
		`The request was not sent.\n${listed}`
	);
}
