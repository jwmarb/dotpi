/**
 * harness-loop-fixtures — the meta-harness loop's deterministic fixture suite:
 * the code paths a candidate may edit, replayed under the two-split gate with
 * the recorded decisions as literals.
 *
 * **What this owns:** the fixtures' own half of the acceptance mechanism — the
 * specs, the corpora, the recorded baseline decisions, and the synchronous
 * loader the gate calls. The gate itself is `lib/analytics-gate.ts`'s
 * {@link gate}; the wake-grammar specs are `lib/analytics-fixtures.ts`'s
 * {@link FIXTURE_SPECS}, reused, not re-derived.
 *
 * **Why the decisions are literals.** Recording them by calling the live
 * module at build time would compare the candidate against a moving target
 * (the live tree's own decisions, re-read on every run). The recorded
 * decisions below were produced by the live guards once and frozen here: the
 * candidate is measured against the record, never against the record's author.
 *
 * **Why `createRequire` and not `import()`.** The gate calls each fixture's
 * {@link Fixture.evaluate} exactly once, synchronously, so the candidate is
 * loaded with `createRequire(join(candidateDir, "x.js")).require(...)` — bun
 * transpiles the required `.ts`. Only **pi-import-free** modules are eligible:
 * `analytics.ts`, `firecrawl-search.ts`, `sleep-guard.ts` and
 * `run-identity.ts` import nothing but `node:` and each other, so a candidate
 * copy of them loads without pi. A load or shape failure is
 * `{ metric: Number.NaN, resolvedIds: [] }` — the gate's NaN rule reads it as
 * held-in unresolved / held-out regressed, never a crash (Review Focus #4).
 *
 * **The metric is a distance, 0 = reproduced** — the same encoding as
 * `lib/analytics-fixtures.ts`: the gate resolves a held-in fixture when the
 * candidate's distance matches the recorded baseline's 0, and its
 * "worse = larger" rule fires in both directions.
 *
 * @module lib/harness-loop-fixtures
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";

import type { Config, Fixture, FixtureOutcome, Split } from "./analytics-gate.js";
import { FIXTURE_SPECS, type FixtureSpec } from "./analytics-fixtures.js";
import { agentDir } from "./layout.js";

/**
 * A fixture's id — the opportunity-id shape (sha1 of `rule|scope`), the same
 * shape `lib/analytics-fixtures.ts` mints for its own fixtures.
 */
export function harnessFixtureId(rule: string, scope: string): string {
	return createHash("sha1").update(`${rule}|${scope}`).digest("hex");
}

/** The baseline config: the live tree — the recorded decisions are the live tree's. */
export const BASELINE_CONFIG: Config = { candidateDir: agentDir() };

/**
 * Load a module from a candidate tree, synchronously: `null` on any load
 * failure. The require anchor is the candidate's own `x.js` so its relative
 * imports resolve through the candidate's tree, not the live one.
 */
export function loadCandidateModule<T>(candidateDir: string, relPath: string): T | null {
	try {
		const require = createRequire(join(candidateDir, "x.js"));
		return require(join(candidateDir, relPath)) as T;
	} catch {
		return null;
	}
}

/**
 * The distance between two recorded decision corpora: one per disagreeing
 * position, plus one per position only one side has — so an inverted guard
 * fires exactly as a missing one does.
 */
export function decisionDistance(actual: readonly boolean[], expected: readonly boolean[]): number {
	let distance = Math.abs(actual.length - expected.length);
	const shared = Math.min(actual.length, expected.length);
	for (let i = 0; i < shared; i++) {
		if (actual[i] !== expected[i]) distance++;
	}
	return distance;
}

/** The environment the keyless firecrawl fixture replays under: no key, an endpoint — the instance as configured. */
const KEYLESS_ENV = { hasApiKey: false, hasApiUrl: true };

/** The firecrawl corpus: the six command shapes the gate's decisions were recorded on (bare search, `--sources`, prose mention, the alexandria path, an inline key, a passthrough wrapper). */
const FIRECRAWL_CORPUS: readonly string[] = [
	"firecrawl search q",
	"firecrawl search q --sources web",
	'grep -rn "firecrawl search" agent/',
	'firecrawl search alexandria "x"',
	"FIRECRAWL_API_KEY=x firecrawl search q",
	"time firecrawl search q",
];

