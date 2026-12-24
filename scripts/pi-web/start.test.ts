/**
 * Tests for scripts/pi-web/start.ts — D4's start flow over injected herdr
 * effects (the `splitArgs`/`waitArgs` precedent: the argv program is pinned by
 * a unit test, never by a live herdr).
 *
 * The plan's four cases, plus the owner decision the module is built on:
 *
 *   - the **argv program**: `tab.create{cwd,label,focus:false}` → the pane id
 *     taken FROM the reply → `agent start <name> --kind pi --pane <id> …`;
 *   - the **name-collision state machine**: taken, taken, ok ⇒ 3 attempts, the
 *     SAME pane id, 2 fresh names;
 *   - **always `--approve`**: no allowlist, no trust matrix, no `--no-approve`
 *     path anywhere in the module;
 *   - the **failure cleanup rule**: an agent was detected ⇒ the pane stays;
 *   - **a path is any string** — nothing refuses it before `tab create`.
 *
 * Run from the repo root: `bun test scripts/pi-web/start.test.ts`
 */

import { describe, expect, test } from "bun:test";

import {
	APPROVE_FLAG,
	NAME_ATTEMPTS,
	NAME_PATTERN,
	READY_TIMEOUT_MS,
	candidateName,
	isValidName,
	rootPaneIdFrom,
	startSession,
	tabIdFrom,
	workspaceIdFrom,
} from "./start.js";
import type { StartEffects, StartOptions } from "./start.js";
import type { SocketReply } from "./herdr-socket.js";

// ---------------------------------------------------------------------------
// The fake herdr
// ---------------------------------------------------------------------------

interface Harness {
	effects: StartEffects;
	calls: { method: string; params: Record<string, unknown> }[];
	starts: { name: string; paneId: string; argv: string[]; timeoutMs: number }[];
	prompted: { paneId: string; text: string }[];
	closed: string[];
	logs: string[];
}

const okReply = (result: Record<string, unknown>): SocketReply => ({ ok: true, result });
const paneReply = (paneId = "w5:p7M", tabId = "w5:t67"): SocketReply =>
	okReply({ type: "tab_created", tab: { tab_id: tabId, workspace_id: "w5" }, root_pane: { pane_id: paneId, terminal_id: "term_x" } });

function harness(
	startResults: { ok: boolean; error: string | null }[] | ((index: number) => { ok: boolean; error: string | null }),
	over: {
		create?: SocketReply;
		agentSeen?: boolean;
		prompt?: { ok: boolean; code?: string };
		closeResult?: boolean;
		workspace?: string | null;
		randoms?: number[];
	} = {},
): Harness {
	const h: Harness = { calls: [], starts: [], prompted: [], closed: [], logs: [] };
	const results = typeof startResults === "function" ? startResults : (index: number) => startResults[index] ?? startResults[startResults.length - 1]!;
	const randoms = over.randoms ?? [0x1111 / 0xffff, 0x2222 / 0xffff, 0x3333 / 0xffff];
	let startIndex = 0;
	h.effects = {
		call: async (method, params) => {
			h.calls.push({ method, params });
			return over.create ?? paneReply();
		},
		start: async (name, paneId, argv, timeoutMs) => {
			h.starts.push({ name, paneId, argv: [...argv], timeoutMs });
			return results(startIndex++);
		},
		agentSeen: async () => over.agentSeen ?? false,
		prompt: async (paneId, text) => {
			h.prompted.push({ paneId, text });
			return over.prompt ?? { ok: true };
		},
		close: async (paneId) => {
			h.closed.push(paneId);
			return over.closeResult ?? true;
		},
		workspaceId: async () => (over.workspace === null ? undefined : (over.workspace ?? "w5")),
		random: () => randoms[Math.min(startIndex, randoms.length - 1)] ?? 0.5,

		log: (message) => h.logs.push(message),
	};
	return h;
}

const options = (over: Partial<StartOptions> = {}): StartOptions => ({ project: "pi-web-e", cwd: "C:\\temp\\pi-web-start", ...over });

// ---------------------------------------------------------------------------
// The argv program
// ---------------------------------------------------------------------------

