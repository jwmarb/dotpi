#!/usr/bin/env bun
/**
 * analytics-report — the bun driver over the analytics engine: a corpus of
 * transcripts in, a report and its sidecar out.
 * `bun scripts/analytics-report.ts [--corpus DIR] [--out DIR] [--no-hosts]` reads the
 * corpus's sessions (`<corpus>/sessions/<project>/*.jsonl`), run dirs
 * (`<corpus>/subagent-runs/`) and crashes (`<corpus>/crashes.json`),
 * excludes the run's own session (`PI_SESSION_FILE` when set), writes
 * `<out>/report-<date>.html` + `<out>/analytics.json`, and prints both
 * paths. Defaults: the corpus is this agent dir, the out dir
 * `<corpus>/analytics` (gitignored).
 * The writes are gated on {@link DriverOptions.writeArtifacts} (true by
 * default): a read-only lookup computes the same metrics and writes neither
 * artifact, so the sidecar's provenance baseline survives.
 *
 * The child's physical model is derived from the child's own transcript
 * through `parseTranscript` — the run record's `model` names the router the
 * attempt ran on, not a physical model (the `SubagentRun.model` contract).
 * The `.exit` lookups take the corpus as the agent dir: `segmentTime`'s
 * default is *this process's* agent dir, which is wrong when the corpus is
 * elsewhere (Task 3's limitation; passing `agentDirPath` is the driver's
 * job).
 *
 * The sample is everything on disk, rolling: remote-tagged sessions are
 * included and noted on stdout; the run's own session is excluded.
 *
 * @module scripts/analytics-report
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
	computeMetrics,
	diffOpportunities,
	opportunities,
	parseTranscript,
	readPriorSidecar,
	segmentTasks,
	summarizeEntriesFailures,
	writeSidecar,
	type Metrics,
	type OpportunityDiff,
	type SubagentRun,
	type Task,
	type TranscriptEntry,
	type UsageCost,
} from "../agent/extensions/lib/analytics.js";
import { renderReport } from "../agent/extensions/lib/analytics-report.js";
import { agentDir } from "../agent/extensions/lib/layout.js";
import { LOCAL_ENV } from "../agent/extensions/lib/remote-env.js";
import { envOfSessionFile, readSessionEnvIndex, recoverTagFromSessionFile, type SessionEnvIndex } from "../agent/extensions/lib/session-env.js";
import { isSessionFileFor, listRunCandidates, runDir, runsDir } from "../agent/extensions/subagent-herdr/rundir.js";
import { buildModels, fetchProxyResponses, proxyOriginHost } from "../agent/extensions/litellm.js";
/** The driver's options: what to read, what to write, what to exclude, where the notes go. */
export interface DriverOptions {
	/** The corpus: an agent dir — `<corpus>/sessions/`, `<corpus>/subagent-runs/`, `<corpus>/crashes.json`. */
	corpusDir: string;
	/** The artifact dir: `<out>/report-<date>.html` + `<out>/analytics.json`. Created when missing. */
	outDir: string;
	/** The run's own session file — excluded from the sample when set (pi's `PI_SESSION_FILE`). */
	excludeSessionFile?: string;
	/** Where the driver's notes go; stdout by default. The artifact paths are the entry point's to print. */
	log?: (line: string) => void;
	/** Whether the driver writes its artifacts — the report HTML and the sidecar; true by default. False is a read-only lookup (the `/analytics` summary): the sidecar is the improvement loop's baseline, and a summary lookup must not rewrite it. */
	writeArtifacts?: boolean;
	/** The serving-host map passed to the engine (model → `model_info.served_by`): the report splits local from remote by it. Absent → no row carries a host. */
	modelHosts?: ReadonlyMap<string, string>;
	/** Skip the serving-host fetch (`--no-hosts`): the map stays absent — the CLI's tests spawn it without the proxy, and no test pays the 3 s bound or leaves a pending socket. */
	noHosts?: boolean;
}