/** The recorded decisions under {@link KEYLESS_ENV}: block the bare search, the alexandria path, and the wrapper — allow the flag, the prose mention, and the inline key. */
const FIRECRAWL_BASELINE: readonly boolean[] = [true, false, false, true, false, true];

/** The sleep corpus: the six command shapes the sleep guard's decisions were recorded on. */
const SLEEP_CORPUS: readonly string[] = [
	"sleep 3",
	"sudo sleep 3",
	'grep -rn "sleep" agent/',
	'echo "sleep later"',
	"sleep 3 && ls",
	"start-sleep",
];

/** The recorded decisions: block the sleeps (bare, wrapped, chained, the PowerShell verb), allow the mention and the quoted string. */
const SLEEP_BASELINE: readonly boolean[] = [true, true, false, false, true, true];

/** The run-id corpus: eight strings under `RUN_ID_PATTERN` — accepted shapes, then the rejects that must stay out of a path join. */
const RUN_ID_CORPUS: readonly string[] = ["sub-a3f1", "sub-1234", "sub-AAAA", "sub-123", "sub-12g4", "su-b3f1", "sub-a3f1x", ""];

/** The recorded decisions: the four-hex shape and only it. */
const RUN_ID_BASELINE: readonly boolean[] = [true, true, false, false, false, false, false, false];

/** The candidate's analytics module as far as the wake fixtures read it. */
interface CandidateAnalytics {
	readonly segmentTasks: (entries: readonly unknown[]) => readonly unknown[];
}

/** The candidate's firecrawl gate as far as its fixture reads it. */
interface CandidateFirecrawl {
	readonly guardFirecrawlSearch: (command: string, env: { hasApiKey: boolean; hasApiUrl: boolean }) => { readonly kind: string };
}

/** The candidate's sleep guard as far as its fixture reads it. */
interface CandidateSleepGuard {
	readonly guardShellSleep: (command: string) => { readonly kind: string };
}

/** The candidate's run-identity grammar as far as its fixture reads it. */
interface CandidateRunIdentity {
	readonly RUN_ID_PATTERN: RegExp;
}

const UNRESOLVED: FixtureOutcome = { metric: Number.NaN, resolvedIds: [] };

/** A missing `candidateDir`, or a load/shape failure: the NaN the gate's rule reads as worse. */
const candidateDirOf = (config: Config): string => (typeof config["candidateDir"] === "string" ? (config["candidateDir"] as string) : "");

/**
 * One wake-grammar fixture over a reused {@link FIXTURE_SPECS} scope: walk the
 * candidate's `segmentTasks` over the spec, the distance to the spec's
 * recorded expected count.
 */
const wakeFixture = (split: Split, scope: string, trigger: string): Fixture | null => {
	const spec: FixtureSpec | undefined = FIXTURE_SPECS.find((candidate) => candidate.scope === scope);
	if (spec === undefined) return null;
	return {
		split,
		id: harnessFixtureId("wake-grammar", scope),
		trigger,
		baseline: { metric: 0, resolvedIds: [] },
		evaluate: (config: Config) => {
			const mod = loadCandidateModule<CandidateAnalytics>(candidateDirOf(config), "extensions/lib/analytics.ts");
			if (mod === null || typeof mod.segmentTasks !== "function") return UNRESOLVED;
			const count = mod.segmentTasks(spec.spec).length;
			return { metric: Math.abs(count - spec.expected), resolvedIds: [] };
		},
	};
};

const WAKE_FIXTURE_DEFS: readonly { readonly split: Split; readonly scope: string; readonly trigger: string }[] = [
	{ split: "held-in", scope: "injected-wake-boundary", trigger: "an injected wake miscounted as a task start: the candidate's segmentTasks must still count the wake-boundary spec as one task" },
	{ split: "held-out", scope: "mid-delegation-request", trigger: "a genuine new user request mid-delegation starts a new task — the candidate's wake grammar must not swallow it" },
	{ split: "held-out", scope: "pre-first-request-wakes", trigger: "entries before the first genuine request — wakes and the session header — belong to no task" },
	{ split: "held-out", scope: "capped-child-interval", trigger: "a child run whose .exit sidecar is missing caps at the task end — the task still counts once" },
	{ split: "held-out", scope: "wakes-only-session", trigger: "a session with only injected messages is zero tasks" },
];

