/**
 * Tests for the HTML renderer (lib/analytics-report.ts): the pure
 * metrics + opportunities + diff → self-contained offline HTML report — the
 * research-report template realised as code: header with the sample sizes,
 * key findings, one section per axis, inline SVG bar charts with a visible
 * source note each, the opportunities section showing open/closed/fresh, and
 * a merged source list.
 *
 * The fixture is hand-built data, not a parsed transcript: the renderer is a
 * pure function of its inputs, so the engine's own suite covers the inputs
 * and this one covers only the rendering.
 *
 * Run from the repo root: `bun test agent/extensions/lib/analytics-report.test.ts`
 */
import { describe, expect, test } from "bun:test";

import type { FailureMetrics, Metrics, Opportunity, OpportunityDiff } from "./analytics.js";
import { renderReport } from "./analytics-report.js";

/** Zero-failure values for the hand-built fixtures (the engine's zero rollup). */
const zeroTaskFailures = {
	toolCalls: 0,
	toolErrors: 0,
	assistantErrors: 0,
	childToolCalls: 0,
	childToolErrors: 0,
	childAssistantErrors: 0,
	byCategory: {},
};

const zeroFailures: FailureMetrics = {
	totals: { rootToolCalls: 0, rootToolErrors: 0, childToolCalls: 0, childToolErrors: 0, rootAssistantErrors: 0, childAssistantErrors: 0 },
	byCategory: {},
	byTool: [],
	byAgent: [],
	bySession: [],
	examples: [],
};

/** The renderer's fixture: the engine's 2-task, 1-child sample, hand-built. */
const fixture = (): { metrics: Metrics; opportunities: Opportunity[]; diff: OpportunityDiff } => {
	const open: Opportunity = { id: "open-1", rule: "high-gap-share", scope: "global", detail: "idle/waiting: 31% of the wall time is unattributed", value: 0.3125, threshold: 0.25 };
	const fresh: Opportunity = { id: "fresh-1", rule: "low-cache-read-share", scope: "global", detail: "prompt-cache config: 0% of the input tokens are cache reads", value: 0, threshold: 0.05 };
	const closed: Opportunity = { id: "closed-1", rule: "high-tool-share", scope: "global", detail: "tool latency or retries: 40% of the wall time is tools", value: 0.4, threshold: 0.4 };
	const total = { input: 17, output: 8.5, cacheRead: 0, cacheWrite: 0, total: 25.5 };
	const metrics: Metrics = {
		samples: { tasks: 2, runs: 1 },
		window: { startTs: Date.parse("2026-12-01T00:00:01.000Z"), endTs: Date.parse("2026-12-01T00:10:00.000Z") },
		perTask: [
			{
				taskId: "s1/1764554401000",
				projectId: "/home/joseph/market",
				startTs: 1764554401000,
				endTs: 1764554408000,
				durationMs: 7000,
				thinkTimeMs: 4000,
				segments: { modelMs: 1500, toolMs: 0, subagentMs: 3000, compactionMs: 0, gapMs: 2500 },
				childRunIds: ["sub-aa11"],
				wakeEntries: 1,
				compactions: 0,
				cost: { input: 11, output: 5.5, cacheRead: 0, cacheWrite: 0, total: 16.5 },
				childCost: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, total: 6 },
				failures: zeroTaskFailures,
			},
			{
				taskId: "s1/1764554412000",
				projectId: "/home/joseph/market",
				startTs: 1764554412000,
				endTs: 1764554413000,
				durationMs: 1000,
				thinkTimeMs: 0,
				segments: { modelMs: 1000, toolMs: 0, subagentMs: 0, compactionMs: 0, gapMs: 0 },
				childRunIds: [],
				wakeEntries: 0,
				compactions: 0,
				cost: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3 },
				childCost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				failures: zeroTaskFailures,
			},
		],
		modelRows: [
			{ model: "m2", ms: 3000, cost: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, total: 6 }, taskIds: ["s1/1764554401000"] },
			{ model: "m1", ms: 2500, cost: { input: 13, output: 6.5, cacheRead: 0, cacheWrite: 0, total: 19.5 }, taskIds: ["s1/1764554401000", "s1/1764554412000"] },
		],
		projectRows: [{ projectId: "/home/joseph/market", tasks: 2, durationMs: 8000, cost: total }],
		totals: total,
		cacheReadShare: 0,
		residualEntries: [],
		stopReasons: { messages: 0, errorAborted: 0 },
		failures: zeroFailures,
	};
	return { metrics, opportunities: [open, fresh], diff: { open: [open], closed: [closed], fresh: [fresh] } };
};

