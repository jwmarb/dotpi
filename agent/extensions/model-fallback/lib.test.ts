/**
 * Tests for the fallback-chain state machine.
 *
 * The behavioural claims worth pinning are the ones a careless refactor would
 * break silently: that a lap costs one retry rather than L, that a fallback
 * hands the next request back to the primary, that a dead primary stops being
 * probed forever, and that `direct` requests never spend the budget.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
// pi's own retry classifier. Imported rather than reimplemented so the
// "never retryable" invariant is checked against the real patterns.
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
	type AdvanceResult,
	type ChainEntry,
	type ConcurrencyBlock,
	type ConcurrencyConfig,
	type ConcurrencyGroup,
	type DisplayEntry,
	type FallbackConfig,
	type FallbackState,
	type ModelDisplay,
	type ReserveEffects,
	type RouteReason,
	CHAIN_ENV,
	REVIEWER_CONTEXT_FIT_SAFETY_MARGIN,
	GATEWAY_UPSTREAM_FAILURE_PATTERN,
	MAX_UPSTREAM_DELAY_MS,
	advance,
	applyConcurrency,
	computeDisplay,
	concurrencyBlockFor,
	concurrencyKeyFor,
	concurrencyLimitFor,
	DEFAULT_CONCURRENCY,
	describeBudgetShortfall,
	describeConcurrencyHop,
	describeExhaustion,
	describeHop,
	describeNoneAvailable,
	describeReviewerContextFitExhausted,
	describeUpstreamExhausted,
	describeUpstreamHop,
	formatChainItem,
	formatEntry,
	formatModelRef,
	estimateReviewerRequestTokens,
	firstFittingIndex,
	groupInUse,
	groupsForModel,
	initialState,
	isDisabled,
	isGatewayUpstreamFailure,
	isOwnError,
	isRoutable,
	isThinkingLevel,
	levelFor,
	parseChain,
	parseChainEnv,
	parseChainEnvReport,
	parseChainItem,
	parseModelEntry,
	parseModelRef,
	pickFreeIndex,
	planRegistration,
	readChain,
	readConfig,
	readConcurrency,
	readLimits,
	readVirtualModelState,
	THINKING_LEVELS,
	UNLIMITED_CONCURRENCY,
	VIRTUAL_MODEL_API,
	VIRTUAL_MODEL_STATE_CUSTOM_TYPE,
	requiredPhysicalRetries,
	reserveRoute,
	sanitizeModelRef,
	sanitizeProviderError,
	shouldRegisterRouter,
	spellNumber,
	upstreamDelayMs,
	upstreamHop,
	upstreamRecovery,
} from "./lib.ts";
import { publishServedRouter, servedRouter } from "./served.ts";
import { LEASE_DIR_ENV } from "./concurrency.ts";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
const CONFIG: FallbackConfig = { maxCycles: 10, maxProbes: 2 };

/** Drive one step and return the state pi would carry next. */
function step(
	reason: RouteReason,
	state: FallbackState | undefined,
	chainLength: number,
	config: FallbackConfig = CONFIG,
): { index: number; state: FallbackState } {
	const result = advance({ reason, chainLength, state, config });
	if (result.kind !== "route") throw new Error(`expected a route, got ${result.kind}`);
	return { index: result.index, state: result.state ?? state ?? initialState() };
}

// ---------------------------------------------------------------------------
// parseModelRef / parseChain

describe("parseModelRef", () => {
	test("keeps a slashed model id whole, because that is one litellm id", () => {
		// `qwen/qwen3.8-27b` is the ID of a single litellm model, and the form
		// every agents/*.md uses. Splitting it would invent a provider `qwen`.
		expect(parseModelRef("qwen/qwen3.8-27b")).toEqual({ ref: "qwen/qwen3.8-27b" });
	});

	test("keeps a canonical provider/id whole too", () => {
		expect(parseModelRef("litellm/anthropic/claude-opus-5")).toEqual({
			ref: "litellm/anthropic/claude-opus-5",
		});
	});

	test("trims surrounding whitespace", () => {
		expect(parseModelRef("  litellm/a  ")).toEqual({ ref: "litellm/a" });
	});

	test("accepts a reference with no slash, which pi resolves as a bare id", () => {
		// pi's resolver matches a bare id across providers, so refusing one here
		// would reject a reference pi itself accepts.
		expect(parseModelRef("gpt-4o")).toEqual({ ref: "gpt-4o" });
	});

	test("rejects a leading or trailing slash", () => {
		expect(parseModelRef("/model")).toBeUndefined();
		expect(parseModelRef("provider/")).toBeUndefined();
	});

	test("rejects the empty string", () => {
		expect(parseModelRef("")).toBeUndefined();
		expect(parseModelRef("   ")).toBeUndefined();
	});

	test("rejects a trailing thinking level rather than stripping it", () => {
		// A `:level` suffix on a string has no home — the object form is where a
		// pinned level lives — so a string carrying one is a misunderstanding.
		expect(parseModelRef("litellm/qwen:high")).toBeUndefined();
	});

	test("rejects the transport separators — comma and internal whitespace", () => {
		// A comma is the list/env separator and a space the env token separator,
		// so a ref carrying either would be split by `parseChainEnv` and the
		// `join(",")` round-trip would be lossy. Both are rejected up front.
		expect(parseModelRef("vendor/model,variant")).toBeUndefined();
		expect(parseModelRef("vendor/model variant")).toBeUndefined();
	});
});

describe("parseModelEntry", () => {
	test("a string is parsed with the bare-reference grammar", () => {
		expect(parseModelEntry("qwen/qwen3.8-27b")).toEqual({ ref: "qwen/qwen3.8-27b" });
		// A ref with a `:level` suffix is rejected in both forms.
		expect(parseModelEntry("litellm/qwen:high")).toBeUndefined();
	});

	test("an object pins a valid thinking level, trimming the model like a string", () => {
		expect(parseModelEntry({ model: "  anthropic/claude-opus-5  ", thinking: "low" })).toEqual({
			ref: "anthropic/claude-opus-5",
			thinking: "low",
		});
	});

	test("accepts each of the seven levels exactly", () => {
		for (const level of THINKING_LEVELS) {
			expect(parseModelEntry({ model: "a/1", thinking: level })).toEqual({
				ref: "a/1",
				thinking: level,
			});
		}
	});

	test("an object without thinking pins nothing, so the selection passes through", () => {
		const entry = parseModelEntry({ model: "a/1" });
		expect(entry).toEqual({ ref: "a/1" });
		expect("thinking" in (entry ?? {})).toBe(false);
	});

	test("an invalid level is dropped, keeping the clearly intended model", () => {
		// The reference is the intent; the selection's level is the honest
		// fallback, which is what the bare-string form already does.
		for (const thinking of ["ultra", "HIGH", "Low", "low ", "", 7, true, null, ["low"], { low: 1 }]) {
			expect(parseModelEntry({ model: "a/1", thinking })).toEqual({ ref: "a/1" });
		}
	});

	test("rejects an object whose model is missing or not a usable reference", () => {
		expect(parseModelEntry({})).toBeUndefined();
		expect(parseModelEntry({ thinking: "low" })).toBeUndefined();
		expect(parseModelEntry({ model: 7 })).toBeUndefined();
		expect(parseModelEntry({ model: "" })).toBeUndefined();
		expect(parseModelEntry({ model: "/leading" })).toBeUndefined();
		expect(parseModelEntry({ model: "a/1:high" })).toBeUndefined();
	});

	test("ignores properties other than model and thinking", () => {
		expect(parseModelEntry({ model: "a/1", thinking: "high", whatever: 1 })).toEqual({
			ref: "a/1",
			thinking: "high",
		});
	});

	test("rejects values that are neither strings nor objects", () => {
		expect(parseModelEntry(7)).toBeUndefined();
		expect(parseModelEntry(null)).toBeUndefined();
		expect(parseModelEntry(["a/1"])).toBeUndefined();
	});
});
describe("parseChainItem", () => {
	test("a bare item is parsed with the bare-reference grammar", () => {
		expect(parseChainItem("qwen/qwen3.8-27b")).toEqual({ ref: "qwen/qwen3.8-27b" });
	});

	test("trims surrounding whitespace", () => {
		expect(parseChainItem("  a/1  ")).toEqual({ ref: "a/1" });
	});

	test("pins each of the seven valid levels exactly", () => {
		for (const level of THINKING_LEVELS) {
			expect(parseChainItem(`a/1|${level}`)).toEqual({ ref: "a/1", thinking: level });
		}
	});

	test("splits at the first | only: a later | makes the suffix invalid", () => {
		// `low|high` is not a level, so the pin is dropped and the model kept.
		expect(parseChainItem("a/1|low|high")).toEqual({ ref: "a/1" });
	});

	test("an invalid level drops the pin but keeps the model", () => {
		for (const bad of ["ultra", "HIGH", "Low", "", " 7", "true"]) {
			expect(parseChainItem(`a/1|${bad}`)).toEqual({ ref: "a/1" });
		}
	});

	test("a level with internal whitespace pins nothing: the compact form is the grammar", () => {
		expect(parseChainItem("a/1| high")).toEqual({ ref: "a/1" });
	});

	test("a :level suffix in the ref part is rejected, because the ref grammar owns it", () => {
		expect(parseChainItem("a/1:low|high")).toBeUndefined();
	});

	test("rejects items whose ref part names nothing", () => {
		expect(parseChainItem("")).toBeUndefined();
		expect(parseChainItem("   ")).toBeUndefined();
		expect(parseChainItem("|high")).toBeUndefined();
		expect(parseChainItem("/|high")).toBeUndefined();
		expect(parseChainItem("provider/|high")).toBeUndefined();
	});
});

describe("parseChain", () => {
	test("keeps declaration order", () => {
		expect(parseChain(["a/1", "b/2", "c/3"]).map(formatModelRef)).toEqual(["a/1", "b/2", "c/3"]);
	});

	test("drops duplicates, keeping the first position", () => {
		expect(parseChain(["a/1", "b/2", "a/1"]).map(formatModelRef)).toEqual(["a/1", "b/2"]);
	});

	test("drops unparseable entries instead of failing the whole chain", () => {
		// Empty strings and level-carrying refs are unusable; a bare id is not.
		expect(parseChain(["a/1", "x:high", "", "b/2"]).map(formatModelRef)).toEqual(["a/1", "b/2"]);
	});

	test("yields an empty chain when nothing parses", () => {
		expect(parseChain(["x:high", "", "/leading", "trailing/"])).toEqual([]);
	});
	test("parses a mix of strings and objects, keeping declaration order", () => {
		expect(parseChain(["a/1", { model: "b/2", thinking: "low" }, "c/3"])).toEqual([
			{ ref: "a/1" },
			{ ref: "b/2", thinking: "low" },
			{ ref: "c/3" },
		]);
	});

	test("dedupes by model reference, so two levels on one model are one entry", () => {
		const first = parseChain(["a/1", { model: "a/1", thinking: "high" }]);
		expect(first).toEqual([{ ref: "a/1" }]);
		// First occurrence wins in either order.
		const flipped = parseChain([{ model: "a/1", thinking: "high" }, "a/1"]);
		expect(flipped).toEqual([{ ref: "a/1", thinking: "high" }]);
	});

	test("dedup is case-insensitive, because resolution matches case-insensitively", () => {
		// `a/1` and `A/1` resolve to the same physical model, so they are one
		// entry — and the level on the dropped copy does not survive.
		expect(parseChain(["a/1", { model: "A/1", thinking: "high" }])).toEqual([
			{ ref: "a/1" },
		]);
	});

	test("drops malformed objects without discarding their neighbours", () => {
		expect(
			parseChain([7, { thinking: "low" }, null, "a/1", ["b/2"]]).map(formatModelRef),
		).toEqual(["a/1"]);
	});

});

describe("parseChainEnv", () => {
	test("splits on commas", () => {
		expect(parseChainEnv("a/1,b/2").map(formatModelRef)).toEqual(["a/1", "b/2"]);
	});

	test("splits on whitespace and tolerates padding", () => {
		expect(parseChainEnv("a/1, b/2  c/3").map(formatModelRef)).toEqual(["a/1", "b/2", "c/3"]);
	});

	test("an unset value is an empty chain, not an error", () => {
		expect(parseChainEnv(undefined)).toEqual([]);
		expect(parseChainEnv("")).toEqual([]);
	});

	test("entries may pin a level with the ref|level item form", () => {
		// The same item syntax an agent file's model:/fallback_models: uses —
		// that is what keeps the two surfaces interchangeable.
		expect(parseChainEnv("a/1,b/2|low")).toEqual([
			{ ref: "a/1" },
			{ ref: "b/2", thinking: "low" },
		]);
	});

	test("dedup is by ref, case-insensitively, first occurrence winning — pin or no pin", () => {
		expect(parseChainEnv("a/1,A/1|high")).toEqual([{ ref: "a/1" }]);
		expect(parseChainEnv("A/1|high,a/1")).toEqual([{ ref: "A/1", thinking: "high" }]);
	});

	test("an invalid pin degrades to the bare model, matching the object form", () => {
		expect(parseChainEnv("a/1|ultra")).toEqual([{ ref: "a/1" }]);
	});

	test("the report names the malformed tokens, not the empty ones separators leave", () => {
		const { chain, dropped } = parseChainEnvReport("a/1, bogus:token ,b/2|low");
		expect(chain.map(formatModelRef)).toEqual(["a/1", "b/2"]);
		expect(dropped).toEqual([{ input: "bogus:token", reason: "not a model reference" }]);
	});

	test("a repeated or trailing separator is punctuation, not a drop", () => {
		// `"a/1,"` is a complete chain. Reporting it would have every child whose
		// parent wrote a trailing comma start up with a complaint.
		expect(parseChainEnvReport("a/1,,b/2  ").dropped).toEqual([]);
		expect(parseChainEnvReport("   ").dropped).toEqual([]);
	});

	test("a degraded pin and a dedup are documented behaviour, not drops", () => {
		expect(parseChainEnvReport("a/1|ultra,a/1").dropped).toEqual([]);
	});

	test("reporting does not change the chain the wrapper returns", () => {
		for (const value of [
			"a/1,b/2",
			"a/1, b/2  c/3",
			"a/1,b/2|low",
			"a/1,A/1|high",
			"a/1|ultra",
			"a/1,bogus,b/2",
			"",
			"   ",
			undefined,
		]) {
			expect(parseChainEnvReport(value).chain).toEqual(parseChainEnv(value));
		}
	});
});

describe("isRoutable", () => {
	test("an empty chain is not routable", () => {
		expect(isRoutable([])).toBe(false);
	});

	test("one unpinned entry is not routable: nothing to hop to, no pin to apply", () => {
		expect(isRoutable([{ ref: "a/1" }])).toBe(false);
	});

	test("one pinned entry IS routable: only the router applies a pin", () => {
		expect(isRoutable([{ ref: "a/1", thinking: "high" }])).toBe(true);
		expect(isRoutable([{ ref: "a/1", thinking: "off" }])).toBe(true);
	});

	test("two or more entries are routable, pin or no pin", () => {
		expect(isRoutable([{ ref: "a/1" }, { ref: "b/2" }])).toBe(true);
		expect(isRoutable([{ ref: "a/1", thinking: "low" }, { ref: "b/2" }])).toBe(true);
	});
});
describe("shouldRegisterRouter", () => {
	test("an empty chain is rejected for both sources", () => {
		// Nothing to serve is nothing to register, from whichever surface it
		// came from.
		expect(shouldRegisterRouter([], "settings")).toBe(false);
		expect(shouldRegisterRouter([], "environment")).toBe(false);
	});

	test("a single unpinned env chain is accepted: the parent launched this process on the router", () => {
		// The chain crossed in PI_FALLBACK_CHAIN, which only a parent that
		// launches its child on `fallback/auto` sets. Without the router that
		// model is unresolvable and the child dies on its first request — so
		// "worth registering" is the wrong question here; "present" is.
		expect(shouldRegisterRouter([{ ref: "a/1" }], "environment")).toBe(true);
	});

	test("a single unpinned settings chain is rejected: nothing to hop to, no pin to apply", () => {
		// Nothing in this process has been committed to the router, so an
		// unpinned one-entry chain would publish a `fallback/auto` that only
		// ever picks one model — strictly worse than its absence.
		expect(shouldRegisterRouter([{ ref: "a/1" }], "settings")).toBe(false);
	});

	test("a pinned single entry and a multi-entry chain are accepted for both sources", () => {
		expect(shouldRegisterRouter([{ ref: "a/1", thinking: "high" }], "settings")).toBe(true);
		expect(shouldRegisterRouter([{ ref: "a/1", thinking: "high" }], "environment")).toBe(true);
		expect(shouldRegisterRouter([{ ref: "a/1" }, { ref: "b/2" }], "settings")).toBe(true);
		expect(shouldRegisterRouter([{ ref: "a/1" }, { ref: "b/2" }], "environment")).toBe(true);
	});
});
// ---------------------------------------------------------------------------
// The core rule: an error hops, and a lap costs one retry

