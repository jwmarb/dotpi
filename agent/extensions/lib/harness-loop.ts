/**
 * The pure core of the meta-harness loop: the state/candidate types, the
 * loop's paths, the blended live score, and the model-ref hash — the parts
 * every other layer (the CLI driver, the `/harness-loop` command, the fixture
 * suite) sits on. Pure: no pi import, no writes, no I/O beyond the reads the
 * functions name, so it loads from any top level and is trivially testable
 * against a scratch dir.
 *
 * ## What is scored, and why it blends
 *
 * A candidate is judged by the same quantity the two-split gate consumes:
 * `score = pooledCriterionRate + allpass_weight * allPassRate − cost_lambda * tokens / 1_000_000`.
 * The rates measure *capability* — the criterion pass rate pooled over the
 * measurable trials, and the share of trials that passed everything — while
 * the cost term charges every token of every trial, completed or not, so a
 * candidate that wins by spending is charged for spending. The weights and
 * limits are the spec's, verbatim: `allpass_weight = 0.5`, `cost_lambda =
 * 0.005`, `min_delta = 0.01`, `trials = 3`.
 *
 * A trial with no criteria is unmeasurable: it contributes to no rate, and
 * its tokens/cost still sum — an incomplete trial is charged, not ignored.
 * Rates are 0 when nothing is measurable, never NaN: the promotion rule
 * compares numbers, and a NaN would compare false everywhere.
 *
 * ## The model-ref hash
 *
 * The loop is frozen in the model; a model ref that changed mid-run refuses
 * to continue. The hash is the fingerprint of the frozen ref: the
 * directory's OWN `settings.json` `defaultProvider`, `defaultModel`,
 * `defaultThinkingLevel`, and `modelFallback` keys plus every
 * `agents/*.md` file's `parseAgentFile` model and `fallbackModels` chain,
 * keyed by the file's basename. Anything that edits the ref changes the
 * hash; the comparison is the hash, not a reread of two files. One parser
 * per format: the agent frontmatter read is `parseAgentFile` (pi's own
 * grammar), the settings read is {@link readAgentSettings} on the
 * directory's own file — never a global merge.
 *
 * @module lib/harness-loop
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { parseAgentFile } from "./agents.js";
import type { GateResult } from "./analytics-gate.js";
import { readAgentSettings } from "./settings.js";

// ---------------------------------------------------------------------------
// Scoring constants — the spec's, verbatim
// ---------------------------------------------------------------------------

/** `allpass_weight`: the weight of the all-pass share in the blended score. */
export const ALLPASS_WEIGHT = 0.5;

/** `cost_lambda`: the per-million-token cost charged to the blended score. */
export const COST_LAMBDA = 0.005;

/** `min_delta`: the margin a candidate must beat the rescored incumbent by. */
export const MIN_DELTA = 0.01;

/** `trials`: the live trials each candidate is scored over. */
export const TRIALS = 3;

/** The wall-clock budget of one live trial, in milliseconds. */
export const MAX_WALL_MS = 600_000;

/** The turn budget of one live trial. */
export const MAX_TURNS = 30;

/** The USD budget of one live trial. */
export const MAX_BUDGET_USD = 20;

/** The tunable half of the scoring constants, for state and for comparison. */
export interface Weights {
  readonly allpassWeight: number;
  readonly costLambda: number;
  readonly minDelta: number;
}

/** The spec's weights: {@link ALLPASS_WEIGHT}, {@link COST_LAMBDA}, {@link MIN_DELTA}. */
export const DEFAULT_WEIGHTS: Weights = {
  allpassWeight: ALLPASS_WEIGHT,
  costLambda: COST_LAMBDA,
  minDelta: MIN_DELTA,
};

// ---------------------------------------------------------------------------
// Trial results
// ---------------------------------------------------------------------------

/** One rubric criterion of one trial's outcome. */
export interface CriterionOutcome {
  readonly id: string;
  readonly pass: boolean;
}

/** One trial of one fixture: its criteria, its cost, and whether it ran to completion. */
export interface TrialResult {
  readonly fixtureId: string;
  readonly trial: number;
  readonly criteria: readonly CriterionOutcome[];
  readonly tokens: number;
  readonly cost: number;
  readonly completed: boolean;
}

