/**
 * start — D4's start flow: one tab, one agent, one pane, any path.
 *
 * The owner's decision is the shape of this module: **ANY PATH, TRUSTED** — no
 * allowlist, no trust matrix. A path is any string the caller gives (a
 * free-text field, plus "recent" suggestions read from cwds observed live in
 * the snapshot — authoritative paths, never slug decoding), and the launch
 * always carries `--approve`, so a started session never hangs behind pi's TUI
 * trust prompt. Measured and safe: `--approve` in an untrusted cwd left
 * `agent/trust.json` **byte-identical** (md5-verified, protocol §4.4) and
 * reached interactive-ready in ~4 s. This module therefore refuses no path and
 * decides no trust — a path allowlist here would be a second, worse answer to a
 * question the owner already answered.
 *
 * THE FLOW, and the traps it is written around:
 *
 *   1. `tab create --workspace <caller's ws> --cwd <dir> --label <project>
 *      --no-focus` — **`cwd` rides here, not on the start**: socket
 *      `agent.start` has no `cwd` parameter (protocol §4.4), so "start a
 *      session at path P" is `tab.create{cwd:P}` then `agent.start` into its
 *      root pane. A pane whose cwd we do not control is never reused.
 *   2. The pane id comes **from the response** (`.result.root_pane.pane_id`),
 *      never predicted — herdr's ids are workspace-local counters that move.
 *   3. `agent start pi-<4hex> --kind pi --pane <id> --timeout 30000 -- --approve`
 *      in `herdr.ts` `startAgent`'s shape. The CLI form blocks until herdr's
 *      detection reports the agent interactive-ready (~4 s measured); the
 *      socket form answers `unknown` immediately, so the 30 s bound is
 *      `startAgent`'s own resolution, not a sleep here.
 *   4. `agent_name_taken` ⇒ a **fresh name on the same pane**, bounded
 *      ({@link NAME_ATTEMPTS} ≤ 3): the pane is NOT consumed by a name
 *      rejection. `invalid_agent_name` is a **bug** — surfaced with herdr's
 *      code, never retried, because `herdr.ts`'s header records what flattening
 *      a name rejection into "did not become interactive" once cost the fleet.
 *
 * FAILURE: surface the code and the pane id. `pane.close` fires **only** when
 * no agent was ever detected on that pane — the pane is the evidence of a
 * failed start, and closing a pane that hosted an agent destroys the scrollback
 * that explains the failure (subagent-herdr's named anti-pattern, "closing a
 * failed pane to tidy up").
 *
 * The optional first prompt goes through `prompt.ts`'s measured delivery loop:
 * a staged prompt is not a delivered one, and its outcome rides the result.
 *
 * Every effect is injected, so the argv program, the collision state machine
 * and the cleanup rule are pinned by unit tests with no live herdr.
 *
 * @module scripts/pi-web/start
 */

import type { SocketReply } from "./herdr-socket.js";

/** Name grammar (D4): `[a-z][a-z0-9_-]{0,31}` — lowercase first, 32 chars max. */
export const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/** The prefix every started session's name carries. */
export const NAME_PREFIX = "pi-";

/** Start attempts before giving up: the first plus two regenerations (D4: bounded ≤3). */
export const NAME_ATTEMPTS = 3;

/** herdr's own interactive-ready resolution bound (D4's 30 s default). */
export const READY_TIMEOUT_MS = 30_000;

/** The trust flag: ALWAYS `--approve` (D4, owner decision — no allowlist, no trust matrix). */
export const APPROVE_FLAG = "--approve";

/**
 * `tab.create`'s pane id, read the way the protocol records it (§4.3):
 * `result.root_pane.pane_id`. Both spellings are tried — the CLI arm prints
 * `result` at the top level, the socket arm nests it.
 */
export function rootPaneIdFrom(reply: SocketReply): string | undefined {
	const body = resultBody(reply);
	return readString(body, ["root_pane", "pane_id"]) ?? readString(body, ["result", "root_pane", "pane_id"]);
}

/** `tab.create`'s tab id (§4.3): `result.tab.tab_id`. */
export function tabIdFrom(reply: SocketReply): string | undefined {
	const body = resultBody(reply);
	return readString(body, ["tab", "tab_id"]) ?? readString(body, ["result", "tab", "tab_id"]);
}