describe("advance: a user turn", () => {
	test("starts at the primary", () => {
		expect(step("user", undefined, 3).index).toBe(0);
	});

	test("resets a mid-burst state so every turn retries the primary", () => {
		const mid: FallbackState = { index: 2, cycles: 4, probes: 1, home: 2, probing: true };
		const { index, state } = step("user", mid, 3);
		expect(index).toBe(0);
		expect(state).toEqual(initialState());
	});
});

describe("advance: retry hops to the next model", () => {
	test("a failure at the primary routes the retry to the first fallback", () => {
		const { index, state } = step("retry", initialState(), 3);
		expect(index).toBe(1);
		expect(state.cycles).toBe(0);
	});

	test("consecutive failures walk the chain in order", () => {
		let s = initialState();
		const seen: number[] = [];
		for (let i = 0; i < 2; i++) {
			const r = step("retry", s, 3);
			seen.push(r.index);
			s = r.state;
		}
		expect(seen).toEqual([1, 2]);
	});

	test("reports the hop so the move is visible rather than silent", () => {
		const result = advance({ reason: "retry", chainLength: 3, state: initialState(), config: CONFIG });
		expect(result.kind).toBe("route");
		if (result.kind !== "route") return;
		expect(result.hop).toEqual({ from: 0, to: 1, cycles: 0 });
	});

	test("a full lap of the chain counts as exactly one cycle", () => {
		// This is the headline rule: cycling the whole chain is ONE retry, not L.
		let s = initialState();
		for (let i = 0; i < 3; i++) s = step("retry", s, 3).state;
		expect(s.index).toBe(0);
		expect(s.cycles).toBe(1);
	});

	test("a second lap counts as a second cycle", () => {
		let s = initialState();
		for (let i = 0; i < 6; i++) s = step("retry", s, 3).state;
		expect(s.index).toBe(0);
		expect(s.cycles).toBe(2);
	});

	test("a single-model chain still advances, spending one cycle per failure", () => {
		// Degenerate but legal: with no fallbacks the feature reduces to pi's
		// own retry, and the budget must still be spent so it can run out.
		const { index, state } = step("retry", initialState(), 1);
		expect(index).toBe(0);
		expect(state.cycles).toBe(1);
	});
});

describe("advance: the hand-back to the primary", () => {
	test("a continuation after a fallback answered returns to the primary", () => {
		// "then after that try the original model against the new response".
		const afterFallback: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false };
		const { index, state } = step("continuation", afterFallback, 3);
		expect(index).toBe(0);
		expect(state.probing).toBe(true);
	});

	test("the hand-back clears the cycle count so the next burst is fresh", () => {
		const afterFallback: FallbackState = { index: 2, cycles: 3, probes: 0, home: 0, probing: false };
		expect(step("continuation", afterFallback, 3).state.cycles).toBe(0);
	});

	test("a continuation while already at home keeps the model and clears probes", () => {
		const atHome: FallbackState = { index: 0, cycles: 2, probes: 1, home: 0, probing: true };
		const { index, state } = step("continuation", atHome, 3);
		expect(index).toBe(0);
		expect(state.probes).toBe(0);
		expect(state.probing).toBe(false);
		expect(state.cycles).toBe(0);
	});

	test("no hop is reported when the model does not change", () => {
		const atHome: FallbackState = { index: 0, cycles: 0, probes: 0, home: 0, probing: false };
		const result = advance({ reason: "continuation", chainLength: 3, state: atHome, config: CONFIG });
		if (result.kind !== "route") throw new Error("expected a route");
		expect(result.hop).toBeUndefined();
	});

	test("the full cycle: primary fails, fallback answers, primary gets the next request", () => {
		let s = initialState();
		expect(step("retry", s, 3).index).toBe(1); // primary failed -> fallback
		s = step("retry", s, 3).state;
		const back = step("continuation", s, 3); // fallback answered -> primary
		expect(back.index).toBe(0);
	});
});

describe("advance: a primary that stays dead", () => {
	test("maxProbes failed hand-backs move home onto the answering model", () => {
		const config: FallbackConfig = { maxCycles: 10, maxProbes: 2 };
		let s = initialState();
		// Burst 1: primary fails, fallback answers, hand back to primary.
		s = step("retry", s, 2, config).state;
		s = step("continuation", s, 2, config).state;
		expect(s.probing).toBe(true);
		// Probe 1 fails.
		s = step("retry", s, 2, config).state;
		expect(s.probes).toBe(1);
		expect(s.home).toBe(0);
		// The fallback answers, hand back again.
		s = step("continuation", s, 2, config).state;
		// Probe 2 fails: home moves to the model that is actually answering.
		s = step("retry", s, 2, config).state;
		expect(s.home).toBe(1);
		expect(s.probes).toBe(0);
	});

	test("once home has moved, a continuation stops handing back to the dead primary", () => {
		const settled: FallbackState = { index: 1, cycles: 0, probes: 0, home: 1, probing: false };
		const { index, state } = step("continuation", settled, 2);
		expect(index).toBe(1);
		expect(state.probing).toBe(false);
	});

	test("a new user turn re-tries the primary even after home moved", () => {
		// A dead provider usually comes back. Bounding the cost at one failed
		// request per turn is cheaper than never noticing the recovery.
		const settled: FallbackState = { index: 1, cycles: 0, probes: 0, home: 1, probing: true };
		expect(step("user", settled, 2).index).toBe(0);
		expect(step("user", settled, 2).state.home).toBe(0);
	});

	test("a probe failure that lands back on home does not move home", () => {
		// Single-model chain: the retry wraps to index 0, which IS home, so
		// there is nowhere better to settle.
		const probing: FallbackState = { index: 0, cycles: 0, probes: 1, home: 0, probing: true };
		const { state } = step("retry", probing, 1, { maxCycles: 10, maxProbes: 2 });
		expect(state.home).toBe(0);
	});
});

describe("advance: the logical budget", () => {
	/**
	 * Drive retries until exhaustion, counting the failed requests it took.
	 *
	 * Counting *requests* rather than asserting on `cycles` is the point: pi
	 * spends one of its own retries per failed request, so this number is what
	 * has to fit inside `settings.retry.maxRetries`.
	 */
	function runToExhaustion(chainLength: number, config: FallbackConfig) {
		let state: FallbackState | undefined = initialState();
		// The request that started the burst already failed before the first retry.
		let failedRequests = 1;
		for (let guard = 0; guard < 10_000; guard++) {
			const result = advance({ reason: "retry", chainLength, state, config });
			if (result.kind === "exhausted") return { failedRequests, cycles: result.cycles };
			state = result.state ?? state;
			failedRequests++;
		}
		throw new Error("advance() never exhausted: the chain would lap forever");
	}

	test("walks the chain exactly maxCycles times", () => {
		// `cycles` counts completed wraps, so the FIRST lap runs at cycles === 0.
		// Exhausting on `cycles > maxCycles` therefore allowed maxCycles + 1 laps:
		// measured, maxCycles 2 on a 2-model chain walked it 3 times and spent 6
		// retries where requiredPhysicalRetries promised 4.
		const { failedRequests, cycles } = runToExhaustion(2, { maxCycles: 2, maxProbes: 2 });
		expect(cycles).toBe(2);
		expect(failedRequests).toBe(4);
	});

	test("maxCycles of 1 allows exactly one lap", () => {
		const { failedRequests, cycles } = runToExhaustion(3, { maxCycles: 1, maxProbes: 2 });
		expect(cycles).toBe(1);
		expect(failedRequests).toBe(3);
	});

	// The reconciliation this whole two-budget design rests on. If these drift,
	// `settings.retry.maxRetries` is set from a formula that does not describe
	// what the state machine does, and the later models in the chain are never
	// reached — silently, because pi just stops retrying mid-lap.
	for (const chainLength of [1, 2, 3, 4, 7]) {
		for (const maxCycles of [1, 2, 3, 10]) {
			test(`requiredPhysicalRetries is exact for ${chainLength} models x ${maxCycles} cycles`, () => {
				const { failedRequests, cycles } = runToExhaustion(chainLength, {
					maxCycles,
					maxProbes: 2,
				});
				expect(cycles).toBe(maxCycles);
				expect(failedRequests).toBe(requiredPhysicalRetries(chainLength, maxCycles));
			});
		}
	}

	test("a non-positive budget exhausts immediately rather than lapping", () => {
		// `readConfig` coerces 0 to the default so settings cannot produce this,
		// but the wrap check alone only fires when the chain wraps — so without an
		// explicit guard a multi-model chain would walk to its end first, and a
		// future caller passing 0 would get an unbounded walk rather than a stop.
		for (const maxCycles of [0, -1]) {
			const result = advance({
				reason: "retry",
				chainLength: 3,
				state: initialState(),
				config: { maxCycles, maxProbes: 2 },
			});
			expect(result.kind).toBe("exhausted");
		}
	});

	test("the live configuration's budget is actually reachable", () => {
		// 3 models x 10 cycles = 30, which is why settings.json sets maxRetries 30.
		// A chain of 3 spends one fewer than the formula's ceiling because the
		// burst's first failure is the request that triggered it, so 30 is enough.
		const { failedRequests } = runToExhaustion(3, { maxCycles: 10, maxProbes: 2 });
		expect(failedRequests).toBeLessThanOrEqual(30);
		expect(describeBudgetShortfall(3, 10, 30)).toBeUndefined();
	});
});

describe("advance: direct requests", () => {
	test("route to home without touching state", () => {
		const mid: FallbackState = { index: 2, cycles: 3, probes: 1, home: 1, probing: true };
		const result = advance({ reason: "direct", chainLength: 3, state: mid, config: CONFIG });
		if (result.kind !== "route") throw new Error("expected a route");
		expect(result.index).toBe(1);
		expect(result.state).toBeUndefined();
	});

	test("route to the primary when there is no state yet", () => {
		const result = advance({ reason: "direct", chainLength: 3, state: undefined, config: CONFIG });
		if (result.kind !== "route") throw new Error("expected a route");
		expect(result.index).toBe(0);
	});
});