/**
 * The `WAKE_FIXTURE_DEFS` scopes {@link FIXTURE_SPECS} has no spec for: the
 * flatMap in {@link HARNESS_FIXTURES} drops them silently (it returns `[]`),
 * so this is the non-throwing probe — a renamed scope shows up here instead
 * of at import time.
 */
export function missingWakeFixtureScopes(): string[] {
	return WAKE_FIXTURE_DEFS.filter((def) => !FIXTURE_SPECS.some((spec) => spec.scope === def.scope)).map(
		(def) => def.scope,
	);
}

/** The code-path fixtures: the guard corpora over the candidate's own decision functions, the recorded decisions as the reference. */
const guardFixture = (split: Split, rule: string, scope: string, trigger: string, corpus: readonly string[], baseline: readonly boolean[], decisions: (mod: unknown) => readonly boolean[]): Fixture => ({
	split,
	id: harnessFixtureId(rule, scope),
	trigger,
	baseline: { metric: 0, resolvedIds: [] },
		evaluate: (config: Config) => {
			const moduleName = GUARD_MODULES[rule];
			const mod = moduleName === undefined ? null : loadCandidateModule<unknown>(candidateDirOf(config), `extensions/lib/${moduleName}.ts`);
			if (mod === null) return UNRESOLVED;
			try {
				return { metric: decisionDistance(decisions(mod), baseline), resolvedIds: [] };
			} catch {
				return UNRESOLVED;
			}
		},
});

/** The `rule` the fixture module lives under, keyed by the fixture's rule — the corpus loaders read the module's own export. */
const GUARD_MODULES: Readonly<Record<string, string>> = {
	"shell-guard-decision": "firecrawl-search",
	"shell-sleep-guard-decision": "sleep-guard",
	"run-id-grammar": "run-identity",
};

const CORPUS_FIXTURES: readonly Fixture[] = [
	guardFixture("held-in", "shell-guard-decision", "firecrawl-search-keyless", "the candidate's keyless `firecrawl search` gate must agree with the recorded decisions — a refusal or an allow out of place miscounts the corpus", FIRECRAWL_CORPUS, FIRECRAWL_BASELINE, (mod) => FIRECRAWL_CORPUS.map((command) => (mod as CandidateFirecrawl).guardFirecrawlSearch(command, KEYLESS_ENV).kind === "block")),
	guardFixture("held-in", "shell-sleep-guard-decision", "sleep-in-shell", "the candidate's `sleep` gate must agree with the recorded decisions — a blocked turn must not become a bare allow", SLEEP_CORPUS, SLEEP_BASELINE, (mod) => SLEEP_CORPUS.map((command) => (mod as CandidateSleepGuard).guardShellSleep(command).kind === "block")),
	guardFixture("held-out", "run-id-grammar", "run-id-acceptance", "the candidate's run-id grammar must accept exactly the recorded corpus — a wider grammar lets a malformed run id into a path join", RUN_ID_CORPUS, RUN_ID_BASELINE, (mod) => RUN_ID_CORPUS.map((id) => (mod as CandidateRunIdentity).RUN_ID_PATTERN.test(id))),
];

/**
 * The suite: the wake-grammar fixtures over the reused {@link FIXTURE_SPECS}
 * scopes (the held-in boundary the loop targets, the other scopes as the
 * regression guards) and the three guard corpora over the candidate's own
 * decision functions. Every {@link Fixture.evaluate} reads
 * `config["candidateDir"]`, loads the candidate's module with
 * {@link loadCandidateModule}, and returns the distance to the recorded
 * baseline — `NaN` on any load or shape failure, which the gate reads as
 * held-in unresolved / held-out regressed.
 */
export const HARNESS_FIXTURES: Fixture[] = [
	...WAKE_FIXTURE_DEFS.flatMap((def) => {
		const fixture = wakeFixture(def.split, def.scope, def.trigger);
		return fixture === null ? [] : [fixture];
	}),
	...CORPUS_FIXTURES,
];