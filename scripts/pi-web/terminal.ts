/**
 * terminal — verified terminal transport, spike-gated only.
 *
 * Every wire shape here is measured (Task 0 spike gate,
 * `fixtures/terminal-spike.json`, herdr 0.9.3 / protocol 22):
 *
 *   - `pane.read` replies wrap the result: `{id, result:{type:"pane_read",
 *     read:{…}}}` — text is at `result.read.text`, NOT `result.text`. The
 *     socket source spelling is `recent_unwrapped` (the CLI spelling is
 *     `recent-unwrapped`; see `herdr-socket.ts`'s `cliArgsFor`).
 *   - `revision` stayed 0 at every observation point, so it is carried
 *     through when present but is never used as a delta key.
 *   - `pane.send_text` stages and never submits (a trailing `\n` is
 *     literal); `pane.send_keys ["enter"]` submits. Text input here is
 *     therefore exactly one `pane.send_text`, with no implicit Enter.
 *   - `tab.create`'s root pane is at `result.root_pane.pane_id` and its
 *     tab at `result.tab.tab_id` / `result.tab.workspace_id`.
 *   - There is NO input-specific herdr event. The only lease refresh
 *     allowed is the explicit browser input path in {@link injectTerminalInput};
 *     output/text snapshots never call `observeTerminalActivity`.
 *
 * Non-Pi input never goes through the Pi D10 matrix: these routes live in
 * the authenticated `additional-api` extension, not in `http.ts`'s
 * `CONTROL_ROUTES`.
 *
 * @module scripts/pi-web/terminal
 */
import type { SocketReply } from "./herdr-socket.js";
import type { ControlResult } from "./http.js";
import { TERMINAL_OWNER, type PaneInjectQueue } from "./queue.js";
import type { WorkspacePane } from "./workspace.js";

/** The one-shot herdr call arm every transport function uses. */
export type Call = (method: string, params: Record<string, unknown>) => Promise<SocketReply>;

/** `pane.read` sources, socket spelling (the CLI uses `recent-unwrapped`). */
export type TerminalReadSource = "visible" | "recent" | "recent_unwrapped" | "detection";

export interface TerminalRead {
	text: string;
	source: TerminalReadSource;
	revision?: number;
	truncated: boolean;
}

/** Exactly one arm: staged text, or a key program. Never both. */
export type TerminalInputBody =
	| { pane: string; text: string; keys?: never }
	| { pane: string; keys: readonly string[]; text?: never };

const READ_SOURCES: ReadonlySet<string> = new Set(["visible", "recent", "recent_unwrapped", "detection"]);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** A structured refusal carried as an Error with a machine-readable `code`. */
function terminalError(code: string, message: string): Error & { code: string } {
	const err = new Error(`${code}: ${message}`) as Error & { code: string };
	err.code = code;
	return err;
}

/**
 * The host a pane carries, if it carries one. Task 5's `WorkspacePane`
 * has no host field yet (Task 6 adds `remote`), so this reads the
 * structural shapes that may appear — a direct `host`, or a `remote`
 * status — and returns `undefined` when the pane carries no host
 * evidence at all.
 */
function paneHost(pane: WorkspacePane): string | undefined {
	const loose = pane as unknown as { host?: unknown; remote?: unknown };
	if (typeof loose.host === "string" && loose.host.length > 0) return loose.host;
	const remote = asRecord(loose.remote);
	if (remote) {
		if (typeof remote.host === "string" && remote.host.length > 0) return remote.host;
		if (remote.kind === "local") return "local";
	}
	return undefined;
}

/**
 * Find an existing non-Pi terminal for `target`, or `undefined`.
 *
 * Matches only `kind === "terminal"` panes (never a Pi parent or orphan),
 * in the same workspace, with the same cwd, and — when `target.host` is
 * supplied — the same host. A pane with no host evidence counts as
 * local, so it matches only an unspecified or `"local"` host, never a
 * remote host: attaching a remote terminal to a local pane would be
 * exactly the wrong-host failure this guard exists to prevent.
 */
export function selectTerminalTarget(
	panes: readonly WorkspacePane[],
	target: { workspaceId: string; cwd: string; host?: string },
): WorkspacePane | undefined {
	for (const pane of panes) {
		if (pane.kind !== "terminal") continue;
		if (pane.workspaceId !== target.workspaceId || pane.cwd !== target.cwd) continue;
		if (target.host !== undefined) {
			const host = paneHost(pane) ?? "local";
			if (host !== target.host) continue;
		}
		return pane;
	}
	return undefined;
}

/**
 * Create a terminal through herdr `tab.create` — never a second
 * daemon-owned shell, never `agent.start`. IDs come from the reply;
 * a reply without them is a structured `malformed_tab_reply`, and a
 * herdr refusal propagates its own code.
 */
