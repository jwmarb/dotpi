/**
 * Tests for scripts/pi-web/controls.ts — the composition seam.
 *
 * `createControls` is where the eight control verbs meet the daemon's
 * collaborators: it owns NO rule of its own, it only assembles each verb's
 * effects object from the injected deps and hands the verb module the seam it
 * already declares (`PromptEffects`, `AbortEffects`, `StartEffects`,
 * `StopEffects`, the questionnaire bridge). This suite pins that assembly and
 * nothing else:
 *
 *   1. the returned object IS the `Controls` interface — exactly the eight
 *      verbs, no extra member (a ninth would be an invented verb, D10);
 *   2. the questionnaire verbs refuse the way they always did when no bridge
 *      exists (#6's one-bridge-per-pane rule), and the refusal costs the
 *      socket NOTHING — no call, no keystroke;
 *   3. a verb still reaches herdr through its OWN effects object: abort's
 *      single `esc` is the measured `pane.send_keys` form, so the per-verb
 *      effects interfaces survived the move (no shared effects bag).
 *
 * The deps are fakes over a recording socket and a real `queue.ts` queue, so
 * the lease behaviour under test is the queue's, not a stub's.
 *
 * Run from the repo root: `bun test scripts/pi-web/controls.test.ts`
 */
import { describe, expect, test } from "bun:test";

import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { createControls } from "./controls.js";
import type { ControlsDeps } from "./controls.js";
import type { HerdrSocket, SocketReply } from "./herdr-socket.js";
import { createInjectQueue } from "./queue.js";
import type { PaneInjectQueue } from "./queue.js";
import type { AgentStatus, SnapshotPane } from "./snapshot.js";
import type { QuestionnaireBridge } from "./questionnaire.js";

const ok: SocketReply = { ok: true, result: { type: "ok" } };

/** The eight verbs `http.ts`'s `Controls` declares — the composition's whole surface. */
const VERBS = ["prompt", "answer", "cancel", "abort", "setModel", "setThinking", "startSession", "stopSession"] as const;

interface Harness {
	controls: ReturnType<typeof createControls>;
	calls: { method: string; params: Record<string, unknown> }[];
	queue: PaneInjectQueue;
	logs: string[];
}

function harness(opts: { bridge?: QuestionnaireBridge | null; branch?: readonly TranscriptEntry[]; tabCreate?: SocketReply; agentStart?: SocketReply; agentGet?: SocketReply } = {}): Harness {
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const logs: string[] = [];
	const queue = createInjectQueue({ now: () => 0, send: () => {} });
	const socket: Pick<HerdrSocket, "call"> = {
		async call(method, params = {}) {
			calls.push({ method, params });
			if (method === "tab.create") return opts.tabCreate ?? ok;
			if (method === "agent.start") return opts.agentStart ?? ok;
			if (method === "agent.get") return opts.agentGet ?? { ok: true, result: { type: "agent", agent: { agent_status: "idle" } } };
			return ok;
		},
	};
	const deps: ControlsDeps = {
		socket,
		queue,
		cliCall: async () => ok,
		now: () => 0,
		sleep: async () => {},
		log: (message) => logs.push(message),
		branchOf: async () => opts.branch ?? [],
		pendingOf: async () => false,
		provenStatusOf: async (): Promise<AgentStatus | "not_found"> => "idle",
		bridgeFor: async () => opts.bridge ?? null,
		fetchSnapshot: async () => true,
		paneById: (): SnapshotPane | undefined => undefined,
		readLastLine: async () => null,
		focusedWorkspaceId: () => "w5",
		random: () => 0.5,
	};
	return { controls: createControls(deps), calls, queue, logs };
}

describe("createControls — the composition seam", () => {
	test("returns exactly the eight Controls verbs, nothing invented", () => {
		const h = harness();
		expect(Object.keys(h.controls).sort()).toEqual([...VERBS].sort());
		for (const verb of VERBS) expect(typeof h.controls[verb]).toBe("function");
	});

	test("answer with no pending questionnaire refuses `no-questionnaire` and never touches the socket", async () => {
		const h = harness();
		expect(await h.controls.answer("w5:p1", [{ option: 0 }])).toEqual({
			ok: false,
			code: "no-questionnaire",
			reason: "no questionnaire is pending on the JSONL",
		});
		expect(h.calls).toHaveLength(0);
	});

	test("cancel with no pending questionnaire refuses the same way, keystroke-free", async () => {
		const h = harness();
		expect(await h.controls.cancel("w5:p1")).toEqual({
			ok: false,
			code: "no-questionnaire",
			reason: "no questionnaire is pending on the JSONL",
		});
		expect(h.calls).toHaveLength(0);
	});

	test("a non-array `answers` is refused at the seam, before any bridge is consulted (#6)", async () => {
		const h = harness();
		const out = await h.controls.answer("w5:p1", "not-an-array" as unknown as readonly unknown[]);
		expect(out).toMatchObject({ ok: false, code: "bad-answers" });
		expect(h.calls).toHaveLength(0);
	});

	test("abort keeps its OWN effects object: one measured `esc` through pane.send_keys, under the queue lease", async () => {
		const h = harness();
		expect(await h.controls.abort("w5:p1")).toEqual({ ok: true });
		expect(h.calls).toEqual([{ method: "pane.send_keys", params: { pane_id: "w5:p1", keys: ["esc"] } }]);
		// The lease is taken and released by the verb itself — the queue is the
		// collaborator, not a shared effects bag.
		expect(h.queue.busyInfo("w5:p1")).toEqual({ busy: false, reason: "idle", queueDepth: 0 });
	});

	test("startSession returns workspaceId, tabId and pane from tab.create, preserving tab.create params", async () => {
		const h = harness({
			tabCreate: { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9", workspace_id: "w5" }, root_pane: { pane_id: "w5:p9" } } },
		});
		const out = await h.controls.startSession("proj", "C:\\somewhere");
		expect(out).toMatchObject({ ok: true, pane: "w5:p9", tabId: "w5:t9", workspaceId: "w5" });
		if (out.ok) expect(typeof out.name).toBe("string");
		const created = h.calls.find((c) => c.method === "tab.create");
		expect(created?.params).toEqual({ workspace_id: "w5", cwd: "C:\\somewhere", label: "proj", focus: false });
	});

	test("startSession preserves failures: a failed agent.start reports herdr's code with no IDs", async () => {
		const h = harness({
			tabCreate: { ok: true, result: { type: "tab_created", tab: { tab_id: "w5:t9", workspace_id: "w5" }, root_pane: { pane_id: "w5:p9" } } },
			agentStart: { ok: false, code: "timeout", message: "never became ready" },
			agentGet: { ok: false, code: "agent_not_found", message: "no agent on the pane" },
		});
		const out = await h.controls.startSession("proj", "C:\\somewhere");
		expect(out.ok).toBe(false);
		if (!out.ok) {
			expect(out.code).toBe("timeout");
			expect(out.reason).toContain("interactive-ready");
		}
		expect("tabId" in out).toBe(false);
		expect("workspaceId" in out).toBe(false);
	});
});