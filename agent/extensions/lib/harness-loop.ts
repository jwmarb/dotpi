/**
 * The pure core of the meta-harness loop: the state/candidate types, the
 * loop's paths, the blended live score, and the model-ref hash — the parts
 * suite) sits on. Pure: no pi import; every read and every write belongs to
 * the function that does it, so it loads from any top level and is trivially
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
 * ## The loop driver
 *
 * `runLoop` drives the loop end to end over two injected seams — the
 * {@link Proposer} and the {@link Evaluator} — so a suite pays for neither a
 * model call nor a spawn. The corpus and the leakage refs come through the
 * {@link CorpusSeam} option, not an import: the replay module imports this
 * one, and a direct import would close the lib cycle.

 * @module lib/harness-loop
 */

import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";

import { parseAgentFile } from "./agents.js";
import type { Fixture, GateResult } from "./analytics-gate.js";
import type { Opportunity } from "./analytics.js";
import { HARNESS_FIXTURES } from "./harness-loop-fixtures.js";
import { agentDir } from "./layout.js";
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
 * Whether a text carries a non-empty model ref: settings JSON beyond the
 * all-empty serialization, or agent frontmatter with a `model:` or
 * `fallback_models:` value. Used for a NEW surface file, whose absent
 * "before" has no comparable ref: a new file WITH a model ref changes the
 * frozen ref, one without it does not; and for a DELETED surface file, whose
 * only comparable text is the frontier's: the deletion is a change only when
 * that text carried a model ref. Pure: strings in, a verdict out.
 */
