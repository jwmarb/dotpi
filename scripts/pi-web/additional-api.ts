/**
 * additional-api — additive, authenticated `/api/*` extensions.
 *
 * Each extension runs only after the auth gate and after the built-in
 * routes (`http.ts`'s `ApiExtension` seam), so it can never shadow an
 * existing endpoint. This module owns `GET /api/workspaces` plus the
 * Task 5 terminal transport (`POST /api/terminal/input`,
 * `POST /api/terminal/create`, `GET /api/terminal/read`) and the Task 6
 * read-only file routes (`GET /api/files/list`, `GET /api/files/read`).
 * Terminal
 * routes deliberately bypass the Pi D10 matrix: they are not in
 * `http.ts`'s `CONTROL_ROUTES`, and non-Pi input must never be gated
 * by a Pi pane's state. Anything else returns `undefined` and falls
 * through to the next extension or the 404.
 *
 * @module scripts/pi-web/additional-api
 */
import { badRequest, json } from "./http.js";
import type { ApiExtension, ControlResult } from "./http.js";
import type { TerminalInputBody, TerminalRead, TerminalReadSource } from "./terminal.js";
import type { FileAdapter } from "./files.js";
import type { ModelCatalogResponse } from "./catalog.js";
import type { CompletionCatalogResponse } from "./completion-catalog.js";
import type { KanbanProjection } from "../../agent/extensions/kanban/lib.js";
import type { WorkspacePayload } from "./workspace.js";