describe("advance: restored and corrupt state", () => {
	test("clamps an index past the end of a shortened chain", () => {
		// A session resumed after the chain shrank must not route out of range.
		const stale: FallbackState = { index: 5, cycles: 0, probes: 0, home: 5, probing: false };
		expect(step("continuation", stale, 2).index).toBeLessThan(2);
	});

	test("treats negative and non-integer counters as zero", () => {
		const corrupt = {
			index: -1,
			cycles: -3,
			probes: 1.5,
			home: Number.NaN,
			probing: "yes",
		} as unknown as FallbackState;
		const { index, state } = step("retry", corrupt, 3);
		expect(index).toBe(1);
		expect(state.cycles).toBe(0);
		expect(state.probes).toBe(0);
	});

	test("an empty chain is a caller bug, not a silent no-op", () => {
		expect(() => advance({ reason: "user", chainLength: 0, state: undefined, config: CONFIG })).toThrow();
	});

	test("returns undefined state when nothing changed, so pi does not re-store it", () => {
		const settled: FallbackState = { index: 0, cycles: 0, probes: 0, home: 0, probing: false };
		const result = advance({ reason: "user", chainLength: 3, state: settled, config: CONFIG });
		if (result.kind !== "route") throw new Error("expected a route");
		expect(result.state).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Budget reconciliation

describe("requiredPhysicalRetries", () => {
	test("is chain length times cycles, because pi counts each failed request", () => {
		expect(requiredPhysicalRetries(3, 10)).toBe(30);
	});

	test("is zero for a zero budget", () => {
		expect(requiredPhysicalRetries(3, 0)).toBe(0);
	});

	test("never goes negative on nonsense input", () => {
		expect(requiredPhysicalRetries(-2, 10)).toBe(0);
	});
});

describe("describeBudgetShortfall", () => {
	test("says nothing when the physical budget covers the cycles", () => {
		expect(describeBudgetShortfall(3, 2, 6)).toBeUndefined();
	});

	test("reports how many cycles are actually reachable", () => {
		const warning = describeBudgetShortfall(3, 10, 10);
		expect(warning).toContain("30");
		expect(warning).toContain("Only 3 full cycle");
	});

	test("reports zero reachable cycles when the budget is below one lap", () => {
		expect(describeBudgetShortfall(3, 10, 2)).toContain("Only 0 full cycle");
	});
});

// ---------------------------------------------------------------------------
// Messages

describe("describeExhaustion", () => {
	test("names every model tried and summarises the cause", () => {
		const chain: ChainEntry[] = [
			{ ref: "qwen/qwen3.8-27b" },
			{ ref: "litellm/anthropic/claude-opus-5" },
		];
		const text = describeExhaustion(chain, 3, "503 service unavailable");
		// `qwen3.8-27b` has no 3-digit run and no keyword, so it survives intact.
		expect(text).toContain("qwen/qwen3.8-27b");
		expect(text).toContain("claude-opus-5");
		expect(text).toContain("three cycles");
		expect(text).toContain("failed on its own side");
	});

	test("shows a pinned level beside its model", () => {
		const chain: ChainEntry[] = [{ ref: "a/1", thinking: "high" }, { ref: "b/2" }];
		const text = describeExhaustion(chain, 2, "Flurble");
		expect(text).toContain("a/1 (thinking: high)");
		expect(text).toContain("  - b/2");
	});

	test("says 1 cycle rather than 1 cycles", () => {
		expect(describeExhaustion([{ ref: "a/b" }], 1, "x")).toContain("1 cycle");
	});

	test("survives an unknown error", () => {
		expect(describeExhaustion([{ ref: "a/b" }], 1, undefined)).toContain("unknown");
	});

	test("does not nest when its own output is fed back as the last error", () => {
		// The exhaustion text is reported as an assistant error, so the next
		// failure's `lastError` is the previous exhaustion message. Without the
		// `isOwnError` guard this grew one nested copy per lap (measured).
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const once = describeExhaustion(chain, 2, "Connection error.");
		const twice = describeExhaustion(chain, 2, once);
		expect(twice.length).toBeLessThanOrEqual(once.length + 40);
		expect(twice).not.toContain("Cause: model-fallback");
		expect(twice).toContain("every model in the chain failed");
	});
});

describe("exhaustion messages are never themselves retryable", () => {
	// The load-bearing invariant. pi decides whether to retry by running a regex
	// over the error text (`pi-ai/utils/retry.js`), and this module reports
	// exhaustion AS an error — so a message that happens to contain "timeout" or
	// "503" makes pi lap the chain forever and the budget becomes unspendable.
	// That is exactly what happened in testing, which is why this asserts against
	// pi's real classifier rather than restating its patterns here: a copy would
	// drift the moment pi adds a pattern, and drift here is an infinite loop.
	const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];

	const providerErrors: (string | undefined)[] = [
		"Connection error.",
		"503 Service Unavailable",
		"429 Too Many Requests",
		"Request timed out after 60s",
		"Overloaded",
		"currently experiencing high demand",
		"fetch failed",
		"socket hang up",
		"getaddrinfo ENOTFOUND api.example.com",
		"EAI_AGAIN",
		"insufficient_quota: billing hard limit reached",
		"Internal error occurred",
		"upstream connect error or disconnect/reset before headers",
		"stream ended before message_stop",
		"ResourceExhausted",
		"service unavailable",
		"rate limit exceeded, please retry your request",
		"520",
		"524",
		"websocket closed",
		"http2 request did not get a response",
		"Provider returned error",
		"terminated",
		"Some totally novel failure nobody has seen",
		"",
		undefined,
	];

	for (const error of providerErrors) {
		test(`terminal for: ${JSON.stringify(error)?.slice(0, 48) ?? "undefined"}`, () => {
			const errorMessage = describeExhaustion(chain, 2, error);
			expect(
				isRetryableAssistantError({
					role: "assistant",
					stopReason: "error",
					errorMessage,
				} as never),
			).toBe(false);
		});
	}

	test("every classifier category phrase is itself terminal", () => {
		// Covers the categories directly, so adding one with a bad word fails here
		// even if no sample error above happens to reach it.
		const samples = [
			"500 internal",
			"429 rate limit",
			"overloaded",
			"timed out",
			"connection refused",
			"insufficient_quota",
			"400 invalid request",
		];
		for (const sample of samples) {
			const phrase = sanitizeProviderError(sample);
			expect(
				isRetryableAssistantError({
					role: "assistant",
					stopReason: "error",
					errorMessage: phrase,
				} as never),
			).toBe(false);
		}
	});

	test("a pinned level cannot make a terminal message retryable", () => {
		// The seven level words are appended to the entry lists in BOTH terminal
		// messages; prove none of them trips pi's real classifier, for every level.
		const pinned: ChainEntry[] = [{ ref: "a/1", thinking: "high" }, { ref: "b/2" }];
		for (const level of THINKING_LEVELS) {
			pinned[0]!.thinking = level;
			for (const message of [describeExhaustion(pinned, 2, "Flurble"), describeNoneAvailable(pinned)]) {
				expect(
					isRetryableAssistantError({
						role: "assistant",
						stopReason: "error",
						errorMessage: message,
					} as never),
				).toBe(false);
			}
		}
	});
});

describe("sanitizeProviderError", () => {
	test("classifies a server failure", () => {
		expect(sanitizeProviderError("503 Service Unavailable")).toBe(
			"the provider failed on its own side",
		);
	});

	test("classifies an unreachable provider", () => {
		expect(sanitizeProviderError("Connection error.")).toBe(
			"the request could not reach the provider",
		);
	});

	test("classifies quota exhaustion, which is not a transient failure", () => {
		expect(sanitizeProviderError("insufficient_quota")).toContain("quota");
	});

	test("describes an unrecognised error by shape rather than quoting it", () => {
		const text = sanitizeProviderError("Flurble the wotsit misaligned");
		expect(text).toContain("Flurble");
		expect(text).toContain("chars");
		// The rest of the text is deliberately not reproduced.
		expect(text).not.toContain("misaligned");
	});

	test("only uses the first line of a multi-line error", () => {
		expect(sanitizeProviderError("Flurble happened\n503 Service Unavailable")).toContain(
			"Flurble",
		);
	});

	test("an empty or absent error is unknown", () => {
		expect(sanitizeProviderError("")).toBe("unknown");
		expect(sanitizeProviderError(undefined)).toBe("unknown");
		expect(sanitizeProviderError("   ")).toBe("unknown");
	});
});

describe("isOwnError", () => {
	test("recognises this module's own exhaustion text", () => {
		expect(isOwnError(describeExhaustion([{ ref: "a/1" }], 1, "x"))).toBe(true);
	});

	test("does not claim a provider error", () => {
		expect(isOwnError("503 Service Unavailable")).toBe(false);
		expect(isOwnError(undefined)).toBe(false);
	});
});

describe("describeHop", () => {
	test("names both models on an ordinary hop", () => {
		const text = describeHop({ ref: "a/1" }, { ref: "b/2" }, 0);
		expect(text).toContain("a/1 failed");
		expect(text).toContain("b/2");
		expect(text).not.toContain("cycle");
	});

	test("shows the cycle number once the chain has lapped", () => {
		expect(describeHop({ ref: "a/1" }, { ref: "b/2" }, 1)).toContain("cycle 2");
	});

	test("omits the failed model when there is none", () => {
		expect(describeHop(undefined, { ref: "b/2" }, 0)).toContain("routing to b/2");
	});

	test("shows a pinned level for both entries it names", () => {
		const text = describeHop({ ref: "a/1", thinking: "xhigh" }, { ref: "b/2", thinking: "low" }, 0);
		expect(text).toContain("a/1 (thinking: xhigh) failed");
		expect(text).toContain("b/2 (thinking: low)");
	});
});

describe("formatEntry", () => {
	test("renders an unpinned entry as the bare reference", () => {
		expect(formatEntry({ ref: "a/1" })).toBe("a/1");
	});

	test("renders a pinned entry with its level", () => {
		expect(formatEntry({ ref: "a/1", thinking: "high" })).toBe("a/1 (thinking: high)");
	});

	test("formatModelRef stays the identity: the annotation never leaks into the ref", () => {
		// Dedup and resolution key on the ref; a level is display, not identity.
		expect(formatModelRef({ ref: "a/1", thinking: "high" })).toBe("a/1");
	});
});

describe("formatChainItem", () => {
	test("renders an unpinned entry as the bare reference", () => {
		expect(formatChainItem({ ref: "a/1" })).toBe("a/1");
	});

	test("renders a pinned entry in the ref|level transport form", () => {
		expect(formatChainItem({ ref: "a/1", thinking: "high" })).toBe("a/1|high");
	});

	test("round-trips through parseChainItem", () => {
		// The transport contract covers every level, not a sample of them.
		const entries = [
			{ ref: "a/1" },
			...THINKING_LEVELS.map((level) => ({ ref: "a/1", thinking: level })),
		];
		for (const entry of entries) {
			expect(parseChainItem(formatChainItem(entry))).toEqual(entry);
		}
	});
});

describe("levelFor", () => {
	test("a pinned level overrides the selection", () => {
		const chain = parseChain(["a/1", { model: "b/2", thinking: "low" }]);
		expect(levelFor(chain, 1, "xhigh")).toBe("low");
	});

	test("an unpinned entry passes the selection through", () => {
		const chain = parseChain(["a/1", "b/2"]);
		expect(levelFor(chain, 1, "xhigh")).toBe("xhigh");
		expect(levelFor(chain, 0, "medium")).toBe("medium");
	});

	test("a pinned off is honoured, because the lookup is nullish, not truthy", () => {
		const chain = parseChain([{ model: "a/1", thinking: "off" }]);
		expect(levelFor(chain, 0, "high")).toBe("off");
	});

	test("the caller supplies the post-walk index: a skipped entry's level does not travel with it", () => {
		// The whole reason this helper exists. `route()` walks forward past
		// unreachable entries, so the index it passes is the model that actually
		// answers — not the one `advance` aimed at.
		const chain = parseChain([{ model: "a/1", thinking: "max" }, "b/2"]);
		expect(levelFor(chain, 0, "high")).toBe("max");
		expect(levelFor(chain, 1, "high")).toBe("high");
	});
});

// ---------------------------------------------------------------------------
// Settings

describe("readConfig", () => {
	test("defaults an absent blob", () => {
		expect(readConfig(undefined)).toEqual({ maxCycles: 10, maxProbes: 2 });
	});

	test("reads explicit values", () => {
		expect(readConfig({ maxCycles: 3, maxProbes: 1 })).toEqual({ maxCycles: 3, maxProbes: 1 });
	});

	test("ignores zero, negative, and non-integer values", () => {
		expect(readConfig({ maxCycles: 0, maxProbes: -1 })).toEqual({ maxCycles: 10, maxProbes: 2 });
		expect(readConfig({ maxCycles: 1.5 })).toEqual({ maxCycles: 10, maxProbes: 2 });
	});
});

describe("readChain", () => {
	test("reads the chain key", () => {
		expect(readChain({ chain: ["a/1", "b/2"] }).chain.map(formatModelRef)).toEqual(["a/1", "b/2"]);
	});

	test("reads mixed string and object entries in both forms", () => {
		const nested = readChain({ chain: ["a/1", { model: "b/2", thinking: "max" }] }).chain;
		expect(nested.map((e) => e.ref)).toEqual(["a/1", "b/2"]);
		expect(nested[1]!.thinking).toBe("max");
		expect("thinking" in nested[0]!).toBe(false);
		expect(readChain(["a/1", { model: "b/2" }]).chain.map(formatModelRef)).toEqual(["a/1", "b/2"]);
	});

	test("reads a bare array at the key", () => {
		expect(readChain(["a/1", "b/2"]).chain.map(formatModelRef)).toEqual(["a/1", "b/2"]);
	});

	test("ignores entries that are neither strings nor objects", () => {
		const r = readChain({ chain: ["a/1", 7, null] });
		expect(r.chain.map(formatModelRef)).toEqual(["a/1"]);
		// Nothing parses silently any more: every drop is reported.
		expect(r.dropped.map((d) => d.input)).toEqual([7, null]);
	});

	test("an absent or wrong-shaped blob is an empty chain", () => {
		expect(readChain(undefined)).toEqual({ chain: [], dropped: [] });
		expect(readChain(42)).toEqual({ chain: [], dropped: [] });
		expect(readChain({})).toEqual({ chain: [], dropped: [] });
	});

	test("a present but non-array chain key reports a shape error", () => {
		expect(readChain({ chain: "a/1" })).toEqual({
			chain: [],
			dropped: [],
			shapeError: "modelFallback.chain must be an array",
		});
	});

	test("a settings string containing | is rejected with the pin-form reason", () => {
		// The `ceb3112` string form: a pin written as `ref|level` is the env
		// grammar; here it names no model, and the reason teaches the fix.
		const r = readChain({ chain: ["qwen/qwen3.8-flash-next|xhigh"] });
		expect(r.chain).toEqual([]);
		expect(r.dropped).toHaveLength(1);
		expect(r.dropped[0]!.input).toBe("qwen/qwen3.8-flash-next|xhigh");
		expect(r.dropped[0]!.reason).toContain("thinking");
	});

	test("a | string drops alone; its valid neighbours are kept", () => {
		const r = readChain({
			chain: ["a/1", "qwen/qwen3.8-flash-next|xhigh", { model: "b/2", thinking: "high" }, 7],
		});
		expect(r.chain).toEqual([
			{ ref: "a/1" },
			{ ref: "b/2", thinking: "high" },
		]);
		expect(r.dropped.map((d) => d.input)).toEqual(["qwen/qwen3.8-flash-next|xhigh", 7]);
	});

	test("a repeated ref is dedup, not a drop: it never reaches `dropped`", () => {
		const r = readChain({ chain: ["a/1", "A/1"] });
		expect(r.chain.map(formatModelRef)).toEqual(["a/1"]);
		expect(r.dropped).toEqual([]);
	});
});

describe("isDisabled", () => {
	test("only an explicit enabled:false disables", () => {
		expect(isDisabled({ enabled: false })).toBe(true);
		expect(isDisabled({ enabled: true })).toBe(false);
		expect(isDisabled({})).toBe(false);
		expect(isDisabled(undefined)).toBe(false);
		expect(isDisabled(["a/1"])).toBe(false);
	});
});

describe("readLimits", () => {
	test("reads explicit limits", () => {
		expect(readLimits({ contextWindow: 262144, maxTokens: 32768 })).toEqual({
			contextWindow: 262144,
			maxTokens: 32768,
		});
	});

	test("omits a key rather than defaulting it to zero", () => {
		// An absent key and `0` mean the same thing to pi, but only one of them is
		// a claim this module makes. Spreading `{contextWindow: 0}` would assert
		// a limit of zero.
		expect(readLimits({})).toEqual({});
		expect(readLimits({ contextWindow: 100 })).toEqual({ contextWindow: 100 });
		expect("maxTokens" in readLimits({ contextWindow: 100 })).toBe(false);
	});

	test("ignores zero, negative, non-integer and non-numeric values", () => {
		expect(readLimits({ contextWindow: 0, maxTokens: -5 })).toEqual({});
		expect(readLimits({ contextWindow: 1.5 })).toEqual({});
		expect(readLimits({ contextWindow: "262144" })).toEqual({});
	});

	test("an absent or array blob yields no limits", () => {
		expect(readLimits(undefined)).toEqual({});
		expect(readLimits(["a/1"])).toEqual({});
	});
});


describe("readConcurrency", () => {
	test("defaults an absent blob", () => {
		expect(readConcurrency(undefined)).toEqual(DEFAULT_CONCURRENCY);
		expect(readConcurrency({})).toEqual(DEFAULT_CONCURRENCY);
		expect(readConcurrency({ chain: ["a/1"] })).toEqual(DEFAULT_CONCURRENCY);
	});

	test("reads per-ref caps, lower-casing the keys", () => {
		expect(readConcurrency({ concurrency: { "A/1": 2, "B/2": 1 } })).toEqual({
			limits: { "a/1": 2, "b/2": 1 },
		});
	});

	test("a * key becomes the defaultLimit, not a model entry", () => {
		expect(readConcurrency({ concurrency: { "*": 4, "a/1": 2 } })).toEqual({
			limits: { "a/1": 2 },
			defaultLimit: 4,
		});
	});

	test("drops zero, negative, fractional, string, and null values", () => {
		expect(readConcurrency({ concurrency: { "a/1": 0, "b/2": -1, "c/3": 1.5, "d/4": "2", "e/5": null } })).toEqual({
			limits: {},
		});
	});

	test("drops keys that fail the ref grammar", () => {
		// `a/1:low` (a level has no home in a key), `a,1` (the transport
		// separator), `a 1` (the env token separator), `/a` (a leading slash
		// names nothing) — all parse to no usable reference.
		expect(readConcurrency({ concurrency: { "a/1:low": 2, "a,1": 1, "a 1": 3, "/a": 4, "": 5 } })).toEqual({
			limits: {},
		});
	});

	test("a non-object concurrency blob is the default", () => {
		expect(readConcurrency({ concurrency: "a/1" })).toEqual(DEFAULT_CONCURRENCY);
		expect(readConcurrency({ concurrency: ["a/1"] })).toEqual(DEFAULT_CONCURRENCY);
		expect(readConcurrency({ concurrency: null })).toEqual(DEFAULT_CONCURRENCY);
		expect(readConcurrency({ concurrency: 7 })).toEqual(DEFAULT_CONCURRENCY);
	});

	test("an enabled:false blob is tolerated", () => {
		expect(readConcurrency({ enabled: false, concurrency: { "*": 1 } })).toEqual({ limits: {}, defaultLimit: 1 });
	});

	test("limit lookup: explicit entry, then *, then unlimited", () => {
		const config = readConcurrency({ concurrency: { "*": 2, "a/1": 3 } });
		expect(concurrencyLimitFor(config, "a/1")).toBe(3);
		expect(concurrencyLimitFor(config, "A/1 ")).toBe(3); // the key rule is trim + case
		expect(concurrencyLimitFor(config, "b/2")).toBe(2);
		expect(concurrencyLimitFor(DEFAULT_CONCURRENCY, "b/2")).toBe(UNLIMITED_CONCURRENCY);
		expect(concurrencyKeyFor(" A/1 ")).toBe("a/1");
	});

	test("reads groups as written, in settings order", () => {
		const config = readConcurrency({
			concurrency: { "a/1": 2 },
			groups: [{ name: "g1", models: ["a/1", "B/2"], max: 4 }],
		});
		expect(config).toEqual({
			limits: { "a/1": 2 },
			groups: [{ name: "g1", models: ["a/1", "B/2"], max: 4 }],
		});
	});

	test("a malformed group entry is dropped, its neighbours survive", () => {
		const good = { name: "g1", models: ["a/1"], max: 2 };
		const config = readConcurrency({
			concurrency: { "a/1": 1 },
			groups: [
				"not-an-object",
				null,
				[1, 2],
				{ name: "zero-max", models: ["a/1"], max: 0 },
				{ name: "neg-max", models: ["a/1"], max: -1 },
				{ name: "frac-max", models: ["a/1"], max: 1.5 },
				{ name: "string-max", models: ["a/1"], max: "2" },
				{ name: "null-max", models: ["a/1"], max: null },
				{ name: "no-max", models: ["a/1"] },
				{ models: ["a/1"], max: 1 },
				{ name: "", models: ["a/1"], max: 1 },
				{ name: 7, models: ["a/1"], max: 1 },
				{ name: "no-models", max: 1 },
				{ name: "models-not-array", models: "a/1", max: 1 },
				{ name: "empty-models", models: [], max: 1 },
				good,
			],
		});
		expect(config.groups).toEqual([good]);
		// The caps blob parsed around the bad groups is untouched.
		expect(config.limits).toEqual({ "a/1": 1 });
	});

	test("group models follow the caps key rule: trim + case, first casing wins; * is not a member", () => {
		const config = readConcurrency({
			concurrency: {},
			groups: [{ name: "g1", models: ["  A/1 ", "a/1", "*", "b/2", "B/2"], max: 2 }],
		});
		expect(config.groups).toEqual([{ name: "g1", models: ["A/1", "b/2"], max: 2 }]);
	});

	test("duplicate group names keep the first, case-insensitively", () => {
		const config = readConcurrency({
			concurrency: {},
			groups: [
				{ name: "g1", models: ["a/1"], max: 4 },
				{ name: "G1", models: ["b/2"], max: 9 },
			],
		});
		expect(config.groups).toEqual([{ name: "g1", models: ["a/1"], max: 4 }]);
	});

	test("a bad groups blob never discards the limits", () => {
		for (const bad of ["x", 7, null, { name: "g1" }]) {
			const config = readConcurrency({ concurrency: { "a/1": 3 }, groups: bad });
			expect(config.limits).toEqual({ "a/1": 3 });
			expect("groups" in config).toBe(false);
		}
	});

	test("an absent groups array omits the key", () => {
		expect("groups" in readConcurrency({ concurrency: { "a/1": 1 } })).toBe(false);
	});
});

describe("sticky: sanitize and round-trip", () => {
	const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];

	test("sanitize clamps an out-of-range sticky via advance() on a shortened chain", () => {
		// A 3-model session resumed on a 2-model chain: sticky 99 must clamp to
		// the last index, and the decision must not run off the chain.
		const state: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 99 };
		const result = advance({ reason: "continuation", chainLength: chain.length, state, config: CONFIG }) as Extract<AdvanceResult, { kind: "route" }>;
		const d = applyConcurrency({ reason: "continuation", chain, result, state, concurrency: DEFAULT_CONCURRENCY, inUse: {} });
		expect(d.index).toBe(1);
		expect(d.state?.sticky).toBe(1);
	});

	test("sanitize clamps -1 and non-integer sticky to zero", () => {
		for (const sticky of [-1, 1.5]) {
			const state: FallbackState = { index: 0, cycles: 0, probes: 0, home: 0, probing: false, sticky };
			const result = advance({ reason: "continuation", chainLength: chain.length, state, config: CONFIG }) as Extract<AdvanceResult, { kind: "route" }>;
			const d = applyConcurrency({ reason: "continuation", chain, result, state, concurrency: DEFAULT_CONCURRENCY, inUse: {} });
			expect(d.index).toBe(0);
			expect(d.state?.sticky).toBe(0);
		}
	});

	test("a pre-feature state (no sticky) round-trips unchanged", () => {
		const state: FallbackState = { index: 1, cycles: 2, probes: 1, home: 0, probing: false };
		const result = advance({ reason: "retry", chainLength: 3, state, config: CONFIG });
		expect(result.kind).toBe("route");
		if (result.kind !== "route") return;
		expect(result.state).toBeDefined();
		expect("sticky" in result.state!).toBe(false);
		// And the concurrency decision leaves it that way when nothing rotates.
		const d = applyConcurrency({
			reason: "retry",
			chain: [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }],
			result,
			state,
			concurrency: DEFAULT_CONCURRENCY,
			inUse: {},
		});
		expect(d.state && "sticky" in d.state).toBe(false);
	});
});

