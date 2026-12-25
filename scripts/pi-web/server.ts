/**
 * server — the `Bun.serve` binding (D2, stack amendment 1).
 *
 * Thin on purpose: `http.ts` owns every response; this module only decides
 * **where to bind** and **how to bind** it.
 *
 *   - **Bind guard (D2, enforced by `resolveBind`, not by trust alone).** Mesh
 *     mode (Tailscale's `--tun` mode serves LAN clients from the Tailscale
 *     interface, so mesh is NOT LAN-invisible) and LAN-TLS mode bind *named*
 *     interface addresses. A wildcard ADDRESS (`0.0.0.0` / `::` / `[::]`) is
 *     bound only when listed explicitly in `interfaces` — the owner's opt-in
 *     (2026-12-18, reversing D2's refusal: the token is root-equivalent, so a
 *     wildcard exposes every interface). The non-address wildcard spellings
 *     (`*`, `all`, empty) are still refused. No interface configured →
 *     loopback only.
 *   - **LAN-TLS requires cert+key.** `tls` is handed to `Bun.serve` verbatim
 *     only in `lan-tls` mode; mesh mode stays plain HTTP on the mesh interface
 *     (Tailscale already encrypts).
 *   - **SSE idle (amendment 1).** `http.ts`'s `/api/events` calls
 *     `server.timeout(req, 0)`; `Bun.serve`'s 10-second default request timeout
 *     is what severs a quiet stream, and the callback receives the `server` the
 *     handler needs to lift it.
 *   - **No secret logging.** The request log line is method + path + status.
 *
 * @module scripts/pi-web/server
 */
import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

import { createApp } from "./http.js";
import type { AppDeps } from "./http.js";
import { readTlsPem, resolveBind } from "./config.js";
import type { Config } from "./config.js";

/** A running server, plus the resolved bind for the daemon's log. */
export interface RunningServer {
	/** Every address actually bound (one `Bun.serve` per named host). */
	urls: string[];
	port: number;
	/** The first bound URL — what the daemon shows the owner. */
	url: string;
	close(): void;
}

/** A bind refusal: the daemon logs `reason` + `firewallHint` and exits nonzero. */
export interface BindRefusal {
	ok: false;
	code: "wildcard-bind" | "lan-tls-missing-tls" | "lan-tls-unreadable-tls" | "bind-failed";
	reason: string;
	/** The scoped `New-NetFirewallRule` command, for the `lan-tls` refusal (D2). */
	firewallHint?: string;
}

export interface ServeOptions {
	config: Config;
	/** The fully-wired app deps (daemon.ts builds these from the control modules). */
	app: AppDeps;
	/** Where the built web UI lives (`web/dist`); `GET /` falls back to a placeholder. */
	webRoot?: string;
	/**
	 * The TLS file reader (W9). Injectable so the suite pins the read/refusal split
	 * without a real key file; defaults to `readFileSync(…, "utf8")`.
	 */
	readTlsFile?(path: string): string;
	log?(message: string): void;
}

