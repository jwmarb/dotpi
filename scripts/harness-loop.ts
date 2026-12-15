#!/usr/bin/env bun
/**
 * harness-loop — the CLI driver over the meta-harness loop core:
 * `run` builds the replay corpus when none exists (buildReplaySpecs, then
 * recordBaselines on the live tree — which measures the baselines and writes
 * the corpus itself), then drives `runLoop`
 * with the real seams — `piProposer()`, `piEvaluator()`, and the corpus seam
 * over `readCorpus`/`heldOutRefs` — and prints `summarizeLoop`'s summary.
 * The seams are injectable ({@link CliDeps}): a suite pays for neither a
 * model call nor a spawn. `status` prints the loop state, the frontier
 * score, and the last verdicts; `rollback <id>` restores the frontier
 * snapshot the provenance names (with `--apply`, into the live tree) and
 * re-points the state and `frontier.json` with the re-measured evidence — a
 * live cost per rollback: the deterministic gate plus live replays over the
 * corpus; a red gate or empty evidence leaves the pointer); `audit` prints the frozen list,
 * the state layout, the current frontier's deterministic-gate verdict, and
 * the per-iteration leakage verdicts; `fixtures` lists the corpus manifest.
 *
 * The CLI never writes outside `<agentDir>/analytics/meta-harness/`: the
 * loop state, the frontier, the history, the provenance, the corpus, and
 * the snapshots all live under there (the gitignored `analytics/` rule).
 *
 * @module scripts/harness-loop
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { gate } from "../agent/extensions/lib/analytics-gate.js";
import {
	appendHistory,
	DEFAULT_WEIGHTS,
	type CorpusSeam,
	type Evaluator,
	type Proposer,
	FROZEN_PATTERNS,
	isRollbackId,
	type LoopPaths,
	loopPaths,
	type LoopState,
	modelRefHash,
	MAX_BUDGET_USD,
	readHistory,
	readProvenance,
	readState,
	rollbackProvenance,
	runLoop,
	scoreLive,
	summarizeLoop,
	TRIALS,
	type Weights,
	writeState,
} from "../agent/extensions/lib/harness-loop.js";
import { HARNESS_FIXTURES } from "../agent/extensions/lib/harness-loop-fixtures.js";
import {
	buildReplaySpecs,
	defaultSpawn,
	frozenModelRef,
	heldOutRefs,
	piEvaluator,
	piProposer,
	readCorpus,
	recordBaselines,
	type CorpusManifest,
} from "../agent/extensions/lib/harness-loop-replay.js";
import { agentDir } from "../agent/extensions/lib/layout.js";

/** The usage line the entry point writes on a bad invocation. */
export const USAGE =
	"usage: bun scripts/harness-loop.ts [run [--iterations N] [--trials 3] [--min-delta 0.01] [--max-budget-usd 20] [--apply] [--restart] [--dev N] [--held-out N] | status | rollback <id> | audit | fixtures]";

/** The driver's options: the command, its knobs, the agent dir, and the log sink. */
export interface CliOptions {
	/** The command: `run` drives the loop; the rest read the state. */
	readonly command: "run" | "status" | "rollback" | "audit" | "fixtures";
	/** The iteration cap for `run`. */
	readonly iterations: number;
	/** The trial count per fixture for `run`. */
	readonly trials: number;
	/** The scoring weights for `run` — the spec's by default, `--min-delta` overriding. */
	readonly weights: Weights;
	/** `--apply`: the promotion installs into the live tree; off by default. */
	readonly apply: boolean;
	/** `--restart`: archive the previous run and re-number from iteration 1. */
	readonly restart: boolean;
	/** `--max-budget-usd`: the loop's USD budget cap — {@link MAX_BUDGET_USD} by default. */
	readonly maxBudgetUsd: number;
	/** The dev-split size for the corpus build (`--dev`). */
	readonly devCount: number;
	/** The held-out-split size for the corpus build (`--held-out`). */
	readonly heldOutCount: number;
	/** The provenance id `rollback <id>` restores. */
	readonly rollbackId?: string;
	/** The agent dir the loop lives under — its `analytics/meta-harness/` subtree. */
	readonly agentDirPath: string;
	/** Where the run's notes go; stdout by default. */
	readonly log?: (line: string) => void;
}

/** The injectable seams: a suite replaces the proposer, the evaluator, the corpus build, or the whole loop driver. */
export interface CliDeps {
	/** The proposer seam; `piProposer()` by default. */
	readonly proposer?: Proposer;
	/** The evaluator seam; `piEvaluator()` by default. */
	readonly evaluator?: Evaluator;
	/** The loop driver itself; `runLoop` by default. */
	readonly runLoopImpl?: typeof runLoop;
	/** The corpus build; {@link buildCorpusDefault} by default — a suite injects a fake and pays for no spawn. */
	readonly buildCorpusImpl?: BuildCorpus;
}