/** The driver's result: the two artifact paths, the run's metrics, and the sidecar diff (the `/analytics` summary's input). */
export interface DriverResult {
	reportPath: string;
	sidecarPath: string;
	metrics: Metrics;
	/** The diff against the last-written sidecar: the report renders it and the `/analytics` summary's opportunities section reads it. A read-only lookup reads the sidecar too — the write is what the baseline guards. */
	diff: OpportunityDiff;
}

/** The usage line the entry point writes on a bad invocation. */
const usage = "usage: bun scripts/analytics-report.ts [--corpus DIR] [--out DIR] [--no-hosts]";

/** The sidecar's file name — the engine's {@link writeSidecar}'s documented home. */
const SIDECAR_NAME = "analytics.json";

/**
 * Parse the driver's flags: `--corpus DIR` (the corpus to read; the agent
 * dir by default) and `--out DIR` (where the artifacts go; `<corpus>/analytics`
 * by default). A string — the usage error — on a flag without its value or an
 * unrecognised argument.
 */
export function parseDriverArgs(argv: readonly string[]): DriverOptions | string {
	let noHosts = false;
	let corpusDir: string | undefined;
	let outDir: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--no-hosts") {
			noHosts = true;
			continue;
		}
		if (arg !== "--corpus" && arg !== "--out") return `${usage}\nunknown argument: ${arg}`;
		const value = argv[i + 1];
		if (value === undefined) return usage;
		if (arg === "--corpus") corpusDir = value;
		else outDir = value;
		i++;
	}
	const corpus = corpusDir ?? agentDir();
	return { corpusDir: corpus, outDir: outDir ?? join(corpus, "analytics"), ...(noHosts ? { noHosts: true } : {}) };
}

/**
 * The driver's whole job: read the corpus, compute, render, write.
 *
 * The sample is everything on disk, rolling: every session file under
 * `<corpus>/sessions/` (sorted — the walk is deterministic), except the run's
 * own when named; every run dir under `<corpus>/subagent-runs/`; and the
 * corpus's crashes (read and counted — the engine has no crash input). A file
 * that cannot be read is a note and a skip: one vanished session must not
 * take the whole run down.
 * `computeMetrics` takes the corpus as the agent dir, so the children's
 * `.exit` lookups read the corpus's run dirs, not this process's.
 *
 * @param options — the corpus to read, the dir to write, the session to
 *   exclude, where the notes go (stdout by default), and whether to write the
 *   artifacts at all ({@link DriverOptions.writeArtifacts}, true by default).
 * @returns the two artifact paths, the run's metrics, and the sidecar diff.
 */
export function generateReport(options: DriverOptions): DriverResult {
	const corpusDir = resolve(options.corpusDir);
	const outDir = resolve(options.outDir);
	const log = options.log ?? defaultLog;

	const sessionFiles = sessionFilesOf(corpusDir, options.excludeSessionFile);
	const entries: TranscriptEntry[] = [];
	const tasks: Task[] = [];
	for (const file of sessionFiles) {
		let fileEntries: TranscriptEntry[];
		try {
			fileEntries = parseTranscript(file);
		} catch (err) {
			log(`note: skipped ${file} — transcript unreadable: ${String(err)}`);
			continue;
		}
		entries.push(...fileEntries);
		tasks.push(...segmentTasks(fileEntries));
	}

	const runs = runsOf(corpusDir, log);
	const metrics = computeMetrics(tasks, runs, { agentDirPath: corpusDir, entries, modelHosts: options.modelHosts });
	const opps = opportunities(metrics);

	const reportPath = join(outDir, `report-${new Date().toISOString().slice(0, 10)}.html`);
	const sidecarPath = join(outDir, SIDECAR_NAME);
	// The diff against the last-written sidecar: the report renders it and the
	// `/analytics` summary's opportunities section reads it. A read-only lookup
	// reads the sidecar too — the WRITE is what the baseline guards.
	const prior = readPriorSidecar(sidecarPath);
	const diff = diffOpportunities(prior, opps);
	if (options.writeArtifacts !== false) {
		// The artifact writes — skipped on a read-only lookup (the plain
		// `/analytics`): the sidecar is the improvement loop's baseline, and a
		// summary lookup must not rewrite it.
		const html = renderReport(metrics, opps, diff, proxyOriginHost());
		mkdirSync(outDir, { recursive: true });
		writeFileSync(reportPath, html);
		writeSidecar(sidecarPath, metrics, opps);
	}

	const remote = remoteTagsOf(sessionFiles);
	if (remote.length > 0) log(`note: ${remote.length} session(s) tagged remote (envs: ${remote.join(", ")}) — included.`);
	const crashes = crashCount(corpusDir);
	if (crashes > 0) log(`note: ${crashes} crash record(s) on disk.`);

	return { reportPath, sidecarPath, metrics, diff };
}