function hasModelRef(text: string): boolean {
  const settings = settingsModelRef(text);
  if (settings !== null) {
    const empty = [...SETTINGS_REF_KEYS.map(() => JSON.stringify("")), JSON.stringify(null)].join("\u0000");
    return settings !== empty;
  }
  const ref = frontmatterModelRef(text);
  return ref !== null && ref !== "\u0000";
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

/** One model-ref surface file's before/after pair: `before` is `null` when the frontier carries no such file — the candidate created it; `deleted` when the candidate deleted it, and only `before`'s model ref is read. */
export interface ModelRefSurface {
  readonly path: string;
  readonly before: string | null;
  readonly after: string;
  readonly deleted?: boolean;
}

/**
 * What the audit inspects: the candidate's changes, the strings its sessions
 * touched, the held-out refs, and the model ref before and after. Each
 * changed model-ref surface file is checked against its OWN {@link
 * ModelRefSurface} pair (`modelRefSurfaces`) — a new surface file's `null`
 * before is read as {@link hasModelRef}(after): a new file WITH a model ref
 * changes the frozen ref, one without it does not; a deleted surface file
 * (the `deleted` flag) is a change only when the frontier's text carried a
 * model ref. `modelRefBefore`/`modelRefAfter` are the single-pair fallback
 * for callers holding one surface in hand; `modelRefUnreadable` names the
 * surface files whose text could not be read — a recorded violation, never a
 * silent skip.
 */
export interface AuditInput {
  readonly changed: readonly string[];
  readonly touched: readonly string[];
  readonly heldOutRefs: readonly string[];
  readonly modelRefBefore?: string;
  readonly modelRefAfter?: string;
  readonly modelRefSurfaces?: readonly ModelRefSurface[];
  readonly modelRefUnreadable?: readonly string[];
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
 * (b) a changed `agent/settings.json` or `agent/agents/*.md` whose model
 * ref changed is a violation — the ref is frozen even where the file is
 * editable; each surface file is read from its own before/after pair, a new
 * surface file counted by {@link hasModelRef}(after), a deleted one by
 * {@link hasModelRef}(before), an unreadable one named;
 * (c) each `heldOutRefs` entry (a held-out fixture id AND its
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
    if (modelRefSurface) {
      const surface = input.modelRefSurfaces?.find((s) => normalizeRepoPath(s.path) === path);
      let changedRef = false;
      if (surface !== undefined) {
        changedRef = surface.deleted
          ? surface.before !== null && hasModelRef(surface.before)
          : surface.before === null
            ? hasModelRef(surface.after)
            : modelRefChanged(surface.before, surface.after);
      } else if (input.modelRefBefore !== undefined && input.modelRefAfter !== undefined) {
        changedRef = modelRefChanged(input.modelRefBefore, input.modelRefAfter);
      }
      if (changedRef) violations.push(`model-ref: ${path}`);
    }
  }
  for (const unreadable of input.modelRefUnreadable ?? []) violations.push(`model-ref-unreadable: ${unreadable}`);
  for (const ref of input.heldOutRefs) {
    // A ref matches a touched string by its own form, its POSIX form, its
    // basename, or its 40-hex id: a proposer that read the held-out split
    // through an absolute, MSYS, or `~` path form still leaves the id or the
    // `<id>.json` basename in the log — separator-agnostic by design.
    const forms = new Set([ref, ref.replaceAll("\\", "/"), basename(normalizeRepoPath(ref))]);
    const hex = /([0-9a-f]{40})/.exec(ref)?.[1];
    if (hex !== undefined) forms.add(hex);
    if (input.touched.some((touched) => [...forms].some((form) => touched.includes(form)))) {
      violations.push(`leakage: ${ref}`);
    }
  }
  return { clean: violations.length === 0, violations };
}

/**
 * Redact the held-out refs out of a mechanism text before it crosses into a
 * slug, the history, and the next prompt: every ref form (the ref itself, its
 * POSIX form, its basename) is removed, then the whitespace collapsed — one
 * leakage rejection must not re-echo through every later iteration's prompt.
 *
 * @param text - the mechanism's raw text.
 * @param refs - the held-out refs (ids and corpus paths).
 */
export function redactHeldOutRefs(text: string, refs: readonly string[]): string {
  let out = text;
  for (const ref of refs) {
    const forms = [ref, ref.replaceAll("\\", "/"), basename(normalizeRepoPath(ref))];
    for (const form of forms) {
      if (form !== "") out = out.split(form).join("");
    }
  }
  return out.replace(/\s+/g, " ").trim();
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

// ---------------------------------------------------------------------------
// Snapshots, diffs, and apply — the candidate tree surface
// ---------------------------------------------------------------------------

/** Top-level names a snapshot copies: the candidate's editable harness surface. */
export const SNAPSHOT_INCLUDE: readonly string[] = ["agents", "skills", "extensions", "prompts", "settings.json", "mcp.json"];

/** Top-level names a snapshot drops: machine state, caches, and secrets. */
export const SNAPSHOT_EXCLUDE: readonly string[] = ["sessions", "analytics", "subagent-runs", "pi-blackhole", "cache", "crashes.json", ".env", ".session-env.json"];

/** Basenames a snapshot never copies even under an included top level. */
const SNAPSHOT_SECRET_BASENAMES = new Set(["auth.json", "models-store.json"]);

/** Basename prefixes a snapshot never copies (the `mcp-auth*` secret files). */
const SNAPSHOT_SECRET_PREFIXES = ["mcp-auth"];

/** Basenames a snapshot drops at every depth: VCS state and build artifacts. */
const SNAPSHOT_EXCLUDED_BASENAMES = new Set([".git", "target"]);

/** Whether a relative path names a secret file the copy must still drop. */
function isSnapshotSecret(relPath: string): boolean {
  const base = basename(relPath);
  return SNAPSHOT_SECRET_BASENAMES.has(base) || SNAPSHOT_SECRET_PREFIXES.some((p) => base.startsWith(p));
}

/**
 * Whether a relative path is excluded from a snapshot: a `.git` or `target`
 * segment at any depth, or the consecutive pair `node_modules` → `.cache`
 * (the cache directory under a dependency dir). `node_modules` itself is
 * kept: its packages are runtime dependencies the candidate tree loads.
 */
function hasSnapshotExcludedSegment(relPath: string): boolean {
  const segments = normalizeRepoPath(relPath).split("/");
  return segments.some((segment, i) => SNAPSHOT_EXCLUDED_BASENAMES.has(segment) || (segment === ".cache" && segments[i - 1] === "node_modules"));
}

/**
 * Whether an agent-dir-relative path is snapshot surface: its top-level name
 * is in {@link SNAPSHOT_INCLUDE}, not in {@link SNAPSHOT_EXCLUDE}, not a
 * secret, carries no excluded segment (VCS state, build artifacts, and the
 * `node_modules/.cache` cache directory), and not frozen — `agent/` + the path is
 * `node_modules/.cache` cache directory), and not frozen — `agent/` + the path is
 * against {@link isFrozenPath}: the EDITABLE surface a candidate may change.
 * (The snapshot copies frozen files anyway — a candidate tree must be a
 * runnable harness — via {@link isFrozenSnapshotCopy}, which {@link
 * snapshotTree} accepts beside it; the rollback and apply paths keep the
 * frozen term, so the live tree's frozen files are never overwritten.)
 *
 * @param relPath - the path relative to an agent dir, POSIX form.
 */
export function isSnapshotPath(relPath: string): boolean {
  const path = normalizeRepoPath(relPath);
  const head = path.split("/")[0];
  return SNAPSHOT_INCLUDE.includes(head) && !SNAPSHOT_EXCLUDE.includes(head) && !isSnapshotSecret(path) && !hasSnapshotExcludedSegment(path) && !isFrozenPath(`agent/${path}`);
}

/**
 * Whether a relative path is a FROZEN file the snapshot copies anyway: the
 * frozen term of {@link isSnapshotPath} inverted, under an included top
 * level — a candidate tree must be a runnable harness, so the frozen
 * machinery rides along. {@link snapshotTree} copies it; {@link
 * applyToLiveTree} never installs it (a promotion or rollback leaves the
 * live tree's own frozen files alone).
 *
 * @param relPath - the path relative to an agent dir, POSIX form.
 */
function isFrozenSnapshotCopy(relPath: string): boolean {
  const path = normalizeRepoPath(relPath);
  const head = path.split("/")[0];
  return SNAPSHOT_INCLUDE.includes(head) && !SNAPSHOT_EXCLUDE.includes(head) && !isSnapshotSecret(path) && !hasSnapshotExcludedSegment(path) && isFrozenPath(`agent/${path}`);
}

/**
 * Whether a relative path belongs in the audit's change set: the snapshot
 * include/exclude rules — snapshot surface minus machine state, secrets, and
 * build artifacts — WITHOUT the frozen term. A frozen file the proposer wrote
 * must reach the audit, where {@link isFrozenPath} rejects it:
 * {@link isSnapshotPath} drops it (the snapshot never carries one), so the
 * real diff cannot.
 */
export function isChangeSetPath(relPath: string): boolean {
  const path = normalizeRepoPath(relPath);
  const head = path.split("/")[0];
  return SNAPSHOT_INCLUDE.includes(head) && !SNAPSHOT_EXCLUDE.includes(head) && !isSnapshotSecret(path) && !hasSnapshotExcludedSegment(path);
}
/**
 * Every file under a directory as an agent-dir-relative POSIX path, sorted.
 * An unreadable dir contributes nothing by default; `onUnreadable: "throw"`
 * rethrows instead — the diff and the restore walk need that: a subtree that
 * cannot be read must not report false equality.
 */
function walkFiles(dir: string, opts: { onUnreadable: "throw" | "skip" } = { onUnreadable: "skip" }): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      if (opts.onUnreadable === "throw") throw error;
      return;
    }
    for (const entry of entries) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!hasSnapshotExcludedSegment(child)) walk(join(abs, entry.name), child);
      } else if (entry.isFile()) out.push(child);
    }
  };
  walk(dir, "");
  out.sort();
  return out;
}