describe("concurrency rotation", () => {
	/** Drive `advance` + `applyConcurrency` the way `index.ts` `route()` does. */
	function route(
		reason: RouteReason,
		state: FallbackState | undefined,
		chain: readonly ChainEntry[],
		concurrency: ConcurrencyConfigLike,
		inUse: Readonly<Record<string, number>>,
		isUsable?: (index: number) => boolean,
	): { index: number; state: FallbackState | undefined; rotate?: { from: number; to: number; blockedBy?: ConcurrencyBlock } } {
		const result = advance({ reason, chainLength: chain.length, state, config: CONFIG });
		if (result.kind !== "route") throw new Error(`expected a route, got ${result.kind}`);
		return applyConcurrency({ reason, chain, result, state, concurrency, inUse, isUsable });
	}

	type ConcurrencyConfigLike = Parameters<typeof applyConcurrency>[0]["concurrency"];

	test("rotates off a capped index to the next free one, and records the sticky", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const d = route("user", undefined, chain, { limits: { "a/1": 1 } }, { "a/1": 1 });
		expect(d.index).toBe(1);
		expect(d.rotate).toEqual({ from: 0, to: 1, blockedBy: { kind: "model", limit: 1 } });
		expect(d.state?.sticky).toBe(1);
		expect(d.state?.index).toBe(0); // the state `advance` computed, pre-override
	});

	test("skips an unreachable entry while rotating", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }];
		const d = route("user", undefined, chain, { limits: { "a/1": 1 } }, { "a/1": 1 }, (i) => i !== 1);
		expect(d.index).toBe(2);
		expect(d.rotate).toEqual({ from: 0, to: 2, blockedBy: { kind: "model", limit: 1 } });
	});

	test("rotating off an UNREACHABLE start carries no blockedBy — short-form notice", () => {
		// The start was skipped for unreachability, not for a cap: saying
		// "at its concurrency limit" would be a lie, so `blockedBy` stays
		// undefined and the notice falls to its short form.
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }];
		const d = route("user", undefined, chain, { limits: { "a/1": 1 } }, {}, (i) => i !== 0);
		expect(d.index).toBe(1);
		expect(d.rotate?.blockedBy).toBeUndefined();
		expect(describeConcurrencyHop(chain[0]!, chain[1]!, d.rotate?.blockedBy)).toBe(
			"model-fallback: routing to b/2",
		);
	});

	test("a plain continuation stays on the sticky model, un-probed", () => {
		// `advance` alone would hand back to home 0 with `probing: true`; the
		// concurrency decision overrides both: the held model is not a probe.
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("continuation", held, chain, DEFAULT_CONCURRENCY, {});
		expect(d.index).toBe(1);
		expect(d.state?.index).toBe(1);
		expect(d.state?.probing).toBe(false);
		expect(d.state?.sticky).toBe(1);
		expect(d.rotate).toBeUndefined();
	});

	test("a capped sticky model rotates to the next free one", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }];
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("continuation", held, chain, { limits: { "b/2": 1 } }, { "b/2": 1 });
		expect(d.index).toBe(2);
		expect(d.rotate).toEqual({ from: 1, to: 2, blockedBy: { kind: "model", limit: 1 } });
		expect(d.state?.sticky).toBe(2);
	});

	test("a user turn clears the sticky index", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("user", held, chain, DEFAULT_CONCURRENCY, {});
		expect(d.index).toBe(0);
		expect(d.state).toBeDefined();
		expect(d.state && "sticky" in d.state).toBe(false);
	});

	test("a retry clears the sticky index", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("retry", held, chain, DEFAULT_CONCURRENCY, {});
		expect(d.index).toBe(0); // retry from 1 wraps to 0; nothing capped
		expect(d.state && "sticky" in d.state).toBe(false);
	});

	test("a forced continuation clears the sticky index", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const held: FallbackState = { index: 1, cycles: 3, probes: 0, home: 0, probing: false, forced: true, sticky: 1 };
		const d = route("continuation", held, chain, DEFAULT_CONCURRENCY, {});
		expect(d.index).toBe(1);
		expect(d.state && "sticky" in d.state).toBe(false);
		expect(d.state?.forced).toBeUndefined();
	});

	test("six rotation hops over a chain that exhausts in two cycles: the budget stays byte-identical to advance() alone", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }];
		const config: FallbackConfig = { maxCycles: 2, maxProbes: 2 };
		const limits: ConcurrencyConfigLike = { limits: { "a/1": 1, "b/2": 1, "c/3": 1 } };
		// Each step caps exactly the model `advance` aims at, so every step
		// rotates one position forward: six rotation hops, then exhaustion.
		const target = ["a/1", "c/3", "b/2", "a/1", "c/3", "b/2"];

		let withCaps: FallbackState | undefined;
		let plain: FallbackState | undefined;
		let hops = 0;
		for (let step = 0; step < 10; step++) {
			const reason: RouteReason = step === 0 ? "user" : "retry";
			const plainResult = advance({ reason, chainLength: chain.length, state: plain, config });
			const capsResult = advance({ reason, chainLength: chain.length, state: withCaps, config });
			if (plainResult.kind !== "route" || capsResult.kind !== "route") {
				expect(plainResult.kind).toBe("exhausted");
				expect(capsResult.kind).toBe("exhausted");
				expect((plainResult as { cycles: number }).cycles).toBe((capsResult as { cycles: number }).cycles);
				break;
			}
			const decision = applyConcurrency({
				reason,
				chain,
				result: capsResult,
				state: withCaps,
				concurrency: limits,
				inUse: { [target[step]!]: 1 },
			});
			expect(decision.state).toBeDefined();
			const s = decision.state!;
			const p = capsResult.state ?? withCaps ?? initialState(); // the state `advance` effectively set
			// A rotation touches nothing of the budget.
			expect([s.cycles, s.probes, s.home, s.probing, s.forced]).toEqual([p.cycles, p.probes, p.home, p.probing, p.forced]);
			expect(decision.rotate).toBeDefined(); // every step rotates
			hops += 1;
			// Where the request actually went — the state the next step carries.
			withCaps = { ...s, index: decision.index };
			plain = { ...(plainResult.state ?? initialState()), index: plainResult.index };
		}
		expect(hops).toBe(6);
	});

	test("all at cap routes to the advance index over the cap, sticky cleared", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("continuation", held, chain, { limits: { "a/1": 1, "b/2": 1 } }, { "a/1": 1, "b/2": 1 });
		// `advance` hands back to home 0; everything is capped, so the request
		// goes to that index over the cap, and the sticky is dropped.
		expect(d.index).toBe(0);
		expect(d.state && "sticky" in d.state).toBe(false);
		expect(d.rotate).toBeUndefined();
	});

	test("a user turn after a sticky materialises the no-change state without the sticky", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		// index 0 with sticky 1: `advance` reports no change (`sameState` ignores
		// sticky), so `result.state` is undefined — and the stored state would
		// survive untouched, sticky and all, without the materialisation rule.
		const held: FallbackState = { index: 0, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("user", held, chain, DEFAULT_CONCURRENCY, {});
		expect(d.index).toBe(0); // advance's index
		expect(d.state).toBeDefined();
		expect(d.state && "sticky" in d.state).toBe(false);
		// The stored state, minus sticky: base() semantics.
		expect(d.state).toEqual({ index: 0, cycles: 0, probes: 0, home: 0, probing: false });
	});

	test("a retry clears the sticky even when advance reports no change", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const held: FallbackState = { index: 1, cycles: 2, probes: 0, home: 0, probing: false, sticky: 1 };
		// `advance("retry")` always reports a change on a real chain (index or
		// cycles moves), so the no-change result is constructed: the contract
		// under test is what applyConcurrency does with a sticky-carrying stored
		// state and a `state: undefined` result.
		const result: Extract<AdvanceResult, { kind: "route" }> = { kind: "route", index: 1, state: undefined };
		const d = applyConcurrency({ reason: "retry", chain, result, state: held, concurrency: DEFAULT_CONCURRENCY, inUse: {} });
		expect(d.index).toBe(1);
		expect(d.state).toEqual({ index: 1, cycles: 2, probes: 0, home: 0, probing: false });
	});

	test("all-at-cap clears the sticky even when advance reports no change", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		// Home answered and nothing moved: `advance` reports no change, so
		// `result.state` is undefined. The held sticky model is capped, and so
		// is everything else — the walk reports all-at-cap.
		const held: FallbackState = { index: 0, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("continuation", held, chain, { limits: { "a/1": 1, "b/2": 1 } }, { "a/1": 1, "b/2": 1 });
		expect(d.index).toBe(0);
		expect(d.state).toEqual({ index: 0, cycles: 0, probes: 0, home: 0, probing: false });
	});

	test("direct requests pass through: no lease, no stickiness", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const result = advance({ reason: "direct", chainLength: chain.length, state: held, config: CONFIG }) as Extract<AdvanceResult, { kind: "route" }>;
		const d = applyConcurrency({
			reason: "direct",
			chain,
			result,
			state: held,
			concurrency: { limits: { "a/1": 1 } },
			inUse: { "a/1": 1 },
		});
		expect(d.index).toBe(held.home); // home, exactly as `advance` routes direct
		expect(d.state).toBe(result.state); // undefined: direct never mutates
		expect(d.rotate).toBeUndefined();
	});

	test("an env-chain ref with a pinned level matches its caps entry, and the pin survives", () => {
		const chain = parseChainEnv("a/1|low,b/2");
		const d = route("user", undefined, chain, { limits: { "a/1": 1 } }, { "a/1": 1 });
		expect(d.index).toBe(1);
		expect(chain[0]!.thinking).toBe("low");
		expect(levelFor(chain, 0, "high")).toBe("low"); // the pin is intact
		expect(levelFor(chain, d.index, "high")).toBe("high"); // the routed entry passes through
	});

	test("describeConcurrencyHop is plain text, unsanitized (status line only)", () => {
		const line = describeConcurrencyHop({ ref: "timeout/model" }, { ref: "a/1" }, { kind: "model", limit: 2 });
		expect(line).toContain("timeout/model"); // no sanitizeModelRef: a status line
		expect(line).toContain("a/1");
		expect(line).toContain("(2)");
		// The limit clause is a claim about capping: an ∞ limit (an entry skipped
		// for unreachability, not its cap) must not be printed as one.
		const uncapped = describeConcurrencyHop({ ref: "timeout/model" }, { ref: "a/1" }, { kind: "model", limit: Number.POSITIVE_INFINITY });
		expect(uncapped).toContain("a/1");
		expect(uncapped).not.toContain("concurrency limit");
	});

	test("pickFreeIndex: missing in-use keys count as zero, unlimited never caps", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
		expect(pickFreeIndex({ chain, start: 0, concurrency: DEFAULT_CONCURRENCY, inUse: {} })).toEqual({ kind: "free", index: 0, rotated: false });
		expect(pickFreeIndex({ chain, start: 0, concurrency: { limits: { "a/1": 2 } }, inUse: { "a/1": 2 } })).toEqual({ kind: "free", index: 1, rotated: true, blockedBy: { kind: "model", limit: 2 } });
		expect(pickFreeIndex({ chain, start: 0, concurrency: { limits: { "a/1": 1, "b/2": 1 } }, inUse: { "a/1": 1, "b/2": 1 } })).toEqual({
			kind: "all-at-cap",
			index: 0,
		});
	});
});
describe("reserveRoute", () => {
	const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }];
	const CAP1: ConcurrencyConfig = { limits: { "a/1": 1, "b/2": 1, "c/3": 1 } };

	type FakeLease = { id: number; ref: string };
	type FakeEffects = ReserveEffects<FakeLease> & {
		counts: Record<string, number>;
		granted: FakeLease[];
		acquireCalls: string[];
	};

	/** A lease store over a plain counts record, mirroring the real re-count rule. */
	function fakeEffects(opts: {
		counts?: Record<string, number>;
		/** Refs (keyed) whose acquires always fail, whatever the counts. */
		alwaysRefuse?: string[];
		/** Override the counts the next `snapshot` reports, once. */
		snapshotOverride?: Readonly<Record<string, number>>;
	} = {}): FakeEffects {
		const counts = { ...(opts.counts ?? {}) };
		let seq = 0;
		let snapshots = 0;
		const effects: FakeEffects = {
			counts,
			granted: [],
			acquireCalls: [],
			snapshot: () =>
				snapshots++ === 0 && opts.snapshotOverride ? { ...opts.snapshotOverride } : { ...counts },
			acquire: (ref, limit) => {
				const key = concurrencyKeyFor(ref);
				effects.acquireCalls.push(ref);
				if (opts.alwaysRefuse?.includes(key)) return { ok: false };
				if ((counts[key] ?? 0) >= limit) return { ok: false };
				counts[key] = (counts[key] ?? 0) + 1;
				const lease = { id: seq++, ref };
				effects.granted.push(lease);
				return { ok: true, lease };
			},
		};
		return effects;
	}

	const reserve = (input: {
		start?: number;
		concurrency?: ConcurrencyConfig;
		inUse?: Record<string, number>;
		isUsable?: (index: number) => boolean;
		effects: ReserveEffects<FakeLease>;
	}) =>
		reserveRoute({
			chain,
			start: input.start ?? 0,
			concurrency: input.concurrency ?? CAP1,
			inUse: input.inUse ?? {},
			isUsable: input.isUsable ?? (() => true),
			effects: input.effects,
		});

	test("three callers contending on a stale snapshot take distinct entries; the fourth goes over cap leaseless", () => {
		const effects = fakeEffects();
		// Each call reads the store only after a refusal, so every caller picks
		// from the same stale `{}` and the walk absorbs the contention.
		expect(reserve({ effects })).toEqual({ index: 0, lease: { id: 0, ref: "a/1" } });
		expect(reserve({ effects })).toEqual({ index: 1, lease: { id: 1, ref: "b/2" } });
		expect(reserve({ effects })).toEqual({ index: 2, lease: { id: 2, ref: "c/3" } });
		// Everything full: the soft cap routes over it to the walk's start, no lease.
		expect(reserve({ effects })).toEqual({ index: 0 });
		expect(effects.granted).toHaveLength(3);
	});

	test("a refused acquire excludes the entry and re-walks from the fresh snapshot", () => {
		const effects = fakeEffects({ alwaysRefuse: ["a/1"] });
		const r = reserve({ effects });
		expect(r.index).toBe(1);
		expect(r.lease).toEqual({ id: 0, ref: "b/2" });
		// a/1 probed (refused), b/2 taken — exactly two acquires, no thrash.
		expect(effects.acquireCalls).toEqual(["a/1", "b/2"]);
	});

	test("an unreachable entry is skipped: no acquire is ever spent on it", () => {
		const effects = fakeEffects({ counts: { "a/1": 1 } });
		const r = reserve({ effects, isUsable: (i) => i !== 1 });
		expect(r.index).toBe(2);
		expect(r.lease).toEqual({ id: 0, ref: "c/3" });
		expect(effects.acquireCalls).not.toContain("b/2");
	});

	test("all at cap returns the normalised start with no lease and no acquire attempt", () => {
		// The `inUse` snapshot already shows every cap reached — unlike the old
		// index.ts walk, which probed acquires and ended on the last reachable
		// entry, this short-circuits on pickFreeIndex's own `all-at-cap` rule.
		const effects = fakeEffects({ counts: { "a/1": 1, "b/2": 1, "c/3": 1 } });
		expect(reserve({ start: 4, effects, inUse: { "a/1": 1, "b/2": 1, "c/3": 1 } })).toEqual({ index: 1 });
		expect(effects.acquireCalls).toEqual([]);
	});

	test("every acquire refused returns the normalised start too, with no lease", () => {
		const effects = fakeEffects({ alwaysRefuse: ["a/1", "b/2", "c/3"] });
		expect(reserve({ start: 4, effects })).toEqual({ index: 1 });
		expect(effects.acquireCalls).toHaveLength(3);
	});

	test("an empty chain reserves nothing and never touches the lease store", () => {
		const effects = fakeEffects();
		const r = reserveRoute({ chain: [], start: 0, concurrency: CAP1, inUse: {}, isUsable: () => true, effects });
		expect(r).toEqual({ index: 0 });
		expect(effects.acquireCalls).toEqual([]);
	});

	test("the returned lease is the exact object the successful acquire granted", () => {
		const effects = fakeEffects();
		const r = reserve({ effects });
		expect(effects.granted).toHaveLength(1);
		expect(r.lease).toBe(effects.granted[0]);
	});

	test("a group that filled since the snapshot steers the re-walk, on the contended path only", () => {
		// The initial pick uses the passed-in `{}`: no group member is counted,
		// so a/1 looks free even though b/2 already holds the group's one slot.
		// That acquire is refused, and the re-snapshot shows the group full —
		// b/2 is then capped by the group and skipped.
		const effects = fakeEffects({ alwaysRefuse: ["a/1"], snapshotOverride: { "b/2": 1 } });
		const r = reserve({
			effects,
			concurrency: { ...CAP1, groups: [{ name: "g1", models: ["a/1", "b/2"], max: 1 }] },
		});
		expect(r.index).toBe(2);
		expect(r.lease).toEqual({ id: 0, ref: "c/3" });
		expect(effects.acquireCalls).toEqual(["a/1", "c/3"]);
	});
});
describe("concurrency groups", () => {
	const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }];

	/** Drive `advance` + `applyConcurrency` the way `index.ts` `route()` does. */
	function route(
		reason: RouteReason,
		state: FallbackState | undefined,
		chain: readonly ChainEntry[],
		concurrency: Parameters<typeof applyConcurrency>[0]["concurrency"],
		inUse: Readonly<Record<string, number>>,
	): { index: number; state: FallbackState | undefined; rotate?: { from: number; to: number; blockedBy?: ConcurrencyBlock } } {
		const result = advance({ reason, chainLength: chain.length, state, config: CONFIG });
		if (result.kind !== "route") throw new Error(`expected a route, got ${result.kind}`);
		return applyConcurrency({ reason, chain, result, state, concurrency, inUse });
	}

	test("the user example: groups-only config g1 {A,B} max 4, A at 3 leaves B 1, A at 4 leaves B 0", () => {
		const c = readConcurrency({ groups: [{ name: "g1", models: ["a/A", "b/B"], max: 4 }] });
		const A = { ref: "a/A" } as ChainEntry;
		const B = { ref: "b/B" } as ChainEntry;
		expect(concurrencyBlockFor(B, c, { "a/a": 3, "b/b": 0 })).toBeUndefined();
		expect(concurrencyBlockFor(B, c, { "a/a": 3, "b/b": 1 })?.kind).toBe("group");
		expect(concurrencyBlockFor(B, c, { "a/a": 4, "b/b": 0 })?.kind).toBe("group");
		expect(concurrencyBlockFor(A, c, { "a/a": 4, "b/b": 0 })?.kind).toBe("group");
	});

	test("a member in the chain `ref|level` grammar drops the group, not a phantom member", () => {
		// `|` parses as an ordinary ref but can never match a lease key — a
		// surviving group would be silently looser than configured.
		const c = readConcurrency({ groups: [{ name: "g1", models: ["qwen/x|xhigh", "a/1"], max: 2 }] });
		expect("groups" in c).toBe(false);
	});

	test("a group name's internal control characters are stripped, never forwarded", () => {
		const c = readConcurrency({ groups: [{ name: "g1\nGroups: x", models: ["a/1"], max: 2 }] });
		expect(c.groups?.[0]?.name).toBe("g1 Groups: x");
	});

	test("groupInUse sums its members, and a shared model counts in both groups", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [
				{ name: "g1", models: ["a/1", "b/2"], max: 4 },
				{ name: "g2", models: ["b/2", "c/3"], max: 2 },
			],
		};
		expect(groupInUse(concurrency, { "a/1": 2, "b/2": 3 })).toEqual({ g1: 5, g2: 3 });
		// Every group gets a key, zero when nothing of its members is in use.
		expect(groupInUse(concurrency, {})).toEqual({ g1: 0, g2: 0 });
		// No groups: an empty map, not a key per group.
		expect(groupInUse(DEFAULT_CONCURRENCY, { "a/1": 1 })).toEqual({});
	});

	test("a group is the only cap for a member with no per-model entry", () => {
		const group: ConcurrencyGroup = { name: "g1", models: ["a/1", "b/2"], max: 2 };
		const concurrency: ConcurrencyConfig = { limits: {}, groups: [group] };
		// Neither member has a per-model cap: the own limit is unlimited, so
		// only the group's budget can block them.
		expect(pickFreeIndex({ chain, start: 0, concurrency, inUse: { "a/1": 1, "b/2": 1 } })).toEqual({
			kind: "free",
			index: 2,
			rotated: true,
			blockedBy: { kind: "group", name: "g1", limit: 2, inUse: 2 },
		});
	});

	test("groupsForModel is case-insensitive and keeps configuration order", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [
				{ name: "first", models: ["A/1"], max: 1 },
				{ name: "second", models: ["a/1", "b/2"], max: 2 },
				{ name: "third", models: ["c/3"], max: 1 },
			],
		};
		expect(groupsForModel(concurrency, "a/1")).toEqual(concurrency.groups!.slice(0, 2));
		expect(groupsForModel(concurrency, "c/3")).toEqual([{ name: "third", models: ["c/3"], max: 1 }]);
		expect(groupsForModel(concurrency, "x/9")).toEqual([]);
	});

	test("concurrencyBlockFor: own cap first, then the first full group, then free", () => {
		const concurrency: ConcurrencyConfig = {
			limits: { "a/1": 1 },
			groups: [{ name: "g1", models: ["a/1", "b/2"], max: 2 }],
		};
		// Both full: the own cap wins, whatever the group says.
		expect(concurrencyBlockFor({ ref: "a/1" }, concurrency, { "a/1": 1, "b/2": 1 })).toEqual({ kind: "model", limit: 1 });
		// Room at the own cap, group full: the group is named.
		expect(concurrencyBlockFor({ ref: "b/2" }, concurrency, { "a/1": 1, "b/2": 1 })).toEqual({
			kind: "group",
			name: "g1",
			limit: 2,
			inUse: 2,
		});
		// Room in both: free.
		expect(concurrencyBlockFor({ ref: "b/2" }, concurrency, { "a/1": 1 })).toBeUndefined();
	});

	test("pickFreeIndex rotates past a group-full model that has room at its own cap", () => {
		const concurrency: ConcurrencyConfig = {
			limits: { "a/1": 2 },
			groups: [{ name: "g1", models: ["a/1", "b/2"], max: 2 }],
		};
		// a/1 is 1/2 at its own cap, but the group is 2/2.
		expect(pickFreeIndex({ chain, start: 0, concurrency, inUse: { "a/1": 1, "b/2": 1 } })).toEqual({
			kind: "free",
			index: 2,
			rotated: true,
			blockedBy: { kind: "group", name: "g1", limit: 2, inUse: 2 },
		});
	});

	test("the * default cap is free, but a full group still rotates", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			defaultLimit: 2,
			groups: [{ name: "g1", models: ["a/1", "b/2"], max: 2 }],
		};
		expect(pickFreeIndex({ chain, start: 0, concurrency, inUse: { "a/1": 1, "b/2": 1 } })).toEqual({
			kind: "free",
			index: 2,
			rotated: true,
			blockedBy: { kind: "group", name: "g1", limit: 2, inUse: 2 },
		});
	});

	test("a member in two groups needs room in both", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [
				{ name: "g1", models: ["a/1"], max: 2 },
				{ name: "g2", models: ["a/1", "b/2"], max: 1 },
			],
		};
		// g1 has room; g2 is full through b/2, and a/1 is a g2 member.
		expect(pickFreeIndex({ chain, start: 0, concurrency, inUse: { "b/2": 1 } })).toEqual({
			kind: "free",
			index: 2,
			rotated: true,
			blockedBy: { kind: "group", name: "g2", limit: 1, inUse: 1 },
		});
	});

	test("a group naming a model outside the chain does not move the walk", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [{ name: "g1", models: ["x/9", "a/1"], max: 2 }],
		};
		// x/9 is not a chain entry: with no leases the group has room and the
		// walk stays put.
		expect(pickFreeIndex({ chain, start: 0, concurrency, inUse: {} })).toEqual({ kind: "free", index: 0, rotated: false });
		// A lease on the off-chain member counts against the shared budget.
		expect(pickFreeIndex({ chain, start: 0, concurrency, inUse: { "x/9": 2 } })).toEqual({
			kind: "free",
			index: 1,
			rotated: true,
			blockedBy: { kind: "group", name: "g1", limit: 2, inUse: 2 },
		});
	});

	test("every entry group-blocked: all-at-cap at the start index, no rotate, no blockedBy", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [{ name: "g1", models: ["a/1", "b/2", "c/3"], max: 2 }],
		};
		expect(pickFreeIndex({ chain, start: 1, concurrency, inUse: { "a/1": 1, "b/2": 1 } })).toEqual({
			kind: "all-at-cap",
			index: 1,
		});
	});

	test("a full group rotates to the next model with group room, naming the group", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [{ name: "g1", models: ["a/1", "b/2"], max: 2 }],
		};
		const d = route("user", undefined, chain, concurrency, { "a/1": 1, "b/2": 1 });
		expect(d.index).toBe(2);
		expect(d.rotate).toEqual({ from: 0, to: 2, blockedBy: { kind: "group", name: "g1", limit: 2, inUse: 2 } });
		expect(d.state?.sticky).toBe(2);
	});

	test("the notice carries the group name, the shared count, and verbatim text", () => {
		// `timeout/503` is a deliberate pin: a group name is user-authored
		// settings text, and this line is a status line, not an error — so the
		// name goes in verbatim, retry keywords and all.
		const line = describeConcurrencyHop({ ref: "a/1" }, { ref: "c/3" }, { kind: "group", name: "timeout/503", limit: 4, inUse: 3 });
		expect(line).toContain("timeout/503");
		expect(line).toContain("(3/4)");
		expect(line).toContain("routing to c/3");
	});

	test("a group-capped sticky model rotates and re-stickies", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [{ name: "g1", models: ["a/1", "b/2"], max: 1 }],
		};
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		// The held b/2 is group-blocked (a/1 fills g1): rotate from it.
		const d = route("continuation", held, chain, concurrency, { "a/1": 1 });
		expect(d.index).toBe(2);
		expect(d.rotate).toEqual({ from: 1, to: 2, blockedBy: { kind: "group", name: "g1", limit: 1, inUse: 1 } });
		expect(d.state?.sticky).toBe(2);
	});

	test("every group-blocked entry routes to the advance index over the cap, sticky cleared", () => {
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [{ name: "g1", models: ["a/1", "b/2", "c/3"], max: 1 }],
		};
		const held: FallbackState = { index: 1, cycles: 0, probes: 0, home: 0, probing: false, sticky: 1 };
		const d = route("continuation", held, chain, concurrency, { "a/1": 1, "b/2": 1 });
		expect(d.index).toBe(0);
		expect(d.state && "sticky" in d.state).toBe(false);
		expect(d.rotate).toBeUndefined();
	});

	test("six rotation hops over a group-saturated chain: the budget stays byte-identical to advance() alone", () => {
		const config: FallbackConfig = { maxCycles: 2, maxProbes: 2 };
		// One single-member group per model: group saturation is per-model
		// saturation, so every step caps exactly the model `advance` aims at
		// and rotates one position forward — six rotation hops, then
		// exhaustion.
		const concurrency: ConcurrencyConfig = {
			limits: {},
			groups: [
				{ name: "ga", models: ["a/1"], max: 1 },
				{ name: "gb", models: ["b/2"], max: 1 },
				{ name: "gc", models: ["c/3"], max: 1 },
			],
		};
		const target = ["a/1", "c/3", "b/2", "a/1", "c/3", "b/2"];

		let withCaps: FallbackState | undefined;
		let plain: FallbackState | undefined;
		let hops = 0;
		for (let step = 0; step < 10; step++) {
			const reason: RouteReason = step === 0 ? "user" : "retry";
			const plainResult = advance({ reason, chainLength: chain.length, state: plain, config });
			const capsResult = advance({ reason, chainLength: chain.length, state: withCaps, config });
			if (plainResult.kind !== "route" || capsResult.kind !== "route") {
				expect(plainResult.kind).toBe("exhausted");
				expect(capsResult.kind).toBe("exhausted");
				expect((plainResult as { cycles: number }).cycles).toBe((capsResult as { cycles: number }).cycles);
				break;
			}
			const decision = applyConcurrency({
				reason,
				chain,
				result: capsResult,
				state: withCaps,
				concurrency,
				inUse: { [target[step]!]: 1 },
			});
			expect(decision.state).toBeDefined();
			const s = decision.state!;
			const p = capsResult.state ?? withCaps ?? initialState(); // the state `advance` effectively set
			// A rotation touches nothing of the budget.
			expect([s.cycles, s.probes, s.home, s.probing, s.forced]).toEqual([p.cycles, p.probes, p.home, p.probing, p.forced]);
			expect(decision.rotate).toBeDefined(); // every step rotates
			hops += 1;
			withCaps = { ...s, index: decision.index };
			plain = { ...(plainResult.state ?? initialState()), index: plainResult.index };
		}
		expect(hops).toBe(6);
	});
});
describe("sanitizeModelRef", () => {
	// Found by attacking describeExhaustion after the provider-error path was
	// already sealed: chain entries are printed verbatim, so a model NAME
	// containing a retry keyword made the exhaustion message retryable and pi
	// lapped forever. The names in this repo are all safe, which is exactly why
	// this would have gone unnoticed until someone added one that was not.
	test("leaves an ordinary reference untouched", () => {
		expect(sanitizeModelRef("qwen/qwen3.8-27b")).toBe("qwen/qwen3.8-27b");
		expect(sanitizeModelRef("anthropic/claude-opus-5")).toBe("anthropic/claude-opus-5");
	});

	test("breaks a retry keyword without hiding a character", () => {
		const out = sanitizeModelRef("timeout/model");
		expect(out).not.toBe("timeout/model");
		// Still readable: every original character is present, in order.
		expect(out.replace(/\u00b7/g, "")).toBe("timeout/model");
	});

	test("breaks a digit run as a RAW substring, not on a word boundary", () => {
		// This test used `/\b503\b/` and gave false assurance: pi matches its status
		// atoms as raw substrings with no word boundary
		// (`buildProviderErrorPattern(["429","500",…])`), so a tail like the `520`
		// inside `2·0250520` matched while `\b` said it did not. Found by review.
		for (const [ref, forbidden] of [
			["503/z", "503"],
			["anthropic/claude-4-sonnet-20250520", "520"],
			["anthropic/claude-4-opus-20250429", "429"],
			["x/model-20250503", "503"],
			["x/model-20250524", "524"],
			["gpt-4-0500", "500"],
			["v2524", "524"],
		] as const) {
			const out = sanitizeModelRef(ref);
			expect(out.includes(forbidden)).toBe(false);
			// Every original character survives, in order, so the name stays legible.
			expect(out.replace(/\u00b7/g, "")).toBe(ref);
		}
	});

	test("no digit run longer than two survives, which is what makes it safe", () => {
		// Every numeric atom pi matches is exactly three digits (pinned below), so a
		// maximum run of two cannot contain one. This is the invariant; the specific
		// refs above are examples of it.
		for (const ref of [
			"a/20250520",
			"a/999999999999",
			"a/1234567890",
			"503504520524/x",
		]) {
			for (const run of sanitizeModelRef(ref).match(/\d+/g) ?? []) {
				expect(run.length).toBeLessThanOrEqual(2);
			}
		}
	});

	test("leaves a short digit run alone, so real model ids stay readable", () => {
		// One- and two-digit runs cannot contain a three-digit atom, so breaking
		// them would cost readability for no safety.
		for (const ref of [
			"qwen/qwen3.8-27b",
			"anthropic/claude-opus-5",
			"openai/gpt-5.6-sol",
			"claude-haiku-4.5",
			"deepseek/deepseek-v4-flash",
		]) {
			expect(sanitizeModelRef(ref)).toBe(ref);
		}
	});

	test("handles an overlapping keyword without double-breaking", () => {
		// `connection` contains `connect`: longest-first ordering must win.
		const out = sanitizeModelRef("connection-error/x");
		expect(out.replace(/\u00b7/g, "")).toBe("connection-error/x");
	});
});