describe("renderReport", () => {
	test("renders the template: h1, meta with the sample sizes, a source note per chart, open/closed/fresh", () => {
		const { metrics, opportunities, diff } = fixture();
		const html = renderReport(metrics, opportunities, diff);

		expect(html).toContain("<h1>Pi Analytics</h1>");
		expect(html).toContain("2 tasks");
		expect(html).toContain("1 subagent runs");

		// Key findings carry the current findings.
		expect(html).toContain("high-gap-share");
		expect(html).toContain("low-cache-read-share");

		// Charts: at least one rect per chart, and a visible source note in every chart.
		const charts = (html.match(/<svg\b/g) ?? []).length;
		expect(charts).toBeGreaterThanOrEqual(2);
		expect((html.match(/<rect\b/g) ?? []).length).toBeGreaterThanOrEqual(charts);
		for (const chart of html.split("<svg").slice(1)) {
			expect(chart).toContain("Source:");
		}

		// Self-contained offline HTML: no script, nothing fetched at load.
		expect(html).not.toContain("<script");

		// The opportunities section: each list's rows under its own heading.
		expect(html).toContain("<h3>Open</h3>");
		expect(html).toContain("<h3>Closed</h3>");
		expect(html).toContain("<h3>Fresh</h3>");
		const section = html.slice(html.indexOf("<h3>Open</h3>"));
		expect(section.indexOf(diff.open[0]!.detail)).toBeLessThan(section.indexOf("<h3>Closed</h3>"));
		expect(section.indexOf(diff.closed[0]!.detail)).toBeLessThan(section.indexOf("<h3>Fresh</h3>"));
		expect(section.indexOf(diff.fresh[0]!.detail)).toBeGreaterThan(section.indexOf("<h3>Fresh</h3>"));
	});

	test("an empty sample renders without NaN and says so", () => {
		const empty: Metrics = {
			samples: { tasks: 0, runs: 0 },
			window: { startTs: 0, endTs: 0 },
			perTask: [],
			modelRows: [],
			projectRows: [],
			totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cacheReadShare: 0,
			residualEntries: [],
			stopReasons: { messages: 0, errorAborted: 0 },
		failures: zeroFailures,
		};
		const html = renderReport(empty, [], { open: [], closed: [], fresh: [] });

		expect(html).not.toContain("NaN");
		expect(html).not.toContain("Infinity");
		expect(html).toContain("<h1>Pi Analytics</h1>");
		expect(html).toContain("0 tasks");
		expect(html).toContain("No rule fired");
		expect(html).toContain("None.");
	});

	test("escapes the text it interpolates", () => {
		const { metrics } = fixture();
		const hostile: Opportunity = { id: "e1", rule: "r<1", scope: "s&<g>", detail: "d<b>&amp;</b>", value: 1, threshold: 2 };
		const html = renderReport(metrics, [hostile], { open: [hostile], closed: [], fresh: [] });

		expect(html).toContain("r&lt;1");
		expect(html).toContain("s&amp;&lt;g&gt;");
		expect(html).toContain("d&lt;b&gt;&amp;amp;&lt;/b&gt;");
	});

	test("caps key findings at 5 bullets, the overflow pointing at Opportunities", () => {
		const { metrics } = fixture();
		const many: Opportunity[] = Array.from({ length: 8 }, (_, i) => ({
			id: `r${i}`, rule: `rule-${i}`, scope: "global", detail: `detail ${i}`, value: 1, threshold: 0,
		}));
		const html = renderReport(metrics, many, { open: many, closed: [], fresh: [] });

		// Key findings carry the first 5, then an overflow pointer — REPORT.md's 3–5 bullets.
		const findings = html.slice(html.indexOf("<h2>Key findings</h2>"), html.indexOf("<h2>Headline"));
		expect(findings).toContain("rule-0");
		expect(findings).toContain("rule-4");
		expect(findings).not.toContain("rule-5");
		expect(findings).toContain("…and 3 more — see Opportunities");

		// The full set stays visible in the Opportunities section.
		expect(html).toContain("rule-7");
	});
	test("the Host column appears when rows carry hosts, and the prose reads the split", () => {
		const { metrics, opportunities, diff } = fixture();
		metrics.modelRows = metrics.modelRows.map((row) => ({ ...row, host: row.model === "m2" ? "litellm.lan" : undefined }));
		const html = renderReport(metrics, opportunities, diff);

		expect(html).toContain("<th>Host</th>");
		expect(html).toContain("litellm.lan ×1");
		// A row without a host renders a dash in the column.
		expect(html).toContain("<td>—</td>");

		// The split counts every model row — the host-less one is appended — and
		// the interpretation rides the host name, not a claim about the agent.
		expect(html).toContain("the model rows split litellm.lan ×1 (self-hosted, co-resides with the agent); + 1 row carries no host.");
		expect(html).not.toContain("same-host models co-reside");

		// The host-less fixture keeps the column off.
		const plain = fixture();
		expect(renderReport(plain.metrics, plain.opportunities, plain.diff)).not.toContain("<th>Host</th>");
	});

	test("the split's role arms: a bare host reads as a gateway, a dotted public name as external", () => {
		const { metrics, opportunities, diff } = fixture();
		const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 };
		metrics.modelRows = [
			{ model: "m1", ms: 100, cost, taskIds: [], host: "genai" },
			{ model: "m2", ms: 100, cost, taskIds: [], host: "api.openai.com" },
		];
		const html = renderReport(metrics, opportunities, diff);
		// The bare host is the agent's own gateway (genai) — neither self nor
		// external claim the host string can carry; the dotted name is external.
		expect(html).toContain("genai ×1 (queues behind its gateway)");
		expect(html).toContain("api.openai.com ×1 (external, queues behind its gateway)");
	});

	test("a URL or host:port served_by still yields its name — the role arm reads the name", () => {
		const { metrics, opportunities, diff } = fixture();
		const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 };
		metrics.modelRows = [
			{ model: "m1", ms: 100, cost, taskIds: [], host: "http://litellm.lan:4000" },
			{ model: "m2", ms: 100, cost, taskIds: [], host: "genai.lan:4000" },
		];
		const html = renderReport(metrics, opportunities, diff);
		// The URL parse yields the name (not "http"), the host:port the name too —
		// both read self-hosted, not gateway.
		expect(html).toContain("http://litellm.lan:4000 ×1 (self-hosted, co-resides with the agent)");
		expect(html).toContain("genai.lan:4000 ×1 (self-hosted, co-resides with the agent)");
	});

	test("the split appends the host-less rows, plural when more than one", () => {
		const { metrics, opportunities, diff } = fixture();
		const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 };
		metrics.modelRows = [
			{ model: "m1", ms: 100, cost, taskIds: [], host: "litellm.lan" },
			{ model: "m2", ms: 100, cost, taskIds: [], host: undefined },
			{ model: "m3", ms: 100, cost, taskIds: [], host: undefined },
		];
		const html = renderReport(metrics, opportunities, diff);
		expect(html).toContain("litellm.lan ×1 (self-hosted, co-resides with the agent); + 2 rows carry no host.");
	});

	test("an all-hosted split names no host-less clause", () => {
		const { metrics, opportunities, diff } = fixture();
		const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 };
		metrics.modelRows = [
			{ model: "m1", ms: 100, cost, taskIds: [], host: "litellm.lan" },
			{ model: "m2", ms: 100, cost, taskIds: [], host: "genai" },
		];
		const html = renderReport(metrics, opportunities, diff);
		expect(html).toContain("litellm.lan ×1 (self-hosted, co-resides with the agent), genai ×1 (queues behind its gateway)");
		expect(html).not.toMatch(/no host/);
	});

	test("a zero-failure sample renders the Failures & errors heading and a no-failures sentence, between Cost and Opportunities", () => {
		const { metrics, opportunities, diff } = fixture();
		const html = renderReport(metrics, opportunities, diff);
		const section = html.slice(html.indexOf("<h2>Failures &amp; errors</h2>"), html.indexOf("<h2>Opportunities</h2>"));
		expect(section).toContain("<h2>Failures &amp; errors</h2>");
		expect(section).toContain("No failures");
		expect(html.indexOf("<h2>Cost</h2>")).toBeLessThan(html.indexOf("<h2>Failures &amp; errors</h2>"));
		expect(html.indexOf("<h2>Failures &amp; errors</h2>")).toBeLessThan(html.indexOf("<h2>Opportunities</h2>"));
	});

	test("the failures section renders totals, error-only capped tables, and examples, escaping hostile text and invalid timestamps", () => {
		const { metrics, opportunities, diff } = fixture();
		metrics.failures = {
			totals: { rootToolCalls: 12, rootToolErrors: 3, childToolCalls: 8, childToolErrors: 2, rootAssistantErrors: 1, childAssistantErrors: 1 },
			byCategory: {},
			byTool: [
				{ tool: "clean-tool", calls: 5, errors: 0, errorRate: 0, rootErrors: 0, childErrors: 0, byCategory: {}, examples: [] },
				...Array.from({ length: 12 }, (_, i) => ({ tool: `tool-${i}`, calls: 10 + i, errors: i + 1, errorRate: (i + 1) / (10 + i), rootErrors: i + 1, childErrors: 0, byCategory: { other: i + 1 }, examples: [] as never[] })),
			],
			byAgent: [
				{ agent: "clean-agent", sessions: 1, toolCalls: 5, toolErrors: 0, assistantErrors: 0, byCategory: {} },
				...Array.from({ length: 22 }, (_, i) => ({ agent: `agent-${i}`, sessions: 1, toolCalls: 5, toolErrors: 1, assistantErrors: 0, byCategory: { other: 1 } })),
			],
			bySession: [
				{ sessionId: "clean-session", sessionKind: "root" as const, agent: "orchestrator", toolCalls: 5, toolErrors: 0, assistantErrors: 0, byCategory: {} },
				...Array.from({ length: 22 }, (_, i) => ({ sessionId: `sess-${i}`, sessionKind: (i % 2 === 0 ? "root" : "subagent") as "root" | "subagent", agent: "worker", toolCalls: 5, toolErrors: 1, assistantErrors: 0, byCategory: { other: 1 } })),
			],
			examples: [
				{ sessionId: "s<1>", sessionKind: "root" as const, agent: "agent<evil>&", tool: "bash<script>", category: "other" as const, ts: "2026-12-01T00:00:01.000Z", excerpt: '<script>alert("x")</script> & boom' },
				{ sessionId: "s2", sessionKind: "subagent" as const, agent: "worker", tool: "read", category: "not_found" as const, ts: "not-a-date<script>", excerpt: "missing <file>" },
				...Array.from({ length: 10 }, (_, i) => ({ sessionId: `s${i + 2}`, sessionKind: "root" as const, agent: "orchestrator", tool: "read", category: "other" as const, ts: "2026-12-01T00:00:02.000Z", excerpt: `boom ${i + 2}` })),
			],
		};
		let html = "";
		expect(() => { html = renderReport(metrics, opportunities, diff); }).not.toThrow();
		const section = html.slice(html.indexOf("<h2>Failures &amp; errors</h2>"), html.indexOf("<h2>Opportunities</h2>"));
		expect(section).toContain("Root tool calls: 12");
		expect(section).toContain("Root tool errors: 3");
		expect(section).toContain("Child tool calls: 8");
		expect(section).toContain("Child tool errors: 2");
		expect(section).toContain("Root assistant errors: 1");
		expect(section).toContain("Child assistant errors: 1");
		// Error-only, top-10 by tool.
		expect(section).not.toContain("clean-tool");
		expect(section).toContain("tool-0");
		expect(section).toContain("tool-9");
		expect(section).not.toContain("tool-10");
		expect(section).not.toContain("tool-11");
		expect(section).toContain("\u2026and 2 more tools with errors.");
		// Error-only, capped at 20 by agent and by session.
		expect(section).not.toContain("clean-agent");
		expect(section).toContain("agent-19");
		expect(section).not.toContain("agent-20");
		expect(section).not.toContain("agent-21");
		expect(section).toContain("\u2026and 2 more agents with errors.");
		expect(section).not.toContain("clean-session");
		expect(section).toContain("sess-19");
		expect(section).not.toContain("sess-20");
		expect(section).not.toContain("sess-21");
		expect(section).toContain("\u2026and 2 more sessions with failures.");
		// Up to 10 examples; valid timestamps as ISO dates, invalid ones escaped raw.
		expect(section).toContain("boom 9");
		expect(section).not.toContain("boom 10");
		expect(section).not.toContain("boom 11");
		expect(section).toContain("2026-12-01");
		expect(section).toContain("not-a-date&lt;script&gt;");
		// Hostile text is escaped everywhere; no script is emitted.
		expect(section).toContain("bash&lt;script&gt;");
		expect(section).toContain("agent&lt;evil&gt;&amp;");
		expect(section).toContain("s&lt;1&gt;");
		expect(section).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; boom");
		expect(html).not.toContain("<script");
	});

	test("the failures section renders By category in FAILURE_CATEGORY_ORDER between the totals and By tool", () => {
		const { metrics, opportunities, diff } = fixture();
		metrics.failures.totals = { rootToolCalls: 9, rootToolErrors: 9, childToolCalls: 0, childToolErrors: 0, rootAssistantErrors: 0, childAssistantErrors: 0 };
		metrics.failures.byCategory = {
			timeout: 2, not_found: 1, command_exit: 1, model_error: 1, other: 4,
		};
		const html = renderReport(metrics, opportunities, diff);
		const section = html.slice(html.indexOf("<h2>Failures &amp; errors</h2>"), html.indexOf("<h2>Opportunities</h2>"));
		expect(section).toContain("<h3>By category</h3>");
		expect(section.indexOf("<h3>By category</h3>"))
			.toBeLessThan(section.indexOf("<h3>By tool</h3>"));
		// Immediately after the totals paragraph.
		expect(section).toContain("Child assistant errors: 0.</p>\n<h3>By category</h3>");
		expect(section).toContain("<tr><th>Category</th><th>Count</th></tr>");
		expect(section).toContain("<tr><td>timeout</td><td>2</td></tr>");
		expect(section).toContain("<tr><td>not_found</td><td>1</td></tr>");
		expect(section).toContain("<tr><td>command_exit</td><td>1</td></tr>");
		expect(section).toContain("<tr><td>model_error</td><td>1</td></tr>");
		expect(section).toContain("<tr><td>other</td><td>4</td></tr>");
		// Rows follow FAILURE_CATEGORY_ORDER, the order byCategory is built in.
		const rowIndex = (category: string): number => section.indexOf(`<tr><td>${category}</td>`);
		expect(rowIndex("timeout")).toBeLessThan(rowIndex("not_found"));
		expect(rowIndex("not_found")).toBeLessThan(rowIndex("command_exit"));
		expect(rowIndex("command_exit")).toBeLessThan(rowIndex("model_error"));
		expect(rowIndex("model_error")).toBeLessThan(rowIndex("other"));
	});

	test("an unordered byCategory still renders in FAILURE_CATEGORY_ORDER", () => {
		const { metrics, opportunities, diff } = fixture();
		metrics.failures.totals = { rootToolCalls: 6, rootToolErrors: 6, childToolCalls: 0, childToolErrors: 0, rootAssistantErrors: 0, childAssistantErrors: 0 };
		// Every category, in reverse canonical order.
		metrics.failures.byCategory = {
			other: 4, model_error: 1, command_exit: 1, network_api: 1, validation: 1,
			edit_mismatch: 1, not_found: 1, permission: 1, timeout: 2, aborted: 1,
		};
		const html = renderReport(metrics, opportunities, diff);
		const section = html.slice(html.indexOf("<h2>Failures &amp; errors</h2>"), html.indexOf("<h2>Opportunities</h2>"));
		const rowIndex = (category: string): number => section.indexOf(`<tr><td>${category}</td>`);
		const canonical = ["aborted", "timeout", "permission", "not_found", "edit_mismatch", "validation", "network_api", "command_exit", "model_error", "other"];
		for (const category of canonical) expect(rowIndex(category)).toBeGreaterThanOrEqual(0);
		for (let i = 1; i < canonical.length; i += 1) {
			expect(rowIndex(canonical[i - 1]!)).toBeLessThan(rowIndex(canonical[i]!));
		}
		expect(section).toContain("<tr><td>timeout</td><td>2</td></tr>");
		expect(section).toContain("<tr><td>other</td><td>4</td></tr>");
	});

	test("a nonzero-call, zero-error sample with no positive categories says No failure categories recorded.", () => {
		const { metrics, opportunities, diff } = fixture();
		metrics.failures.totals = { rootToolCalls: 4, rootToolErrors: 0, childToolCalls: 2, childToolErrors: 0, rootAssistantErrors: 0, childAssistantErrors: 0 };
		metrics.failures.byCategory = { timeout: 0, other: 0 };
		const html = renderReport(metrics, opportunities, diff);
		const section = html.slice(html.indexOf("<h2>Failures &amp; errors</h2>"), html.indexOf("<h2>Opportunities</h2>"));
		// Not the all-zero early return: the totals paragraph is present.
		expect(section).toContain("Root tool calls: 4");
		expect(section).not.toContain("No failures or errors recorded in this sample.");
		expect(section).toContain("<h3>By category</h3>\n<p>No failure categories recorded.</p>");
		expect(section.indexOf("<h3>By category</h3>"))
			.toBeLessThan(section.indexOf("<h3>By tool</h3>"));
		// Zero counts are filtered, not rendered as rows.
		expect(section).not.toContain("<tr><td>timeout</td>");
		expect(section).not.toContain("<tr><td>other</td>");
	});

});
