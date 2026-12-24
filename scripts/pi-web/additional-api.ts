/**
 * additional-api — additive, authenticated `/api/*` extensions.
 *
 * Each extension runs only after the auth gate and after the built-in routes
 * (`http.ts`'s `ApiExtension` seam), so it can never shadow an existing
 * endpoint. This module owns only `GET /api/workspaces`; anything else
 * returns `undefined` and falls through to the next extension or the 404.
 *
 * @module scripts/pi-web/additional-api
 */
import { json } from "./http.js";
import type { ApiExtension } from "./http.js";
import type { WorkspacePayload } from "./workspace.js";

export interface AdditionalApiDeps {
	workspace(): Promise<WorkspacePayload>;
}

export function createAdditionalApi(deps: AdditionalApiDeps): ApiExtension {
	return {
		async route(_req, _url, path) {
			if (path === "/api/workspaces" && _req.method === "GET") return json(200, await deps.workspace());
			return undefined;
		},
	};
}