describe("the argv program (pinned, not probed)", () => {
	test("tab.create carries cwd, label and focus:false — the cwd rides HERE, not on agent.start", async () => {
		const h = harness([{ ok: true, error: null }]);
		await startSession(options({ cwd: "C:\\temp\\anywhere" }), h.effects);
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0]!.method).toBe("tab.create");
		expect(h.calls[0]!.params).toEqual({ workspace_id: "w5", cwd: "C:\\temp\\anywhere", label: "pi-web-e", focus: false });
	});

	test("the pane id is taken FROM the reply (never predicted)", async () => {
		const h = harness([{ ok: true, error: null }], { create: paneReply("w9:p4242", "w9:t9") });
		const out = await startSession(options(), h.effects);
		expect(out).toMatchObject({ ok: true, paneId: "w9:p4242", tabId: "w9:t9", attempts: 1 });
		expect(h.starts[0]!.paneId).toBe("w9:p4242");
	});

	test("a tab.create reply carrying workspace_id returns workspaceId, tabId and paneId", async () => {
		const h = harness([{ ok: true, error: null }], {
			create: okReply({ type: "tab_created", tab: { tab_id: "w5:t9", workspace_id: "w5" }, root_pane: { pane_id: "w5:p9" } }),
		});
		const out = await startSession(options(), h.effects);
		expect(out).toMatchObject({ ok: true, workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" });
	});

	test("a reply without workspace_id falls back to the already-read focused workspace", async () => {
		const h = harness([{ ok: true, error: null }], {
			create: okReply({ type: "tab_created", tab: { tab_id: "w5:t9" }, root_pane: { pane_id: "w5:p9" } }),
		});
		const out = await startSession(options(), h.effects);
		expect(out).toMatchObject({ ok: true, workspaceId: "w5", tabId: "w5:t9", paneId: "w5:p9" });
	});

	test("the created workspace wins over the focused one when the reply names one", async () => {
		const h = harness([{ ok: true, error: null }], {
			workspace: "w9",
			create: okReply({ type: "tab_created", tab: { tab_id: "w5:t9", workspace_id: "w5" }, root_pane: { pane_id: "w5:p9" } }),
		});
		const out = await startSession(options(), h.effects);
		expect(out).toMatchObject({ ok: true, workspaceId: "w5" });
	});

	test("agent start: name, --kind pi, the pane, the 30 s bound, `--` argv `--approve` (startAgent's shape)", async () => {
		const h = harness([{ ok: true, error: null }], { create: paneReply("w5:p7M") });
		await startSession(options(), h.effects);
		const [only] = h.starts;
		expect(only!.name).toMatch(/^pi-[0-9a-f]{4}$/);
		expect(only!.paneId).toBe("w5:p7M");
		expect(only!.argv).toEqual([APPROVE_FLAG]);
		expect(only!.timeoutMs).toBe(READY_TIMEOUT_MS);
		expect(READY_TIMEOUT_MS).toBe(30_000);
	});

	test("no workspace in hand ⇒ no workspace_id (herdr picks the current one)", async () => {
		const h = harness([{ ok: true, error: null }], { workspace: null });
		await startSession(options(), h.effects);
		expect(h.calls[0]!.params.workspace_id).toBeUndefined();
	});

	test("a reply with no root_pane.pane_id is a malformed reply, surfaced with the tab it named", async () => {
		const h = harness([{ ok: true, error: null }], { create: okReply({ type: "tab_created", tab: { tab_id: "w5:t3" } }) });
		const out = await startSession(options(), h.effects);
		expect(out.ok).toBe(false);
		if (!out.ok) {
			expect(out.code).toBe("malformed_tab_reply");
			expect(out.detail).toContain("w5:t3");
			expect(out.paneId).toBeUndefined(); // nothing addressable to name
		}
		expect(h.starts).toEqual([]);
	});

	test("the reply readers take both shapes (result at the top, result nested)", () => {
		expect(rootPaneIdFrom(okReply({ root_pane: { pane_id: "a" } }))).toBe("a");
		expect(rootPaneIdFrom(okReply({ result: { root_pane: { pane_id: "b" } } }))).toBe("b");
		expect(tabIdFrom(okReply({ tab: { tab_id: "t" } }))).toBe("t");
		expect(rootPaneIdFrom({ ok: false, code: "pane_not_found" })).toBeUndefined();
		expect(workspaceIdFrom(okReply({ tab: { tab_id: "t", workspace_id: "w5" } }))).toBe("w5");
		expect(workspaceIdFrom(okReply({ result: { tab: { tab_id: "t", workspace_id: "w9" } } }))).toBe("w9");
		expect(workspaceIdFrom(okReply({ tab: { tab_id: "t" } }))).toBeUndefined();
		expect(workspaceIdFrom({ ok: false, code: "pane_not_found" })).toBeUndefined();
		expect(rootPaneIdFrom(okReply({ root_pane: { pane_id: "" } }))).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Any path, always --approve (the owner decision)
// ---------------------------------------------------------------------------

describe("any path, always --approve (D4: no allowlist, no trust matrix)", () => {
	test("a path is ANY string — nothing refuses it before tab.create", async () => {
		for (const cwd of ["C:\\", "/tmp", "C:\\Users\\diept\\untrusted", "not-a-path at all", "", "~", "  ", "C:\\Windows\\System32"]) {
			const h = harness([{ ok: true, error: null }]);
			const out = await startSession(options({ cwd }), h.effects);
			expect(out.ok).toBe(true);
			expect(h.calls[0]!.params.cwd).toBe(cwd);
		}
	});

	test("every start carries --approve, on every attempt, for every path", async () => {
		const h = harness([{ ok: false, error: "agent_name_taken" }, { ok: false, error: "agent_name_taken" }, { ok: true, error: null }]);
		await startSession(options({ cwd: "C:\\definitely\\not\\in\\trust.json" }), h.effects);
		expect(h.starts).toHaveLength(3);
		for (const start of h.starts) expect(start.argv).toEqual(["--approve"]);
	});

	test("the module never spells --no-approve, and imports no trust authority", async () => {
		// The D4 decision, pinned against the module that could re-litigate it:
		// no `--no-approve` arm, and no import of the trust matrix the plan's
		// original step 21 assumed (`lib/project-layer.ts`'s
		// `TrustRequiringSnapshot`, `subagent-herdr/lib.ts`'s childApproveFlag).
		const source = await Bun.file(`${import.meta.dir}/start.ts`).text();
		expect(source).not.toContain("--no-approve");
		expect(source).not.toContain("TrustRequiringSnapshot");
		expect(source).not.toContain("childApproveFlag");
		expect(source).not.toContain("project-layer");
		expect(source).not.toContain("trust.json\"");
	});

	test("an optional first prompt goes through the prompt effect, and its outcome rides the result", async () => {
		const h = harness([{ ok: true, error: null }], { prompt: { ok: false, code: "prompt-undelivered" } });
		const out = await startSession(options({ firstPrompt: "hello" }), h.effects);
		expect(h.prompted).toEqual([{ paneId: "w5:p7M", text: "hello" }]);
		expect(out).toMatchObject({ ok: true, prompted: { ok: false, code: "prompt-undelivered" } });
	});

	test("no first prompt ⇒ the prompt effect is never called", async () => {
		const h = harness([{ ok: true, error: null }]);
		const out = await startSession(options(), h.effects);
		expect(h.prompted).toEqual([]);
		expect(out.ok && out.prompted).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// The name-collision state machine
// ---------------------------------------------------------------------------

describe("name collisions (the pane is not consumed by a name rejection)", () => {
	test("taken, taken, ok ⇒ 3 attempts, the SAME pane id, 2 fresh names", async () => {
		const h = harness([{ ok: false, error: "agent_name_taken" }, { ok: false, error: "agent_name_taken" }, { ok: true, error: null }]);
		const out = await startSession(options(), h.effects);
		expect(out).toMatchObject({ ok: true, attempts: 3 });
		expect(h.starts).toHaveLength(NAME_ATTEMPTS);
		expect(new Set(h.starts.map((s) => s.paneId)).size).toBe(1);
		const names = h.starts.map((s) => s.name);
		expect(new Set(names).size).toBe(3); // the first name plus two regenerations
		for (const name of names) expect(NAME_PATTERN.test(name)).toBe(true);
		expect(h.closed).toEqual([]); // a successful start closes nothing
	});

	test("bounded: 3 taken names ⇒ the attempt count stops at NAME_ATTEMPTS", async () => {
		const h = harness(() => ({ ok: false, error: "agent_name_taken" }));
		const out = await startSession(options(), h.effects);
		expect(h.starts).toHaveLength(NAME_ATTEMPTS);
		expect(NAME_ATTEMPTS).toBeLessThanOrEqual(3);
		expect(out.ok).toBe(false);
		if (!out.ok) expect(out.code).toBe("agent_name_taken");
	});

	test("invalid_agent_name is a bug: surfaced with herdr's code, ONE attempt, never retried", async () => {
		const h = harness([{ ok: false, error: "invalid_agent_name" }, { ok: true, error: null }]);
		const out = await startSession(options(), h.effects);
		expect(h.starts).toHaveLength(1);
		expect(out.ok).toBe(false);
		if (!out.ok) {
			expect(out.code).toBe("invalid_agent_name");
			expect(out.detail).toMatch(/bug/);
		}
	});

	test("the candidate generator stays inside the grammar across the whole range", () => {
		for (const r of [0, 0.0001, 0.5, 0x0fff / 0xffff, 0xffff / 0xffff]) {
			const name = candidateName(() => r);
			expect(name).toMatch(/^pi-[0-9a-f]{4}$/);
			expect(NAME_PATTERN.test(name)).toBe(true);
		}
		expect(candidateName(() => 0)).toBe("pi-0000");
	});

	test("the grammar's own edges", () => {
		expect(isValidName("pi-a1b2")).toBe(true);
		expect(isValidName("a")).toBe(true);
		expect(isValidName("A-pi")).toBe(false); // uppercase first
		expect(isValidName("1pi")).toBe(false); // digit first
		expect(isValidName("pi/a")).toBe(false); // no slash
		expect(isValidName("pi-".padEnd(33, "a"))).toBe(false); // 33 chars
		expect(isValidName("pi-".padEnd(32, "a"))).toBe(true); // 32 chars
	});
});

// ---------------------------------------------------------------------------
// Failure: surface the error + pane id; close ONLY if no agent was detected
// ---------------------------------------------------------------------------

describe("failure cleanup (the pane is the evidence)", () => {
	test("agent detected on the pane ⇒ the pane STAYS, closed by nobody", async () => {
		const h = harness([{ ok: false, error: "timeout" }], { agentSeen: true });
		const out = await startSession(options(), h.effects);
		expect(h.closed).toEqual([]);
		expect(out.ok).toBe(false);
		if (!out.ok) {
			expect(out.code).toBe("timeout");
			expect(out.paneId).toBe("w5:p7M");
			expect(out.paneClosed).toBeUndefined();
		}
		expect(h.logs.join("\n")).toMatch(/left open/);
	});

	test("no agent ever detected ⇒ the pane is closed, and the outcome says so", async () => {
		const h = harness([{ ok: false, error: "agent_not_found" }], { agentSeen: false });
		const out = await startSession(options(), h.effects);
		expect(h.closed).toEqual(["w5:p7M"]);
		expect(out.ok).toBe(false);
		if (!out.ok) expect(out.paneClosed).toBe(true);
	});

	test("a close herdr refuses is reported, not assumed", async () => {
		const h = harness([{ ok: false, error: "pane_not_found" }], { agentSeen: false, closeResult: false });
		const out = await startSession(options(), h.effects);
		expect(h.closed).toEqual(["w5:p7M"]);
		expect(out.ok).toBe(false);
		if (!out.ok) expect(out.paneClosed).toBeUndefined();
	});

	test("tab.create refused ⇒ no start, no pane, herdr's code surfaced", async () => {
		const h = harness([{ ok: true, error: null }], { create: { ok: false, code: "workspace_not_found", message: "no such workspace" } });
		const out = await startSession(options(), h.effects);
		expect(h.starts).toEqual([]);
		expect(h.closed).toEqual([]);
		expect(out).toEqual({ ok: false, code: "workspace_not_found", detail: "no such workspace" });
	});

	test("a name-exhausted failure with an agent on the pane keeps it", async () => {
		const h = harness(() => ({ ok: false, error: "agent_name_taken" }), { agentSeen: true });
		const out = await startSession(options(), h.effects);
		expect(h.closed).toEqual([]);
		expect(out.ok).toBe(false);
		if (!out.ok) expect(out.paneId).toBe("w5:p7M");
	});
});