describe("spellNumber", () => {
	test("spells small counts", () => {
		expect(spellNumber(0)).toBe("zero");
		expect(spellNumber(1)).toBe("one");
		expect(spellNumber(10)).toBe("ten");
	});

	test("breaks a large count as a raw substring, at any digit length", () => {
		// Same false-assurance bug as above: `\b503\b` passed while `1·429` leaked.
		for (const [n, forbidden] of [
			[503, "503"],
			[429, "429"],
			[1429, "429"],
			[1503, "503"],
			[2500, "500"],
			[10503, "503"],
			[99504, "504"],
		] as const) {
			const out = spellNumber(n);
			expect(out.includes(forbidden)).toBe(false);
			expect(out.replace(/\u00b7/g, "")).toBe(String(n));
		}
	});

	test("leaves a two-digit count alone", () => {
		expect(spellNumber(42)).toBe("42");
	});
});

describe("a hostile chain cannot make exhaustion retryable", () => {
	// The regression suite for the attack above, asserted against pi's real
	// classifier. Every one of these refs produced a RETRYABLE exhaustion
	// message before `sanitizeModelRef` existed.
	const hostile = [
		"timeout/model",
		"connection-error/x",
		"overloaded/y",
		"503/z",
		"provider/returned-error",
		"rate-limit/model",
		"terminated/v",
		"x/ENOTFOUND",
		"x/EAI_AGAIN",
		"x/ResourceExhausted",
		"stream/ended-without",
		"http2/no-response",
		"a/socket-hang-up",
		"x/you-can-retry-your-request",
		"network/err",
		"internal/server-error",
		"service/unavailable",
		"too-many-requests/m",
	];

	for (const ref of hostile) {
		test(`terminal with a chain entry named ${ref}`, () => {
			const chain = parseChain([ref, "ok/model"]);
			expect(chain.length).toBeGreaterThan(0);
			const errorMessage = describeExhaustion(chain, 2, "Connection error.");
			expect(
				isRetryableAssistantError({
					role: "assistant",
					stopReason: "error",
					errorMessage,
				} as never),
			).toBe(false);
		});
	}

	test("a cycle count that looks like a status code is still terminal", () => {
		for (const cycles of [429, 500, 503, 504, 520, 524]) {
			const errorMessage = describeExhaustion([{ ref: "a/1" }], cycles, "Flurble");
			expect(
				isRetryableAssistantError({
					role: "assistant",
					stopReason: "error",
					errorMessage,
				} as never),
			).toBe(false);
		}
	});

	test("a hostile ref with a pinned level is still terminal", () => {
		// The hostile-ref loop and the pinned-level loop each cover one half of
		// `sanitizeModelRef(formatEntry(e))`; this covers the composition, where a
		// keyword could in principle straddle the ref → annotation boundary.
		const chain = parseChain([{ model: "timeout/model", thinking: "high" }, "ok/model"]);
		expect(chain.length).toBe(2);
		const errorMessage = describeExhaustion(chain, 2, "Connection error.");
		expect(
			isRetryableAssistantError({
				role: "assistant",
				stopReason: "error",
				errorMessage,
			} as never),
		).toBe(false);
	});
});

