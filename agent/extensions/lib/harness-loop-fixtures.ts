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
 * **Why out-of-process.** The gate calls each fixture's {@link Fixture.evaluate}
 * synchronously, and the loop's own process carries the provider credentials,
 * the agent's env, and the live filesystem — a candidate's top-level side
 * effects must not run here. So each `evaluate` spawns
 * `harness-loop-fixture-shim.ts` with `spawnSync(process.execPath, ...)` and a
 * SCRUBBED env (PATH and the OS essentials; no provider keys, no PI_* agent
 * env, no secrets), the child loads the candidate's module with
 * `createRequire(join(candidateDir, "x.js")).require(...)` — bun transpiles
 * the required `.ts`, pi-import-free modules only — runs the check, and
 * prints ONE JSON line of metrics. A load failure, a non-zero exit, or
 * unparseable output is `NaN` — the gate's NaN rule reads it as held-in
 * unresolved / held-out regressed, never a crash (Review Focus #4).
 *
 * **The metric is a distance, 0 = reproduced** — the same encoding as
 * `lib/analytics-fixtures.ts`: the gate resolves a held-in fixture when the
 * candidate's distance matches the recorded baseline's 0, and its
 * "worse = larger" rule fires in both directions.
 *
 * @module lib/harness-loop-fixtures
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Config, Fixture, Split } from "./analytics-gate.js";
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
 * imports resolve through the candidate's tree, not the live one. The shim's
 * child process calls this; the parent's {@link shimMetric} never does.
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
export const KEYLESS_ENV = { hasApiKey: false, hasApiUrl: true };

/** The firecrawl corpus: the six command shapes the gate's decisions were recorded on (bare search, `--sources`, prose mention, the alexandria path, an inline key, a passthrough wrapper). */
export const FIRECRAWL_CORPUS: readonly string[] = [
	"firecrawl search q",
	"firecrawl search q --sources web",
	'grep -rn "firecrawl search" agent/',
	'firecrawl search alexandria "x"',
	"FIRECRAWL_API_KEY=x firecrawl search q",
	"time firecrawl search q",
];

/** The recorded decisions under {@link KEYLESS_ENV}: block the bare search, the alexandria path, and the wrapper — allow the flag, the prose mention, and the inline key. */
export const FIRECRAWL_BASELINE: readonly boolean[] = [true, false, false, true, false, true];

/** The sleep corpus: the six command shapes the sleep guard's decisions were recorded on. */
export const SLEEP_CORPUS: readonly string[] = [
	"sleep 3",
	"sudo sleep 3",
	'grep -rn "sleep" agent/',
	'echo "sleep later"',
	"sleep 3 && ls",
	"start-sleep",
];

/** The recorded decisions: block the sleeps (bare, wrapped, chained, the PowerShell verb), allow the mention and the quoted string. */
export const SLEEP_BASELINE: readonly boolean[] = [true, true, false, false, true, true];

/** The run-id corpus: eight strings under `RUN_ID_PATTERN` — accepted shapes, then the rejects that must stay out of a path join. */
export const RUN_ID_CORPUS: readonly string[] = ["sub-a3f1", "sub-1234", "sub-AAAA", "sub-123", "sub-12g4", "su-b3f1", "sub-a3f1x", ""];

/** The recorded decisions: the four-hex shape and only it. */
export const RUN_ID_BASELINE: readonly boolean[] = [true, true, false, false, false, false, false, false];

/** The candidate's analytics module as far as the wake fixtures read it. */
export interface CandidateAnalytics {
	readonly segmentTasks: (entries: readonly unknown[]) => readonly unknown[];
}

/** The candidate's firecrawl gate as far as its fixture reads it. */
export interface CandidateFirecrawl {
	readonly guardFirecrawlSearch: (command: string, env: { hasApiKey: boolean; hasApiUrl: boolean }) => { readonly kind: string };
}

/** The candidate's sleep guard as far as its fixture reads it. */
export interface CandidateSleepGuard {
	readonly guardShellSleep: (command: string) => { readonly kind: string };
}

/** The candidate's run-identity grammar as far as its fixture reads it. */
export interface CandidateRunIdentity {
	readonly RUN_ID_PATTERN: RegExp;
}

/**
 * The decision functions the child's corpus fixtures run over the candidate's
 * module — the parent's `evaluate` and the shim share ONE definition, so the
 * recorded corpus can never diverge from the replayed one.
 */
const FIRECRAWL_DECISIONS = (mod: unknown): readonly boolean[] => FIRECRAWL_CORPUS.map((command) => (mod as CandidateFirecrawl).guardFirecrawlSearch(command, KEYLESS_ENV).kind === "block");
const SLEEP_DECISIONS = (mod: unknown): readonly boolean[] => SLEEP_CORPUS.map((command) => (mod as CandidateSleepGuard).guardShellSleep(command).kind === "block");
const RUN_ID_DECISIONS = (mod: unknown): readonly boolean[] => RUN_ID_CORPUS.map((id) => (mod as CandidateRunIdentity).RUN_ID_PATTERN.test(id));

/** The `rule` → decision function map, keyed by the fixture's rule — the shim reads it. */
export const CORPUS_DECISIONS: Readonly<Record<string, (mod: unknown) => readonly boolean[]>> = {
	"shell-guard-decision": FIRECRAWL_DECISIONS,
	"shell-sleep-guard-decision": SLEEP_DECISIONS,
	"run-id-grammar": RUN_ID_DECISIONS,
};

