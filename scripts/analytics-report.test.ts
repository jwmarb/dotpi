/**
 * Integration tests for the driver (scripts/analytics-report.ts): the CLI
 * over a fixture corpus in a tmp dir — both artifacts exist, the report is
 * HTML, the sidecar is the sidecar's shape; the run's own session excluded;
 * the child's model derived from the child's transcript, not the run record;
 * the remote-tagged note; the artifact writes gated on `writeArtifacts`; the defaults and the usage error.
 *
 * Run from the repo root: `bun test scripts/analytics-report.test.ts` —
 * check.sh's discovery covers `scripts/` (its tsconfig scope and
 * `scripts/*.test.ts`), so the suite also runs there.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildModelHosts, buildModelHostsBounded, generateReport, parseDriverArgs, resetHostMemo, type DriverOptions } from "./analytics-report.js";
import { exitPath, formatExitSidecar } from "../agent/extensions/subagent-herdr/rundir.js";

/** The ISO ts `sec` seconds after the fixture epoch the corpus fixtures use. */
const T = (sec: number): string => new Date(Date.parse("2026-12-01T00:00:00.000Z") + sec * 1000).toISOString();

/**
 * Measured capability: Windows without Developer Mode throws EPERM on
 * `symlinkSync`. The corpus fixture's dangling symlink needs it, so probe once
 * at load; when false the fixture omits the symlink and the ENOENT-note
 * assertions skip.
 */
const CAN_SYMLINK = (() => {
	try {
		const d = mkdtempSync(join(tmpdir(), "ar-sym-"));
		symlinkSync(d, join(d, "l"));
		return true;
	} catch {
		return false;
	}
})();
/**
 * A corpus in a fresh tmp dir: two sessions (the second tagged remote), one
 * run dir with the child's transcript and its `.exit`, one crash record.
 * Session A's task dispatches sub-0001; the child's transcript names the
 * physical model the run record's `model` (the router label) does not.
 */
