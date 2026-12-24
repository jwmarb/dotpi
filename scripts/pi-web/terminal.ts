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
import { rootPaneIdFrom, tabIdFrom, workspaceIdFrom } from "./start.js";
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
/**
 * The host evidence a pane carries, fail-closed: `local` when it is
 * explicitly local or carries no host evidence at all (the legacy local
 * shape), a named host when one is resolvable, and `unknown` when host
 * evidence is present but unresolvable — an unknown remote shape must never
 * be treated as local. When a `remote` object is present, its `kind` takes
 * precedence over every `host` field (direct or `remote.host`): `local`
 * means local, `remote` requires a non-`local` named host, and
 * `unknown`/invalid/missing kinds fail closed even with `host: "local"`.
 */
type PaneHostState = { kind: "local" } | { kind: "host"; host: string } | { kind: "unknown" };

function paneHostState(pane: WorkspacePane): PaneHostState {
	const loose = pane as unknown as { host?: unknown; remote?: unknown };
	if ("remote" in loose) {
		const remote = asRecord(loose.remote);
		if (remote?.kind === "local") return { kind: "local" };
		if (remote?.kind === "remote" && typeof remote.host === "string" && remote.host.length > 0 && remote.host !== "local") {
			return { kind: "host", host: remote.host };
		}
		return { kind: "unknown" };
	}
	if ("host" in loose) {
		if (typeof loose.host === "string" && loose.host.length > 0) {
			return loose.host === "local" ? { kind: "local" } : { kind: "host", host: loose.host };
		}
		return { kind: "unknown" };
	}
	return { kind: "local" };
}

/**
 * The pure-terminal boundary every terminal operation enforces: `kind` is
 * `terminal`, the D3 role is `none` (never a parent/child/orphan), there is
 * no session path and no `ownerPane`, and herdr did not detect `pi`. A
 * `kind: "terminal"` classification alone is not enough — a name-only child
 * can be classified terminal while its role is `child`.
 */
export function isPureTerminalPane(pane: WorkspacePane): boolean {
	if (pane.kind !== "terminal") return false;
	if (pane.role !== "none") return false;
	if (pane.sessionPath) return false;
	if (pane.ownerPane) return false;
	if (pane.agentKind === "pi") return false;
	return true;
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
		if (!isPureTerminalPane(pane)) continue;
		if (pane.workspaceId !== target.workspaceId || pane.cwd !== target.cwd) continue;
		const hostState = paneHostState(pane);
		if (hostState.kind === "unknown") continue; // fail closed on unresolvable host evidence
		const wanted = target.host ?? "local";
		const actual = hostState.kind === "local" ? "local" : hostState.host;
		if (actual !== wanted) continue;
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
	// Both established reply shapes (start.ts readers): `result.tab` /
	// `result.root_pane`, or the nested `result.result.*` form. A reply
	// omitting workspace_id falls back to the workspace the caller asked
	// for (the daemon passes the focused workspace when none was given).
	const paneId = rootPaneIdFrom(reply);
	const tabId = tabIdFrom(reply);
	const workspaceId = workspaceIdFrom(reply) ?? options.workspaceId;
	if (!paneId || !tabId || !workspaceId) {
		throw terminalError("malformed_tab_reply", "tab.create answered without result.root_pane.pane_id, result.tab.tab_id, or a workspace_id");
	}
	return { workspaceId, tabId, paneId };
}

/**
 * Inject one terminal input under the per-pane queue lease.
 *
 * Order is load-bearing and explicit: `observeTerminalActivityFor` runs
 * FIRST under a per-request owner (`deps.id()`), because an explicit
 * browser keystroke is the only human-activity signal protocol 22 exposes
 * (no input event exists). Both observe and acquire take
 * `TERMINAL_SEND_LEASE_TTL_MS` — non-expiring. A finite TTL would expire
 * while the awaited send is still in flight, letting another owner reclaim
 * the pane and overlap sends; the request-owner lease must be held until
 * the send settles (released in `finally`, below). A permanently pending
 * call therefore keeps the pane leased fail-closed. (The separate human
 * `observeTerminalActivity` path keeps its 3 s observed TTL.) The
 * lease is then taken with the same owner and `observed: true`, so the
 * queue's own refresh arm applies and a second request is `lease-held`
 * while the first send is in flight. A held lease returns `lease-held`
 * with zero socket calls. The lease is released in `finally`, even when
 * the send fails. `validatePane`, when supplied, runs before any lease
 * is touched and refuses non-pure panes.
 * modules; the observed lease needs neither.
 */
/** Non-expiring lease TTL for an awaited terminal send: `expiresAt` becomes `Infinity`, so the queue's `now < expiresAt` check holds the pane until the `finally` release — never on time expiry. */
export const TERMINAL_SEND_LEASE_TTL_MS = Number.POSITIVE_INFINITY;

export async function injectTerminalInput(
	pane: string,
	body: TerminalInputBody,
	deps: { call: Call; queue: PaneInjectQueue; now(): number; id(): string; validatePane?: (paneId: string) => boolean | Promise<boolean> },
): Promise<ControlResult> {
	// Presence-based, not type-based: a body carrying both arms is malformed
	// even when the second arm is malformed itself (`{text, keys: "enter"}`),
	// and even when it is `undefined`.
	const hasText = "text" in body;
	const hasKeys = "keys" in body;
	if (
		typeof pane !== "string" || pane.length === 0 ||
		hasText === hasKeys ||
		(hasText && (typeof (body as { text?: unknown }).text !== "string" || (body as { text: string }).text.length === 0)) ||
		(hasKeys && (!Array.isArray((body as { keys?: unknown }).keys) || (body as { keys: readonly unknown[] }).keys.length === 0 || (body as { keys: readonly unknown[] }).keys.some((k) => typeof k !== "string" || k.length === 0)))
	) {
		return { ok: false, code: "bad-terminal-input", reason: "terminal input needs a pane and exactly one of non-empty text or a non-empty keys array" };
	}
	if (deps.validatePane && !(await deps.validatePane(pane))) {
		return { ok: false, code: "not-terminal-pane", reason: `pane ${pane} is not a pure terminal pane` };
	}
	const owner = deps.id() || TERMINAL_OWNER;
	const observed = deps.queue.observeTerminalActivityFor(pane, owner, { ttlMs: TERMINAL_SEND_LEASE_TTL_MS });
	if (!observed.ok) {
		return { ok: false, code: "lease-held", reason: `pane ${pane} is leased to ${observed.holder} (D7 arbitration)` };
	}
	const acquired = deps.queue.acquire(pane, owner, { observed: true, ttlMs: TERMINAL_SEND_LEASE_TTL_MS });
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
		deps.queue.release(pane, owner);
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
	if (
		!read ||
		typeof read.text !== "string" ||
		read.pane_id !== paneId ||
		read.source !== source ||
		typeof read.truncated !== "boolean"
	) {
		throw terminalError("malformed_pane_read", "pane.read reply does not match the requested pane/source, or has no boolean result.read.truncated");
	}
	return {
		text: read.text,
		source: read.source as TerminalReadSource,
		...(typeof read.revision === "number" && Number.isFinite(read.revision) ? { revision: read.revision } : {}),
		truncated: read.truncated,
	};
}