/** The corpus build's knobs: where the specs come from, the split sizes, and the trial count. */
export interface CorpusBuildKnobs {
	readonly agentDirPath: string;
	readonly devCount: number;
	readonly heldOutCount: number;
	readonly trials: number;
}

/** The corpus-build seam: build the replay specs and record the baselines — {@link buildCorpusDefault} by default. */
export type BuildCorpus = (paths: LoopPaths, knobs: CorpusBuildKnobs) => void | Promise<void>;

/**
 * The default corpus build: `buildReplaySpecs` over the live tree, then
 * `recordBaselines` — which measures every baseline and writes the corpus
 * itself (writeCorpus lands at its end), so a throw mid-measurement leaves no
 * manifest for a later run to mistake for a built corpus.
 */
export const buildCorpusDefault: BuildCorpus = async (paths, knobs) => {
	const fixtures = buildReplaySpecs({ agentDirPath: knobs.agentDirPath, devCount: knobs.devCount, heldOutCount: knobs.heldOutCount });
	await recordBaselines(paths, fixtures, { trials: knobs.trials, spawn: defaultSpawn, modelRef: frozenModelRef(knobs.agentDirPath), liveAgentDir: knobs.agentDirPath });
};
/** The commands `parseCliArgs` accepts as the first argument. */
const COMMANDS: readonly string[] = ["run", "status", "rollback", "audit", "fixtures"];

/** The run flags and their defaults: `--iterations`, `--trials`, `--min-delta`, `--max-budget-usd`, `--apply`, `--restart`, `--dev`, `--held-out`. */
interface RunFlags {
	readonly iterations: number;
	readonly trials: number;
	readonly minDelta: number;
	readonly apply: boolean;
	readonly restart: boolean;
	readonly maxBudgetUsd: number;
	readonly devCount: number;
	readonly heldOutCount: number;
}

const DEFAULT_RUN_FLAGS: RunFlags = { iterations: 1, trials: TRIALS, minDelta: DEFAULT_WEIGHTS.minDelta, maxBudgetUsd: MAX_BUDGET_USD, apply: false, restart: false, devCount: 3, heldOutCount: 2 };

/**
 * Parse the command line: the first argument is the command (the usage
 * string on anything else), `rollback` takes its id as the second, and the
 * run flags (`--iterations`, `--trials`, `--min-delta`, `--apply`,
 * `--restart`, `--dev`, `--held-out`) apply to `run` (and `--apply` to
 * `rollback`). A string — the usage error plus the offending argument — on a
 * bad invocation; an empty argv is `status` with the spec's defaults.
 *
 * @param argv - the arguments after the program name.
 */
export function parseCliArgs(argv: readonly string[]): CliOptions | string {
	const first = argv[0];
	const command: CliOptions["command"] = (first === undefined ? "status" : first) as CliOptions["command"];
	if (!COMMANDS.includes(command)) return `${USAGE}\nunknown argument: ${first ?? ""}`;
	let flags: RunFlags = DEFAULT_RUN_FLAGS;
	let rollbackId: string | undefined;
	let i = 1;
	if (command === "rollback") {
		rollbackId = argv[1];
		if (rollbackId === undefined) return `${USAGE}\nrollback needs an id`;
		i = 2;
	}
	let iterations = flags.iterations;
	let trials = flags.trials;
	let minDelta = flags.minDelta;
	let apply = flags.apply;
	let restart = flags.restart;
	let devCount = flags.devCount;
	let heldOutCount = flags.heldOutCount;
	let maxBudgetUsd = flags.maxBudgetUsd;
	for (; i < argv.length; i++) {
		const arg = argv[i];
		if (command !== "run" && command !== "rollback") return `${USAGE}\nunknown argument: ${arg}`;
		if (arg === "--apply") {
			apply = true;
			continue;
		}
		// Run-only from here: rollback accepts --apply and nothing else.
		if (command !== "run") return `${USAGE}\nunknown argument: ${arg}`;
		if (arg === "--restart") {
			restart = true;
			continue;
		}
		if (arg === "--iterations" || arg === "--trials" || arg === "--dev" || arg === "--held-out" || arg === "--min-delta" || arg === "--max-budget-usd") {
			const value = argv[i + 1];
			if (value === undefined) return `${USAGE}\n${arg} needs a value`;
			const num = Number(value);
			if (arg === "--min-delta") {
				if (!Number.isFinite(num) || num < 0) return `${USAGE}\nnot a number: ${arg} ${value}`;
				minDelta = num;
			} else if (arg === "--max-budget-usd") {
				if (!Number.isFinite(num) || num < 0) return `${USAGE}\nnot a number: ${arg} ${value}`;
				maxBudgetUsd = num;
			} else {
				if (!Number.isInteger(num) || num < 0) return `${USAGE}\nnot a count: ${arg} ${value}`;
				if (arg === "--trials" && num === 0) return `${USAGE}\ntrials must be at least 1: ${arg} ${value}`;
				if (arg === "--iterations") iterations = num;
				else if (arg === "--trials") trials = num;
				else if (arg === "--dev") devCount = num;
				else heldOutCount = num;
			}
			i++;
			continue;
		}
		return `${USAGE}\nunknown argument: ${arg}`;
	}
	return {
		command,
		iterations,
		trials,
		weights: { ...DEFAULT_WEIGHTS, minDelta },
		apply,
		restart,
		maxBudgetUsd,
		devCount,
		heldOutCount,
		...(rollbackId === undefined ? {} : { rollbackId }),
		agentDirPath: agentDir(),
	};
}