/** The failure note both degraded paths of {@link buildModelHosts} log: the map is empty, the report carries no Host column — the silence is never silent. */
const HOSTS_UNAVAILABLE_NOTE = "note: model hosts unavailable (proxy unreachable / LITELLM_* unset) — report shows no Host column";

/**
 * The serving-host map: model group → `model_info.served_by`, from the proxy's
 * two responses through litellm.ts's exported fetch and parse. Best-effort by
 * design — a missing credential, an unreachable proxy, or a failed fetch all
 * read as an empty map: the host axis must not take the report down. Both
 * failure paths log {@link HOSTS_UNAVAILABLE_NOTE}.
 *
 * @param log — where the failure note goes; stdout by default.
 */
export async function buildModelHosts(log: (line: string) => void = defaultLog): Promise<Map<string, string>> {
	try {
		const [groupInfo, modelInfo] = await fetchProxyResponses();
		if (groupInfo === null) {
			log(HOSTS_UNAVAILABLE_NOTE);
			return new Map();
		}
		const hosts = new Map<string, string>();
		for (const model of buildModels(groupInfo, modelInfo)) {
			if (model.servedBy !== undefined) hosts.set(model.id, model.servedBy);
		}
		return hosts;
	} catch {
		log(HOSTS_UNAVAILABLE_NOTE);
		return new Map();
	}
}

/** The host-fetch bound: a blackholed LITELLM_BASE_URL must not stall the CLI past this. */
const HOST_FETCH_TIMEOUT_MS = 3_000;

/**
 * The memo window: a short one — the host map changes only when the litellm
 * config does, and a repeated /analytics must not pay the fetch twice inside
 * a minute. A FAILED fetch is not cached: the next call re-fetches and the
 * note re-fires.
 */
const HOST_MEMO_TTL_MS = 60_000;

/**
 * A memo entry: the bounded fetch's promise, published BEFORE it settles
 * (concurrent callers share one in-flight fetch — the createUpdateStatusMemo
 * property) and `failed` once it has settled DEGRADED (the note fired). A
 * failed entry is not reused: a memo never hands every later caller the same
 * failed check — the next call within the window re-fetches, and the note
 * re-fires. An UNSETTLED entry (`failed === undefined`) IS shared: concurrent
 * callers await one in-flight fetch.
 */
interface HostMemoEntry {
	at: number;
	promise: Promise<Map<string, string>>;
	failed?: boolean;
}

let hostMemo: HostMemoEntry | undefined;

/** Clears the memo — a caller whose stubbed fetch changed must not read a stale map. */
export function resetHostMemo(): void {
	hostMemo = undefined;
}

/**
 * {@link buildModelHosts} under the driver's bound AND the memo: the fetch
 * races a `timeoutMs` timer (the driver's bound by default — a timeout reads
 * as the failure path: the note, the empty map), and a SUCCESSFUL result
 * within {@link HOST_MEMO_TTL_MS} is reused — the sharing is WITHIN ONE
 * PROCESS: the handler and the CLI each memoise their own fetch. The note
 * fires ONCE per fetch: the latch survives the losing fetch's own failure
 * path (it keeps running after the race is lost and would log the same note a
 * second time — stdout is no longer just the artifact paths on a blackholed
 * proxy).
 *
 * @param log — where the failure note goes; stdout by default.
 * @param timeoutMs — the race's bound in ms; the driver's bound by default
 *   (tests inject a small one so the suite runs in ms).
 */