/**
 * Copy the snapshot surface from one agent dir to another: every file whose
 * relative path passes {@link isSnapshotPath} is copied with its layout
 * preserved (directories created as needed); machine state, excluded names,
 * preserved (directories created as needed); machine state, excluded names,
 * secrets, and build artifacts stay behind — FROZEN PATHS INCLUDED: a
 * candidate tree must be a runnable harness, so the frozen machinery rides
 * along (an unchanged copy produces no diff, and the audit still rejects a
 * MODIFIED frozen file); the scripts/ escape (`../../scripts/` a candidate's
 * analytics.ts imports) is a known handicap — the repo-root scripts/ is
 * outside the snapshot surface.
 *
 * @param srcAgentDir - the source agent dir.
 * @param destAgentDir - the destination agent dir.
 * @returns the copied paths, agent-dir-relative POSIX, sorted.
 */
export function snapshotTree(srcAgentDir: string, destAgentDir: string): string[] {
  const copied: string[] = [];
  for (const rel of walkFiles(srcAgentDir)) {
    if (!isSnapshotPath(rel) && !isFrozenSnapshotCopy(rel)) continue;
    const src = join(srcAgentDir, ...rel.split("/"));
    const dest = join(destAgentDir, ...rel.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    copied.push(rel);
  }
  return copied;
}

/** A dir's files by agent-dir-relative POSIX path, for set comparison. */
function fileIndex(dir: string, opts: { onUnreadable: "throw" | "skip" } = { onUnreadable: "skip" }): Map<string, string> {
  const index = new Map<string, string>();
  for (const rel of walkFiles(dir, opts)) index.set(rel, join(dir, ...rel.split("/")));
  return index;
}

/**
 * The repo-relative POSIX paths that differ between two agent dirs: added
 * (only in b), removed (only in a), and changed (in both, different bytes —
 * size first, then a byte compare). Sorted and `agent/`-prefixed, the shape
 * the audit's `changed` contract expects.
 *
 * @param aDir - the baseline agent dir.
 * @param bDir - the candidate agent dir.
 */
export function diffTrees(aDir: string, bDir: string): string[] {
  const a = fileIndex(aDir, { onUnreadable: "throw" });
  const b = fileIndex(bDir, { onUnreadable: "throw" });
  const changed: string[] = [];
  for (const [rel, abs] of a) {
    const other = b.get(rel);
    if (other === undefined) {
      changed.push(`agent/${rel}`);
      continue;
    }
    if (statSync(abs).size !== statSync(other).size || !readFileSync(abs).equals(readFileSync(other))) changed.push(`agent/${rel}`);
  }
  for (const rel of b.keys()) {
    if (!a.has(rel)) changed.push(`agent/${rel}`);
  }
  changed.sort();
  return changed;
}

/**
 * Install named files from a frontier snapshot into the live tree. A path
 * may carry the audit's `agent/`-prefixed shape (the {@link diffTrees}
 * output) or the snapshot's own agent-relative shape; a leading `agent/`
 * segment is stripped for resolution. A path that is not repo-relative —
 * empty, absolute, or carrying a `..` segment — throws rather than writing
 * outside the live dir. A file the snapshot lacks is removed from the live
 * tree when present — the proposer deleted it, so the live tree loses it too
 * (a rollback's restore set never names a missing file, so a rollback never
 * invents one); a file absent from both is a no-op.
 *
 * @param frontierSnapshot - the snapshot agent dir to copy from.
 * @param liveAgentDir - the live agent dir to install into.
 * @param files - the paths to install, either shape.
 * @returns the paths actually written or removed, in the shapes given.
 */
export function applyToLiveTree(frontierSnapshot: string, liveAgentDir: string, files: readonly string[]): string[] {
  const written: string[] = [];
  for (const file of files) {
    const rel = normalizeRepoPath(file).replace(/^agent\//, "");
    if (!isRepoRelativePath(rel)) throw new Error(`applyToLiveTree: not repo-relative: "${file}"`);
    if (isFrozenPath(`agent/${rel}`)) continue; // frozen: a promotion or rollback never writes one into the live tree
    const src = join(frontierSnapshot, ...rel.split("/"));
    const dest = join(liveAgentDir, ...rel.split("/"));
    if (existsSync(src)) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    } else if (existsSync(dest)) {
      rmSync(dest, { force: true }); // the proposer deleted it: the live tree loses it too
    } else {
      continue;
    }
    written.push(file);
  }
  return written;
}
// ---------------------------------------------------------------------------
// Iteration records and promotion provenance
// ---------------------------------------------------------------------------

/** One iteration's record: what ran, what it cost, and the verdict it earned. */
export interface IterationRecord {
  readonly iteration: number;
  readonly slug: string;
  readonly mechanism: string;
  readonly candidateDir: string;
  readonly changed: readonly string[];
  readonly gateAccepted: boolean;
  readonly audit: AuditResult;
  readonly liveScore: LiveScore | null;
  readonly incumbentScore: number;
  readonly verdict: "promoted" | "rejected" | "rollback";
  readonly reasons: readonly string[];
  readonly cost: number;
  readonly at: string;
}

/** One promotion's provenance: the change, its numbers, and its rollback. */
export interface PromotionProvenance {
  readonly id: string;
  readonly trigger: string;
  readonly effect: string;
  readonly filesChanged: readonly string[];
  readonly before: string;
  readonly after: string;
  readonly at: string;
}

/**
 * The iteration's directory name: `iterNN` plus the mechanism slugified to
 * `[a-z0-9-]` and trimmed; past 40 characters it is cut back to the last
 * dash so a truncated slug never ends mid-word. An empty slug yields the
 * bare padded number.
 *
 * @param iteration - the iteration number, zero-padded to two digits.
 * @param mechanism - the mechanism's description.
 */
export function iterationSlug(iteration: number, mechanism: string): string {
  const full = mechanism
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "");
  const head = full.slice(0, 40);
  const cut = head.lastIndexOf("-");
  const trimmed = full.length > 40 && cut > 0 ? full.slice(0, cut) : head;
  const prefix = `iter${String(iteration).padStart(2, "0")}`;
  return trimmed === "" ? prefix : `${prefix}-${trimmed}`;
}