/** The `rule` → recorded baseline map — the shim reads it. */
export const CORPUS_BASELINES: Readonly<Record<string, readonly boolean[]>> = {
	"shell-guard-decision": FIRECRAWL_BASELINE,
	"shell-sleep-guard-decision": SLEEP_BASELINE,
	"run-id-grammar": RUN_ID_BASELINE,
};

/** The `rule` the fixture module lives under, keyed by the fixture's rule — the corpus loaders read the module's own export. */
export const GUARD_MODULES: Readonly<Record<string, string>> = {
	"shell-guard-decision": "firecrawl-search",
	"shell-sleep-guard-decision": "sleep-guard",
	"run-id-grammar": "run-identity",
};

/** The fixture shim's path: a sibling of this module — the child runs it with `process.execPath`. */
const SHIM_PATH = join(dirname(fileURLToPath(import.meta.url)), "harness-loop-fixture-shim.ts");

/**
 * The child's env: the candidate modules read no provider keys and no agent
 * env — PATH and the OS essentials ride; everything else (PI_* agent env,
 * credentials, secrets, the agent's own .env) is scrubbed. The suite's marker
 * test proves it: a candidate that echoes an env var at import writes "none"
 * in the child, never the parent's value.
 */
const SCRUBBED_ENV_NAMES = ["PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "TMP", "TEMP", "TMPDIR", "SystemRoot", "PATHEXT", "ComSpec", "OS", "NUMBER_OF_PROCESSORS"] as const;

/** The scrubbed child env: {@link SCRUBBED_ENV_NAMES} that the parent actually carries. */
function scrubbedEnv(): Record<string, string> {
	return Object.fromEntries(SCRUBBED_ENV_NAMES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name] as string]));
}

/**
 * One fixture's metric, OUT-OF-PROCESS: `bun <shim> <candidateDir> <payload>`
 * with the scrubbed env — the candidate's module loads in the CHILD, its
 * top-level side effects never run in the parent. The metric is the child's
 * stdout JSON; a load failure, a non-zero exit, or unparseable output is
 * `NaN`, which the gate reads as worse, never a crash.
 */
function shimMetric(candidateDir: string, payload: { kind: string; scope?: string; rule?: string }): number {
	try {
		const res = spawnSync(process.execPath, [SHIM_PATH, candidateDir, JSON.stringify(payload)], { env: scrubbedEnv(), cwd: candidateDir, timeout: 60_000, encoding: "utf-8" });
		if (res.status !== 0) return Number.NaN;
		const parsed: unknown = JSON.parse(res.stdout);
		const metric = (parsed as { metric?: unknown }).metric;
		return typeof metric === "number" && Number.isFinite(metric) ? metric : Number.NaN;
	} catch {
		return Number.NaN;
	}
}

/** A missing `candidateDir`, or a load/shape failure: the NaN the gate's rule reads as worse. */
const candidateDirOf = (config: Config): string => (typeof config["candidateDir"] === "string" ? (config["candidateDir"] as string) : "");

/**
 * One wake-grammar fixture over a reused {@link FIXTURE_SPECS} scope: the
 * child's `segmentTasks` walk over the spec, the distance to the spec's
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
		evaluate: (config: Config) => ({ metric: shimMetric(candidateDirOf(config), { kind: "wake", scope }), resolvedIds: [] }),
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

/** The corpus fixtures: the guard corpora over the candidate's own decision functions, the recorded decisions as the reference — every `evaluate` a {@link shimMetric} spawn. */
const CORPUS_FIXTURE_DEFS: readonly { readonly split: Split; readonly rule: string; readonly scope: string; readonly trigger: string }[] = [
	{ split: "held-in", rule: "shell-guard-decision", scope: "firecrawl-search-keyless", trigger: "the candidate's keyless `firecrawl search` gate must agree with the recorded decisions — a refusal or an allow out of place miscounts the corpus" },
	{ split: "held-in", rule: "shell-sleep-guard-decision", scope: "sleep-in-shell", trigger: "the candidate's `sleep` gate must agree with the recorded decisions — a blocked turn must not become a bare allow" },
	{ split: "held-out", rule: "run-id-grammar", scope: "run-id-acceptance", trigger: "the candidate's run-id grammar must accept exactly the recorded corpus — a wider grammar lets a malformed run id into a path join" },
];

const CORPUS_FIXTURES: readonly Fixture[] = CORPUS_FIXTURE_DEFS.map((def) => ({
	split: def.split,
	id: harnessFixtureId(def.rule, def.scope),
	trigger: def.trigger,
	baseline: { metric: 0, resolvedIds: [] },
	evaluate: (config: Config) => ({ metric: shimMetric(candidateDirOf(config), { kind: "corpus", rule: def.rule }), resolvedIds: [] }),
}));

/**
 * The suite: the wake-grammar fixtures over the reused {@link FIXTURE_SPECS}
 * scopes (the held-in boundary the loop targets, the other scopes as the
 * regression guards) and the three guard corpora over the candidate's own
 * decision functions. Every {@link Fixture.evaluate} is a {@link shimMetric}
 * spawn: the candidate's module loads in the child under the scrubbed env,
 * the distance to the recorded baseline comes back as one JSON line — `NaN`
 * on any load or shape failure, which the gate reads as held-in unresolved /
 * held-out regressed.
 */
export const HARNESS_FIXTURES: Fixture[] = [
	...WAKE_FIXTURE_DEFS.flatMap((def) => {
		const fixture = wakeFixture(def.split, def.scope, def.trigger);
		return fixture === null ? [] : [fixture];
	}),
	...CORPUS_FIXTURES,
];