export function buildModelHostsBounded(log: (line: string) => void = defaultLog, timeoutMs: number = HOST_FETCH_TIMEOUT_MS): Promise<Map<string, string>> {
	const memo = hostMemo;
	if (memo !== undefined && memo.failed !== true && Date.now() - memo.at < HOST_MEMO_TTL_MS) return memo.promise;
	const entry: HostMemoEntry = {
		at: Date.now(),
		promise: raceHostFetch(log, timeoutMs).then(({ map, failed }) => {
			entry.failed = failed;
			return map;
		}),
	};
	hostMemo = entry;
	return entry.promise;
}

async function raceHostFetch(log: (line: string) => void, timeoutMs: number): Promise<{ map: Map<string, string>; failed: boolean }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let noted = false;
	const note = (line: string): void => {
		if (!noted) {
			noted = true;
			log(line);
		}
	};
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
	});
	try {
		const outcome = await Promise.race([buildModelHosts(note), timeout]);
		if (outcome === "timeout") {
			note(HOSTS_UNAVAILABLE_NOTE);
			return { map: new Map(), failed: true };
		}
		return { map: outcome, failed: noted };
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

const defaultLog = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

/**
 * Every session file under `<corpus>/sessions/<project>/*.jsonl`, sorted —
 * the deterministic walk of the corpus; the run's own session excluded when
 * named (resolved: both sides may be relative).
 */
function sessionFilesOf(corpusDir: string, excludeSessionFile: string | undefined): string[] {
	const out: string[] = [];
	const sessionsDir = join(corpusDir, "sessions");
	for (const project of sortedEntries(sessionsDir)) {
		for (const name of sortedEntries(join(sessionsDir, project))) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(sessionsDir, project, name);
			if (excludeSessionFile !== undefined && resolve(file) === resolve(excludeSessionFile)) continue;
			out.push(file);
		}
	}
	return out;
}

/** A directory's entries, sorted; unreadable as empty — the walk never throws on a missing dir. */
function sortedEntries(dir: string): string[] {
	try {
		return readdirSync(dir).sort();
	} catch {
		return [];
	}
}

/**
 * Every run on disk under the corpus's runs dir, sorted by run id, each with
 * the child's physical model and cost from the child's own transcript: the
 * {@link SubagentRun} contract. The record is read through
 * transcript through the engine's parser. A child whose transcript cannot be
 * read is a note and a run without model or cost — the walk continues.
 */
function runsOf(corpusDir: string, log: (line: string) => void): SubagentRun[] {
	const candidates = listRunCandidates([runsDir(corpusDir)]).sort((a, b) => a.rec.runId.localeCompare(b.rec.runId));
	return candidates.map(({ rec, dir }) => {
		const agent = typeof rec.agent === "string" && rec.agent.trim() !== "" ? rec.agent : "unknown";
		const projectId = typeof rec.cwd === "string" && rec.cwd.trim() !== "" ? rec.cwd : undefined;
		const run: SubagentRun = { runId: rec.runId, agent };
		const sessionFile = sessionFileOfRun(dir, rec.runId);
		if (sessionFile !== undefined) {
			try {
				const childEntries = parseTranscript(sessionFile);
				const model = childModelOf(childEntries);
				if (model !== undefined) run.model = model;
				const cost = childCostOf(childEntries);
				if (cost !== undefined) run.cost = cost;
				run.failures = summarizeEntriesFailures(childEntries, { sessionId: rec.runId, sessionKind: "subagent", agent, ...(projectId !== undefined ? { projectId } : {}) });
			} catch (err) {
				log(`note: run ${rec.runId} — child transcript unreadable, no model or cost: ${String(err)}`);
			}
		}
		return run;
	});
}

/** The child's session file in its run dir (`<timestamp>_<runId>.jsonl`), or undefined when the child never wrote one. */
function sessionFileOfRun(dir: string, runId: string): string | undefined {
	for (const name of sortedEntries(dir)) {
		if (isSessionFileFor(name, runId)) return join(dir, name);
	}
	return undefined;
}