const corpusFixture = (): { root: string; sessionA: string } => {
	const root = mkdtempSync(join(tmpdir(), "analytics-driver-"));
	const projA = join(root, "sessions", "proj-a");
	const projB = join(root, "sessions", "proj-b");
	mkdirSync(projA, { recursive: true });
	mkdirSync(projB, { recursive: true });
	const sessionA = join(projA, "2026-12-01T00-00-00-000Z_sess-a.jsonl");
	writeFileSync(
		sessionA,
		[
			JSON.stringify({ type: "session", version: 3, id: "sess-a", timestamp: T(0), cwd: "/tmp/proj-a" }),
			JSON.stringify({ type: "message", timestamp: T(1), message: { role: "user", content: [{ type: "text", text: "do X" }] } }),
			JSON.stringify({
				type: "message",
				timestamp: T(2),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-parent",
					durationMs: 500,
					stopReason: "toolUse",
					usage: { input: 10, output: 20, cacheRead: 5, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 3.5, totalFromProvider: true } },
					content: [{ type: "toolCall", id: "c1", name: "subagent" }],
				},
			}),
			JSON.stringify({
				type: "message",
				timestamp: T(3),
				message: { role: "toolResult", toolCallId: "c1", toolName: "subagent", content: [], durationMs: 100, details: { ok: true, task: "sub-0001" } },
			}),
			// The wake that keeps the task open past the child's `.exit` — the
			// child's span [T(2), T(10)] then sits inside the task, uncapped.
			JSON.stringify({
				type: "message",
				timestamp: T(11),
				message: { role: "user", content: [{ type: "text", text: "[subagent update — delivered automatically]\n\n=== sub-0001 (worker) — done ===" }] },
			}),
			JSON.stringify({
				type: "message",
				timestamp: T(12),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-parent",
					durationMs: 100,
					stopReason: "end_turn",
					usage: { input: 10, output: 20, cacheRead: 5, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 3.5, totalFromProvider: true } },
					content: [],
				},
			}),
		].join("\n"),
	);
	const sessionB = join(projB, "2026-12-02T00-00-00-000Z_sess-b.jsonl");
	writeFileSync(
		sessionB,
		[
			JSON.stringify({ type: "session", version: 3, id: "sess-b", timestamp: T(0), cwd: "/tmp/proj-b" }),
			// The remote tag: last-touch wins, and this is the session's only one.
			JSON.stringify({ type: "custom", customType: "pi-session-env", timestamp: T(0), data: { env: "hornet", at: T(0) } }),
			JSON.stringify({ type: "message", timestamp: T(1), message: { role: "user", content: [{ type: "text", text: "do Y" }] } }),
			JSON.stringify({
				type: "message",
				timestamp: T(2),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-b",
					durationMs: 100,
					stopReason: "end_turn",
					usage: { input: 1, output: 1, cacheRead: 0, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, totalFromProvider: true } },
					content: [],
				},
			}),
		].join("\n"),
	);
	const dir = join(root, "subagent-runs", "sub-0001");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "meta.json"),
		JSON.stringify({ runId: "sub-0001", agent: "worker", task: "do X", cwd: "/tmp/proj-a", model: "fallback/auto", startedAt: Date.parse(T(2)) }),
	);
	const childFile = join(dir, "2026-12-01T00-00-02-500Z_sub-0001.jsonl");
	writeFileSync(
		childFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "sub-0001", timestamp: T(2), cwd: "/tmp/proj-a" }),
			JSON.stringify({
				type: "message",
				timestamp: T(3),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-physical",
					durationMs: 100,
					stopReason: "end_turn",
					usage: { input: 5, output: 5, cacheRead: 1, cost: { input: 5, output: 5, cacheRead: 1, cacheWrite: 0, total: 11, totalFromProvider: true } },
					content: [],
				},
			}),
			JSON.stringify({
				type: "message",
				timestamp: T(4),
				message: {
					role: "toolResult",
					toolCallId: "c-child-1",
					toolName: "bash",
					isError: true,
					durationMs: 50,
					content: [
						{
							type: "text",
							text: `command exited with code 1
api_key=sk-child-secret-12345
diff --git a/file.txt b/file.txt
--- a/file.txt
+++ b/file.txt
@@ -1 +1 @@
-secret`,
						},
					],
				},
			}),
			JSON.stringify({
				type: "message",
				timestamp: T(5),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-physical",
					durationMs: 100,
					stopReason: "error",
					errorMessage: "provider error: model unavailable",
					content: [],
				},
			}),
		].join("\n"),
	);
	writeFileSync(exitPath(childFile), formatExitSidecar(Date.parse(T(10))));
	writeFileSync(join(root, "crashes.json"), JSON.stringify([{ timestamp: T(0), version: "1.9.0", kind: "terminal_lost", message: "EIO: i/o error" }]));
	// A dangling symlink in the sessions walk: listed by the readdir, ENOENT
	// on read — the driver notes and skips it. Windows without Developer Mode
	// throws EPERM on the symlink; there the fixture simply omits it.
	if (CAN_SYMLINK) {
		symlinkSync(join(projA, "gone.jsonl"), join(projA, "2026-12-03T00-00-00-000Z_gone.jsonl"));
	}
	return { root, sessionA };
};

