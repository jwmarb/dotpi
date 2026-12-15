#!/usr/bin/env bun
/**
 * harness-loop — the CLI driver over the meta-harness loop core:
 * `bun scripts/harness-loop.ts run | status | rollback <id> | audit | fixtures`.
 *
 * `run` builds the replay corpus when none exists (buildReplaySpecs +
 * writeCorpus, then recordBaselines on the live tree), then drives `runLoop`
 * with the real seams — `piProposer()`, `piEvaluator()`, and the corpus seam
 * over `readCorpus`/`heldOutRefs` — and prints `summarizeLoop`'s summary.
 * The seams are injectable ({@link CliDeps}): a suite pays for neither a
 * model call nor a spawn. `status` prints the loop state, the frontier
 * score, and the last verdicts; `rollback <id>` restores the frontier
 * snapshot the provenance names (with `--apply`, into the live tree) and
 * re-points the state and `frontier.json`; `audit` prints the frozen list,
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
	DEFAULT_WEIGHTS,
	type CorpusSeam,
	type Evaluator,
	type Proposer,
	FROZEN_PATTERNS,
	type LoopPaths,
	loopPaths,
	type LoopState,
	modelRefHash,
	readHistory,
	readProvenance,
	readState,
	rollbackProvenance,
	runLoop,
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
	writeCorpus,
} from "../agent/extensions/lib/harness-loop-replay.js";
import { agentDir } from "../agent/extensions/lib/layout.js";

/** The usage line the entry point writes on a bad invocation. */
export const USAGE =
	"usage: bun scripts/harness-loop.ts [run [--iterations N] [--trials 3] [--min-delta 0.01] [--apply] [--restart] [--dev N] [--held-out N] | status | rollback <id> | audit | fixtures]";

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

/** The injectable seams: a suite replaces the proposer, the evaluator, or the whole loop driver. */
export interface CliDeps {
	/** The proposer seam; `piProposer()` by default. */
	readonly proposer?: Proposer;
	/** The evaluator seam; `piEvaluator()` by default. */
	readonly evaluator?: Evaluator;
	/** The loop driver itself; `runLoop` by default. */
	readonly runLoopImpl?: typeof runLoop;
}

/** The commands `parseCliArgs` accepts as the first argument. */
const COMMANDS: readonly string[] = ["run", "status", "rollback", "audit", "fixtures"];

/** The run flags and their defaults: `--iterations`, `--trials`, `--min-delta`, `--apply`, `--restart`, `--dev`, `--held-out`. */
interface RunFlags {
	readonly iterations: number;
	readonly trials: number;
	readonly minDelta: number;
	readonly apply: boolean;
	readonly restart: boolean;
	readonly devCount: number;
	readonly heldOutCount: number;
}

const DEFAULT_RUN_FLAGS: RunFlags = { iterations: 1, trials: TRIALS, minDelta: DEFAULT_WEIGHTS.minDelta, apply: false, restart: false, devCount: 3, heldOutCount: 2 };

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
	for (; i < argv.length; i++) {
		const arg = argv[i];
		if (command !== "run" && command !== "rollback") return `${USAGE}\nunknown argument: ${arg}`;
		if (arg === "--apply") {
			apply = true;
			continue;
		}
		if (arg === "--restart") {
			restart = true;
			continue;
		}
		if (arg === "--iterations" || arg === "--trials" || arg === "--dev" || arg === "--held-out" || arg === "--min-delta") {
			const value = argv[i + 1];
			if (value === undefined) return `${USAGE}\n${arg} needs a value`;
			const num = Number(value);
			if (arg === "--min-delta") {
				if (!Number.isFinite(num) || num < 0) return `${USAGE}\nnot a number: ${arg} ${value}`;
				minDelta = num;
			} else {
				if (!Number.isInteger(num) || num < 0) return `${USAGE}\nnot a count: ${arg} ${value}`;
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
		`iteration ${state.iteration} — frontier ${state.frontierId} (score ${state.frontierScore})`,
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
	if (state !== null) lines.push(`    iteration ${state.iteration}, frontier ${state.frontierId} (score ${state.frontierScore})`);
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
 * exists (buildReplaySpecs + writeCorpus, then recordBaselines over the live
 * tree with the real spawn) and drives `runLoop` with the injected or real
 * seams; `rollback` restores the frontier snapshot the provenance names
 * (with `--apply`, into the live tree) and re-points the state and
 * `frontier.json`, an unknown id reading as an error line, never a throw.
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
			const record = readProvenance(paths).find((entry) => entry.id === id);
			if (record === undefined && !existsSync(join(paths.frontierDir, id))) return `rollback: unknown id "${id}" — no provenance record and no frontier snapshot`;
			const result = rollbackProvenance(paths, id, options.apply ? options.agentDirPath : undefined);
			const prior = readState(paths);
			const iterationRecord = readHistory(paths).find((entry) => entry.slug === id);
			const state: LoopState = {
				iteration: iterationRecord?.iteration ?? prior?.iteration ?? 0,
				frontierId: id,
				modelRefHash: prior?.modelRefHash ?? modelRefHash(options.agentDirPath),
				weights: prior?.weights ?? DEFAULT_WEIGHTS,
				startedAt: prior?.startedAt ?? new Date().toISOString(),
				frontierScore: record === undefined ? 0 : Number(record.after) || 0,
				frontierEvidence: [],
			};
			writeState(paths, state);
			writeFileSync(paths.frontierFile, `${JSON.stringify({ id, iteration: state.iteration, candidateDir: join(paths.frontierDir, id), score: state.frontierScore, createdAt: record?.at ?? new Date().toISOString() }, null, 2)}\n`);
			log(`rollback ${id}: restored ${result.restored.length} file(s)`);
			return options.apply
				? `rollback ${id}: installed ${result.restored.length} file(s) into the live tree — frontier now ${id} (score ${state.frontierScore})`
				: `rollback ${id}: frontier pointer now ${id} (score ${state.frontierScore}) — live tree untouched (rerun with --apply to install)`;
		}
		case "run": {
			if (!existsSync(join(paths.fixturesDir, "manifest.json"))) {
				log(`building the replay corpus (${options.devCount} dev, ${options.heldOutCount} held-out)...`);
				const fixtures = buildReplaySpecs({ agentDirPath: options.agentDirPath, devCount: options.devCount, heldOutCount: options.heldOutCount });
				writeCorpus(paths, fixtures, []);
				await recordBaselines(paths, fixtures, { trials: options.trials, spawn: defaultSpawn, modelRef: frozenModelRef(options.agentDirPath), liveAgentDir: options.agentDirPath });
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