describe("describeNoneAvailable", () => {
	test("names every entry and says what to fix", () => {
		const text = describeNoneAvailable([{ ref: "nope/a" }, { ref: "nope/b" }]);
		expect(text).toContain("nope/a");
		expect(text).toContain("nope/b");
		expect(text).toContain("settings.modelFallback.chain");
		// Distinct from exhaustion: nothing was tried, so waiting will not help.
		expect(text).not.toContain("cycle");
	});

	test("shows a pinned level beside its model", () => {
		const text = describeNoneAvailable([{ ref: "a/1", thinking: "max" }, { ref: "nope/b" }]);
		expect(text).toContain("a/1 (thinking: max)");
		expect(text).toContain("nope/b");
	});

	test("is never retryable, even for a hostile model name", () => {
		// This path was an inline template in index.ts and was retryable for 6 of
		// these 7 refs. Same vector as describeExhaustion, same fix, own test.
		for (const ref of [
			"timeout/m",
			"503/z",
			"connection/x",
			"overloaded/y",
			"x/ENOTFOUND",
			"rate-limit/a",
			"terminated/b",
		]) {
			const errorMessage = describeNoneAvailable(parseChain([ref, "ok/m"]));
			expect(
				isRetryableAssistantError({
					role: "assistant",
					stopReason: "error",
					errorMessage,
				} as never),
			).toBe(false);
		}
	});
});