/** The corpus seam: the replay module's `readCorpus` and `heldOutRefs`, wired at the driver — the lib cycle forbids the direct import. */
const CORPUS_SEAM: CorpusSeam = {
	readCorpus,
	heldOutRefs: (paths) => {
		const manifest = readManifest(paths);
		return manifest === null ? [] : heldOutRefs(manifest, paths);
	},
};

const defaultLog = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

/**
 * The `status` text: the loop state, the frontier score, the iteration
 * count, and the last five verdicts — "no loop state" when nothing has
 * run yet.
 *
 * @param paths - the loop's paths.
 */
export function statusText(paths: LoopPaths): string {
	const state = readState(paths);
	if (state === null) return "no loop state — start one: bun scripts/harness-loop.ts run";
	const history = readHistory(paths);
	const lines = [
		`iteration ${state.iteration} — frontier ${state.frontierId} (score ${state.frontierScore.toFixed(3)})`,
		`weights: allpassWeight ${state.weights.allpassWeight}, costLambda ${state.weights.costLambda}, minDelta ${state.weights.minDelta}`,
		`model ref hash: ${state.modelRefHash}`,
		`started: ${state.startedAt}`,
		history.length === 0 ? "history: none" : `history: ${history.length} record(s); last verdicts:`,
	];
	for (const record of history.slice(-5)) {
		const mechanism = record.mechanism === "" ? "(unnamed)" : record.mechanism;
		lines.push(`- iter${String(record.iteration).padStart(2, "0")} ${mechanism} — ${record.verdict}${record.reasons.length > 0 ? ` (${record.reasons.join(", ")})` : ""}`);
	}
	return lines.join("\n");
}

/**
 * The `fixtures` text: the corpus manifest — when it was built, its source
 * sessions, the per-split counts (the dev split named), and one line per
 * fixture (id, split, baseline score, trigger).
 *
 * @param manifest - the corpus manifest.
 */
export function fixturesText(manifest: CorpusManifest): string {
	const heldIn = manifest.fixtures.filter((fixture) => fixture.split === "held-in").length;
	const heldOut = manifest.fixtures.length - heldIn;
	const lines = [
		`corpus manifest: built ${manifest.builtAt}, ${manifest.sourceSessions.length} source session(s)`,
		`splits: held-in (dev) ${heldIn}, held-out ${heldOut}`,
	];
	if (manifest.fixtures.length === 0) lines.push("no fixtures — the corpus build found no eligible tasks");
	for (const fixture of manifest.fixtures) {
		lines.push(`${fixture.id}  ${fixture.split}  baseline ${fixture.baselineScore}  ${fixture.trigger}`);
	}
	return lines.join("\n");
}

/**
 * The `audit` text: the frozen-path list, the state layout (which files
 * exist and what the state says), the deterministic-gate verdict over the
 * current frontier snapshot, and the per-iteration leakage verdicts from the
 * history — no iteration, no snapshot: the empty reading, never a throw.
 *
 * @param paths - the loop's paths.
 */