/** The dependency-free placeholder for `/` — the F2 UI replaces it. */
export const PLACEHOLDER_INDEX = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>pi-web</title></head>
<body style="font:16px system-ui;margin:3rem auto;max-width:36rem;padding:0 1rem">
<h1>pi-web</h1>
<p>Daemon is serving. The web UI ships in the next phase.</p>
<p><code>GET /healthz</code> · <code>GET /api/sessions</code> · <code>GET /api/events</code></p>
</body></html>
`;

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".webp": "image/webp",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
};

function contentType(path: string): string {
	const dot = path.lastIndexOf(".");
	return CONTENT_TYPES[dot >= 0 ? path.slice(dot) : ""] ?? "application/octet-stream";
}

/**
 * Start the server, or return the bind refusal. Returns a discriminated result
 * (not a throw) so the daemon can print the hint and exit cleanly.
 */
export function startServer(opts: ServeOptions): RunningServer | BindRefusal {
	const decision = resolveBind(opts.config);
	if (!decision.ok) {
		opts.log?.(`bind refused [${decision.code}]: ${decision.reason}`);
		return decision;
	}

	const { hosts, port, tls: useTls, trust } = decision.bind;
	const webRoot = opts.webRoot;
	const app = createApp(opts.app);
	const scheme = useTls ? "https" : "http";
	// W9: `tls.cert`/`tls.key` are PATHS (the config template says so), and
	// `Bun.serve` takes PEM STRINGS. Reading them here turns "a correct config
	// fails at bind with a parser error" into a named refusal before anything is
	// bound. Mesh stays plaintext on the mesh interface — Tailscale encrypts (D2).
	let tlsOptions: { cert: string; key: string } | undefined;
	if (useTls) {
		const material = opts.readTlsFile ? readTlsPem(opts.config, opts.readTlsFile) : readTlsPem(opts.config);
		if (!material.ok) {
			opts.log?.(`bind refused [${material.code}]: ${material.reason}`);
			return { ok: false, code: material.code, reason: material.reason, firewallHint: material.firewallHint };
		}
		tlsOptions = material.tls;
	}

	// One listener per named address: `Bun.serve` binds a single hostname, and
	// D2 names addresses precisely (a mesh host is `100.x.y.z`; a listed
	// `0.0.0.0` is the owner's explicit wildcard opt-in, 2026-12-18).
	const listeners: BunServedServer[] = [];
	try {
		for (const host of hosts) {
			const serveOptions: BunServeOptions = {
				hostname: host,
				port,
				// Amendment 1 keeps Bun's default request timeout; the SSE route opts
				// its own connection out with server.timeout(req, 0).
				fetch: (req: Request, server: { timeout(req: Request, seconds: number): number | undefined }) => {
					const url = new URL(req.url);
					// Static / SPA: every non-API GET except /healthz belongs here.
					// `/api/*` and `/healthz` belong to the app (auth, JSON 404s,
					// enrollment, SSE) and are never answered with static files.
					// A built file is served when one exists; extensionless paths
					// (React Router routes such as /w/:workspaceId/t/:tabId/p/:paneId)
					// fall back to the built index.html; a missing file with an
					// extension is a 404 — never HTML masquerading as JS/CSS.
					// The placeholder is served only when no built index exists.
					if (req.method === "GET" && url.pathname !== "/api" && !url.pathname.startsWith("/api/") && url.pathname !== "/healthz") {
						let pathname: string;
						try {
							pathname = decodeURIComponent(url.pathname);
						} catch {
							opts.log?.(`GET ${url.pathname} → 404`);
							return notFound();
						}
						if (pathname.split(/[\\/]/).includes("..")) {
							opts.log?.(`GET ${url.pathname} → 404`);
							return notFound();
						}
						const lastSegment = pathname.split("/").pop() ?? "";
						const hasExtension = lastSegment.includes(".");
						if (pathname === "/" || pathname === "/index.html" || hasExtension) {
							const file = staticFile(webRoot, pathname === "/" ? "/index.html" : pathname);
							if (file) {
								opts.log?.(`GET ${url.pathname} → 200`);
								return new Response(file.body, { status: 200, headers: { "content-type": file.type } });
							}
							// `/` and `/index.html` have no built file yet → placeholder.
							// Any other file (e.g. /assets/*.js) is a hard 404.
							if (pathname === "/" || pathname === "/index.html") {
								opts.log?.(`GET ${url.pathname} → 200 (placeholder)`);
								return new Response(PLACEHOLDER_INDEX, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
							}
							opts.log?.(`GET ${url.pathname} → 404`);
							return notFound();
						}
						// Extensionless router path: SPA fallback to the built index.
						const index = staticFile(webRoot, "/index.html");
						if (index) {
							opts.log?.(`GET ${url.pathname} → 200`);
							return new Response(index.body, { status: 200, headers: { "content-type": index.type } });
						}
						opts.log?.(`GET ${url.pathname} → 200 (placeholder)`);
						return new Response(PLACEHOLDER_INDEX, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
					}
					// The app logs its own method + path + status (no query, headers, body).
					return app(req, server);
				},
				...(tlsOptions ? { tls: tlsOptions } : {}),
			};
			listeners.push(Bun.serve(serveOptions));
		}
	} catch (err) {
		// A host the OS cannot bind (an address this machine does not own) fails
		// the whole start: a half-bound listener is a silent partial exposure.
		for (const l of listeners) l.stop(true);
		const name = err instanceof Error ? err.name : "error";
		const message = err instanceof Error ? err.message : "";
		return { ok: false, code: "bind-failed", reason: `cannot bind ${hosts.join(", ")}:${port} (${name}: ${message})`, firewallHint: undefined };
	}

	const urls = listeners.map((l) => `${scheme}://${l.hostname}:${l.port}`);
	opts.log?.(`pi-web serving on ${urls.join(", ")} (trust=${trust})`);

	return {
		urls,
		port: listeners[0]!.port,
		url: urls[0]!,
		close: () => {
			for (const l of listeners) l.stop(true);
		},
	};
}

/** A JSON 404 for a missing static asset — never HTML, never a file read. */
function notFound(): Response {
	return new Response(JSON.stringify({ error: "not-found" }), {
		status: 404,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

/** Read a static file under `webRoot`, refusing path traversal. */
function staticFile(webRoot: string | undefined, pathname: string): { body: Buffer; type: string } | null {
	if (!webRoot) return null;
	// `/` and `/index.html` are the app entry; `/assets/x` → `assets/x`.
	// A `..` in any segment (either separator) is refused outright, and the
	// resolved path must stay strictly inside the resolved root — a prefix
	// check on the raw string would admit a sibling such as `web-evil`.
	const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
	if (rel === "" || rel.split(/[\\/]/).includes("..")) return null;
	const root = resolve(webRoot);
	const abs = resolve(root, rel);
	if (abs === root || !abs.startsWith(root + sep)) return null;
	try {
		if (!statSync(abs).isFile()) return null;
	} catch {
		return null;
	}
	try {
		// Bytes, not utf8 text: binary assets (.png/.woff2) must survive intact.
		return { body: readFileSync(abs), type: contentType(rel) };
	} catch {
		return null;
	}
}

/** The subset of `Bun.serve`'s options this module sets. */
interface BunServeOptions {
	hostname: string;
	port: number;
	fetch: (req: Request, server: { timeout(req: Request, seconds: number): number | undefined }) => Response | Promise<Response>;
	tls?: { cert: string; key: string };
}

/**
 * The `Bun.serve` return, for the fields this module reads.
 *
 * The `Bun` global is declared locally because the repo's tsc base is
 * `types: ["node"]` with no `@types/bun` (the runtime dependency-free rule: bun
 * builtins only). Declaring the slice keeps this file typecheckable under the
 * repo's own configuration — step 28's scope — and the runtime supplies the real
 * object, so there is nothing to keep in sync beyond these three members.
 */
interface BunServedServer {
	hostname: string;
	port: number;
	stop(closeActiveConnections?: boolean): void;
}

declare const Bun: { serve(options: BunServeOptions): BunServedServer };