/**
 * The iteration's directory under {@link LoopPaths.iterationsDir}:
 * `iterations/iterNN-<slug>` ({@link iterationSlug}).
 *
 * @param paths - the loop's paths.
 * @param iteration - the iteration number.
 * @param mechanism - the mechanism's description.
 */
export function iterationDir(paths: LoopPaths, iteration: number, mechanism: string): string {
  return join(paths.iterationsDir, iterationSlug(iteration, mechanism));
}

// ---------------------------------------------------------------------------
// State, history, and provenance I/O
// ---------------------------------------------------------------------------

/** The shape check of a persisted state: an object carrying iteration, frontierId, and weights. */
function isLoopState(parsed: unknown): parsed is LoopState {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  return typeof record.iteration === "number" && typeof record.frontierId === "string" && typeof record.weights === "object" && record.weights !== null;
}

/**
 * The loop's state, or `null` when the file is missing, unreadable, or not a
 * recognizable state — a resumed run reads the state file and never trusts a
 * corrupt one. Never throws.
 *
 * @param paths - the loop's paths.
 */
export function readState(paths: LoopPaths): LoopState | null {
  let text: string;
  try {
    text = readFileSync(paths.stateFile, "utf-8");
  } catch {
    return null; // missing or unreadable: no state yet
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isLoopState(parsed) ? parsed : null;
  } catch {
    return null; // corrupt: no state yet
  }
}

/**
 * Write the state atomically: `<file>.<pid>.tmp` then `renameSync` into
 * place, mirroring `lib/settings.ts`'s one write rule — a half-written state
 * file must not cost the loop its next run. The temp file is removed on
 * failure and the error rethrown.
 *
 * @param paths - the loop's paths.
 * @param state - the state to persist.
 */
export function writeState(paths: LoopPaths, state: LoopState): void {
  const tmp = `${paths.stateFile}.${process.pid}.tmp`;
  mkdirSync(dirname(paths.stateFile), { recursive: true });
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
    renameSync(tmp, paths.stateFile);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // A temp file that cannot be removed is litter, not a second failure.
    }
    throw error;
  }
}

/** Append one JSONL record to a file, creating its directory. */
function appendJsonl(file: string, record: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + "\n");
}

/** Parse a JSONL file into its parsed lines, skipping malformed ones, in order. */
function readJsonl(file: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch {
    return []; // no history yet
  }
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // a malformed line is skipped, not fatal
    }
  }
  return out;
}

/**
 * A file's text, or `undefined` when it cannot be read — the driver's
 * model-ref audit uses this to tell "no file" from "unreadable": a missing
 * before is a new file, an unreadable one is a recorded violation.
 */
function tryReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
}

/**
 * Append one iteration record to `history.jsonl` (JSONL, one record per
 * line).
 *
 * @param paths - the loop's paths.
 * @param record - the record to append.
 */
export function appendHistory(paths: LoopPaths, record: IterationRecord): void {
  appendJsonl(paths.historyFile, record);
}

/**
 * The iteration history in order; a malformed line is skipped, and a missing
 * file is an empty history.
 *
 * @param paths - the loop's paths.
 */
export function readHistory(paths: LoopPaths): IterationRecord[] {
  return readJsonl(paths.historyFile).filter((r): r is IterationRecord => r !== null && typeof r === "object" && !Array.isArray(r));
}

/**
 * Append promotion records to `provenance.jsonl` (JSONL, one record per
 * line).
 *
 * @param paths - the loop's paths.
 * @param records - the records to append.
 */
export function appendProvenance(paths: LoopPaths, records: readonly PromotionProvenance[]): void {
  for (const record of records) appendJsonl(paths.provenanceFile, record);
}

/**
 * The promotion provenance in order; a malformed line is skipped, and a
 * missing file is an empty list.
 *
 * @param paths - the loop's paths.
 */
export function readProvenance(paths: LoopPaths): PromotionProvenance[] {
  return readJsonl(paths.provenanceFile).filter((r): r is PromotionProvenance => r !== null && typeof r === "object" && !Array.isArray(r));
}

/** The state pieces a restart archives, directories first; the fixture corpus stays, reusable. */
const ARCHIVE_MOVED = ["iterations", "frontier", "loop_state.json", "frontier.json", "history.jsonl", "provenance.jsonl"] as const;

/** The Windows transient-rename backoff: EPERM/EBUSY/EACCES retry at 25/50/100 ms. */
const RENAME_RETRY_DELAYS_MS = [25, 50, 100] as const;

/** A synchronous sleep (the store-kernel `busy.ts` pattern). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Rename, retrying the Windows transient failures: EPERM/EBUSY/EACCES retry
 * at 25/50/100 ms, any other error throws at once. A mid-archive failure
 * must not strand a directory while the state file it belongs to moves on.
 */
