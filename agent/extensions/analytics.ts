/**
 * analytics extension — the `/analytics` command: the analytics engine's
 * compact in-session summary.
 *
 * `agent/extensions/analytics.ts` is a top-level extension, so its tests live
 * in `lib/analytics.test.ts` (house pattern: the test imports the top-level
 * file directly — see `changed-files.test.ts`). Registered only in the
 * orchestrator: it bails on `PI_SUBAGENT_RUN_ID` (the inverse of `todo.ts`,
 * which registers only in children) — the summary is a session-level view a
 * child neither needs nor should spend its tokens on.
 *
 * `/analytics [--report]` runs the driver (`scripts/analytics-report.ts`'s
 * `generateReport`, with its own defaults: corpus = this agent dir, out =
 * `<corpus>/analytics`) and notifies the compact summary: the sample size and
 * cost, the top wall-time segments, the opportunities (open/closed/fresh from
 * the sidecar diff — the first {@link SUMMARY_OPPORTUNITY_CAP} live findings
 * listed, the rest pointed at the report), and the
 * report path. The driver writes its artifacts (report HTML + sidecar) only
 * when `--report` names it (`writeArtifacts: true`): a plain lookup leaves the
 * improvement loop's sidecar baseline untouched — the next report diffs
 * against the last written one, not the last lookup.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { buildModelHostsBounded, generateReport, parseDriverArgs, type DriverOptions, type DriverResult } from "../../scripts/analytics-report.js";
import { type FailureCategory, type Metrics, type OpportunityDiff, type Segments } from "./lib/analytics.js";

/** The segment labels in the engine's segment order — the summary's top-segment ranking walks them. */
const SEGMENT_LABELS = ["model", "tool", "subagent", "compaction", "gap"] as const;

/** The opportunities the summary lists; the rest are pointed at the report (the renderer's key-findings shape, compacted). */
const SUMMARY_OPPORTUNITY_CAP = 3;

/** The wall-time segments the summary lists, by attributed time; the rest are the gap's own share of the story. */
const SUMMARY_SEGMENT_CAP = 3;

/** The erroring tools and failure categories the summary names in the failures line; the rest are left to the report. */
const SUMMARY_FAILURE_CAP = 3;

/**
 * The summary's canonical failure-category rank, exhaustive over
 * `FailureCategory`. The extension imports only types from `analytics.ts`,
 * so this local rank mirrors the engine's `FAILURE_CATEGORY_ORDER` instead
 * of importing it as a runtime value; it breaks count ties in that order.
 */
const FAILURE_CATEGORY_ORDER: Record<FailureCategory, number> = {
	aborted: 0,
	timeout: 1,
	permission: 2,
	not_found: 3,
	edit_mismatch: 4,
	validation: 5,
	network_api: 6,
	command_exit: 7,
	model_error: 8,
	other: 9,
};

/** A millisecond span, humanized — the renderer's `formatMs` shape (its private twin; the extension stays self-contained). */
const formatDuration = (ms: number): string =>
	ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;

/** The sum of every task's segments — the renderer's `segmentTotals` shape (its private twin): the sample-level segment view the top-segment line ranks. */
const segmentTotals = (metrics: Metrics): Segments => {
	const sum: Segments = { modelMs: 0, toolMs: 0, subagentMs: 0, compactionMs: 0, gapMs: 0 };
	for (const tm of metrics.perTask) {
		sum.modelMs += tm.segments.modelMs;
		sum.toolMs += tm.segments.toolMs;
		sum.subagentMs += tm.segments.subagentMs;
		sum.compactionMs += tm.segments.compactionMs;
		sum.gapMs += tm.segments.gapMs;
	}
	return sum;
};

/**
 * The compact in-session summary: the sample size and cost, the top
 * wall-time segments ({@link SUMMARY_SEGMENT_CAP}), the failures line (the
 * root/child tool and assistant error totals, the first {@link SUMMARY_FAILURE_CAP}
 * erroring tools and, when any are recorded, the first {@link SUMMARY_FAILURE_CAP}
 * failure categories by count descending — ties in `FAILURE_CATEGORY_ORDER` —
 * as a ` · categories: …` suffix), the opportunities (the
 * sidecar diff's open/closed/fresh — the first {@link SUMMARY_OPPORTUNITY_CAP}
 * live findings listed, the rest pointed at the report), and
 * the report path. Pure: the strings the command notifies.
 *
 * @param metrics — the run's metrics: the sample, its totals.
 * @param diff — the sidecar diff: the findings' open/closed/fresh lists.
 * @param reportPath — where the driver wrote the report — or would: `written` says which, and the Report line reads accordingly.
 * @param written — whether the run wrote the artifacts: the Report line reads "wrote" or names the `--report` form.
 */