export async function createTerminalPane(
	call: Call,
	options: { workspaceId?: string; cwd: string; label: string },
): Promise<{ workspaceId: string; tabId: string; paneId: string }> {
	const params: Record<string, unknown> = { cwd: options.cwd, label: options.label, focus: false };
	if (options.workspaceId) params.workspace_id = options.workspaceId;
	const reply = await call("tab.create", params);
	if (!reply.ok) throw terminalError(reply.code, `tab.create refused${reply.message ? `: ${reply.message}` : ""}`);
	const tab = asRecord(reply.result.tab);
	const root = asRecord(reply.result.root_pane);
	const paneId = typeof root?.pane_id === "string" && root.pane_id.length > 0 ? root.pane_id : undefined;
	const tabId = typeof tab?.tab_id === "string" && tab.tab_id.length > 0 ? tab.tab_id : undefined;
	const workspaceId = (typeof tab?.workspace_id === "string" && tab.workspace_id.length > 0 ? tab.workspace_id : undefined) ?? options.workspaceId;
	if (!paneId || !tabId || !workspaceId) {
		throw terminalError("malformed_tab_reply", "tab.create answered without result.root_pane.pane_id, result.tab.tab_id, or a workspace_id");
	}
	return { workspaceId, tabId, paneId };
}

/**
 * Inject one terminal input under the per-pane queue lease.
 *
 * Order is load-bearing and explicit: `observeTerminalActivity` runs
 * FIRST, because an explicit browser keystroke is the only human-activity
 * signal protocol 22 exposes (no input event exists). The lease is then
 * taken as `TERMINAL_OWNER` with `observed: true`, so the queue's own
 * refresh arm applies — a unique owner would be refused by the observed
 * lease `observeTerminalActivity` just took. A held lease (a queue that
 * refuses the observed acquire) returns `lease-held` with zero socket
 * calls. The lease is released in `finally`, even when the send fails.
 *
 * `now`/`id` are part of the deps seam for parity with the other
 * control modules; the observed lease needs neither.
 */
export async function injectTerminalInput(
	pane: string,
	body: TerminalInputBody,
	deps: { call: Call; queue: PaneInjectQueue; now(): number; id(): string },
): Promise<ControlResult> {
	const hasText = "text" in body && body.text !== undefined;
	const hasKeys = "keys" in body && body.keys !== undefined;
	if (
		typeof pane !== "string" || pane.length === 0 ||
		hasText === hasKeys ||
		(hasText && (typeof body.text !== "string" || body.text.length === 0)) ||
		(hasKeys && (!Array.isArray(body.keys) || body.keys.length === 0 || body.keys.some((k) => typeof k !== "string" || k.length === 0)))
	) {
		return { ok: false, code: "bad-terminal-input", reason: "terminal input needs a pane and exactly one of non-empty text or a non-empty keys array" };
	}
	deps.queue.observeTerminalActivity(pane);
	const acquired = deps.queue.acquire(pane, TERMINAL_OWNER, { observed: true });
	if (!acquired.ok) {
		return { ok: false, code: "lease-held", reason: `pane ${pane} is leased to ${acquired.holder} (D7 arbitration)` };
	}
	try {
		const reply = hasText
			? await deps.call("pane.send_text", { pane_id: pane, text: (body as { text: string }).text })
			: await deps.call("pane.send_keys", { pane_id: pane, keys: [...(body as { keys: readonly string[] }).keys] });
		if (!reply.ok) return { ok: false, code: "send-failed", reason: reply.code };
		return { ok: true };
	} finally {
		deps.queue.release(pane, TERMINAL_OWNER);
	}
}

/**
 * Read one pane through `pane.read`, extracting `result.read.text`.
 * Malformed replies (wrong envelope, `result.text`, non-string text,
 * an unknown source spelling) are refused as `malformed_pane_read`;
 * herdr refusals propagate their own code. No lease is touched: a
 * read is a snapshot, not human activity.
 */
export async function readTerminalPane(call: Call, paneId: string, source: TerminalReadSource): Promise<TerminalRead> {
	if (!READ_SOURCES.has(source)) throw terminalError("bad-terminal-read", `unknown pane.read source: ${String(source)}`);
	const reply = await call("pane.read", { pane_id: paneId, source });
	if (!reply.ok) throw terminalError(reply.code, `pane.read refused${reply.message ? `: ${reply.message}` : ""}`);
	if (reply.result.type !== "pane_read") throw terminalError("malformed_pane_read", "pane.read reply is not a pane_read result");
	const read = asRecord(reply.result.read);
	if (!read || typeof read.text !== "string" || typeof read.source !== "string" || !READ_SOURCES.has(read.source)) {
		throw terminalError("malformed_pane_read", "pane.read reply has no result.read.{text,source} in the spike shape");
	}
	if (read.truncated !== undefined && typeof read.truncated !== "boolean") {
		throw terminalError("malformed_pane_read", "pane.read reply's result.read.truncated is not a boolean");
	}
	return {
		text: read.text,
		source: read.source as TerminalReadSource,
		...(typeof read.revision === "number" && Number.isFinite(read.revision) ? { revision: read.revision } : {}),
		truncated: read.truncated === true,
	};
}