function renameWithRetry(from: string, to: string): void {
  let lastError: unknown;
  for (const delay of [0, ...RENAME_RETRY_DELAYS_MS]) {
    if (delay > 0) sleepSync(delay);
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Archive the run for a restart: `iterations/` and `frontier/` move first,
 * then `loop_state.json`, `frontier.json`, `history.jsonl`, and
 * `provenance.jsonl`, into `archive/<ISO-stamp>/` (colons become dashes so
 * the name survives Windows); renames retry the Windows transient failures
 * (25/50/100 ms); `fixtures/` stays — a corpus is split metadata, reusable.
 * The loop's state is gone afterwards: a fresh {@link readState} is `null`.
 *
 * @param paths - the loop's paths.
 * @param at - the archive timestamp.
 * @returns the archive dir.
 */
export function archiveForRestart(paths: LoopPaths, at: Date): string {
  const dest = join(paths.root, "archive", at.toISOString().replace(/:/g, "-"));
  mkdirSync(dest, { recursive: true });
  for (const name of ARCHIVE_MOVED) {
    const src = join(paths.root, name);
    if (existsSync(src)) renameWithRetry(src, join(dest, name));
  }
  return dest;
}

/**
 * Roll back to a provenance id: the files of `frontier/<id>/` (the
 * iteration's snapshot) are the restore set, filtered through
 * {@link isSnapshotPath} — a hand-planted file the filter rejects is not
 * restored — and when `liveAgentDir` is given they are installed into the
 * live tree via {@link applyToLiveTree}. Throws `rollback: unknown id
 * "<id>"` when the id is in no provenance record and its snapshot dir is
 * absent — a rollback never invents state. The frontier record itself is
 * left to the caller's state write.
 *
 * @param paths - the loop's paths.
 * @param id - the provenance id to roll back to.
 * @param liveAgentDir - the live agent dir to install into, when given.
 */
export function rollbackProvenance(paths: LoopPaths, id: string, liveAgentDir?: string): { restored: string[]; frontierId: string } {
  const known = readProvenance(paths).some((record) => record.id === id);
  const snapshotDir = join(paths.frontierDir, id);
  const hasSnapshot = existsSync(snapshotDir);
  if (!known && !hasSnapshot) throw new Error(`rollback: unknown id "${id}"`);
  const snapshotRel = hasSnapshot ? walkFiles(snapshotDir, { onUnreadable: "throw" }).filter(isSnapshotPath) : [];
  const restoreSet = new Set(snapshotRel);
  const files = snapshotRel.map((rel) => `agent/${rel}`);
  if (liveAgentDir === undefined) return { restored: files, frontierId: id };
  // The restore set is the snapshot's own files — but a promotion may have
  // ADDED files the snapshot lacks, and a rollback must remove them: diff the
  // live tree against the target snapshot over the snapshot surface and drop
  // the live files the target does not carry.
  const liveRel = walkFiles(liveAgentDir, { onUnreadable: "throw" }).filter(isSnapshotPath);
  const removed = liveRel.filter((rel) => !restoreSet.has(rel)).map((rel) => `agent/${rel}`);
  const restored = applyToLiveTree(snapshotDir, liveAgentDir, [...files, ...removed]);
  return { restored, frontierId: id };
}

/**
 * Whether a string is a rollback id's shape: a provenance id (`iterNN-slug`)
 * — non-empty, no path separator, no `..`, no drive letter, not absolute, not
 * `~`/`@`-prefixed. The CLI validates before a `join`, so a traversal-shaped
 * id never reaches the filesystem.
 *
 * @param id - the candidate rollback id.
 */
export function isRollbackId(id: string): boolean {
  return id !== "" && !id.includes("/") && !id.includes("\\") && !id.includes("..") && !/^[A-Za-z]:/.test(id) && !id.startsWith("~") && !id.startsWith("@") && id !== ".";
}

// ---------------------------------------------------------------------------
// The loop driver: the proposer and evaluator seams, runLoop, the prompt, the summary
// ---------------------------------------------------------------------------

/** One corpus fixture as the loop sees it: the replay module's `ReplayFixture` is structural here — importing its type would close the lib cycle (the replay module imports this one), so the driver injects the real fixtures through {@link CorpusSeam}. */
export interface CorpusFixture {
  readonly id: string;
  readonly split: "held-in" | "held-out";
  readonly trigger: string;
}

/**
 * The corpus seam: the driver wires the replay module's `readCorpus` and
 * `heldOutRefs` into it; without it the loop replays an empty corpus and the
 * audit knows no leakage refs. Injected because the replay module imports this
 * one — a direct import would close the lib cycle.
 */
export interface CorpusSeam {
  readonly readCorpus: (paths: LoopPaths) => readonly CorpusFixture[];
  readonly heldOutRefs: (paths: LoopPaths) => readonly string[];
}

/** The default corpus seam: nothing on disk is read, no leakage ref is known. */
const EMPTY_CORPUS: CorpusSeam = { readCorpus: () => [], heldOutRefs: () => [] };

/** What the proposer is given: its iteration, its working dirs, the dev split, the history, and the findings. */
export interface ProposerRequest {
  readonly iteration: number;
  readonly slug: string;
  readonly frontierDir: string;
  readonly candidateDir: string;
  readonly devFixturesDir: string;
  readonly sessionLogDir: string;
  readonly history: readonly IterationRecord[];
  readonly findings: readonly Opportunity[];
}

/** What the proposer returns: the mechanism it built, the repo-relative POSIX paths it changed, the strings its sessions touched (the leakage audit's input), and the proposer child's measured cost. */
export interface ProposerResult {
  readonly mechanism: string;
  readonly changed: readonly string[];
  readonly touched: readonly string[];
  readonly cost: number;
}

/** The proposer seam: one candidate over the frontier, its mechanism named, the edit done. */
export type Proposer = (req: ProposerRequest) => Promise<ProposerResult>;

/** What the evaluator is given: the candidate dir, the replay corpus, the trial count, and the deterministic fixtures the gate replays. */
export interface EvaluatorRequest {
  readonly candidateDir: string;
  readonly fixtures: readonly CorpusFixture[];
  readonly trials: number;
  readonly deterministic: readonly Fixture[];
}

/** What the evaluator returns: the gate verdict, the live split's score (`null` when the gate is red and no spawn ran), every trial, and the summed cost. */
export interface EvaluatorResult {
  readonly gate: GateResult;
  readonly live: LiveScore | null;
  readonly trials: readonly TrialResult[];
  readonly cost: number;
}

/** The evaluator seam: the deterministic gate first, the live split only when the gate is green. */
export type Evaluator = (req: EvaluatorRequest) => Promise<EvaluatorResult>;

/** The loop's knobs: the dirs it runs over, the iteration/trial counts, the weights, the budget, and the two seams. */
export interface RunLoopOptions {
  readonly agentDirPath?: string;
  readonly liveAgentDir?: string;
  readonly iterations?: number;
  readonly trials?: number;
  readonly weights?: Weights;
  readonly apply?: boolean;
  readonly restart?: boolean;
  readonly maxBudgetUsd?: number;
  readonly corpus?: CorpusSeam;
  readonly findings?: readonly Opportunity[];
  readonly proposer: Proposer;
  readonly evaluator: Evaluator;
  readonly log?: (line: string) => void;
}

/** One run's summary: how it stopped, where the frontier stands, every iteration record it wrote, and the ids it promoted. */
export interface LoopSummary {
  readonly startedAt: string;
  readonly stoppedBy: "iterations" | "budget" | "model-ref-changed" | "error";
  readonly frontierId: string;
  readonly frontierScore: number;
  readonly iterations: IterationRecord[];
  readonly promoted: string[];
}

/** Write `frontier.json`: the frontier record of the current frontier. */
function writeFrontierRecord(paths: LoopPaths, record: FrontierRecord): void {
  mkdirSync(dirname(paths.frontierFile), { recursive: true });
  writeFileSync(paths.frontierFile, JSON.stringify(record, null, 2) + "\n");
}

/**
 * The loop driver: seed-or-resume the state, then per iteration — snapshot the
 * frontier into the candidate dir, run the proposer, audit the REAL diff
 * (diffTrees ∪ the self-report) with every model-ref surface checked against
 * its own frontier/candidate pair, run the evaluator (only on a clean audit:
 * a rule violation costs no tokens), decide against the RESCORED incumbent,
 * promote (snapshot, provenance, apply when opted in) or record. The
 * iteration advances on every path and the state flushes before the next
 * iteration, so an interrupted loop resumes; any throw inside an iteration
 * becomes a rejection record and stops the loop (stoppedBy "error", state
 * resumable). Stops on the iteration cap, the budget (checked BEFORE the
 * next iteration starts), a no-change proposal, an unmeasured seed or resumed frontier,
 * a missing frontier snapshot, or a model ref that changed (each names
 * `--restart` where it applies).
 *
 * @param options - the dirs, the counts, the budget, and the two seams.
 * @returns the run's summary.
 */
export async function runLoop(options: RunLoopOptions): Promise<LoopSummary> {
  const startedAt = new Date().toISOString();
  const agentDirPath = options.agentDirPath ?? agentDir();
  const liveAgentDir = options.liveAgentDir ?? agentDirPath;
  const paths = loopPaths(agentDirPath);
  const log = options.log ?? ((): void => {});
  const wanted = options.iterations ?? 1;
  const corpus = options.corpus ?? EMPTY_CORPUS;
  let spent = 0;
  let stoppedBy: LoopSummary["stoppedBy"] = "iterations";
  const records: IterationRecord[] = [];
  const promoted: string[] = [];
  if (options.restart) {
    const archive = archiveForRestart(paths, new Date());
    log(`restart: the previous run is archived at ${archive}`);
  }
  let state = readState(paths);
  if (state === null) {
    // The frozen model must be a real ref before any spend: an empty
    // defaultModel would spawn every replay with `--model ""` — fail fast.
    if (String(readAgentSettings(agentDirPath).defaultModel ?? "").trim() === "") {
      log("the frozen model ref is empty — set defaultModel in the agent dir's settings.json (re-run with --restart)");
      return { startedAt, stoppedBy: "error", frontierId: "base", frontierScore: 0, iterations: records, promoted };
    }
    // Seed the frontier at "base": the live tree's own snapshot and the live
    // tree's own live evidence — the evaluator runs on the live dir itself.
    const weights = options.weights ?? DEFAULT_WEIGHTS;
    const frontierDir = join(paths.frontierDir, "base");
    snapshotTree(liveAgentDir, frontierDir);
    const baseline = await options.evaluator({ candidateDir: liveAgentDir, fixtures: corpus.readCorpus(paths), trials: options.trials ?? TRIALS, deterministic: HARNESS_FIXTURES });
    spent += baseline.cost;
    const evidence = baseline.trials;
    // The seed baseline must be MEASURED: a red gate, an empty corpus, or an
    // all-incomplete trial set leaves the incumbent unmeasured — score 0 would
    // misarm the promotion bar. Stop, named, with no iteration AND no state:
    if (!baseline.gate.accepted || evidence.length === 0 || evidence.every((t) => !t.completed)) {
      log(`the seed baseline is unmeasured (${baseline.gate.accepted ? "no completed trial" : "red gate"}) — stopped, no iteration runs, no state written`);
      const seedScore = scoreLive(evidence, weights).score;
      // No usable state on the unmeasured path: a written score-0 state would
      // let the next run resume and promote against an incumbent it never
      // measured. The frontier record stays unwritten too — nothing to record.
      return { startedAt, stoppedBy: "error", frontierId: "base", frontierScore: seedScore, iterations: records, promoted };
    }
    const score = scoreLive(evidence, weights).score;
    state = { iteration: 0, frontierId: "base", modelRefHash: modelRefHash(agentDirPath), weights, startedAt, frontierScore: score, frontierEvidence: evidence };
    writeState(paths, state);
    writeFrontierRecord(paths, { id: "base", iteration: 0, candidateDir: frontierDir, score, createdAt: startedAt });
    log(`seeded the frontier at base (score ${score})`);
  } else if (state.frontierEvidence.length === 0 || state.frontierEvidence.every((t) => !t.completed)) {
    // The same unmeasured rule on resume: a resumed run must never promote
    // against an incumbent it never measured.
    log(`the frontier is unmeasured (${state.frontierEvidence.length === 0 ? "no evidence" : "no completed trial"}) — stopped, no iteration runs`);
    return { startedAt, stoppedBy: "error", frontierId: state.frontierId, frontierScore: state.frontierScore, iterations: records, promoted };
  } else if (modelRefHash(agentDirPath) !== state.modelRefHash) {
    log("the model ref changed since the last run — the frozen model moved; re-run with --restart");
    return { startedAt, stoppedBy: "model-ref-changed", frontierId: state.frontierId, frontierScore: state.frontierScore, iterations: records, promoted };
  } else if (!existsSync(join(paths.frontierDir, state.frontierId))) {
    log(`the frontier snapshot for ${state.frontierId} is gone — re-run with --restart`);
    return { startedAt, stoppedBy: "error", frontierId: state.frontierId, frontierScore: state.frontierScore, iterations: records, promoted };
  }
  const trials = options.trials ?? TRIALS;
  const effectiveWeights = options.weights ?? state.weights;
  const findings = options.findings ?? [];
  for (let i = 0; i < wanted; i += 1) {
    if (options.maxBudgetUsd !== undefined && spent > options.maxBudgetUsd) {
      stoppedBy = "budget";
      log(`budget exhausted (${spent} > ${options.maxBudgetUsd}) — stopping before iteration ${i + 1}`);
      break;
    }
    const iteration: number = state.iteration + 1;
    const frontierSnapshot = join(paths.frontierDir, state.frontierId);
    // The candidate dir carries a provisional name until the mechanism names
    // its real one — the proposer needs a dir to edit before the mechanism exists.
    const candidateDir = join(paths.iterationsDir, iterationSlug(iteration, "candidate"));
    const incumbent = scoreLive(state.frontierEvidence, effectiveWeights);
    const at = new Date().toISOString();
    let record: IterationRecord;
    let threw = false;
    try {
      // Defensive: a stale provisional dir from an interrupted run is replaced,
      // never merged into.
      if (existsSync(candidateDir)) rmSync(candidateDir, { recursive: true, force: true });
      snapshotTree(frontierSnapshot, candidateDir);
      const history = readHistory(paths);
      const proposal = await options.proposer({ iteration, slug: iterationSlug(iteration, "candidate"), frontierDir: frontierSnapshot, candidateDir, devFixturesDir: join(paths.fixturesDir, "dev"), sessionLogDir: join(candidateDir, "proposer_sessions"), history, findings });
      spent += proposal.cost ?? 0;
      // The mechanism crosses into the slug, the history, and the next
      // iteration's prompt: redact the held-out refs out of it first, so one
      // leakage rejection never re-echoes.
      const mechanism = redactHeldOutRefs(proposal.mechanism, corpus.heldOutRefs(paths));
      const slug = iterationSlug(iteration, mechanism);
      const finalDir = iterationDir(paths, iteration, mechanism);
      // Defensive: the final dir is unique per iteration; a stale one is replaced.
      if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true });
      renameSync(candidateDir, finalDir);
      // The real change set: the frontier snapshot vs the candidate tree, the
      // snapshot surface (state, secrets, artifacts out) — frozen paths stay
      // in, so the audit's isFrozenPath can see an undeclared frozen edit;
      // the self-report cannot hide one nor fake a phantom one.
      const changedReal = diffTrees(frontierSnapshot, finalDir)
        .map((path) => path.slice("agent/".length))
        .filter(isChangeSetPath)
        .map((path) => `agent/${path}`);
      // A no-op proposal (killed or idle proposer, or a phantom self-report):
      // the REAL diff is empty, so the evaluator never runs — a rejection
      // costs the proposer alone, and a lying self-report cannot promote a
      // byte-identical candidate.
      const noChange = changedReal.length === 0;
      // The audit sees the union of the real diff and the self-report: an
      // over-declared path is audited too.
      const changedAudit = Array.from(new Set([...proposal.changed, ...changedReal])).sort();
      // Every changed model-ref surface is checked against its OWN before
      // (the frontier) and after (the candidate) text; a new surface file's
      // absent before is read as hasModelRef(after), and an unreadable
      // surface file is a recorded violation, never a silent skip.
      const surfaces: ModelRefSurface[] = [];
      const unreadable: string[] = [];
      for (const changed of changedAudit) {
        const path = normalizeRepoPath(changed);
        if (path !== "agent/settings.json" && !/^agent\/agents\/[^/]+\.md$/.test(path)) continue;
        const rel = path.replace(/^agent\//, "").split("/");
        if (!existsSync(join(finalDir, ...rel))) {
          // A deletion: the frontier's own text is the only evidence, and
          // tryReadFile's undefined means "missing" OR "unreadable" — so
          // existence is probed first. A path absent from the frontier is a
          // phantom (skip); one present but unreadable is a recorded
          // violation, never a silent skip.
          const beforePath = join(frontierSnapshot, ...rel);
          if (!existsSync(beforePath)) continue;
          const before = tryReadFile(beforePath);
          if (before === undefined) {
            unreadable.push(path);
            continue;
          }
          surfaces.push({ path, before, after: "", deleted: true });
          continue;
        }
        const after = tryReadFile(join(finalDir, ...rel));
        if (after === undefined) {
          unreadable.push(path);
          continue;
        }
        // tryReadFile's undefined means "missing" OR "unreadable": existence
        // is probed first, so a frontier file that is there but unreadable is
        // a recorded violation, never a silent skip (the deletion branch's rule).
        const beforePath = join(frontierSnapshot, ...rel);
        const before = existsSync(beforePath) ? tryReadFile(beforePath) : null;
        if (before === undefined) {
          unreadable.push(path);
          continue;
        }
        surfaces.push({ path, before, after });
      }
      const heldOut = corpus.heldOutRefs(paths);
      const audit = auditCandidate({ changed: changedAudit, touched: proposal.touched, heldOutRefs: heldOut, modelRefSurfaces: surfaces, modelRefUnreadable: unreadable });
      // The evaluator runs only on a clean audit AND a real change: a rule
      // violation or a no-op costs no tokens.
      const evaluation = audit.clean && !noChange ? await options.evaluator({ candidateDir: finalDir, fixtures: corpus.readCorpus(paths), trials, deterministic: HARNESS_FIXTURES }) : null;
      if (evaluation !== null) spent += evaluation.cost;
      if (!audit.clean) {
        // The persisted reasons cross into the next prompt's history: redact
        // the held-out refs out before they persist.
        record = { iteration, slug, mechanism, candidateDir: finalDir, changed: changedReal, gateAccepted: false, audit, liveScore: null, incumbentScore: incumbent.score, verdict: "rejected", reasons: audit.violations.map((v) => redactHeldOutRefs(v, heldOut)), cost: proposal.cost ?? 0, at };
      } else if (noChange || evaluation === null) {
        // A no-op proposal (killed or idle proposer): the evaluator never ran — a rejection costs the proposer alone.
        record = { iteration, slug, mechanism, candidateDir: finalDir, changed: changedReal, gateAccepted: false, audit, liveScore: null, incumbentScore: incumbent.score, verdict: "rejected", reasons: ["no-change"], cost: proposal.cost ?? 0, at };
      } else if (evaluation.live === null) {
        // A red gate: no live spawn ran, the loop reads it as a rejection.
        record = { iteration, slug, mechanism, candidateDir: finalDir, changed: changedReal, gateAccepted: evaluation.gate.accepted, audit, liveScore: null, incumbentScore: incumbent.score, verdict: "rejected", reasons: ["gate"], cost: (proposal.cost ?? 0) + evaluation.cost, at };
      } else {
        const decision = decidePromotion({ gate: evaluation.gate, audit, candidate: evaluation.live, incumbent, weights: effectiveWeights });
        record = { iteration, slug, mechanism, candidateDir: finalDir, changed: changedReal, gateAccepted: evaluation.gate.accepted, audit, liveScore: evaluation.live, incumbentScore: incumbent.score, verdict: decision.promote ? "promoted" : "rejected", reasons: decision.reasons, cost: (proposal.cost ?? 0) + evaluation.cost, at };
        if (decision.promote) {
          const newId = slug;
          const snapshot = join(paths.frontierDir, newId);
          snapshotTree(finalDir, snapshot);
          appendProvenance(paths, [{ id: newId, trigger: mechanism, effect: `${incumbent.score} → ${evaluation.live.score}`, filesChanged: changedReal, before: String(incumbent.score), after: String(evaluation.live.score), at }]);
          writeFrontierRecord(paths, { id: newId, iteration, candidateDir: snapshot, score: evaluation.live.score, createdAt: at });
          if (options.apply) applyToLiveTree(snapshot, liveAgentDir, changedReal);
          state = { iteration, frontierId: newId, modelRefHash: state.modelRefHash, weights: effectiveWeights, startedAt: state.startedAt, frontierScore: evaluation.live.score, frontierEvidence: evaluation.trials };
          promoted.push(newId);
          log(`promoted ${newId} (score ${evaluation.live.score})`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`iteration ${iteration} threw: ${message} — rejected`);
      record = { iteration, slug: iterationSlug(iteration, "candidate"), mechanism: "", candidateDir, changed: [], gateAccepted: false, audit: { clean: true, violations: [] }, liveScore: null, incumbentScore: incumbent.score, verdict: "rejected", reasons: [message], cost: 0, at };
      threw = true;
    }
    // The iteration advances on EVERY path — promotion, rejection, audit
    // rejection, red gate, and throw alike: the flushed state is what the next
    // iteration resumes from, and a repeated number would collide the
    // provisional and final iteration dirs.
    state = { ...state, iteration, weights: effectiveWeights };
    appendHistory(paths, record);
    writeState(paths, state);
    records.push(record);
    if (threw) {
      stoppedBy = "error";
      break;
    }
    if (options.maxBudgetUsd !== undefined && spent > options.maxBudgetUsd) {
      stoppedBy = "budget";
      log(`budget exhausted (${spent} > ${options.maxBudgetUsd}) — stopping after iteration ${iteration}`);
      break;
    }
  }
  return { startedAt, stoppedBy, frontierId: state.frontierId, frontierScore: state.frontierScore, iterations: records, promoted };
}

/**
 * The proposer's brief: the dev split's path (the held-out split is the
 * proposer's to find — its ids and paths never appear here), the frozen-path
 * list and the model-ref freeze, the iteration history, and the findings. One
 * mechanism: name it, build exactly it.
 *
 * @param req - the proposer's request.
 * @param corpusPaths - the corpus's dirs; only `devDir` is named — the
 *   held-out split stays out of the prompt by construction.
 */
export function renderProposerPrompt(req: ProposerRequest, corpusPaths: { devDir: string }): string {
  const lines: string[] = [
    `Iteration ${req.iteration}: propose ONE mechanism for the frozen harness.`,
    "",
    `Dev fixtures: ${corpusPaths.devDir} — replay the dev split only; the held-out split is yours to find, never to read.`,
    "",
    "Rules:",
    "- one mechanism: name it, build exactly it, nothing else",
    "- the model refs are frozen: settings.json's model keys and every agents/*.md model: line",
    "- frozen paths — you may never edit:",
    ...FROZEN_PATTERNS.map((pattern) => `  - ${pattern}`),
    "",
  ];
  if (req.history.length > 0) {
    lines.push("History:");
    for (const record of req.history) {
      lines.push(`- iter${String(record.iteration).padStart(2, "0")} ${record.mechanism} — ${record.verdict}${record.reasons.length > 0 ? ` (${record.reasons.join(", ")})` : ""}`);
    }
    lines.push("");
  }
  if (req.findings.length > 0) {
    lines.push("Findings:");
    for (const finding of req.findings) lines.push(`- ${finding.id} ${finding.rule} on ${finding.scope}: ${finding.detail}`);
    lines.push("");
  }
  lines.push(`Your candidate tree: ${req.candidateDir}`);
  lines.push(`Write your session log to ${req.sessionLogDir}.`);
  return lines.join("\n");
}

/**
 * The run's summary: one line per iteration record, the frontier's score, and
 * the provenance ids.
 *
 * @param summary - the run's summary.
 * @param paths - the loop's paths; the provenance ids are read from disk.
 */
export function summarizeLoop(summary: LoopSummary, paths: LoopPaths): string {
  const lines = summary.iterations.map((record) => `iter${String(record.iteration).padStart(2, "0")} ${record.mechanism} — ${record.verdict}${record.reasons.length > 0 ? ` (${record.reasons.join(", ")})` : ""}`);
  lines.push(`frontier ${summary.frontierId} — score ${summary.frontierScore}`);
  const ids = readProvenance(paths).map((record) => record.id);
  if (ids.length > 0) lines.push(`provenance: ${ids.join(", ")}`);
  return lines.join("\n");
}