describe("generateReport", () => {
	test("writes both artifacts: the report is HTML, the sidecar is the sidecar", () => {
		const { root } = corpusFixture();
		const out = join(root, "out");

		const result = generateReport({ corpusDir: root, outDir: out });

		expect(existsSync(result.reportPath)).toBe(true);
		expect(existsSync(result.sidecarPath)).toBe(true);
		expect(result.reportPath).toMatch(/report-\d{4}-\d{2}-\d{2}\.html$/);
		expect(result.sidecarPath).toBe(join(out, "analytics.json"));
		expect(readFileSync(result.reportPath, "utf8")).toContain("<h1>");
		const sidecar = JSON.parse(readFileSync(result.sidecarPath, "utf8")) as { tasks: unknown[] };
		expect(Array.isArray(sidecar.tasks)).toBe(true);
		expect(sidecar.tasks).toHaveLength(2);
	});

	test("excludes the run's own session", () => {
		const { root, sessionA } = corpusFixture();
		const out = join(root, "out");

		const result = generateReport({ corpusDir: root, outDir: out, excludeSessionFile: sessionA });

		expect(result.metrics.samples.tasks).toBe(1);
		const ids = result.metrics.perTask.map((row) => row.taskId);
		expect(ids.some((id) => id.startsWith("sess-a/"))).toBe(false);
		expect(ids.some((id) => id.startsWith("sess-b/"))).toBe(true);
	});

	test("derives the child's model from the child's transcript, not the run record", () => {
		const { root } = corpusFixture();

		const result = generateReport({ corpusDir: root, outDir: join(root, "out") });

		// The run record says "fallback/auto" (the router the attempt ran on);
		// the child's own transcript names its physical model.
		const models = result.metrics.modelRows.map((row) => row.model);
		expect(models).toContain("claude-physical");
		expect(models).not.toContain("fallback/auto");
		// The child's cost rolls into the parent task that dispatched it.
		expect(result.metrics.perTask[0]!.childCost.total).toBe(11);
		// The carry-over's other half: the child's span is measured through the
		// corpus's run dirs — the `.exit` at T(10) against `startedAt` T(2),
		// clipped to the task window. 8000 ms, or the lookup read this
		// process's agent dir.
		expect(result.metrics.modelRows.find((row) => row.model === "claude-physical")!.ms).toBe(8000);
	});

	test("child failures land in the failure rollups and the dispatching task", () => {
		const { root } = corpusFixture();

		const result = generateReport({ corpusDir: root, outDir: join(root, "out") });

		// The child's bash tool error and assistant error are attributed to the
		// child (sessionKind "subagent", agent "worker"), not to the roots.
		expect(result.metrics.failures.totals.childToolCalls).toBe(1);
		expect(result.metrics.failures.totals.childToolErrors).toBe(1);
		expect(result.metrics.failures.totals.childAssistantErrors).toBe(1);
		expect(result.metrics.failures.totals.rootToolCalls).toBe(1);
		expect(result.metrics.failures.totals.rootToolErrors).toBe(0);
		expect(result.metrics.failures.totals.rootAssistantErrors).toBe(0);

		const bash = result.metrics.failures.byTool.find((row) => row.tool === "bash");
		expect(bash?.calls).toBe(1);
		expect(bash?.errors).toBe(1);
		expect(bash?.rootErrors).toBe(0);
		expect(bash?.childErrors).toBe(1);
		expect(bash?.errorRate).toBe(1);
		expect(bash?.byCategory).toEqual({ command_exit: 1 });
		expect(result.metrics.failures.byCategory).toEqual({
			command_exit: 1, model_error: 1,
		});
		const html = readFileSync(result.reportPath, "utf8");
		expect(html).toContain("<h3>By category</h3>");
		expect(html).toContain("<tr><td>command_exit</td><td>1</td></tr>");
		expect(html).toContain("<tr><td>model_error</td><td>1</td></tr>");
		expect(html.indexOf("<tr><td>command_exit</td><td>1</td></tr>"))
			.toBeLessThan(html.indexOf("<tr><td>model_error</td><td>1</td></tr>"));
		const bashExample = bash?.examples.find((example) => example.tool === "bash");
		expect(bashExample?.sessionId).toBe("sub-0001");
		expect(bashExample?.sessionKind).toBe("subagent");
		expect(bashExample?.agent).toBe("worker");
		// The engine sanitizes the excerpt: no raw secret, no diff body.
		expect(bashExample?.excerpt).not.toContain("sk-child-secret-12345");
		expect(bashExample?.excerpt).not.toContain("diff --git");
		expect(bashExample?.excerpt).toContain("[diff omitted]");

		const worker = result.metrics.failures.byAgent.find((row) => row.agent === "worker");
		expect(worker?.sessions).toBe(1);
		expect(worker?.toolCalls).toBe(1);
		expect(worker?.toolErrors).toBe(1);
		expect(worker?.assistantErrors).toBe(1);

		const childSession = result.metrics.failures.bySession.find((row) => row.sessionId === "sub-0001");
		expect(childSession?.sessionKind).toBe("subagent");
		expect(childSession?.agent).toBe("worker");
		expect(childSession?.projectId).toBe("/tmp/proj-a");
		expect(childSession?.toolCalls).toBe(1);
		expect(childSession?.toolErrors).toBe(1);
		expect(childSession?.assistantErrors).toBe(1);

		expect(result.metrics.perTask[0]!.failures.childToolCalls).toBe(1);
		expect(result.metrics.perTask[0]!.failures.childToolErrors).toBe(1);
		expect(result.metrics.perTask[0]!.failures.childAssistantErrors).toBe(1);
		expect(result.metrics.perTask[0]!.failures.toolErrors).toBe(0);
		expect(result.metrics.perTask[0]!.failures.assistantErrors).toBe(0);

		// The model/cost attribution is unchanged by the child's failures:
		// the error assistant carries the same physical model and no usage.
		const models = result.metrics.modelRows.map((row) => row.model);
		expect(models).toContain("claude-physical");
		expect(models).toContain("claude-parent");
		expect(models).toContain("claude-b");
		expect(models).not.toContain("fallback/auto");
		expect(result.metrics.modelRows.find((row) => row.model === "claude-physical")!.ms).toBe(8000);
		expect(result.metrics.modelRows.find((row) => row.model === "claude-physical")!.cost.total).toBe(11);
		expect(result.metrics.perTask[0]!.childCost.total).toBe(11);
		expect(result.metrics.totals).toEqual({ input: 8, output: 10, cacheRead: 2, cacheWrite: 0, total: 20 });
		expect(result.metrics.projectRows.find((row) => row.projectId === "/tmp/proj-a")?.cost.total).toBe(18);
		expect(result.metrics.projectRows.find((row) => row.projectId === "/tmp/proj-b")?.cost.total).toBe(2);
		expect(result.metrics.stopReasons).toEqual({ messages: 3, errorAborted: 0 });
	});


	test("corrupt run metadata falls back to safe agent and project fields", () => {
		const { root } = corpusFixture();
		const dir = join(root, "subagent-runs", "sub-0003");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: "sub-0003", agent: 42, cwd: { bad: true }, task: "bad", startedAt: Date.parse(T(20)) }));
		const childFile = join(dir, "2026-12-01T00-00-20-000Z_sub-0003.jsonl");
		writeFileSync(
			childFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "sub-0003", timestamp: T(20), cwd: "/tmp" }),
				JSON.stringify({
					type: "message",
					timestamp: T(21),
					message: { role: "toolResult", toolCallId: "c-bad-1", toolName: "read", isError: true, content: [{ type: "text", text: "not found: /missing" }] },
				}),
			].join("\n"),
		);
		const result = generateReport({ corpusDir: root, outDir: join(root, "out") });
		const row = result.metrics.failures.byAgent.find((r) => r.agent === "unknown");
		expect(row?.toolErrors).toBe(1);
		const session = result.metrics.failures.bySession.find((s) => s.sessionId === "sub-0003");
		expect(session?.agent).toBe("unknown");
		expect(session?.projectId).toBeUndefined();
		const html = readFileSync(result.reportPath, "utf8");
		expect(html).toContain("Failures &amp; errors");
	});

	test("notes the remote-tagged sessions and the crashes", () => {
		const { root } = corpusFixture();
		const lines: string[] = [];

		generateReport({ corpusDir: root, outDir: join(root, "out"), log: (line) => lines.push(line) });

		expect(lines.some((line) => line.includes("remote") && line.includes("hornet"))).toBe(true);
		expect(lines.some((line) => line.includes("crash"))).toBe(true);
	});

	test("a session file that cannot be read is noted and skipped", () => {
		const { root } = corpusFixture();
		const lines: string[] = [];

		const result = generateReport({ corpusDir: root, outDir: join(root, "out"), log: (line) => lines.push(line) });

		expect(existsSync(result.reportPath)).toBe(true);
		expect(result.metrics.samples.tasks).toBe(2);
		// The ENOENT note needs the dangling symlink, which Windows without
		// Developer Mode cannot create (the fixture omits it there).
		if (CAN_SYMLINK) {
			expect(lines.some((line) => line.includes("skipped") && line.includes("gone.jsonl"))).toBe(true);
		}
	});

	test("a run whose child transcript cannot be read keeps its record, noted", () => {
		const { root } = corpusFixture();
		const lines: string[] = [];
		const dir = join(root, "subagent-runs", "sub-0002");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "meta.json"), JSON.stringify({ runId: "sub-0002", agent: "worker", task: "do Z", cwd: "/tmp/proj-b", model: "fallback/auto", startedAt: Date.parse(T(5)) }));
		if (CAN_SYMLINK) {
			symlinkSync(join(dir, "gone.jsonl"), join(dir, "2026-12-01T00-00-05-000Z_sub-0002.jsonl"));
		}

		const result = generateReport({ corpusDir: root, outDir: join(root, "out"), log: (line) => lines.push(line) });

		expect(result.metrics.samples.runs).toBe(2);
		// The "unreadable" note needs the dangling symlink's ENOENT, which
		// Windows without Developer Mode cannot create (the fixture omits it).
		if (CAN_SYMLINK) {
			expect(lines.some((line) => line.includes("sub-0002") && line.includes("unreadable"))).toBe(true);
		}
	});

	test("the sidecar index is the environment's primary; the tail recovers a miss", () => {
		const { root } = corpusFixture();
		const lines: string[] = [];
		writeFileSync(
			join(root, "sessions", "proj-b", ".session-env.json"),
			JSON.stringify({ version: 1, sessions: { "2026-12-02T00-00-00-000Z_sess-b.jsonl": { env: "index-host" } } }),
		);

		generateReport({ corpusDir: root, outDir: join(root, "out"), log: (line) => lines.push(line) });

		expect(lines.some((line) => line.includes("index-host"))).toBe(true);
		expect(lines.some((line) => line.includes("hornet"))).toBe(false);
	});

	test("writeArtifacts false writes neither artifact", () => {
		const { root } = corpusFixture();
		const out = join(root, "out");

		const result = generateReport({ corpusDir: root, outDir: out, writeArtifacts: false });

		expect(existsSync(result.reportPath)).toBe(false);
		expect(existsSync(result.sidecarPath)).toBe(false);
		expect(result.metrics.samples.tasks).toBe(2);
	});

	test("a writeArtifacts false lookup leaves the prior sidecar's baseline untouched", () => {
		const { root } = corpusFixture();
		const out = join(root, "out");

		const first = generateReport({ corpusDir: root, outDir: out });
		const before = readFileSync(first.sidecarPath, "utf8");
		generateReport({ corpusDir: root, outDir: out, writeArtifacts: false });

		expect(readFileSync(first.sidecarPath, "utf8")).toBe(before);
	});

	test("the model-host map reaches the report: the Host column when hosts exist", () => {
		const { root } = corpusFixture();
		const modelHosts = new Map([["claude-physical", "litellm.lan"]]);

		const result = generateReport({ corpusDir: root, outDir: join(root, "out"), modelHosts });
		expect(result.metrics.modelRows.find((row) => row.model === "claude-physical")?.host).toBe("litellm.lan");
		const html = readFileSync(result.reportPath, "utf8");
		expect(html).toContain("<th>Host</th>");
		expect(html).toContain("litellm.lan");

		// The host-less default: no Host column.
		const plain = generateReport({ corpusDir: root, outDir: join(root, "out-plain") });
		expect(readFileSync(plain.reportPath, "utf8")).not.toContain("<th>Host</th>");
	});

});