/** The blended score of a set of trials: the capability rates, the cost, and the sum. */
export interface LiveScore {
  readonly pooledCriterionRate: number;
  readonly allPassRate: number;
  readonly tokens: number;
  readonly cost: number;
  readonly score: number;
}

/**
 * The blended live score: `pooledCriterionRate + allpassWeight *
 * allPassRate − costLambda * tokens / 1_000_000`.
 *
 * The rates are computed over the completed trials that carry ≥1 criterion;
 * a criterion-less trial contributes to no rate (it is unmeasurable) and its
 * tokens/cost always sum (it is charged). Rates are 0 when nothing is
 * measurable, so a score is always finite.
 *
 * @param trials - the trial results, completed or not.
 * @param weights - the blended weights (the spec's by default).
 */
export function scoreLive(trials: readonly TrialResult[], weights: Weights): LiveScore {
  const measurable = trials.filter((t) => t.completed && t.criteria.length > 0);
  const criterionTotal = measurable.reduce((n, t) => n + t.criteria.length, 0);
  const criterionPass = measurable.reduce((n, t) => n + t.criteria.filter((c) => c.pass).length, 0);
  const allPass = measurable.filter((t) => t.criteria.every((c) => c.pass)).length;
  const pooledCriterionRate = criterionTotal > 0 ? criterionPass / criterionTotal : 0;
  const allPassRate = measurable.length > 0 ? allPass / measurable.length : 0;
  const tokens = trials.reduce((n, t) => n + t.tokens, 0);
  const cost = trials.reduce((n, t) => n + t.cost, 0);
  const score = pooledCriterionRate + weights.allpassWeight * allPassRate - (weights.costLambda * tokens) / 1_000_000;
  return { pooledCriterionRate, allPassRate, tokens, cost, score };
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** The loop's state paths, all under `<agentDir>/analytics/meta-harness/`. */
export interface LoopPaths {
  readonly root: string;
  readonly stateFile: string;
  readonly frontierFile: string;
  readonly historyFile: string;
  readonly provenanceFile: string;
  readonly iterationsDir: string;
  readonly fixturesDir: string;
  readonly frontierDir: string;
}

/**
 * The loop's paths under the gitignored `analytics/meta-harness/` subtree.
 *
 * One owner for the layout: the state file, the frontier, the history, the
 * provenance, and the per-iteration and fixture directories all resolve from
 * here, so no caller ever writes `analytics/meta-harness` by hand.
 *
 * @param agentDirPath - the agent directory the loop lives under.
 */
export function loopPaths(agentDirPath: string): LoopPaths {
  const root = join(agentDirPath, "analytics", "meta-harness");
  return {
    root,
    stateFile: join(root, "loop_state.json"),
    frontierFile: join(root, "frontier.json"),
    historyFile: join(root, "history.jsonl"),
    provenanceFile: join(root, "provenance.jsonl"),
    iterationsDir: join(root, "iterations"),
    fixturesDir: join(root, "fixtures"),
    frontierDir: join(root, "frontier"),
  };
}

// ---------------------------------------------------------------------------
// The model-ref hash
// ---------------------------------------------------------------------------

/**
 * The fingerprint of the frozen model ref: the directory's own
 * `settings.json` `defaultProvider`, `defaultModel`, `defaultThinkingLevel`,
 * and `modelFallback` keys, plus every `agents/*.md` file's `parseAgentFile`
 * model and `fallbackModels` chain, keyed by the file's basename, all
 * hashed together.
 *
 * Reads ONLY `<agentDirPath>/settings.json` (via {@link readAgentSettings};
 * keys `defaultProvider`, `defaultModel`, `defaultThinkingLevel`,
 * `modelFallback`) and `<agentDirPath>/agents/*.md` — the argument's own
 * files, no global/project merge: a candidate snapshot dir is fingerprinted
 * by ITS files, never the live global model. Missing or malformed
 * settings.json contributes empty values; an unreadable file or a file
 * without a `model:` line contributes nothing — never a throw. One parser
 * per format: `parseAgentFile` (pi's own grammar; `null` for a non-agent
 * file, so a stray README.md stops contributing). The algorithm is sha256:
 * the test asserts a 64-hex digest (a sha1 would be 40).
 *
 * @param agentDirPath - the agent directory to fingerprint; read for its
 *   OWN `settings.json` (`defaultProvider`, `defaultModel`,
 *   `defaultThinkingLevel`, `modelFallback`) and `agents/*.md`
 *   (`parseAgentFile` model and `fallbackModels` chain).
 * @returns the hex digest, 64 characters.
 */
export function modelRefHash(agentDirPath: string): string {
  const own = readAgentSettings(agentDirPath);
  const settings = JSON.stringify([
    own.defaultProvider ?? "",
    own.defaultModel ?? "",
    own.defaultThinkingLevel ?? "",
    own.modelFallback ?? "",
  ]);
  const agentsDir = join(agentDirPath, "agents");
  let files: string[];
  try {
    files = readdirSync(agentsDir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    files = [];
  }
  const agentParts = files.flatMap((f) => {
    let model = "";
    let fallbacks = "";
    let isAgent = false;
    try {
      const parsed = parseAgentFile(readFileSync(join(agentsDir, f), "utf-8"), f);
      if (parsed) {
        isAgent = true;
        model = parsed.model ?? "";
        fallbacks = (parsed.fallbackModels ?? []).join(",");
      }
    } catch {
      // one unreadable file costs only itself
    }
    return isAgent ? [`${basename(f)}\0${model}\0${fallbacks}`] : [];
  });
  return createHash("sha256").update(settings + agentParts.join("")).digest("hex");
}
// ---------------------------------------------------------------------------
// Frozen paths, the leakage audit, and the promotion rule
// ---------------------------------------------------------------------------

/**
 * The spec's frozen list, verbatim: paths a candidate may never edit — the
 * loop's own machinery, the gate, the fixture manifest and baselines, the
 * loop state, and the model refs. Matching is the minimal glob: `**` spans
 * `/`, `*` stops at `/`.
 */
export const FROZEN_PATTERNS: readonly string[] = [
  "agent/extensions/lib/harness-loop.ts",
  "agent/extensions/lib/harness-loop-fixtures.ts",
  "agent/extensions/lib/harness-loop-replay.ts",
  "agent/extensions/lib/harness-loop*.ts",
  "agent/extensions/harness-loop.ts",
  "agent/extensions/lib/analytics-gate.ts",
  "agent/extensions/lib/analytics-fixtures.ts",
  "scripts/harness-loop*",
  "agent/analytics/meta-harness/**",
];

/** One glob in its regex form: `**` matches across `/`, `*` stops at `/`, the rest literal. */
function patternMatcher(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      source += ".*";
      i += 1;
    } else if (ch === "*") {
      source += "[^/]*";
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

const FROZEN_MATCHERS = FROZEN_PATTERNS.map(patternMatcher);

/** A repo path in its normalized POSIX form: backslashes to slashes, a leading `./` stripped. */
function normalizeRepoPath(repoPath: string): string {
  return repoPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Whether a repo-relative path is frozen — the candidate may never edit it.
 * Patterns are the spec's, verbatim ({@link FROZEN_PATTERNS}); the path is
 * normalized to POSIX (strip a leading `./`, collapse `\\`) before matching.
 *
 * @param repoPath - the repo-relative path, POSIX or backslash-separated.
 */
export function isFrozenPath(repoPath: string): boolean {
  const path = normalizeRepoPath(repoPath);
  return FROZEN_MATCHERS.some((matcher) => matcher.test(path));
}

/**
 * Whether a normalized path is a recognizable repo-relative path:
 * non-empty, not absolute (`/...` or drive-lettered `C:...`), and no `..`
 * segment. {@link auditCandidate} uses it to reject changed paths that are
 * not the repo-relative POSIX shape the frozen list is written for.
 *
 * @param path - a normalized path (from {@link normalizeRepoPath}).
 */
function isRepoRelativePath(path: string): boolean {
  return path !== "" && !path.startsWith("/") && !/^[A-Za-z]:/.test(path) && !path.split("/").includes("..");
}

/** The settings keys of the model ref, in the canonical serialization order. */
const SETTINGS_REF_KEYS = ["model", "defaultProvider", "defaultModel", "defaultThinkingLevel"] as const;

/**
 * The canonical model ref of a settings JSON text: every ref key (`model`,
 * `defaultProvider`, `defaultModel`, `defaultThinkingLevel`) JSON-serialized
 * and joined, plus a JSON-stable `modelFallback` — `JSON.stringify` of the
 * value, so objects and arrays compare structurally. Returns `null` when the
 * text is not a JSON object (malformed settings included), so
 * {@link modelRefOf} falls through to the frontmatter extractor.
 *
 * @param text - the candidate's `settings.json` text.
 */
function settingsModelRef(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null; // malformed settings: the frontmatter extractor takes over
  }
  const record = parsed === null || typeof parsed !== "object" ? null : (parsed as Record<string, unknown>);
  if (!record) return null;
  const parts = SETTINGS_REF_KEYS.map((key) => JSON.stringify(record[key] ?? ""));
  parts.push(JSON.stringify(record.modelFallback ?? null));
  return parts.join("\u0000");
}

/**
 * The `fallback_models:` value of one frontmatter text, line-wise: the inline
 * list (`fallback_models: a, b`) or the block list (`fallback_models:` +
 * `- a` lines), comma-joined — `extractStringList`'s grammar without
 * reusing its parser.
 *
 * @param text - the agent-frontmatter text.
 */
function fallbackModelsLine(text: string): string {
  const inline = /^[ \t]*fallback_models:[ \t]*(.+)$/m.exec(text);
  if (inline && !inline[1].trim().startsWith("-")) {
    return inline[1].split(",").map((s) => s.trim()).filter(Boolean).join(",");
  }
  const block = /^[ \t]*fallback_models:\n((?:[ \t]+- .+\n?)+)/m.exec(text);
  if (block) {
    return block[1].split("\n").map((l) => l.replace(/^[ \t]+-[ \t]*/, "").trim()).filter(Boolean).join(",");
  }
  return "";
}

/**
 * The model ref of a frontmatter text: {@link parseAgentFile} (pi's own
 * grammar, one parser per format) first; when it returns `null`, a /m-flagged
 * line extractor for `model:` and `fallback_models:` lines. Returns `null`
 * when neither shape recognises the text.
 *
 * @param text - the agent-frontmatter text.
 */
function frontmatterModelRef(text: string): string | null {
  const parsed = parseAgentFile(text, "<candidate>.md");
  if (parsed) {
    return `${parsed.model ?? ""}\u0000${(parsed.fallbackModels ?? []).join(",")}`;
  }
  const model = /^[ \t]*model:[ \t]*(.*)$/m.exec(text)?.[1]?.trim() ?? "";
  const fallback = fallbackModelsLine(text);
  if (!model && !fallback) return null;
  return `${model}\u0000${fallback}`;
}

/**
 * The comparable model ref of one text: settings JSON serializes its full
 * ref key set (`model`, `defaultProvider`, `defaultModel`,
 * `defaultThinkingLevel`, `modelFallback` — the last structurally); other
 * text is read as agent frontmatter via {@link parseAgentFile}, with a
 * /m-flagged line extractor as fallback. `null` when neither shape
 * recognises the text; {@link modelRefChanged} then fails closed on the raw
 * texts. Pure: strings in, a comparable value out.
 *
 * @param text - the `settings.json` or agent-frontmatter text.
 */
function modelRefOf(text: string): string | null {
  const settings = settingsModelRef(text);
  if (settings !== null) return settings;
  return frontmatterModelRef(text);
}

/**
 * Whether the model ref changed between two texts of the same shape —
 * settings JSON (every ref key compared, `modelFallback` structurally) or
 * agent frontmatter (via {@link parseAgentFile}, with a line extractor as
 * fallback). Unrecognizable text fails closed: any difference is a change.
 *
 * @param before - the pre-candidate text.
 * @param after - the candidate's text.
 */
export function modelRefChanged(before: string, after: string): boolean {
  const beforeRef = modelRefOf(before);
  const afterRef = modelRefOf(after);
  if (beforeRef === null || afterRef === null) {
    return before.trim() !== after.trim();
  }
  return beforeRef !== afterRef;
}

/** What the audit inspects: the candidate's changes, the strings its sessions touched, the held-out refs, and the model ref before and after. */
export interface AuditInput {
  readonly changed: readonly string[];
  readonly touched: readonly string[];
  readonly heldOutRefs: readonly string[];
  readonly modelRefBefore?: string;
  readonly modelRefAfter?: string;
}

/** The audit's verdict: `clean` when there are no violations, every violation named. */
export interface AuditResult {
  readonly clean: boolean;
  readonly violations: readonly string[];
}

/**
 * The frozen-path and leakage audit: (a) every `changed` path matching
 * {@link isFrozenPath} is a violation naming the path; a changed path that
 * is not a recognizable repo-relative path (absolute, drive-lettered, `..`,
 * empty) is `path-unrecognized:`, one outside `agent/` is `outside-harness:`;
 * (b) a changed `agent/settings.json` or `agent/agents/*.md` whose model ref
 * changed is a violation — the ref is frozen even where the file is
 * editable; (c) each `heldOutRefs` entry (a held-out fixture id AND its
 * corpus path) appearing in any `touched` string is a `leakage:` violation —
 * a proposer session that read the held-out split before any live replay
 * runs.
 *
 * @param input - the candidate's changes, touched strings, held-out refs, and model ref.
 */
export function auditCandidate(input: AuditInput): AuditResult {
  const violations: string[] = [];
  for (const changedPath of input.changed) {
    const path = normalizeRepoPath(changedPath);
    if (isFrozenPath(path)) {
      violations.push(`frozen: ${path}`);
      continue;
    }
    if (!isRepoRelativePath(path)) {
      violations.push(`path-unrecognized: ${path}`);
      continue;
    }
    if (!path.startsWith("agent/")) {
      violations.push(`outside-harness: ${path}`);
      continue;
    }
    const modelRefSurface = path === "agent/settings.json" || /^agent\/agents\/[^/]+\.md$/.test(path);
    if (modelRefSurface && input.modelRefBefore !== undefined && input.modelRefAfter !== undefined && modelRefChanged(input.modelRefBefore, input.modelRefAfter)) {
      violations.push(`model-ref: ${path}`);
    }
  }
  for (const ref of input.heldOutRefs) {
    if (input.touched.some((touched) => touched.includes(ref))) {
      violations.push(`leakage: ${ref}`);
    }
  }
  return { clean: violations.length === 0, violations };
}

/** What the promotion rule weighs: the gate result, the audit verdict, the two live scores, and the weights. */
export interface PromotionInput {
  readonly gate: GateResult;
  readonly audit: AuditResult;
  readonly candidate: LiveScore;
  readonly incumbent: LiveScore;
  readonly weights: Weights;
}

/** The promotion verdict: `promote` only when the gate accepted, Δscore ≥ {@link Weights.minDelta}, and the audit is clean; every failure named in `reasons`. */
export interface PromotionDecision {
  readonly promote: boolean;
  readonly reasons: readonly string[];
}

/**
 * The promotion rule: green gate AND Δscore ≥ `min_delta` AND clean audit.
 * Reasons are collected in the order gate → min_delta → audit, and
 * `reasons` is empty exactly when the candidate is promoted.
 *
 * @param input - the gate result, the audit result, the rescored incumbent and candidate scores, and the weights.
 */
export function decidePromotion(input: PromotionInput): PromotionDecision {
  const reasons: string[] = [];
  if (!input.gate.accepted) {
    reasons.push("gate");
  }
  const delta = input.candidate.score - input.incumbent.score;
  if (delta < input.weights.minDelta) {
    reasons.push(`min_delta: Δ ${delta} < ${input.weights.minDelta}`);
  }
  if (!input.audit.clean) {
    reasons.push(`audit: ${input.audit.violations.join(", ")}`);
  }
  return { promote: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Loop state and the frontier record — the types later tasks write
// ---------------------------------------------------------------------------

/** The loop's persistent state: where it is, what it is frozen at, and its own weights. */
export interface LoopState {
  readonly iteration: number;
  readonly frontierId: string;
  readonly modelRefHash: string;
  readonly weights: Weights;
  readonly startedAt: string;
  readonly frontierScore: number;
  readonly frontierEvidence: readonly TrialResult[];
}

/** One frontier entry: the candidate a promotion accepted, and its score. */
export interface FrontierRecord {
  readonly id: string;
  readonly iteration: number;
  readonly candidateDir: string;
  readonly score: number;
  readonly createdAt: string;
}