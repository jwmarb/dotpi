/**
 * analytics-report — the pure HTML renderer: metrics + opportunities + diff
 * → one self-contained offline HTML file.
 *
 * Lives in `lib/` because it imports only types from `analytics.ts` (house
 * rule: lib is import-only) — a string in, a string out, no session, no I/O:
 * the renderer shapes the engine's output, never a second reader of the
 * format. The template is the repo's research-report house style (REPORT.md
 * in `agent/skills/research-a-topic`, as realised in
 * `~/reports/self-improving-harnesses.html`): header with the sample sizes,
 * key findings, one section per axis, inline SVG bar charts with a visible
 * source note each, the opportunities section showing open/closed/fresh, and
 * a merged source list.
 *
 * Palette: one chart colour (`BAR`, the template's primary) plus the
 * template's neutrals — two-to-three colours per the constraint. Chart
 * geometry is the template's: 600×220, baseline y=180, the max value maps to
 * height 160, value labels above the bars, the source note at y=215.
 *
 * @module lib/analytics-report
 */
import type { FailureCategory, Metrics, ModelRow, Opportunity, OpportunityDiff, Segments } from "./analytics.js";

/** The chart colour — the template's primary bar fill; the neutrals (#1a1a1a text, #666 notes, #f4f4f4 fills) are the rest of the palette. */
const BAR = "#4472b8";

/**
 * The renderer's canonical failure-category rank, exhaustive over
 * `FailureCategory`. The renderer imports only types from `analytics.ts`,
 * so this local rank mirrors the engine's `FAILURE_CATEGORY_ORDER` instead
 * of importing it as a runtime value.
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

/**
 * Renders the report: header with the sample sizes, key findings, one section
 * per axis (the headline time, the model comparison, projects, cost), inline
 * SVG bar charts with a visible source note each, the opportunities section
 * (open/closed/fresh — the diff's three lists), and the merged source list.
 *
 * Pure: a string in, a string out. The source notes register themselves in
 * `sources` as the charts are built, so the Sources section is their merge —
 * one entry per distinct note, the charts it supports after "supports:".
 *
 * @param metrics — the engine's metrics: the sample, its per-task rows, the
 *   comparison rows, the totals.
 * @param opportunities — this run's findings: the key findings' bullets.
 * @param diff — the diff against the prior sidecar: `open` fired in both runs
 *   (the current row), `closed` fired in the prior run and is gone (the
 *   prior row), `fresh` is new. The two derive from ONE array: `diff` is
 *   `diffOpportunities(prior, opportunities)` over this same `opportunities`.
 * @param proxyHost — the proxy's origin hostname (the driver reads it from LITELLM_BASE_URL): a row whose host is the proxy reads self-hosted whatever its name shape. Undefined → the classification falls to the host's shape alone.
 */