/** `tab.create`'s workspace id (§4.3): `result.tab.workspace_id`. */
export function workspaceIdFrom(reply: SocketReply): string | undefined {
	const body = resultBody(reply);
	return readString(body, ["tab", "workspace_id"]) ?? readString(body, ["result", "tab", "workspace_id"]);
}

/** A refused reply carries no result at all: an empty body reads as "no id". */
function resultBody(reply: SocketReply): Record<string, unknown> {
	return reply.ok ? reply.result : {};
}

/** Follow a path of object keys, ending in a non-empty string; `undefined` for anything else. */
function readString(root: Record<string, unknown>, path: readonly string[]): string | undefined {
	let current: unknown = root;
	for (const key of path) {
		if (typeof current !== "object" || current === null) return undefined;
		current = (current as Record<string, unknown>)[key];
	}
	return typeof current === "string" && current.length > 0 ? current : undefined;
}

/** A name herdr's grammar accepts — exported so a caller validates before it spends a pane. */
export function isValidName(name: string): boolean {
	return NAME_PATTERN.test(name);
}

/**
 * A candidate name: `pi-<4hex>` (D4). Deterministic under an injected `random`,
 * so the collision state machine is testable rather than flaky.
 */
export function candidateName(random: () => number): string {
	// `% 0x10000` is load-bearing, not decoration: a `random()` that returns
	// exactly 1 (legal — `Math.random` is [0,1) but the seam is injectable) would
	// otherwise mint `pi-10000`, five hex digits, outside the grammar D4 pins.
	const hex = (Math.floor(random() * 0x10000) % 0x10000).toString(16).padStart(4, "0");
	return `${NAME_PREFIX}${hex}`;
}

export interface StartEffects {
	/** The herdr call (`tab.create`): socket-first, CLI verbs inside `herdr-socket`. */
	call(method: string, params: Record<string, unknown>): Promise<SocketReply>;
	/**
	 * `agent.start` in `herdr.ts` `startAgent`'s shape — the CLI arm blocks until
	 * herdr reports the agent interactive-ready. `error` is herdr's own code
	 * (`agent_name_taken`, `invalid_agent_name`, `timeout`, …) or null.
	 */
	start(name: string, paneId: string, argv: readonly string[], timeoutMs: number): Promise<{ ok: boolean; error: string | null }>;
	/** Was an agent ever detected on this pane? The cleanup rule's only evidence. */
	agentSeen(paneId: string): Promise<boolean>;
	/** The optional first prompt, through step 15's verified delivery loop. */
	prompt(paneId: string, text: string): Promise<{ ok: boolean; code?: string }>;
	/** Close a pane this call created that never hosted an agent. */
	close(paneId: string): Promise<boolean>;
	/** The caller's workspace, for `tab create --workspace` (herdr `pane current`). */
	workspaceId(): Promise<string | undefined>;
	/** The randomness a candidate name draws from. */
	random(): number;
	log?(message: string): void;
}

export interface StartOptions {
	/** The project label — the tab/pane label, and the tree's top-level name. */
	project: string;
	/** ANY path (D4): a free-text string, never checked against an allowlist. */
	cwd: string;
	/** The optional first prompt, delivered through step 15's loop. */
	firstPrompt?: string;
	/** Interactive-ready bound (default {@link READY_TIMEOUT_MS}). */
	timeoutMs?: number;
}

export type StartOutcome =
	| {
			ok: true;
			paneId: string;
			tabId?: string;
			workspaceId?: string;
			name: string;
			/** Start attempts it took (1 when the first name was free). */
			attempts: number;
			/** Present when a first prompt was asked for: step 15's outcome. */
			prompted?: { ok: boolean; code?: string };
	  }
	| {
			ok: false;
			/** herdr's own code, or the local failure's name. */
			code: string;
			detail?: string;
			/** The pane this call made, so the caller can point the user at it. */
			paneId?: string;
			/** True when the pane was closed: no agent was ever detected on it. */
			paneClosed?: boolean;
	  };

/**
 * Start one session at `cwd`, always with `--approve`. Never throws: a failure
 * is a structured outcome carrying the pane id and, where it applies, whether
 * that pane was cleaned up.
 */