describe("the premise that makes pair-chunking safe", () => {
	// `breakDigitRuns` leaves runs of two digits alone. That is only safe while
	// every numeric atom pi matches on is three digits long. Rather than trusting
	// that, this derives the atoms from pi's own regex SOURCE, so a future pi that
	// adds a 2-digit or 4-digit numeric atom fails here instead of silently making
	// exhaustion retryable again.
	test("every numeric atom in pi's retryable pattern is exactly three digits", async () => {
		// The copy the `@earendil-works/pi-ai` import at the top of this file
		// resolves to — the same walk-up from the importing file — not the global
		// bun install, which is a different pi-ai (1.10.0, 2-digit atoms 73/60
		// against this repo's 1.2.0). An unresolvable source makes the invariant
		// unprovable: fail rather than skip.
		let source: string;
		try {
			source = await readFile(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/utils/retry")), "utf8");
		} catch {
			throw new Error("@earendil-works/pi-ai/utils/retry is not resolvable from this file");
		}
		const block = source
			.split("RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([")[1]
			?.split("]);")[0];
		expect(block).toBeDefined();
		const atoms = [...(block ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
		expect(atoms.length).toBeGreaterThan(20);

		const digitRuns = atoms.flatMap((a) => a.match(/\d+/g) ?? []);
		expect(digitRuns.length).toBeGreaterThan(0);
		for (const run of digitRuns) {
			// `http2` contributes a 1-digit run, which no chunking can or need split;
			// everything else must be 3, the status codes.
			expect([1, 3]).toContain(run.length);
		}
		// And the pure-number atoms specifically: all exactly three digits.
		for (const atom of atoms.filter((a) => /^\d+$/.test(a))) {
			expect(atom.length).toBe(3);
		}
	});

	test("a two-digit run cannot contain any numeric atom pi matches", () => {
		// The actual logical step: pairs are safe because no 3-char needle fits in
		// a 2-char haystack. Asserted directly against the real classifier.
		for (const code of ["429", "500", "502", "503", "504", "520", "524"]) {
			for (let a = 0; a < 100; a++) {
				const pair = String(a).padStart(2, "0");
				expect(pair.includes(code)).toBe(false);
			}
		}
	});
});

describe("VIRTUAL_MODEL_API", () => {
	// `resolve()` must be able to tell a virtual catalogue entry from a physical
	// one: `getAvailable()` includes virtual models and a keyless virtual provider
	// self-resolves auth, so without this filter a chain entry naming
	// `fallback/auto` resolved to the router itself and pi then failed EVERY
	// request with "routed to fallback/auto, which is not a physical model".
	// Measured as a dead session before the filter existed.
	//
	// pi does not export the constant, so it is duplicated here; this reads the
	// literal back out of pi's own source so the copy cannot drift silently.
	test("matches the literal in pi's virtual-models.js", async () => {
		const file = join(
			homedir(),
			".bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js",
		);
		let source: string;
		try {
			source = await readFile(file, "utf8");
		} catch {
			return; // Not part of this repo; skip rather than fail on a fresh clone.
		}
		const match = source.match(/VIRTUAL_MODEL_API = "([^"]+)"/);
		expect(match).not.toBeNull();
		expect(VIRTUAL_MODEL_API).toBe(match![1]);
	});

	test("is the api of an entry the router must never return", () => {
		// Documents the contract rather than the value: a model whose api is this
		// is not routable, which is the whole reason resolve() filters on it.
		expect(VIRTUAL_MODEL_API).not.toBe("");
		expect(typeof VIRTUAL_MODEL_API).toBe("string");
	});
});

describe("isGatewayUpstreamFailure", () => {
	const litellm400 =
		'400: {"message":"litellm.BadRequestError: OpenAIException - Upstream request failed. Received Model Group=anthropic/claude-opus-5.5\\nAvailable Model Group Fallbacks=None","type":"api_error","param":null,"code":"400"}';

	test("matches the real LiteLLM gateway 400", () => {
		// The exact text that killed live subagents: pi's classifier does not
		// match it, so this is the pattern the whole recovery path hangs on.
		expect(isGatewayUpstreamFailure(litellm400)).toBe(true);
	});

	test("matches the phrasing variants, case-insensitively", () => {
		expect(isGatewayUpstreamFailure("Upstream request failed.")).toBe(true);
		expect(isGatewayUpstreamFailure("upstream-request failed")).toBe(true);
		expect(isGatewayUpstreamFailure("UPSTREAM REQUEST FAILED")).toBe(true);
		expect(isGatewayUpstreamFailure("upstream failed")).toBe(true);
		expect(isGatewayUpstreamFailure("500: Upstream Request Failed after 3 tries")).toBe(true);
	});

	test("does not match genuine client-side 400s", () => {
		// Hopping cannot fix these: a different model fails the same way.
		expect(isGatewayUpstreamFailure('400: {"message":"context_length_exceeded"}')).toBe(false);
		expect(isGatewayUpstreamFailure("401: invalid api key")).toBe(false);
		expect(isGatewayUpstreamFailure("400: bad request")).toBe(false);
		expect(isGatewayUpstreamFailure("422: malformed tool call arguments")).toBe(false);
		expect(isGatewayUpstreamFailure("")).toBe(false);
	});

	test("the pattern is exported for callers that need the raw match", () => {
		expect(typeof GATEWAY_UPSTREAM_FAILURE_PATTERN.test).toBe("function");
		expect(GATEWAY_UPSTREAM_FAILURE_PATTERN.test("upstream request failed")).toBe(true);
	});
});

describe("readVirtualModelState", () => {
	const state = (s: FallbackState) => ({
		type: "custom" as const,
		customType: "pi.virtual-model-state",
		data: { provider: "fallback", modelId: "auto", state: s },
	});

	test("returns the state of the LAST matching entry", () => {
		const entries = [
			state({ index: 0, cycles: 0, probes: 0, home: 0, probing: false }),
			{ type: "custom", customType: "other", data: { provider: "fallback", modelId: "auto", state: "noise" } },
			state({ index: 1, cycles: 2, probes: 0, home: 1, probing: false }),
		];
		expect(readVirtualModelState<FallbackState>(entries, "fallback", "auto")).toEqual({
			index: 1,
			cycles: 2,
			probes: 0,
			home: 1,
			probing: false,
		});
	});

	test("ignores entries for other providers or model ids", () => {
		const entries = [
			{ type: "custom", customType: "pi.virtual-model-state", data: { provider: "other", modelId: "auto", state: { index: 9 } } },
			{ type: "custom", customType: "pi.virtual-model-state", data: { provider: "fallback", modelId: "other", state: { index: 8 } } },
		];
		expect(readVirtualModelState(entries, "fallback", "auto")).toBeUndefined();
	});

	test("returns undefined when no entry matches (fresh branch)", () => {
		expect(readVirtualModelState([], "fallback", "auto")).toBeUndefined();
		expect(
			readVirtualModelState([{ type: "message", message: { role: "user" } } as never], "fallback", "auto"),
		).toBeUndefined();
	});
});

describe("upstreamHop", () => {
	test("is advance's retry step, plus the forced marker", () => {
		// Same target, laps and probe accounting as pi's own retry would get.
		for (const state of [
			undefined,
			{ index: 1, cycles: 0, probes: 1, home: 0, probing: true },
			{ index: 2, cycles: 3, probes: 0, home: 0, probing: false },
		]) {
			const res = upstreamHop({ state, chainLength: 3, config: CONFIG });
			const retry = advance({ reason: "retry", chainLength: 3, state, config: CONFIG });
			expect(res.kind).toBe("hop");
			if (res.kind === "hop" && retry.kind === "route") {
				expect(res.state).toEqual({ ...retry.state!, forced: true });
			}
		}
	});

	test("a fresh state hops 0 -> 1 without moving home", () => {
		const res = upstreamHop({ state: undefined, chainLength: 3, config: CONFIG });
		expect(res).toEqual({
			kind: "hop",
			state: { index: 1, cycles: 0, probes: 0, home: 0, probing: false, forced: true },
		});
	});

	test("a wrap counts a cycle", () => {
		const res = upstreamHop({
			state: { index: 2, cycles: 0, probes: 0, home: 0, probing: false },
			chainLength: 3,
			config: CONFIG,
		});
		expect(res.kind === "hop" && res.state.index === 0 && res.state.cycles === 1).toBe(true);
	});

	test("exhausts when the cycle budget is spent, with advance's cycle count", () => {
		const res = upstreamHop({
			state: { index: 2, cycles: CONFIG.maxCycles - 1, probes: 0, home: 0, probing: false },
			chainLength: 3,
			config: CONFIG,
		});
		expect(res).toEqual({ kind: "exhausted", cycles: CONFIG.maxCycles });
	});

	test("a single-model chain is a noop: nowhere to hop", () => {
		// A pinned one-entry chain registers the router for its level, not for hops.
		expect(upstreamHop({ state: initialState(), chainLength: 1, config: CONFIG }).kind).toBe("noop");
		expect(upstreamHop({ state: undefined, chainLength: 1, config: CONFIG }).kind).toBe("noop");
	});
});

describe("forced continuation (upstreamHop -> the request pi forces)", () => {
	const hopThen = (state: FallbackState | undefined, chainLength = 3) => {
		const hop = upstreamHop({ state, chainLength, config: CONFIG });
		if (hop.kind !== "hop") throw new Error(`expected a hop, got ${hop.kind}`);
		return advance({ reason: "continuation", chainLength, state: hop.state, config: CONFIG });
	};

	test("routes to the hop target, not back to home", () => {
		const res = hopThen(undefined);
		expect(res.kind).toBe("route");
		if (res.kind === "route") expect(res.index).toBe(1);
	});

	test("consumes the marker and keeps the lap count", () => {
		const res = hopThen({ index: 2, cycles: 0, probes: 0, home: 0, probing: false });
		expect(res.kind).toBe("route");
		if (res.kind === "route") {
			expect(res.index).toBe(0);
			expect(res.state).toEqual({ index: 0, cycles: 1, probes: 0, home: 0, probing: false });
		}
	});

	test("a burst of all-upstream failures exhausts within maxCycles laps", () => {
		// Every model fails upstream: boundary hop, forced continuation, fail, ...
		// Before `forced`, the continuation zeroed `cycles` and this never ended.
		for (const chainLength of [2, 3, 4]) {
			for (const maxCycles of [1, 2, 3, 10]) {
				const config = { maxCycles, maxProbes: 2 };
				let state: FallbackState | undefined;
				let failures = 0;
				for (;;) {
					failures += 1; // the request at `state` failed upstream
					const hop = upstreamHop({ state, chainLength, config });
					if (hop.kind !== "hop") break;
					const next = advance({ reason: "continuation", chainLength, state: hop.state, config });
					if (next.kind !== "route") throw new Error("continuation cannot exhaust");
					state = next.state ?? hop.state;
					if (failures > 1000) throw new Error("unbounded burst");
				}
				expect(failures).toBe(requiredPhysicalRetries(chainLength, maxCycles));
			}
		}
	});

	test("after the forced request succeeds, work hands back to the primary", () => {
		const forced = hopThen(undefined);
		if (forced.kind !== "route") throw new Error("expected a route");
		const after = advance({ reason: "continuation", chainLength: 3, state: forced.state, config: CONFIG });
		expect(after.kind === "route" && after.index === 0).toBe(true);
	});

	test("a state without the marker keeps the ordinary continuation meaning", () => {
		const res = advance({
			reason: "continuation",
			chainLength: 3,
			state: { index: 1, cycles: 2, probes: 0, home: 0, probing: false },
			config: CONFIG,
		});
		expect(res.kind === "route" && res.index === 0).toBe(true);
	});
});

describe("VIRTUAL_MODEL_STATE_CUSTOM_TYPE", () => {
	test("matches pi's exported VIRTUAL_MODEL_STATE_ENTRY", async () => {
		const pi = await import("@earendil-works/pi-coding-agent");
		expect(VIRTUAL_MODEL_STATE_CUSTOM_TYPE).toBe(pi.VIRTUAL_MODEL_STATE_ENTRY);
	});
});

describe("the boundary never hops on this module's own errors", () => {
	const upstream400 = '400: {"message":"Upstream request failed. Received Model Group=x"}';
	test("exhaustion and unreachable messages are not gateway-upstream failures", () => {
		for (const refs of [
			["a/1", "b/2"],
			["upstream-failed/x", "upstream/request-failed", "timeout/model"],
		]) {
			const chain = parseChain(refs);
			for (const last of [undefined, upstream400, "upstream request failed"]) {
				expect(isGatewayUpstreamFailure(describeExhaustion(chain, 3, last))).toBe(false);
			}
			expect(isGatewayUpstreamFailure(describeNoneAvailable(chain))).toBe(false);
		}
		expect(isGatewayUpstreamFailure(describeUpstreamExhausted(4))).toBe(false);
	});
});

describe("upstreamRecovery", () => {
	const chain = parseChain(["a/1", "b/2", "c/3"]);
	const user = { role: "user" };
	const failed = (errorMessage: string) => ({ role: "assistant", stopReason: "error", errorMessage });
	const upstream = failed("400: Upstream request failed. Received Model Group=a/1");
	const run = (messages: { role: string; stopReason?: string; errorMessage?: string }[], state?: FallbackState) =>
		upstreamRecovery({ messages, state, chain, config: CONFIG });

	test("hops on a gateway-upstream failure, naming from and to", () => {
		const res = run([user, upstream]);
		expect(res).toEqual({
			kind: "hop",
			state: { index: 1, cycles: 0, probes: 0, home: 0, probing: false, forced: true },
			from: chain[0],
			to: chain[1],
			wrapped: false,
		});
	});

	test("only the most recent assistant counts", () => {
		// An older retained 400 is not this run's failure.
		expect(run([user, upstream, user, { role: "assistant", stopReason: "stop" }]).kind).toBe("settle");
		expect(run([user, upstream, user, failed("401: invalid api key")]).kind).toBe("settle");
		// Trailing non-assistant messages do not hide the failure.
		expect(run([user, upstream, { role: "custom" }]).kind).toBe("hop");
	});

	test("settles on other errors, no assistant, and a one-model chain", () => {
		expect(run([user, failed("400: bad request")]).kind).toBe("settle");
		expect(run([user]).kind).toBe("settle");
		expect(run([]).kind).toBe("settle");
		expect(
			upstreamRecovery({ messages: [user, upstream], state: undefined, chain: parseChain(["a/1"]), config: CONFIG }).kind,
		).toBe("settle");
	});

	test("reports a wrap and exhaustion", () => {
		const wrap = run([user, upstream], { index: 2, cycles: 0, probes: 0, home: 0, probing: false });
		expect(wrap.kind === "hop" && wrap.wrapped && wrap.from === chain[2] && wrap.to === chain[0]).toBe(true);
		const spent = run([user, upstream], { index: 2, cycles: CONFIG.maxCycles - 1, probes: 0, home: 0, probing: false });
		expect(spent).toEqual({ kind: "exhausted", cycles: CONFIG.maxCycles });
	});
});

describe("upstreamDelayMs", () => {
	test("a hop to an untried model is immediate", () => {
		expect(upstreamDelayMs(2000, 0, false)).toBe(0);
		expect(upstreamDelayMs(2000, 5, false)).toBe(0);
	});
	test("a wrap backs off like pi's retry, capped", () => {
		expect(upstreamDelayMs(2000, 1, true)).toBe(2000);
		expect(upstreamDelayMs(2000, 2, true)).toBe(4000);
		expect(upstreamDelayMs(2000, 3, true)).toBe(8000);
		expect(upstreamDelayMs(2000, 10, true)).toBe(MAX_UPSTREAM_DELAY_MS);
		expect(upstreamDelayMs(2000, 5000, true)).toBe(MAX_UPSTREAM_DELAY_MS);
	});
	test("a non-positive or missing base disables the delay", () => {
		expect(upstreamDelayMs(0, 3, true)).toBe(0);
		expect(upstreamDelayMs(-1, 3, true)).toBe(0);
		expect(upstreamDelayMs(Number.NaN, 3, true)).toBe(0);
	});
});

describe("describeUpstreamHop", () => {
	test("addresses the model and tells it to continue", () => {
		const text = describeUpstreamHop({ ref: "a/1" }, { ref: "b/2", thinking: "high" });
		expect(text).toContain("a/1");
		expect(text).toContain("b/2");
		expect(text).toContain("continue the task");
		expect(text).not.toContain("thinking"); // identity only, as in the ref
	});
});

// ---------------------------------------------------------------------------
// index.ts — router registration
// ---------------------------------------------------------------------------

describe("planRegistration", () => {
	const plan = (settings: unknown, envValue: string | undefined) => planRegistration({ settings, envValue });

	test("a non-empty env chain registers even when settings say enabled:false", () => {
		const result = plan({ enabled: false, chain: ["a/1", "b/2"] }, "openai/x|high,qwen/y");
		expect(result).toEqual({
			register: true,
			chain: [{ ref: "openai/x", thinking: "high" }, { ref: "qwen/y" }],
			source: "environment",
		});
	});

	test("an env chain wins over a valid settings chain", () => {
		const result = plan({ chain: ["a/1", "b/2"] }, "c/3,d/4");
		expect(result.source).toBe("environment");
		expect(result.chain).toEqual([{ ref: "c/3" }, { ref: "d/4" }]);
	});

	test("a single unpinned env entry registers: the parent launched this process on the router", () => {
		expect(plan(undefined, "qwen/y")).toEqual({ register: true, chain: [{ ref: "qwen/y" }], source: "environment" });
	});

	test("an unparseable env value warns and falls back to a valid settings chain", () => {
		const result = plan({ chain: ["a/1", "b/2"] }, "a/1:high");
		expect(result.register).toBe(true);
		expect(result.source).toBe("settings");
		expect(result.chain).toEqual([{ ref: "a/1" }, { ref: "b/2" }]);
		expect(result.warning).toBe(
			`model-fallback: ${CHAIN_ENV} is set to "a/1:high" but no entry parses; falling back to the settings.json chain`,
		);
	});

	test("an unparseable env value with no settings chain warns that nothing registers", () => {
		const result = plan(undefined, "a:b, /c");
		expect(result).toEqual({
			register: false,
			chain: [],
			source: "none",
			warning: `model-fallback: ${CHAIN_ENV} is set to "a:b, /c" but no entry parses; the router registers nothing`,
		});
	});

	test("an empty but set env value warns too: set is not the same as unset", () => {
		expect(plan(undefined, "").warning).toContain("the router registers nothing");
	});

	test("a malformed env value warns about the settings chain even when the switch is off", () => {
		// Exactly the load path's wording: the warning reads the settings chain
		// whether or not `enabled: false` then stops registration.
		const result = plan({ enabled: false, chain: ["a/1", "b/2"] }, "x:y");
		expect(result.register).toBe(false);
		expect(result.warning).toContain("falling back to the settings.json chain");
	});

	test("enabled:false with no env chain registers nothing", () => {
		expect(plan({ enabled: false, chain: ["a/1", "b/2"] }, undefined)).toEqual({
			register: false,
			chain: [],
			source: "none",
		});
	});

	test("a settings singleton without a pin registers nothing", () => {
		const result = plan({ chain: ["a/1"] }, undefined);
		expect(result.register).toBe(false);
		expect(result.chain).toEqual([]);
		expect(result.warning).toBeUndefined();
	});

	test("a pinned settings singleton registers", () => {
		expect(plan({ chain: [{ model: "a/1", thinking: "low" }] }, undefined)).toEqual({
			register: true,
			chain: [{ ref: "a/1", thinking: "low" }],
			source: "settings",
		});
	});

	test("a two-entry settings chain registers, bare-array form included", () => {
		expect(plan({ chain: ["a/1", "b/2"] }, undefined).register).toBe(true);
		expect(plan(["a/1", "b/2"], undefined)).toEqual({
			register: true,
			chain: [{ ref: "a/1" }, { ref: "b/2" }],
			source: "settings",
		});
	});

	test("no env and no settings registers nothing, from no source", () => {
		expect(plan(undefined, undefined)).toEqual({ register: false, chain: [], source: "none" });
		expect(plan({}, undefined)).toEqual({ register: false, chain: [], source: "none" });
	});

	test("both sources keep their parser's dedup: first occurrence wins, case-insensitively", () => {
		expect(plan(undefined, "a/1|high,A/1,b/2").chain).toEqual([{ ref: "a/1", thinking: "high" }, { ref: "b/2" }]);
		expect(plan({ chain: ["a/1", { model: "A/1", thinking: "low" }, "b/2"] }, undefined).chain).toEqual([
			{ ref: "a/1" },
			{ ref: "b/2" },
		]);
	});

	test("the warning names the env var the caller passes", () => {
		expect(planRegistration({ settings: undefined, envValue: "x:y", envName: "OTHER" }).warning).toContain(
			'OTHER is set to "x:y"',
		);
	});
	test("a settings chain with a | string warns about the dropped entry", () => {
		const result = planRegistration({ settings: { chain: ["a/1", "x/y|high", "b/2"] }, envValue: undefined });
		expect(result.register).toBe(true);
		expect(result.chain).toEqual([{ ref: "a/1" }, { ref: "b/2" }]);
		expect(result.warning).toContain("x/y|high");
		expect(result.warning).toContain("dropped 1 entry");
	});

	test("the env pin form still works and warns nothing", () => {
		expect(planRegistration({ settings: undefined, envValue: "qwen/qwen3.8-flash-next|xhigh" })).toEqual({
			register: true,
			chain: [{ ref: "qwen/qwen3.8-flash-next", thinking: "xhigh" }],
			source: "environment",
		});
	});

	test("when the env chain wins, settings drops stay silent", () => {
		expect(planRegistration({ settings: { chain: ["x|high"] }, envValue: "a/1" }).warning).toBeUndefined();
	});

	test("a non-array chain key warns that it must be an array", () => {
		const result = planRegistration({ settings: { chain: "a/1" }, envValue: undefined });
		expect(result.register).toBe(false);
		expect(result.warning).toBe("model-fallback: settings.json modelFallback.chain must be an array");
	});

	test("an absent chain key stays silent; a non-array chain is silent when env wins or disabled", () => {
		expect(planRegistration({ settings: {}, envValue: undefined }).warning).toBeUndefined();
		expect(planRegistration({ settings: { chain: "a/1" }, envValue: "b/2" }).warning).toBeUndefined();
		expect(planRegistration({ settings: { chain: "a/1", enabled: false }, envValue: undefined }).warning).toBeUndefined();
	});

	test("a partially malformed env chain warns once, naming exactly the bad tokens", () => {
		expect(
			planRegistration({ settings: undefined, envValue: "a/1|high,bogus:tok,b/2", envName: "OTHER" }).warning,
		).toBe(`model-fallback: OTHER dropped 1 entry: "bogus:tok" (not a model reference)`);
	});

	test("the partial-drop warning is one line naming every bad token", () => {
		// The `:high` suffix is what makes these two unusable — a bare `bad1` is a
		// reference pi resolves on its own (see `parseModelRef`), so it registers
		// instead of dropping.
		const { warning } = plan(undefined, "a/1,bad1:high b/2 bad2:high");
		expect(warning).toBeDefined();
		expect(warning).not.toContain("\n");
		expect(warning).toContain("dropped 2 entries:");
		expect(warning).toContain("bad1");
		expect(warning).toContain("bad2");
		expect(warning).not.toContain("a/1");
		expect(warning).not.toContain("b/2");
	});

	test("survivors still register while the dropped tokens are named", () => {
		expect(plan(undefined, "a/1,bogus:tok,b/2")).toEqual({
			register: true,
			chain: [{ ref: "a/1" }, { ref: "b/2" }],
			source: "environment",
			warning: `model-fallback: ${CHAIN_ENV} dropped 1 entry: "bogus:tok" (not a model reference)`,
		});
	});

	test("a wholly-bad env value keeps the total-failure message and does not also report drops", () => {
		const { warning } = plan(undefined, "a:b, /c");
		expect(warning).toContain("but no entry parses");
		expect(warning).not.toContain("dropped");
	});

	test("settings drops stay silent even when the env chain only partly parsed", () => {
		const { warning } = planRegistration({ settings: { chain: ["x|high"] }, envValue: "a/1,bogus:tok" });
		expect(warning).toContain("bogus");
		expect(warning).not.toContain("settings.json");
	});

	test("a fully valid env chain warns nothing, pins and all", () => {
		expect(plan(undefined, "a/1|high,b/2  c/3")).toEqual({
			register: true,
			chain: [{ ref: "a/1", thinking: "high" }, { ref: "b/2" }, { ref: "c/3" }],
			source: "environment",
		});
		expect(plan(undefined, "a/1, ,b/2").warning).toBeUndefined();
	});
});

describe("index.ts registration", () => {
	let importCounter = 0;

	/**
	 * Drive the extension factory against one settings.json and one env chain,
	 * returning the virtual model it registered (or undefined when it
	 * registered nothing). Each call gets a fresh module instance.
	 */
	async function registeredModel(
		settings: Record<string, unknown> | null,
		envChain: string | undefined,
	): Promise<{ provider: string; id: string } | undefined> {
		const dir = mkdtempSync(join(tmpdir(), "model-fallback-"));
		if (settings) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings), "utf-8");
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		const originalEnvChain = process.env[CHAIN_ENV];
		process.env.PI_CODING_AGENT_DIR = dir;
		if (envChain === undefined) delete process.env[CHAIN_ENV];
		else process.env[CHAIN_ENV] = envChain;
		try {
			const mod = await import(`./index.js?mf=${++importCounter}`);
			let registered: { provider: string; id: string } | undefined;
			mod.default({
				on: () => {},
				getSettings: () => ({}),
				registerVirtualModel: (def: { provider: string; id: string }) => {
					registered = { provider: def.provider, id: def.id };
				},
				registerCommand: () => {},
			} as unknown as Parameters<typeof mod.default>[0]);
			return registered;
		} finally {
			if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
			if (originalEnvChain === undefined) delete process.env[CHAIN_ENV];
			else process.env[CHAIN_ENV] = originalEnvChain;
		}
	}

	test("registers the router when settings say enabled:false but PI_FALLBACK_CHAIN is non-empty", async () => {
		// The parent committed this process to the router, so the settings
		// switch cannot unregister the chain the env var carried in.
		const model = await registeredModel(
			{ modelFallback: { enabled: false, chain: ["a/1", "b/2"] } },
			"openai/x|high,qwen/y",
		);
		expect(model).toEqual({ provider: "fallback", id: "auto" });
	});

	test("registers nothing when settings say enabled:false and no env chain crosses", async () => {
		// The switch governs exactly the sessions that got no chain from a
		// parent: nothing to serve, nothing to register.
		const model = await registeredModel(
			{ modelFallback: { enabled: false, chain: ["a/1", "b/2"] } },
			undefined,
		);
		expect(model).toBeUndefined();
	});

	describe("publishes the chain it registered, for startup-fetch's Model row", () => {
		/**
		 * Load the factory against one settings file and env chain, with the env
		 * swapped back *before* the assertions run: the row must report what the
		 * router registered at load, not whatever the env holds when it is read.
		 */
		async function load(settings: Record<string, unknown> | null, envChain: string | undefined) {
			const prior = servedRouter();
			const dir = mkdtempSync(join(tmpdir(), "model-fallback-served-"));
			if (settings) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings), "utf-8");
			const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
			const originalEnvChain = process.env[CHAIN_ENV];
			process.env.PI_CODING_AGENT_DIR = dir;
			if (envChain === undefined) delete process.env[CHAIN_ENV];
			else process.env[CHAIN_ENV] = envChain;
			let registered: string | undefined;
			let served: ReturnType<typeof servedRouter>;
			try {
				const mod = await import(`./index.js?mf-served=${++importCounter}`);
				mod.default({
					on: () => {},
					getSettings: () => ({}),
					registerVirtualModel: (def: { name: string }) => {
						registered = def.name;
					},
					registerCommand: () => {},
				} as unknown as Parameters<typeof mod.default>[0]);
				served = servedRouter();
			} finally {
				// Restored in the same `finally` as the env, so a factory that throws
				// cannot leave its chain in the process-wide slot for later tests.
				publishServedRouter(prior);
				if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
				if (originalEnvChain === undefined) delete process.env[CHAIN_ENV];
				else process.env[CHAIN_ENV] = originalEnvChain;
			}
			return { registered, served };
		}

		test("the published chain is exactly the registered one", async () => {
			const { registered, served } = await load({ modelFallback: { chain: ["a/1", { model: "b/2", thinking: "low" }] } }, undefined);
			expect(registered).toBe("Fallback chain (a/1 → b/2)");
			expect(served?.chain).toEqual([{ ref: "a/1" }, { ref: "b/2", thinking: "low" }]);
		});

		test("an env chain is published as registered, and stays put after the env changes", async () => {
			// `ralph-loop`'s gate swaps PI_FALLBACK_CHAIN around a child spawn. A row
			// that re-read the env would name the child's chain; the published value
			// is still the one this process registered.
			const { served } = await load({ modelFallback: { chain: ["a/1"] } }, "x/9,y/8");
			process.env[CHAIN_ENV] = "other/1";
			try {
				expect(served?.chain.map(formatModelRef)).toEqual(["x/9", "y/8"]);
			} finally {
				delete process.env[CHAIN_ENV];
			}
		});

		test("a load that registers nothing clears what an earlier load published", async () => {
			// `/reload` after turning the router off: the previous chain must not survive
			// for the row to name a router that no longer exists.
			const prior = servedRouter();
			try {
				publishServedRouter({ chain: [{ ref: "stale/1" }], isReachable: () => true });
				const dir = mkdtempSync(join(tmpdir(), "model-fallback-off-"));
				writeFileSync(join(dir, "settings.json"), JSON.stringify({ modelFallback: { enabled: false, chain: ["a/1"] } }), "utf-8");
				const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
				const originalEnvChain = process.env[CHAIN_ENV];
				process.env.PI_CODING_AGENT_DIR = dir;
				delete process.env[CHAIN_ENV];
				try {
					const mod = await import(`./index.js?mf-served=${++importCounter}`);
					mod.default({ on: () => {}, getSettings: () => ({}), registerVirtualModel: () => {}, registerCommand: () => {} } as unknown as Parameters<
						typeof mod.default
					>[0]);
				} finally {
					if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
					else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
					if (originalEnvChain !== undefined) process.env[CHAIN_ENV] = originalEnvChain;
				}
				expect(servedRouter()).toBeUndefined();
			} finally {
				publishServedRouter(prior);
			}
		});

		test("the published predicate is the router's resolve(): reachable only with auth, never virtual", async () => {
			const { served } = await load({ modelFallback: { chain: ["a/1", "b/2", "fallback/auto"] } }, undefined);
			const physical = (provider: string, id: string) => ({ provider, id, api: "openai-completions" });
			const ctx = {
				modelRegistry: {
					getAvailable: () => [physical("p", "a/1"), physical("p", "b/2"), { provider: "fallback", id: "auto", api: VIRTUAL_MODEL_API }],
					hasConfiguredAuth: (m: { id: string }) => m.id !== "a/1",
				},
			} as unknown as Parameters<NonNullable<typeof served>["isReachable"]>[0];
			// a/1 has no auth, b/2 does, and the router itself is never "reachable".
			expect([0, 1, 2, 3].map((i) => served!.isReachable(ctx, i))).toEqual([false, true, false, false]);
		});
	});
});
describe("route() direct guard", () => {
	test("direct requests acquire no lease; non-direct requests do", async () => {
		const leaseDir = mkdtempSync(join(tmpdir(), "model-fallback-direct-"));
		const originalLeaseDir = process.env[LEASE_DIR_ENV];
		process.env[LEASE_DIR_ENV] = leaseDir;

		const dir = mkdtempSync(join(tmpdir(), "model-fallback-direct-settings-"));
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ modelFallback: { chain: ["a/1", "b/2"] } }), "utf-8");
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		const originalEnvChain = process.env[CHAIN_ENV];
		delete process.env[CHAIN_ENV];

		try {
			let directImportCounter = 0;
			const mod = await import(`./index.js?mf-direct=${++directImportCounter}`);
			let routeFn: ((request: { reason: string; state?: unknown; thinkingLevel?: unknown }, ctx: unknown) => { model: unknown; thinkingLevel: unknown; state?: unknown }) | undefined;
			mod.default({
				on: () => {},
				getSettings: () => ({}),
				registerVirtualModel: (def: { route: typeof routeFn }) => {
					routeFn = def.route;
				},
				registerCommand: () => {},
			} as unknown as Parameters<typeof mod.default>[0]);

			expect(routeFn).toBeDefined();

			const physical = (provider: string, id: string) => ({ provider, id, api: "openai-completions" });
			const ctx = {
				hasUI: false,
				ui: { notify: () => {} },
				modelRegistry: {
					getAvailable: () => [physical("p", "a/1"), physical("p", "b/2")],
					hasConfiguredAuth: () => true,
				},
			};

			// `direct` requests (auto-compaction, streamSimple) never emit a session
			// `message_end`, so they must not acquire a lease or desync the release
			// FIFO: no lease file is created.
			routeFn!({ reason: "direct", state: undefined, thinkingLevel: undefined }, ctx);
			expect(readdirSync(leaseDir)).toEqual([]);

			// A non-`direct` request acquires a lease: one file in the lease dir.
			routeFn!({ reason: "user", state: undefined, thinkingLevel: undefined }, ctx);
			expect(readdirSync(leaseDir)).toHaveLength(1);
		} finally {
			if (originalLeaseDir === undefined) delete process.env[LEASE_DIR_ENV];
			else process.env[LEASE_DIR_ENV] = originalLeaseDir;
			if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
			if (originalEnvChain === undefined) delete process.env[CHAIN_ENV];
			else process.env[CHAIN_ENV] = originalEnvChain;
		}
	});
});