export function auditText(paths: LoopPaths): string {
	const state = readState(paths);
	const history = readHistory(paths);
	const provenance = readProvenance(paths);
	const lines = ["frozen paths (a candidate may never edit):", ...FROZEN_PATTERNS.map((pattern) => `- ${pattern}`), "", "state layout:", `- ${paths.root}`];
	lines.push(`  - loop_state.json: ${existsSync(paths.stateFile) ? "present" : "missing"}`);
	if (state !== null) lines.push(`    iteration ${state.iteration}, frontier ${state.frontierId} (score ${state.frontierScore.toFixed(3)})`);
	lines.push(`  - frontier.json: ${existsSync(paths.frontierFile) ? "present" : "missing"}`);
	lines.push(`  - history.jsonl: ${history.length} record(s)`);
	lines.push(`  - provenance.jsonl: ${provenance.length} record(s)`);
	lines.push(`  - iterations/: ${existsSync(paths.iterationsDir) ? "present" : "missing"}`);
	lines.push(`  - fixtures/: ${existsSync(join(paths.fixturesDir, "manifest.json")) ? "manifest present" : "no manifest"}`);
	const snapshots = existsSync(paths.frontierDir) ? readdirSync(paths.frontierDir) : [];
	lines.push(`  - frontier/: ${snapshots.length > 0 ? snapshots.join(", ") : "missing"}`);
	lines.push("", "frontier gate (the deterministic suite over the current frontier):");
	if (state === null || !existsSync(join(paths.frontierDir, state.frontierId))) {
		lines.push("  - no frontier snapshot to audit");
	} else {
		const verdict = gate(HARNESS_FIXTURES, { candidateDir: join(paths.frontierDir, state.frontierId) });
		lines.push(
			`  - frontier ${state.frontierId}: ${verdict.accepted ? "accepted" : "rejected"} (held-in ${verdict.heldInResolved ? "resolved" : "unresolved"}${verdict.heldOutRegressed ? ", held-out regressed" : ""})`,
		);
	}
	lines.push("note: rollback re-measures the frontier — the deterministic gate plus live replays over the corpus — refusing on a red gate or empty evidence");
	lines.push("", "leakage verdicts:");
	if (history.length === 0) lines.push("  - none — no iterations yet");
	for (const record of history) {
		const mechanism = record.mechanism === "" ? "(unnamed)" : record.mechanism;
		lines.push(`  - iter${String(record.iteration).padStart(2, "0")} ${mechanism} — ${record.verdict}${record.reasons.length > 0 ? ` (${record.reasons.join(", ")})` : ""}`);
	}
	return lines.join("\n");
}

/** The corpus manifest, or `null` when unwritten or malformed — a read never throws. */
function readManifest(paths: LoopPaths): CorpusManifest | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(paths.fixturesDir, "manifest.json"), "utf-8"));
		if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as CorpusManifest).fixtures)) return parsed as CorpusManifest;
		return null;
	} catch {
		return null;
	}
}

/**
 * The driver's whole job: parse-free — the options arrive already parsed —
 * and the text the entry point prints. `run` builds the corpus when none
 * exists (buildReplaySpecs, then recordBaselines over the live tree — which
 * measures the baselines and writes the corpus itself) and drives `runLoop`
 * with the injected or real seams; `rollback` restores the frontier snapshot
 * the provenance names (with `--apply`, into the live tree), re-points the
 * state and `frontier.json` with the re-measured evidence (a red
 * re-measurement or empty evidence leaves the pointer), and an unknown id or a missing snapshot
 * reads as an error line, never a throw.
 *
 * The only writes land under `<agentDir>/analytics/meta-harness/`.
 *
 * @param options - the parsed command and its knobs.
 * @param deps - the injectable seams; the real ones by default.
 * @returns the text the entry point prints.
 */