export interface AdditionalApiDeps {
	workspace(): Promise<WorkspacePayload>;
	/** Inject one terminal input (terminal.ts `injectTerminalInput`). */
	terminalInput?(pane: string, body: TerminalInputBody): Promise<ControlResult>;
	/** Create (or reuse) a terminal pane (daemon wiring). */
	terminalCreate?(options: { workspaceId?: string; cwd: string; label: string; host?: string }): Promise<{ workspaceId: string; tabId: string; paneId: string }>;
	/** Read one pane (terminal.ts `readTerminalPane`). */
	terminalRead?(paneId: string, source: TerminalReadSource): Promise<TerminalRead>;
	/** Start 500 ms `terminal.output` streaming for a pane (daemon wiring). */
	attachTerminalOutput?(paneId: string): void;
	/** Whether a pane is a pure terminal pane (role `none`, session-less, non-Pi). When supplied, input/read refuse non-pure panes before their deps run. */
	isPureTerminalPane?(paneId: string): Promise<boolean>;
	/** Read-only file adapter (files.ts). Resolves the pane through `workspace()`; no write route exists. */
	/** Read-only file adapter (files.ts). Resolves the pane through `workspace()`; no write route exists. */
	files?: FileAdapter;
	/** LiteLLM model catalog (catalog.ts). Returns `{items: [], error: "catalog-unavailable"}` when unavailable; never credentials. */
	models?: () => Promise<ModelCatalogResponse>;
	/** Slash/skill completion catalog (completion-catalog.ts). */
	completions?: () => Promise<CompletionCatalogResponse>;
	/** Read-only Kanban projection for a workspace (kanban.ts). Returns `undefined` when nothing matches; no write route exists. */
	kanban?(workspaceId: string): Promise<KanbanProjection | undefined>;
}
const READ_SOURCES: ReadonlySet<string> = new Set(["visible", "recent", "recent_unwrapped", "detection"]);

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
	try {
		const parsed = await req.json();
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** A thrown terminal dep error is a structured 422, never a 500. */
function thrownError(err: unknown): Response {
	const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "terminal-failed";
	return json(422, { error: code, reason: err instanceof Error ? err.message : "terminal operation failed" });
}

/** A thrown file-adapter error maps by code: containment 403, non-Pi 404, missing 404, the rest 422. */
/** A thrown file-adapter error maps by code: containment 403, non-Pi 404, missing 404, the rest 422. Raw fs codes (ENOENT/EACCES) and remote wire codes (not_found/permission) are normalized first, as is an uncoded `mapPath` gate message. */
function filesError(err: unknown): Response {
	const rawCode = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
	const reason = err instanceof Error ? err.message : "file operation failed";
	let code = rawCode || "files-failed";
	if (rawCode === "EACCES" || rawCode === "EPERM" || rawCode === "permission") code = "permission-denied";
	else if (rawCode === "ENOTDIR" || rawCode === "not_a_directory") code = "not-a-directory";
	else if (rawCode === "EISDIR" || rawCode === "is_a_directory") code = "is-a-directory";
	else if (rawCode === "ENOENT" || rawCode === "not_found") code = "not-found";
	else if (!rawCode) {
		if (/outside the roots/.test(reason)) code = "path-outside-root";
		else if (/permission denied|access denied|operation not permitted|EACCES|EPERM/i.test(reason)) code = "permission-denied";
		else if (/not a directory/i.test(reason)) code = "not-a-directory";
		else if (/is a directory/i.test(reason)) code = "is-a-directory";
		else if (/no such file/i.test(reason) || /^not found/i.test(reason)) code = "not-found";
	}
	if (code === "path-outside-root" || code === "permission-denied") return json(403, { error: code, reason });
	if (code === "not-pi-pane" || code === "not-found") return json(404, { error: code, reason });
	return json(422, { error: code, reason });
}

export function createAdditionalApi(deps: AdditionalApiDeps): ApiExtension {
	return {
		async route(req, url, path) {
			if (path === "/api/workspaces" && req.method === "GET") return json(200, await deps.workspace());

			if (path === "/api/terminal/input" && req.method === "POST") {
				if (!deps.terminalInput) return undefined;
				const body = (await readBody(req)) ?? {};
				const pane = typeof body.pane === "string" ? body.pane : "";
				if (!pane) return badRequest("missing pane");
				// Presence-based, not type-based: both arms present is malformed
				// even when the second arm is malformed itself.
				const hasTextArm = "text" in body;
				const hasKeysArm = "keys" in body;
				if (hasTextArm === hasKeysArm) return badRequest("terminal input needs exactly one of text or keys");
				if (hasTextArm && (typeof body.text !== "string" || body.text.length === 0)) return badRequest("terminal input text must be a non-empty string");
				if (hasKeysArm && (!Array.isArray(body.keys) || body.keys.length === 0 || body.keys.some((k) => typeof k !== "string" || k.length === 0))) return badRequest("terminal input keys must be a non-empty array of non-empty strings");
				if (deps.isPureTerminalPane && !(await deps.isPureTerminalPane(pane))) return json(422, { error: "not-terminal-pane", reason: `pane ${pane} is not a pure terminal pane` });
				const inputBody: TerminalInputBody = hasTextArm ? { pane, text: body.text as string } : { pane, keys: body.keys as string[] };
				let result: ControlResult;
				try {
					result = await deps.terminalInput(pane, inputBody);
				} catch (err) {
					return thrownError(err);
				}
				if (!result.ok) return json(422, { error: result.code, reason: result.reason ?? "" });
				deps.attachTerminalOutput?.(pane);
				return json(200, result);
			}

			if (path === "/api/terminal/create" && req.method === "POST") {
				if (!deps.terminalCreate) return undefined;
				const body = (await readBody(req)) ?? {};
				if (typeof body.cwd !== "string" || body.cwd.length === 0 || typeof body.label !== "string" || body.label.length === 0) {
					return badRequest("terminal create needs cwd and label");
				}
				const options: { workspaceId?: string; cwd: string; label: string; host?: string } = { cwd: body.cwd, label: body.label };
				if (typeof body.workspaceId === "string" && body.workspaceId.length > 0) options.workspaceId = body.workspaceId;
				if (typeof body.host === "string" && body.host.length > 0) options.host = body.host;
				let created: { workspaceId: string; tabId: string; paneId: string };
				try {
					created = await deps.terminalCreate(options);
				} catch (err) {
					return thrownError(err);
				}
				deps.attachTerminalOutput?.(created.paneId);
				return json(200, created);
			}

			if (path === "/api/terminal/read" && req.method === "GET") {
				if (!deps.terminalRead) return undefined;
				const paneId = url.searchParams.get("pane") ?? url.searchParams.get("paneId") ?? "";
				if (!paneId) return badRequest("missing ?pane=");
				const source = url.searchParams.get("source") ?? "recent_unwrapped";
				if (!READ_SOURCES.has(source)) return badRequest(`unknown ?source= ${source}`);
				if (deps.isPureTerminalPane && !(await deps.isPureTerminalPane(paneId))) return json(422, { error: "not-terminal-pane", reason: `pane ${paneId} is not a pure terminal pane` });
				let read: TerminalRead;
				try {
					read = await deps.terminalRead(paneId, source as TerminalReadSource);
				} catch (err) {
					return thrownError(err);
				}
				// Output streaming is the `recent_unwrapped` snapshot stream only;
				// other one-shot sources must not start it.
				if (source === "recent_unwrapped") deps.attachTerminalOutput?.(paneId);
				return json(200, read);
			}
			if ((path === "/api/files/list" || path === "/api/files/read") && req.method === "GET") {
				if (!deps.files) return undefined;
				const paneId = url.searchParams.get("pane") ?? "";
				if (!paneId) return badRequest("missing ?pane=");
				const relative = url.searchParams.get("path") ?? url.searchParams.get("relative") ?? "";
				const pane = (await deps.workspace()).panes.find((p) => p.pane === paneId);
				if (!pane) return json(404, { error: "pane-not-found", reason: `pane ${paneId} not found` });
				try {
					return json(200, path === "/api/files/list" ? await deps.files.list(pane, relative) : await deps.files.read(pane, relative));
				} catch (err) {
					return filesError(err);
				}
			}
			if (path === "/api/catalog/models" && req.method === "GET") {
				if (!deps.models) return undefined;
				return json(200, await deps.models());
			}
			if (path === "/api/catalog/completions" && req.method === "GET") {
				if (!deps.completions) return undefined;
				return json(200, await deps.completions());
			}
			if (path === "/api/kanban" && req.method === "GET") {
				if (!deps.kanban) return undefined;
				const workspaceId = url.searchParams.get("workspace") ?? "";
				if (!workspaceId) return badRequest("missing ?workspace=");
				let projection: KanbanProjection | undefined;
				try {
					projection = await deps.kanban(workspaceId);
				} catch {
					projection = undefined; // read-only: no match is an empty 200, never a 500
				}
				return json(200, projection ?? null);
			}
			return undefined;
		},
	};
}