describe("computeDisplay", () => {
	const CHAIN: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }];
	const ROUTER = { provider: "fallback", modelId: "auto" };

	/** A stored router-state entry pinning the chain index. */
	function stateEntry(index: number): DisplayEntry {
		return {
			type: "custom",
			customType: VIRTUAL_MODEL_STATE_CUSTOM_TYPE,
			data: {
				provider: "fallback",
				modelId: "auto",
				state: { index, cycles: 0, probes: 0, home: 0, probing: false },
			},
		};
	}

	/** A session entry recording a past selection; NOT consulted for display. */
	function modelChange(provider: string, modelId: string): DisplayEntry {
		return { type: "model_change", provider, modelId };
	}

	test("names the in-use chain index when the router is selected", () => {
		const display: ModelDisplay = computeDisplay({
			entries: [stateEntry(1)],
			chain: CHAIN,
			...ROUTER,
			selection: ROUTER,
		});
		expect(display).toEqual({ kind: "fallback", index: 1, level: "off" });
	});

	test("names a concrete physical selection", () => {
		const display: ModelDisplay = computeDisplay({
			entries: [],
			chain: CHAIN,
			...ROUTER,
			selection: { provider: "litellm", modelId: "gpt-5.6-sol" },
		});
		expect(display).toEqual({ kind: "physical", provider: "litellm", modelId: "gpt-5.6-sol", level: "off" });
	});

	test("assumes the router before a selection exists (startup shows the primary)", () => {
		const display = computeDisplay({ entries: [], chain: CHAIN, ...ROUTER, selection: undefined });
		expect(display).toEqual({ kind: "fallback", index: 0, level: "off" });
	});

	test("follows the selection, not the branch's last model_change", () => {
		// pi never records a model_change when neither side is a virtual model, so
		// after tree navigation the branch can name a model that is NOT selected.
		// The selection must win, or the display sticks on the wrong model forever.
		const display = computeDisplay({
			entries: [modelChange("litellm", "stale-model")],
			chain: CHAIN,
			...ROUTER,
			selection: { provider: "litellm", modelId: "actually-selected" },
		});
		expect(display).toEqual({
			kind: "physical",
			provider: "litellm",
			modelId: "actually-selected",
			level: "off",
		});
	});

	test("a selection of the router reads the router state even if the branch names a physical model", () => {
		const display = computeDisplay({
			entries: [modelChange("litellm", "old-physical"), stateEntry(1)],
			chain: CHAIN,
			...ROUTER,
			selection: ROUTER,
		});
		expect(display).toEqual({ kind: "fallback", index: 1, level: "off" });
	});

	test("pins a level set on the routed entry via levelFor", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2", thinking: "high" }];
		const display = computeDisplay({
			entries: [stateEntry(1)],
			chain,
			...ROUTER,
			selection: ROUTER,
		});
		expect(display).toEqual({ kind: "fallback", index: 1, level: "high" });
	});

	test("passes the selected thinking level through for an unpinned entry", () => {
		const display = computeDisplay({
			entries: [stateEntry(1)],
			chain: CHAIN,
			...ROUTER,
			selection: ROUTER,
			thinkingLevel: "low",
		});
		expect(display).toEqual({ kind: "fallback", index: 1, level: "low" });
	});

	test("ignores an invalid thinking level", () => {
		const display = computeDisplay({
			entries: [stateEntry(0)],
			chain: CHAIN,
			...ROUTER,
			selection: ROUTER,
			thinkingLevel: "bogus",
		});
		expect(display).toEqual({ kind: "fallback", index: 0, level: "off" });
	});

	test("clamps an out-of-range stored index", () => {
		const hi = computeDisplay({ entries: [stateEntry(99)], chain: CHAIN, ...ROUTER, selection: ROUTER });
		expect(hi).toEqual({ kind: "fallback", index: 1, level: "off" });
		const neg = computeDisplay({ entries: [stateEntry(-1)], chain: CHAIN, ...ROUTER, selection: ROUTER });
		expect(neg).toEqual({ kind: "fallback", index: 0, level: "off" });
	});

	test("ignores a missing router-state entry", () => {
		const display = computeDisplay({ entries: [], chain: CHAIN, ...ROUTER, selection: ROUTER });
		expect(display).toEqual({ kind: "fallback", index: 0, level: "off" });
	});

	test("uses the latest router-state entry, not an earlier one", () => {
		const display = computeDisplay({
			entries: [stateEntry(1), stateEntry(0)],
			chain: CHAIN,
			...ROUTER,
			selection: ROUTER,
		});
		expect(display).toEqual({ kind: "fallback", index: 0, level: "off" });
	});

	test("an empty chain returns a display instead of throwing", () => {
		// `levelFor` indexes `chain[index]!`, so without an explicit branch this
		// throws inside a render — and pi's footer render must never throw.
		expect(computeDisplay({ entries: [], chain: [], ...ROUTER, selection: ROUTER })).toEqual({
			kind: "fallback",
			index: 0,
			level: "off",
		});
		expect(computeDisplay({ entries: [stateEntry(1)], chain: [], ...ROUTER, selection: ROUTER })).toEqual({
			kind: "fallback",
			index: 0,
			level: "off",
		});
	});

	test("honours an explicit `off` pin rather than falling through to the selection", () => {
		// `levelFor` is `entry.thinking ?? selected`, so a pinned `off` must beat a
		// `high` selection — a `||` bug here would silently raise the level.
		const chain: ChainEntry[] = [{ ref: "a/1", thinking: "off" }];
		const display = computeDisplay({
			entries: [stateEntry(0)],
			chain,
			...ROUTER,
			selection: ROUTER,
			thinkingLevel: "high",
		});
		expect(display).toEqual({ kind: "fallback", index: 0, level: "off" });
	});

	test("walks forward to the first reachable entry, mirroring route()", () => {
		// The stored index names a model this machine cannot serve; the display
		// must name the one that answers instead.
		const display = computeDisplay({
			entries: [stateEntry(0)],
			chain: CHAIN,
			...ROUTER,
			selection: ROUTER,
			isReachable: (index) => index === 1,
		});
		expect(display).toEqual({ kind: "fallback", index: 1, level: "off" });
	});

	test("keeps the stored index when nothing is reachable", () => {
		const display = computeDisplay({
			entries: [stateEntry(1)],
			chain: CHAIN,
			...ROUTER,
			selection: ROUTER,
			isReachable: () => false,
		});
		expect(display).toEqual({ kind: "fallback", index: 1, level: "off" });
	});

	test("applies a forward-walked entry's own level pin", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2", thinking: "medium" }];
		const display = computeDisplay({
			entries: [stateEntry(0)],
			chain,
			...ROUTER,
			selection: ROUTER,
			isReachable: (index) => index === 1,
		});
		expect(display).toEqual({ kind: "fallback", index: 1, level: "medium" });
	});

	test("does not consult reachability for a physical selection", () => {
		const isReachable = (): boolean => {
			throw new Error("must not be called for a physical selection");
		};
		const display = computeDisplay({
			entries: [],
			chain: CHAIN,
			...ROUTER,
			selection: { provider: "litellm", modelId: "gpt" },
			isReachable,
		});
		expect(display).toEqual({ kind: "physical", provider: "litellm", modelId: "gpt", level: "off" });
	});
});

let syncImportCounter = 0;

describe("index.ts name sync", () => {
	/** A physical catalogue entry, as `resolve` sees it. */
	function physical(provider: string, id: string) {
		return { api: "openai-responses", provider, id, name: id, reasoning: false };
	}

	/** Router state pinning the chain index, as the branch stores it. */
	const state = (index: number) => ({
		type: "custom",
		customType: VIRTUAL_MODEL_STATE_CUSTOM_TYPE,
		data: { provider: "fallback", modelId: "auto", state: { index, cycles: 0, probes: 0, home: 0, probing: false } },
	});

	/**
	 * Load the extension with a fake pi, fire `session_start`, and report what was
	 * registered. Re-registering is expensive in pi (a full model-runtime
	 * refresh), so *when* it happens is the thing under test.
	 */
	async function startSession(hasUI: boolean, reachableIds?: readonly string[]) {
		const dir = mkdtempSync(join(tmpdir(), "model-fallback-sync-"));
		writeFileSync(join(dir, "settings.json"), JSON.stringify({}), "utf-8");
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		const originalEnvChain = process.env[CHAIN_ENV];
		process.env.PI_CODING_AGENT_DIR = dir;
		process.env[CHAIN_ENV] = "a/1,b/2";
		try {
			const mod = await import(`./index.js?mf-sync=${++syncImportCounter}`);
			const names: string[] = [];
			const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
			mod.default({
				on: (name: string, fn: (event: unknown, ctx: unknown) => void) => handlers.set(name, fn),
				getSettings: () => ({}),
				registerVirtualModel: (def: { name: string }) => names.push(def.name),
				registerCommand: () => {},
			} as unknown as Parameters<typeof mod.default>[0]);

			const branch: unknown[] = [state(1)];
			const ctx = {
				hasUI,
				model: { provider: "fallback", id: "auto", api: VIRTUAL_MODEL_API, contextWindow: 1000 },
				thinkingLevel: "off",
				ui: { setFooter: () => {}, setStatus: () => {}, notify: () => {} },
				sessionManager: {
					getBranch: () => branch,
					getEntries: () => branch,
					getCwd: () => "/tmp",
					getSessionId: () => "s",
					getLeafId: () => "l",
					getSessionName: () => undefined,
					getEntryCount: () => branch.length,
				},
				modelRegistry: {
					getAvailable: () => [physical("c", "a/1"), physical("d", "b/2")],
					hasConfiguredAuth: (m: { id: string }) => reachableIds === undefined || reachableIds.includes(m.id),
					isUsingOAuth: () => false,
					getProvider: () => undefined,
					find: () => undefined,
				},
				getContextUsage: () => undefined,
			};
			handlers.get("session_start")!({}, ctx);
			return { names, handlers, ctx, branch };
		} finally {
			if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
			if (originalEnvChain === undefined) delete process.env[CHAIN_ENV];
			else process.env[CHAIN_ENV] = originalEnvChain;
		}
	}

	test("a UI session renames the router to the model that will serve", async () => {
		// `a/1` is unreachable, so the walk stays on `b/2` — the name must say so,
		// not name the dead primary.
		const { names } = await startSession(true, ["b/2"]);
		expect(names).toHaveLength(2);
		expect(names[0]).toBe("Fallback chain (a/1 → b/2)");
		expect(names[1]).toBe("Fallback chain (using b/2)");
	});

	test("a headless session never pays for a rename", async () => {
		// The subtitle is a UI surface, and a re-registration costs a full
		// model-runtime refresh — headless children must not pay it.
		const { names, handlers, ctx } = await startSession(false);
		expect(names).toHaveLength(1);
		handlers.get("message_end")!({ message: { role: "assistant", stopReason: "stop" } }, ctx);
		handlers.get("model_select")!({}, ctx);
		expect(names).toHaveLength(1);
	});

	test("a burst of hops coalesces into one rename", async () => {
		const { names, handlers, ctx, branch } = await startSession(true);
		const before = names.length;
		// The chain moved to index 0, then three events fire in the same tick.
		branch.push(state(0));
		handlers.get("message_end")!({ message: { role: "assistant", stopReason: "stop" } }, ctx);
		handlers.get("model_select")!({}, ctx);
		handlers.get("session_tree")!({}, ctx);
		// Nothing synchronous: the rename is deferred so the burst collapses.
		expect(names).toHaveLength(before);
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(names).toHaveLength(before + 1);
		expect(names[names.length - 1]).toBe("Fallback chain (using a/1)");
	});

	test("a burst that changes nothing registers nothing", async () => {
		// The steady state must be free: no hop, no refresh.
		const { names, handlers, ctx } = await startSession(true);
		const before = names.length;
		handlers.get("message_end")!({ message: { role: "assistant", stopReason: "stop" } }, ctx);
		handlers.get("model_select")!({}, ctx);
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(names).toHaveLength(before);
	});
});


describe("reviewer context fit routing", () => {
	test("estimates the exact canonical request JSON in UTF-8 bytes", () => {
		const input = {
			systemPrompt: "system é",
			messages: [{ role: "user", content: "diff ✓" }],
			tools: [{ name: "read" }],
		};
		const canonical = JSON.stringify(input);
		expect(estimateReviewerRequestTokens(input)).toBe(Buffer.byteLength(canonical, "utf8"));
		expect(estimateReviewerRequestTokens(input)).toBeGreaterThan(canonical.length);
	});

	test("fails closed when the canonical request cannot be serialized", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => estimateReviewerRequestTokens({ systemPrompt: "s", messages: cyclic, tools: [] })).toThrow();
		expect(() => estimateReviewerRequestTokens({ systemPrompt: "s", messages: [1n], tools: [] })).toThrow();
	});

	test("uses the exact safety margin and the first verified fitting index", () => {
		expect(REVIEWER_CONTEXT_FIT_SAFETY_MARGIN).toBe(4096);
		const windows = [100, 200, 300];
		const fitting = firstFittingIndex({
			startIndex: 0,
			chainLength: 3,
			isUsable: () => true,
			contextWindowOf: (index) => windows[index],
			estimatedTokens: 91,
			safetyMargin: 10,
		});
		expect(fitting).toBe(1);
		const boundary = firstFittingIndex({
			startIndex: 0,
			chainLength: 1,
			isUsable: () => true,
			contextWindowOf: () => 101,
			estimatedTokens: 91,
			safetyMargin: 10,
		});
		expect(boundary).toBe(0);
	});

	test("skips unknown windows and unusable entries, and reports no verified fit", () => {
		const chain: ChainEntry[] = [{ ref: "a/1" }, { ref: "b/2" }, { ref: "c/3" }];
		const windows = [undefined, 150, 0, 200];
		const fitting = firstFittingIndex({
			startIndex: 0,
			chainLength: 4,
			isUsable: (index) => index !== 1,
			contextWindowOf: (index) => windows[index],
			estimatedTokens: 91,
			safetyMargin: 10,
		});
		expect(fitting).toBe(3);
		const none = firstFittingIndex({
			startIndex: 0,
			chainLength: 3,
			isUsable: () => true,
			contextWindowOf: (index) => windows[index],
			estimatedTokens: 1_000,
			safetyMargin: 10,
		});
		expect(none).toBeUndefined();
		const message = describeReviewerContextFitExhausted(chain, 1_000);
		expect(message).toContain("reviewer context fit exhausted");
		expect(message).toContain("a/1");
		expect(
			isRetryableAssistantError({
				role: "assistant",
				stopReason: "error",
				errorMessage: message,
			} as never),
		).toBe(false);
	});
});