export function renderReport(metrics: Metrics, opportunities: readonly Opportunity[], diff: OpportunityDiff, proxyHost?: string): string {
	const sources = new Map<string, string[]>();
	const body = [
		headerSection(metrics),
		keyFindingsSection(opportunities),
		headlineSection(metrics, sources),
		modelSection(metrics, sources, proxyHost),
		projectSection(metrics),
		costSection(metrics),
		failuresSection(metrics),
		opportunitiesSection(diff),
		sourcesSection(sources),
	].join("\n");
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Pi Analytics — Usage Report</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 900px; margin: 2rem auto;
         padding: 0 1rem; line-height: 1.6; color: #1a1a1a; }
  h1 { border-bottom: 2px solid #1a1a1a; padding-bottom: .5rem; }
  .meta { color: #666; font-size: .9rem; }
  .finding { background: #f4f4f4; border-left: 4px solid #444; padding: .75rem 1rem;
             margin: .75rem 0; }
  .sources li { margin: .25rem 0; }
  svg text { font-family: system-ui, sans-serif; }
  table { border-collapse: collapse; margin: .75rem 0; }
  th, td { border: 1px solid #ccc; padding: .35rem .6rem; text-align: left; }
  th { background: #f4f4f4; }
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

/** The header: the h1, the meta line with the sample sizes and the window, and the one-line summary. */
function headerSection(metrics: Metrics): string {
	const date = new Date().toISOString().slice(0, 10);
	const window = metrics.window.endTs > 0 ? ` · window ${formatTs(metrics.window.startTs)} → ${formatTs(metrics.window.endTs)}` : "";
	return `<h1>Pi Analytics</h1>
<p class="meta">Report date ${date} · ${metrics.samples.tasks} tasks · ${metrics.samples.runs} subagent runs${window}</p>
<p><strong>Summary:</strong> ${summary(metrics)}</p>`;
}

/** The summary line: the segment split of the sample's wall time, then the cost — time and cost side by side, no RHAE. */
function summary(metrics: Metrics): string {
	const seg = segmentTotals(metrics);
	const wall = seg.modelMs + seg.toolMs + seg.subagentMs + seg.compactionMs + seg.gapMs;
	if (wall === 0) return "no tasks in the sample — nothing to report.";
	const pct = (value: number): string => `${((100 * value) / wall).toFixed(0)}%`;
	return `${formatMs(wall)} of wall time across ${metrics.perTask.length} tasks: model ${pct(seg.modelMs)}, tool ${pct(seg.toolMs)}, subagent ${pct(seg.subagentMs)}, compaction ${pct(seg.compactionMs)}, gap ${pct(seg.gapMs)}; cost $${metrics.totals.total.toFixed(2)}.`;
}

/** The sum of every task's segments — the sample-level segment view the headline chart draws. */
function segmentTotals(metrics: Metrics): Segments {
	const sum: Segments = { modelMs: 0, toolMs: 0, subagentMs: 0, compactionMs: 0, gapMs: 0 };
	for (const tm of metrics.perTask) {
		sum.modelMs += tm.segments.modelMs;
		sum.toolMs += tm.segments.toolMs;
		sum.subagentMs += tm.segments.subagentMs;
		sum.compactionMs += tm.segments.compactionMs;
		sum.gapMs += tm.segments.gapMs;
	}
	return sum;
}

/** The key findings: the first 5 of the current opportunities (REPORT.md's 3–5 bullets), the overflow pointed at the Opportunities section; the empty sample says so. */
function keyFindingsSection(opportunities: readonly Opportunity[]): string {
	const CAP = 5;
	const bullets = opportunities.slice(0, CAP).map((o) => `  <li class="finding"><strong>${escapeHtml(o.rule)}</strong> on ${escapeHtml(o.scope)}: ${escapeHtml(o.detail)}</li>`);
	if (opportunities.length > CAP) bullets.push(`  <li class="finding">…and ${opportunities.length - CAP} more — see Opportunities</li>`);
	const items = opportunities.length === 0 ? `  <li class="finding">No rule fired on this sample.</li>` : bullets.join("\n");
	return `<h2>Key findings</h2>
<ul>
${items}
</ul>`;
}

/** The headline axis: the per-task table and the segment-breakdown chart. */
function headlineSection(metrics: Metrics, sources: Map<string, string[]>): string {
	const seg = segmentTotals(metrics);
	const chart = barChart(
		"Wall-time segments",
		[
			{ label: "model", value: seg.modelMs },
			{ label: "tool", value: seg.toolMs },
			{ label: "subagent", value: seg.subagentMs },
			{ label: "compaction", value: seg.compactionMs },
			{ label: "gap", value: seg.gapMs },
		],
		`Source: the segment union over ${metrics.perTask.length} tasks — lib/analytics.ts segmentTime`,
		sources,
	);
	const rows = metrics.perTask
		.map((tm) => `  <tr><td>${escapeHtml(tm.taskId)}</td><td>${formatMs(tm.durationMs)}</td><td>${formatMs(tm.thinkTimeMs)}</td><td>${tm.childRunIds.length}</td><td>${tm.wakeEntries}</td></tr>`)
		.join("\n");
	const table =
		metrics.perTask.length === 0
			? ""
			: `
<table>
  <tr><th>Task</th><th>Duration</th><th>Think time</th><th>Children</th><th>Wake entries</th></tr>
${rows}
</table>`;
	const residual =
		metrics.residualEntries.length > 0
			? `\n<p>${metrics.residualEntries.length} transcript entries sit in no task (session headers, wakes before the first request) — surfaced, not dropped.</p>`
			: "";
	return `<h2>Headline — time to complete a task</h2>
<p>Each task's wall time and the segment union it splits into; the gap is the wall time the union does not cover.</p>
${chart}${table}${residual}`;
}

/** The model axis: the wall-time chart and the cost table — ms and cost side by side, the serving host where one is known. */
function modelSection(metrics: Metrics, sources: Map<string, string[]>, proxyHost: string | undefined): string {
	if (metrics.modelRows.length === 0) return `<h2>Model comparison</h2>\n<p>No model rows: the sample carries no attributed model spans.</p>`;
	const chart = barChart(
		"Wall time by model",
		metrics.modelRows.map((row) => ({ label: row.model, value: row.ms })),
		`Source: model-attribution rows — lib/analytics.ts computeMetrics`,
		sources,
	);
	// The Host column shows only when a row carries one: a host-less sample
	// would render a column of dashes, which reads as a broken column.
	const hasHosts = metrics.modelRows.some((row) => row.host !== undefined);
	const hostCell = (row: ModelRow): string => (row.host === undefined ? "—" : escapeHtml(row.host));
	const rows = metrics.modelRows
		.map((row) => `  <tr><td>${escapeHtml(row.model)}</td>${hasHosts ? `<td>${hostCell(row)}</td>` : ""}<td>${formatMs(row.ms)}</td><td>$${row.cost.total.toFixed(2)}</td></tr>`)
		.join("\n");
	const hostCounts = new Map<string, number>();
	let hostless = 0;
	for (const row of metrics.modelRows) {
		if (row.host === undefined) {
			hostless += 1;
			continue;
		}
		hostCounts.set(row.host, (hostCounts.get(row.host) ?? 0) + 1);
	}
	// The split counts EVERY model row — the host-less ones are appended, not
	// skipped. The role rides the host's SHAPE, not its TLD: the agent's own
	// infrastructure (the proxy's origin, a `.lan` name, a private IP) is
	// self-hosted and co-resides; a bare hostname (no dot — a LAN gateway like
	// `genai`) is the gateway arm, claiming no owner (the host string cannot
	// tell a self-hosted gateway from an external one — both are bare); a
	// dotted public name is external.
	const hostRole = (host: string): string => {
		const name = hostnameOf(host);
		if (name === proxyHost || name.endsWith(".lan") || isPrivateAddress(name)) return "self-hosted, co-resides with the agent";
		if (!name.includes(".")) return "queues behind its gateway";
		return "external, queues behind its gateway";
	};
	const splitParts = [...hostCounts.entries()].map(([host, n]) => `${escapeHtml(host)} ×${n} (${hostRole(host)})`);
	const split = hasHosts
		? ` The Host column is each model's serving host; the model rows split ${splitParts.join(", ")}${hostless > 0 ? `; + ${hostless} row${hostless === 1 ? "" : "s"} ${hostless === 1 ? "carries" : "carry"} no host` : ""}.`
		: "";
	return `<h2>Model comparison</h2>
<p>Wall time attributed to each model — a child's spans belong to the child's model — and the cost it spent, side by side.${split}</p>
${chart}
<table>
  <tr><th>Model</th>${hasHosts ? "<th>Host</th>" : ""}<th>Wall time</th><th>Cost</th></tr>
${rows}
</table>`;
}

/** The projects axis: one row per project. */
function projectSection(metrics: Metrics): string {
	if (metrics.projectRows.length === 0) return `<h2>Projects</h2>\n<p>No project rows.</p>`;
	const rows = metrics.projectRows
		.map((row) => `  <tr><td>${escapeHtml(row.projectId)}</td><td>${row.tasks}</td><td>${formatMs(row.durationMs)}</td><td>$${row.cost.total.toFixed(2)}</td></tr>`)
		.join("\n");
	return `<h2>Projects</h2>
<table>
  <tr><th>Project</th><th>Tasks</th><th>Wall time</th><th>Cost</th></tr>
${rows}
</table>`;
}

/** The cost axis: the totals and the cache-hit signal. */
function costSection(metrics: Metrics): string {
	const t = metrics.totals;
	return `<h2>Cost</h2>
<p>Total $${t.total.toFixed(2)} · cache-read share ${(100 * metrics.cacheReadShare).toFixed(0)}% (cacheRead / (cacheRead + input)).</p>
<table>
  <tr><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Total</th></tr>
  <tr><td>$${t.input.toFixed(2)}</td><td>$${t.output.toFixed(2)}</td><td>$${t.cacheRead.toFixed(2)}</td><td>$${t.cacheWrite.toFixed(2)}</td><td>$${t.total.toFixed(2)}</td></tr>
</table>`;
}

/** The failures axis: the root/child totals, the error-only per-tool, per-agent and per-session tables, and capped examples. */
function failuresSection(metrics: Metrics): string {
	const t = metrics.failures.totals;
	const allZero = t.rootToolCalls === 0 && t.rootToolErrors === 0 && t.childToolCalls === 0 && t.childToolErrors === 0 && t.rootAssistantErrors === 0 && t.childAssistantErrors === 0;
	if (allZero) return `<h2>Failures &amp; errors</h2>\n<p>No failures or errors recorded in this sample.</p>`;
	const overflowNote = (count: number, noun: string): string => (count > 0 ? `\n<p>\u2026and ${count} more ${noun}.</p>` : "");
	// Sort by the local FAILURE_CATEGORY_ORDER rank rather than property
	// insertion order: renderReport is exported and a type-valid byCategory
	// need not be built in canonical order (the engine's orderedByCategory
	// only covers engine-produced metrics). The positive-count filter keeps
	// a zero entry out of the table.
	const categoryRows = Object.entries(metrics.failures.byCategory)
		.filter((entry): entry is [FailureCategory, number] => entry[1] !== undefined && entry[1] > 0)
		.sort((a, b) => FAILURE_CATEGORY_ORDER[a[0]] - FAILURE_CATEGORY_ORDER[b[0]]);
	const categorySection = categoryRows.length === 0
		? `<h3>By category</h3>\n<p>No failure categories recorded.</p>`
		: `<h3>By category</h3>\n<table>\n  <tr><th>Category</th><th>Count</th></tr>\n${categoryRows.map(([category, count]) => `  <tr><td>${escapeHtml(category)}</td><td>${count}</td></tr>`).join("\n")}\n</table>`;
	const errorToolRows = metrics.failures.byTool.filter((row) => row.errors > 0);
	const toolRows = errorToolRows.slice(0, 10);
	const toolTable = toolRows.length === 0 ? `<p>No tool errors recorded.</p>` : `<table>\n  <tr><th>Tool</th><th>Calls</th><th>Errors</th><th>Error rate</th><th>Root errors</th><th>Child errors</th></tr>\n${toolRows.map((row) => `  <tr><td>${escapeHtml(row.tool)}</td><td>${row.calls}</td><td>${row.errors}</td><td>${Number.isFinite(row.errorRate) ? formatNumber(row.errorRate) : "0"}</td><td>${row.rootErrors}</td><td>${row.childErrors}</td></tr>`).join("\n")}\n</table>`;
	const errorAgentRows = metrics.failures.byAgent.filter((row) => row.toolErrors + row.assistantErrors > 0);
	const agentRows = errorAgentRows.slice(0, 20);
	const agentTable = agentRows.length === 0 ? `<p>No agent errors recorded.</p>` : `<table>\n  <tr><th>Agent</th><th>Sessions</th><th>Tool calls</th><th>Tool errors</th><th>Assistant errors</th></tr>\n${agentRows.map((row) => `  <tr><td>${escapeHtml(row.agent)}</td><td>${row.sessions}</td><td>${row.toolCalls}</td><td>${row.toolErrors}</td><td>${row.assistantErrors}</td></tr>`).join("\n")}\n</table>`;
	const failureSessionRows = metrics.failures.bySession.filter((row) => row.toolErrors + row.assistantErrors > 0);
	const sessionRows = failureSessionRows.slice(0, 20);
	const sessionTable = sessionRows.length === 0 ? `<p>No sessions with failures recorded.</p>` : `<table>\n  <tr><th>Session</th><th>Kind</th><th>Agent</th><th>Project</th><th>Tool calls</th><th>Tool errors</th><th>Assistant errors</th></tr>\n${sessionRows.map((row) => `  <tr><td>${escapeHtml(row.sessionId)}</td><td>${escapeHtml(row.sessionKind)}</td><td>${escapeHtml(row.agent)}</td><td>${row.projectId === undefined ? "\u2014" : escapeHtml(row.projectId)}</td><td>${row.toolCalls}</td><td>${row.toolErrors}</td><td>${row.assistantErrors}</td></tr>`).join("\n")}\n</table>`;
	const examples = metrics.failures.examples.slice(0, 10);
	const exampleList = examples.length === 0 ? `<p>No failure examples recorded.</p>` : `<ul>\n${examples.map((example) => { const parts = [formatFailureTs(example.ts), escapeHtml(example.sessionId), escapeHtml(example.sessionKind), escapeHtml(example.agent)]; if (example.tool !== undefined) parts.push(escapeHtml(example.tool)); parts.push(escapeHtml(example.category)); return `  <li>${parts.join(" \u00b7 ")}${example.excerpt !== undefined ? `: ${escapeHtml(example.excerpt)}` : ""}</li>`; }).join("\n")}\n</ul>`;
	return `<h2>Failures &amp; errors</h2>\n<p>Root tool calls: ${t.rootToolCalls} \u00b7 Root tool errors: ${t.rootToolErrors} \u00b7 Child tool calls: ${t.childToolCalls} \u00b7 Child tool errors: ${t.childToolErrors} \u00b7 Root assistant errors: ${t.rootAssistantErrors} \u00b7 Child assistant errors: ${t.childAssistantErrors}.</p>\n${categorySection}\n<h3>By tool</h3>\n${toolTable}${overflowNote(errorToolRows.length - toolRows.length, "tools with errors")}\n<h3>By agent</h3>\n${agentTable}${overflowNote(errorAgentRows.length - agentRows.length, "agents with errors")}\n<h3>By session</h3>\n${sessionTable}${overflowNote(failureSessionRows.length - sessionRows.length, "sessions with failures")}\n<h3>Examples</h3>\n${exampleList}`;
}

/** The opportunities section: the diff's three lists, each under its heading, the two-run caveat stated. */
function opportunitiesSection(diff: OpportunityDiff): string {
	return `<h2>Opportunities</h2>
<p>Findings that suggest action, diffed against the prior run's sidecar: <strong>open</strong> fired in both runs (the current measurement), <strong>closed</strong> fired before and is gone, <strong>fresh</strong> is new. Two-run caveat: gaps within run-to-run variance need repeats before deltas mean anything.</p>
<h3>Open</h3>
${opportunityList(diff.open)}
<h3>Closed</h3>
${opportunityList(diff.closed)}
<h3>Fresh</h3>
${opportunityList(diff.fresh)}`;
}

/** One list's rows: a `<ul>` when non-empty, "None." when empty — text does not sit bare in a `<ul>`. */
function opportunityList(items: readonly Opportunity[]): string {
	if (items.length === 0) return `<p>None.</p>`;
	return `<ul>
${items.map((o) => `  <li><strong>${escapeHtml(o.rule)}</strong> on ${escapeHtml(o.scope)}: ${escapeHtml(o.detail)} — measured ${formatNumber(o.value)}, threshold ${formatNumber(o.threshold)}</li>`).join("\n")}
</ul>`;
}

/** The merged source list: one entry per distinct chart source note, the charts it supports after "supports:". */
function sourcesSection(sources: Map<string, string[]>): string {
	const items = [...sources.entries()]
		.map(([note, titles]) => `  <li>${escapeHtml(note)} — supports: ${titles.map(escapeHtml).join(", ")}</li>`)
		.join("\n");
	return `<h2>Sources</h2>
<ol class="sources">
${items}
</ol>`;
}

/**
 * One inline SVG bar chart — the template's geometry: 600×220, baseline
 * y=180, the max value maps to height 160, value labels above the bars, the
 * source note at y=215 — and records the chart's title under its source note
 * in `sources`, so the Sources section merges the notes as they land.
 */
function barChart(title: string, bars: readonly { label: string; value: number }[], sourceNote: string, sources: Map<string, string[]>): string {
	const max = bars.reduce((m, bar) => Math.max(m, bar.value), 0);
	const slot = bars.length > 0 ? 520 / bars.length : 0;
	const width = Math.min(90, Math.max(0, Math.floor(slot) - 16));
	const body = bars
		.map((bar, i) => {
			const height = max > 0 ? Math.round((160 * bar.value) / max) : 0;
			const top = 180 - height;
			const x = 40 + Math.round(i * slot + (slot - width) / 2);
			return [
				`  <rect x="${x}" y="${top}" width="${width}" height="${height}" fill="${BAR}"/>`,
				`  <text x="${x + width / 2}" y="200" text-anchor="middle" font-size="12">${escapeHtml(fitLabel(bar.label, slot))}</text>`,
				`  <text x="${x + width / 2}" y="${Math.max(12, top - 6)}" text-anchor="middle" font-size="12">${formatMs(bar.value)}</text>`,
			].join("\n");
		})
		.join("\n");
	sources.set(sourceNote, [...(sources.get(sourceNote) ?? []), title]);
	return `<svg width="600" height="220" viewBox="0 0 600 220" role="img" aria-label="${escapeHtml(title)}">
${body}
  <text x="0" y="215" font-size="11" fill="#666">${escapeHtml(sourceNote)}</text>
</svg>`;
}

/** A bar label truncated to what its slot fits (~7 px per character at font-size 12), ellipsis-marked. */
const fitLabel = (label: string, slotPx: number): string => {
	const chars = Math.max(8, Math.floor(slotPx / 7));
	return label.length > chars ? `${label.slice(0, chars - 1)}…` : label;
};

const escapeHtml = (text: string): string =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");


/** The hostname of a served_by value: a bare host in practice — a URL or a `host:port` still yields its name. */
const hostnameOf = (value: string): string => {
	// The URL parse reads a scheme-valued value (`http://litellm.lan:4000`) as
	// its hostname; the split fallback covers the bare `host:port`, which the
	// parser reads as scheme:opaque (empty hostname).
	const name = new URL(value, "http://" + value).hostname;
	if (name !== "") return name;
	const first = value.split("/")[0] ?? value;
	return first.split(":")[0] ?? first;
};

/** A private/loopback address: the agent's own network — 10/8, 192.168/16, 172.16/12, 127/8. */
const isPrivateAddress = (name: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(name);
/** A millisecond span, humanized: ms under a second, then seconds, then minutes. */
const formatMs = (ms: number): string =>
	ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;

/** A measured/threshold number: integers bare, the rest to three decimals. */
const formatNumber = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(3));

/** An ISO date (YYYY-MM-DD) — the window's edges and the report date. */
const formatTs = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

/** A failure example's date (YYYY-MM-DD) when its ts parses, otherwise the raw ts escaped — never throws on a bad timestamp. */
const formatFailureTs = (ts: string): string => {
	const parsed = Date.parse(ts);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : escapeHtml(ts);
};