export function analyticsSummary(metrics: Metrics, diff: OpportunityDiff, reportPath: string, written: boolean): string {
	const seg = segmentTotals(metrics);
	const ranked = SEGMENT_LABELS
		.map((label) => ({ label, ms: seg[`${label}Ms`] }))
		.filter((entry) => entry.ms > 0)
		.sort((a, b) => b.ms - a.ms);
	const segments =
		ranked.length === 0
			? "none — no tasks in the sample"
			: ranked
					.slice(0, SUMMARY_SEGMENT_CAP)
					.map((entry) => `${entry.label} ${formatDuration(entry.ms)}`)
					.join(" · ");
	const failureTotals = metrics.failures.totals;
	const toolErrors = failureTotals.rootToolErrors + failureTotals.childToolErrors;
	const toolCalls = failureTotals.rootToolCalls + failureTotals.childToolCalls;
	const assistantErrors = failureTotals.rootAssistantErrors + failureTotals.childAssistantErrors;
	const topTools = metrics.failures.byTool.filter((row) => row.errors > 0).slice(0, SUMMARY_FAILURE_CAP).map((row) => `${row.tool} ${row.errors}/${row.calls}`);
	const categories = Object.entries(metrics.failures.byCategory)
		.filter((entry): entry is [FailureCategory, number] => entry[1] !== undefined && entry[1] > 0)
		.sort((a, b) => b[1] - a[1] || FAILURE_CATEGORY_ORDER[a[0]] - FAILURE_CATEGORY_ORDER[b[0]])
		.slice(0, SUMMARY_FAILURE_CAP)
		.map(([category, count]) => `${category} ${count}`);
	const failures = toolErrors + assistantErrors === 0 ? "Failures: none" : `Failures: ${toolErrors} tool error(s) across ${toolCalls} tool call(s), ${assistantErrors} assistant error(s)${topTools.length > 0 ? ` \u00b7 top: ${topTools.join(", ")}` : ""}${categories.length > 0 ? ` \u00b7 categories: ${categories.join(", ")}` : ""}`;
	const live = [...diff.open, ...diff.fresh];
	const findings =
		live.length === 0
			? diff.closed.length > 0
				? `none open — ${diff.closed.length} closed since the prior run`
				: "no rule fired on this sample"
			: [
					...live.slice(0, SUMMARY_OPPORTUNITY_CAP).map((o) => `${o.rule} on ${o.scope}: ${o.detail}`),
					...(live.length > SUMMARY_OPPORTUNITY_CAP ? [`…and ${live.length - SUMMARY_OPPORTUNITY_CAP} more — see the report`] : []),
				].join("; ");
	return [
		`Analytics — ${metrics.samples.tasks} task(s), ${metrics.samples.runs} child run(s), cost $${metrics.totals.total.toFixed(2)}`,
		`Top segments: ${segments}`,
		failures,
		`Opportunities (${diff.open.length + diff.closed.length + diff.fresh.length}: ${diff.open.length} open, ${diff.closed.length} closed, ${diff.fresh.length} fresh): ${findings}`,
		written ? `Report: ${reportPath}` : `Report (run /analytics --report to write): ${reportPath}`,
	].join("\n");
}

/** The ctx slice the handler reads: the notify channel and the session file the run's own session excludes. */
export interface AnalyticsContext {
	ui: { notify: (message: string, type?: "info" | "warning" | "error") => void };
	sessionManager: { getSessionFile: () => string | undefined };
}

/** The driver seam: {@link generateReport}, the handler's default; the test injects a fake through it. */
export type DriverRun = (options: DriverOptions) => DriverResult;

/**
 * The handler's body, extracted for the test: validate the argument, fetch the
 * serving-host map (bounded — a blackholed proxy reads as the failure path),
 * run the driver over the corpus with it — artifacts only when `--report`
 * names it, so a plain lookup leaves the improvement loop's sidecar baseline
 * untouched — and notify the driver's notes and the compact summary in one
 * message. The ctx and the run are the seams; everything else is the driver's
 * defaults.
 *
 * @param arg — the command's argument, trimmed: "" or "--report".
 * @param ctx — the notify channel and the session file.
 * @param run — the driver; {@link generateReport} by default.
 */
export async function runAnalytics(arg: string, ctx: AnalyticsContext, run: DriverRun = generateReport): Promise<void> {
	if (arg !== "" && arg !== "--report") {
		ctx.ui.notify("usage: /analytics [--report]", "warning");
		return;
	}
	// The driver's own defaults: corpus = this agent dir, out = <corpus>/analytics.
	const parsed = parseDriverArgs([]);
	if (typeof parsed === "string") {
		// Unreachable with the empty argv (the defaults branch) — the type
		// demands the branch; the driver's entry point shapes it the same way.
		ctx.ui.notify(parsed, "error");
		return;
	}
	const notes: string[] = [];
	// The host map, bounded like the CLI's: its failure note rides the driver's
	// notes — the user sees why the Host column is missing, in order.
	const modelHosts = await buildModelHostsBounded((line) => notes.push(line));
	const result = run({
		...parsed,
		excludeSessionFile: ctx.sessionManager.getSessionFile(),
		modelHosts,
		log: (line) => notes.push(line),
		writeArtifacts: arg === "--report",
	});
	ctx.ui.notify([...notes, analyticsSummary(result.metrics, result.diff, result.reportPath, arg === "--report")].join("\n"), "info");
}

export default function (pi: ExtensionAPI) {
	// The orchestrator has the session view; a child neither needs it nor
	// should spend its tokens on it (the inverse of todo.ts's guard).
	if (process.env.PI_SUBAGENT_RUN_ID) return;

	pi.registerCommand("analytics", {
		description: "Print the analytics summary: top segments, top opportunities, report path",
		handler: async (args, ctx) => {
			await runAnalytics(args.trim(), ctx);
		},
	});
}