export async function startSession(options: StartOptions, effects: StartEffects): Promise<StartOutcome> {
	const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;

	// 1. The tab carries the cwd: `agent.start` has no cwd parameter (§4.4).
	const workspaceId = await effects.workspaceId();
	const createParams: Record<string, unknown> = { cwd: options.cwd, label: options.project, focus: false };
	if (workspaceId) createParams.workspace_id = workspaceId;
	const created = await effects.call("tab.create", createParams);
	if (!created.ok) return { ok: false, code: created.code, detail: created.message ?? "tab.create refused" };

	// 2. The pane id from the response, never a prediction of one.
	const paneId = rootPaneIdFrom(created);
	if (!paneId) {
		// No addressable pane: there is nothing to start into and nothing to
		// close by pane id. Name the tab it did answer with, and stop.
		const tabId = tabIdFrom(created);
		return {
			ok: false,
			code: "malformed_tab_reply",
			detail: `tab.create answered without result.root_pane.pane_id${tabId ? ` (tab ${tabId})` : ""}`,
		};
	}
	const tabId = tabIdFrom(created);
	// The created workspace, when the reply names one; otherwise the focused
	// workspace already read above (tab.create targets it when no id rides).
	const effectiveWorkspaceId = workspaceIdFrom(created) ?? workspaceId;

	// 3. The agent: a fresh name per attempt, always on THIS pane.
	for (let attempt = 1; attempt <= NAME_ATTEMPTS; attempt++) {
		const name = candidateName(effects.random);
		const started = await effects.start(name, paneId, [APPROVE_FLAG], timeoutMs);

		if (started.ok) {
			if (!options.firstPrompt) return { ok: true, paneId, ...(tabId ? { tabId } : {}), ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}), name, attempts: attempt };
			const prompted = await effects.prompt(paneId, options.firstPrompt);
			if (!prompted.ok) effects.log?.(`start ${paneId}: the session is up; its first prompt was not delivered (${prompted.code ?? "unknown"})`);
			return { ok: true, paneId, ...(tabId ? { tabId } : {}), ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}), name, attempts: attempt, prompted };
		}

		// `invalid_agent_name` is a bug in the name this module minted, not a
		// race: a fresh draw from the same generator is rejected by the same
		// grammar. Surface herdr's code; do not retry it.
		if (started.error === "invalid_agent_name") {
			const detail = `the minted name ${name} violates ${NAME_PATTERN} — a bug in the generator, not a retryable race`;
			return { ok: false, code: started.error, detail, ...(await cleanupAfterFailure(paneId, effects)) };
		}

		// The pane survives a name rejection, so the next attempt reuses it.
		if (started.error === "agent_name_taken") {
			effects.log?.(`start: ${name} is taken — fresh name on the same pane ${paneId} (attempt ${attempt}/${NAME_ATTEMPTS})`);
			continue;
		}

		// Anything else — a timeout, herdr unreachable, the pane gone. A timeout
		// may still have launched an agent, which is exactly what the cleanup
		// probe is for.
		return {
			ok: false,
			code: started.error ?? "start-failed",
			detail: `agent start did not reach interactive-ready within ${timeoutMs}ms`,
			...(await cleanupAfterFailure(paneId, effects)),
		};
	}

	return {
		ok: false,
		code: "agent_name_taken",
		detail: `${NAME_ATTEMPTS} candidate names, all taken on pane ${paneId}`,
		...(await cleanupAfterFailure(paneId, effects)),
	};
}

/**
 * The cleanup rule (D4): close the pane **only** when no agent was ever
 * detected on it. A pane that hosted one keeps its scrollback — it is the
 * evidence of what just failed.
 */
async function cleanupAfterFailure(paneId: string, effects: StartEffects): Promise<{ paneId: string; paneClosed?: boolean }> {
	if (await effects.agentSeen(paneId)) {
		effects.log?.(`start ${paneId}: pane left open — an agent was detected on it (the scrollback is the evidence)`);
		return { paneId };
	}
	const closed = await effects.close(paneId);
	effects.log?.(`start ${paneId}: pane closed — no agent was ever detected on it${closed ? "" : " (close refused by herdr)"}`);
	return closed ? { paneId, paneClosed: true } : { paneId };
}