/**
 * The child's physical model: the LAST assistant message's model (provider as
 * the fallback key, mirroring the engine's parent attribution) — last-touch
 * wins, the house rule for the environment axis too: the model that last
 * answered owns the child's most recent span. Undefined when no assistant
 * message carries one (the `unknown` row).
 */
function childModelOf(entries: readonly TranscriptEntry[]): string | undefined {
	let model: string | undefined;
	for (const entry of entries) {
		if (entry.kind !== "message" || entry.role !== "assistant") continue;
		const value = entry.model ?? entry.provider;
		if (value !== undefined) model = value;
	}
	return model;
}

/**
 * The child's cost: its assistant messages' usage blocks summed — the rollup
 * shape. A sum of the per-message `totalFromProvider` flags is not a flag:
 * the sum keeps the flag only when every block carried it.
 */
function childCostOf(entries: readonly TranscriptEntry[]): UsageCost | undefined {
	const blocks = entries.flatMap((entry) =>
		entry.kind === "message" && entry.role === "assistant" && entry.usage !== undefined ? [entry.usage.cost] : [],
	);
	if (blocks.length === 0) return undefined;
	const sum = blocks.reduce((acc, block) => addCost(acc, block));
	return { ...sum, totalFromProvider: blocks.every((block) => block.totalFromProvider) };
}

const addCost = (a: UsageCost, b: UsageCost): UsageCost => ({
	input: a.input + b.input,
	output: a.output + b.output,
	cacheRead: a.cacheRead + b.cacheRead,
	cacheWrite: a.cacheWrite + b.cacheWrite,
	total: a.total + b.total,
	totalFromProvider: a.totalFromProvider && b.totalFromProvider,
});

/** The distinct environment names the sample's sessions are tagged with that are not `local` — the remote axis, for the note. The per-project-dir sidecar index is the primary; the file's own tail recovers a tag only on an index miss. */
function remoteTagsOf(files: readonly string[]): string[] {
	const envs = new Set<string>();
	const indexes = new Map<string, SessionEnvIndex>();
	for (const file of files) {
		const dir = dirname(file);
		let index = indexes.get(dir);
		if (index === undefined) {
			index = readSessionEnvIndex(dir);
			indexes.set(dir, index);
		}
		const tag = envOfSessionFile(file, index.sessions);
		// An index miss (the cache is gone): the file's own entries are the
		// authority — the tail recovery, then local.
		const env = tag.legacy === true ? recoverTagFromSessionFile(file)?.env ?? tag.env : tag.env;
		if (env !== LOCAL_ENV) envs.add(env);
	}
	return [...envs].sort();
}

/** The corpus's crash records — read and counted; the engine has no crash input. Unreadable as zero. */
function crashCount(corpusDir: string): number {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(corpusDir, "crashes.json"), "utf8"));
		return Array.isArray(parsed) ? parsed.length : 0;
	} catch {
		return 0;
	}
}

if (import.meta.main) {
	const parsed = parseDriverArgs(process.argv.slice(2));
	if (typeof parsed === "string") {
		process.stderr.write(`${parsed}\n`);
		process.exit(2);
	}
	// The own-session exclusion is the environment's, not the CLI's:
	// `PI_SESSION_FILE` when set. An explicit option would win where one
	// exists — `parseDriverArgs` has no such flag today.
	parsed.excludeSessionFile = process.env.PI_SESSION_FILE ?? parsed.excludeSessionFile;
	// The serving-host map is best-effort AND BOUNDED: an unreachable proxy or
	// a missing credential reads as an empty map, and a blackholed LITELLM_BASE_URL
	// times out the race — the host axis never takes the run down. `--no-hosts`
	// skips the fetch (the CLI's tests spawn it without the proxy).
	if (!parsed.noHosts) parsed.modelHosts = await buildModelHostsBounded();
	const result = generateReport(parsed);
	process.stdout.write(`${result.reportPath}\n${result.sidecarPath}\n`);
}