export async function runCli(options: CliOptions, deps: CliDeps = {}): Promise<string> {
	const log = options.log ?? defaultLog;
	const paths = loopPaths(options.agentDirPath);
	switch (options.command) {
		case "status":
			return statusText(paths);
		case "audit":
			return auditText(paths);
		case "fixtures": {
			const manifest = readManifest(paths);
			return manifest === null ? "no corpus — build one: bun scripts/harness-loop.ts run" : fixturesText(manifest);
		}
		case "rollback": {
			const id = options.rollbackId ?? "";
			// The id is a provenance id, not a path: validate before any join —
			// an absolute, `..`, drive-lettered, or separator-carrying id is a
			// bad id, never a traversal into the frontier dir.
			if (!isRollbackId(id)) return `rollback: bad id "${id}" — expected a provenance id (iterNN-slug), not a path`;
			// The pointer move needs a snapshot to restore from: a provenance
			// record alone is not restorable.
			if (!existsSync(join(paths.frontierDir, id))) return `rollback: no frontier snapshot for "${id}" — nothing to restore`;
			const record = readProvenance(paths).find((entry) => entry.id === id);
			// Re-measure the rolled-back frontier's evidence BEFORE the state
			// write: the next run's incumbent is scoreLive(frontierEvidence), so
			// the state must carry the frontier's own trials — an empty
			// placeholder scores 0 and would promote any candidate.
			log(`rollback ${id}: re-measuring the frontier before the pointer moves...`);

			const evaluator = deps.evaluator ?? piEvaluator();
			const ev = await evaluator({ candidateDir: join(paths.frontierDir, id), fixtures: CORPUS_SEAM.readCorpus(paths), trials: options.trials, deterministic: HARNESS_FIXTURES });
			if (ev.live === null || ev.trials.length === 0) {
				// Fail closed: a red gate (no live score) or an empty corpus (no
				// evidence to re-measure) leaves the pointer where it was — the
				// next run keeps the previous frontier's evidence rather than
				// comparing against an unmeasured one.
				const prior = readState(paths);
				const stays = prior === null ? "(unset)" : prior.frontierId;
				const line = `rollback ${id}: cannot re-measure the frontier (red gate or empty corpus) — the pointer stays ${stays}`;
				log(line);
				return line;
			}
			const result = rollbackProvenance(paths, id, options.apply ? options.agentDirPath : undefined);
			const prior = readState(paths);
			const iterationRecord = readHistory(paths).find((entry) => entry.slug === id);
			const weights = prior?.weights ?? DEFAULT_WEIGHTS;
			const state: LoopState = {
				iteration: iterationRecord?.iteration ?? prior?.iteration ?? 0,
				frontierId: id,
				modelRefHash: prior?.modelRefHash ?? modelRefHash(options.agentDirPath),
				weights,
				startedAt: prior?.startedAt ?? new Date().toISOString(),
				frontierScore: scoreLive(ev.trials, weights).score,
				frontierEvidence: ev.trials,
			};
			writeState(paths, state);
			writeFileSync(paths.frontierFile, `${JSON.stringify({ id, iteration: state.iteration, candidateDir: join(paths.frontierDir, id), score: state.frontierScore, createdAt: record?.at ?? new Date().toISOString() }, null, 2)}\n`);
			// The rollback itself is logged: a history record carrying the
			// rollback's verdict, the restored files, and the re-measured score —
			// status and the audit's leakage verdicts show it.
			appendHistory(paths, {
				iteration: state.iteration,
				slug: id,
				mechanism: `rollback ${id}`,
				candidateDir: join(paths.frontierDir, id),
				changed: result.restored,
				gateAccepted: true,
				audit: { clean: true, violations: [] },
				liveScore: scoreLive(ev.trials, weights),
				incumbentScore: prior?.frontierScore ?? 0,
				verdict: "rollback",
				reasons: [],
				cost: ev.cost,
				at: new Date().toISOString(),
			});

			if (options.apply) log(`rollback ${id}: installed ${result.restored.length} file(s) into the live tree`);
			return options.apply
				? `rollback ${id}: installed ${result.restored.length} file(s) into the live tree — frontier now ${id} (score ${state.frontierScore})`
				: `rollback ${id}: frontier pointer now ${id} (score ${state.frontierScore}) — live tree untouched (rerun with --apply to install)`;
		}
		case "run": {
			if (!existsSync(join(paths.fixturesDir, "manifest.json"))) {
				log(`building the replay corpus (${options.devCount} dev, ${options.heldOutCount} held-out)...`);
				const buildCorpusImpl = deps.buildCorpusImpl ?? buildCorpusDefault;
				await buildCorpusImpl(paths, { agentDirPath: options.agentDirPath, devCount: options.devCount, heldOutCount: options.heldOutCount, trials: options.trials });
			}
			const runLoopImpl = deps.runLoopImpl ?? runLoop;
			const summary = await runLoopImpl({
				agentDirPath: options.agentDirPath,
				liveAgentDir: options.agentDirPath,
				iterations: options.iterations,
				trials: options.trials,
				weights: options.weights,
				apply: options.apply,
				restart: options.restart,
				maxBudgetUsd: options.maxBudgetUsd,
				corpus: CORPUS_SEAM,
				proposer: deps.proposer ?? piProposer(),
				evaluator: deps.evaluator ?? piEvaluator(),
				log,
			});
			return summarizeLoop(summary, paths);
		}
	}
}

if (import.meta.main) {
	const parsed = parseCliArgs(process.argv.slice(2));
	if (typeof parsed === "string") {
		process.stderr.write(`${parsed}\n`);
		process.exit(2);
	}
	process.stdout.write(`${await runCli(parsed)}\n`);
}