describe("buildModelHosts", () => {
	/** The two proxy responses for the stubbed fetch: m/1 carries a serving host, m/2 does not. */
	const proxyBody = (url: string): unknown =>
		url.includes("/model_group/info")
			? { data: [{ model_group: "m/1", mode: "chat" }, { model_group: "m/2", mode: "chat" }] }
			: { data: [{ model_name: "m/1", litellm_params: {}, model_info: { served_by: "litellm.lan" } }, { model_name: "m/2", litellm_params: {}, model_info: {} }] };

	test("maps the serving host from the proxy responses; a deployment without one stays out", async () => {
		const saved = globalThis.fetch;
		globalThis.fetch = async (input: string | URL | Request): Promise<Response> =>
			({ ok: true, json: async () => proxyBody(String(input)) }) as Response;
		try {
			const lines: string[] = [];
			expect([...(await buildModelHosts((line) => lines.push(line))).entries()]).toStrictEqual([["m/1", "litellm.lan"]]);
			// The success path is silent: the note exists for the failure paths.
			expect(lines).toHaveLength(0);
		} finally {
			globalThis.fetch = saved;
		}
	});

	test("an unreachable proxy reads as an empty map, not a crash", async () => {
		const saved = globalThis.fetch;
		globalThis.fetch = async (): Promise<Response> => {
			throw new Error("ECONNREFUSED");
		};
		try {
			const lines: string[] = [];
			expect(await buildModelHosts((line) => lines.push(line))).toStrictEqual(new Map());
			expect(lines).toHaveLength(1);
		} finally {
			globalThis.fetch = saved;
		}
	});

	test("a null group info reads as the same failure path", async () => {
		const saved = globalThis.fetch;
		const lines: string[] = [];
		globalThis.fetch = (async (): Promise<Response> => ({ ok: false, status: 503, statusText: "Service Unavailable" }) as Response);
		try {
			expect(await buildModelHosts((line) => lines.push(line))).toStrictEqual(new Map());
			expect(lines).toHaveLength(1);
		} finally {
			globalThis.fetch = saved;
		}
	});

	test("the bounded fetch races the timer: a blackholed proxy reads as the failure path", async () => {
		const saved = globalThis.fetch;
		const lines: string[] = [];
		globalThis.fetch = (): Promise<Response> => new Promise<Response>(() => {});
		try {
			resetHostMemo();
			expect(await buildModelHostsBounded((line) => lines.push(line), 50)).toStrictEqual(new Map());
			expect(lines).toHaveLength(1);
		} finally {
			globalThis.fetch = saved;
			resetHostMemo();
		}
	});

	test("a failed entry is not memoised: a second call within the TTL re-fetches and re-notes", async () => {
		const saved = globalThis.fetch;
		const lines: string[] = [];
		let calls = 0;
		globalThis.fetch = async (): Promise<Response> => {
			calls += 1;
			throw new Error("ECONNREFUSED");
		};
		try {
			resetHostMemo();
			expect(await buildModelHostsBounded((line) => lines.push(line), 50)).toStrictEqual(new Map());
			expect(await buildModelHostsBounded((line) => lines.push(line), 50)).toStrictEqual(new Map());
			// Both calls fetched (two endpoints each) and both noted: a failed
			// entry is not reused — the memo never hands every later caller the
			// same failed check.
			expect(calls).toBe(4);
			expect(lines).toHaveLength(2);
		} finally {
			globalThis.fetch = saved;
			resetHostMemo();
		}
	});

	test("the memo reuses one fetch within its window: the second call does not refetch", async () => {
		let calls = 0;
		const saved = globalThis.fetch;
		globalThis.fetch = async (): Promise<Response> => {
			calls += 1;
			return { ok: true, json: async () => ({ data: [] }) } as Response;
		};
		try {
			resetHostMemo();
			await buildModelHostsBounded();
			await buildModelHostsBounded();
			// One round trip (the two endpoints) for the first call; the second
			// reuses the memo — no fetch, no bound.
			expect(calls).toBe(2);
		} finally {
			globalThis.fetch = saved;
			resetHostMemo();
		}
	});

	test("the timeout path notes once: a late failure after the bound does not re-note", async () => {
		const saved = globalThis.fetch;
		const lines: string[] = [];
		globalThis.fetch = async (): Promise<Response> => {
			// Past the 50 ms bound: the timer wins the race, then the loser
			// settles with the same failure — the note must fire once, not twice.
			await new Promise((resolve) => setTimeout(resolve, 100));
			throw new Error("ECONNRESET");
		};
		try {
			resetHostMemo();
			expect(await buildModelHostsBounded((line) => lines.push(line), 50)).toStrictEqual(new Map());
			expect(lines).toHaveLength(1);
			// The late failure lands after the race resolved: wait for it, then
			// assert the latch held — one line, not two.
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(lines).toHaveLength(1);
		} finally {
			globalThis.fetch = saved;
			resetHostMemo();
		}
	});
});
describe("the CLI", () => {
	test("prints both artifact paths and exits 0", () => {
		const { root } = corpusFixture();
		const out = join(root, "out");

		const run = spawnSync("bun", [join(import.meta.dir, "analytics-report.ts"), "--corpus", root, "--out", out, "--no-hosts"], { encoding: "utf8" });

		expect(run.status).toBe(0);
		expect(existsSync(join(out, "analytics.json"))).toBe(true);
		const paths = (run.stdout ?? "").split("\n").filter((line) => line.endsWith(".html") || line.endsWith(".json"));
		expect(paths).toHaveLength(2);
		expect(paths[0]).toMatch(/report-\d{4}-\d{2}-\d{2}\.html$/);
		expect(paths[1]).toBe(join(out, "analytics.json"));
	});
	test("the entry point excludes the session PI_SESSION_FILE names", () => {
		const { root, sessionA } = corpusFixture();
		const out = join(root, "out");

		const run = spawnSync("bun", [join(import.meta.dir, "analytics-report.ts"), "--corpus", root, "--out", out, "--no-hosts"], {
			encoding: "utf8",
			env: { ...process.env, PI_SESSION_FILE: sessionA },
		});

		expect(run.status).toBe(0);
		const sidecar = JSON.parse(readFileSync(join(out, "analytics.json"), "utf8")) as { tasks: unknown[] };
		expect(sidecar.tasks).toHaveLength(1);
	});
});

describe("parseDriverArgs", () => {
	test("defaults the corpus to the agent dir and the out dir inside it", () => {
		const saved = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = "/tmp/fixture-agent-dir";
		try {
			const parsed = parseDriverArgs([]);
			expect(typeof parsed).not.toBe("string");
			const options = parsed as DriverOptions;
			expect(options.corpusDir).toBe("/tmp/fixture-agent-dir");
			expect(options.outDir).toBe(join("/tmp/fixture-agent-dir", "analytics"));
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		}
	});

	test("an argument without its value, or an unknown one, is the usage error", () => {
		expect(typeof parseDriverArgs(["--corpus"])).toBe("string");
		expect(typeof parseDriverArgs(["--bogus"])).toBe("string");
	});

	test("--no-hosts parses as a valueless flag: the parsed options carry it", () => {
		const parsed = parseDriverArgs(["--no-hosts"]) as DriverOptions;
		expect(parsed.noHosts).toBe(true);
	});
});