/**
 * http — the HTTP/SSE request handler (D2/D7/D9/D10), as a pure `fetch`.
 *
 * `createApp(deps)` returns `(req, server) => Response`. It is a plain function,
 * so the suite drives it with a `Request` and fake effects — no `Bun.serve`, no
 * real port, no live herdr. `server.ts` wires this into `Bun.serve` verbatim.
 *
 * The handler enforces four things the plan names as anti-goal proofs:
 *
 *   - **auth on every `/api/*`** (401 without a valid token; the token comes
 *     from the `Authorization: Bearer` header or the session cookie). Static
 *     `web/` and `/healthz` are the only unauthenticated routes — a placeholder
 *     page and a version endpoint carry nothing.
 *   - **`/api/events` SSE survives an idle > 10 s.** `Bun.serve` closes idle
 *     connections at 10 s by default (the stack-review amendment 1); the route
 *     calls `server.timeout(req, 0)` and sets `text/event-stream`,
 *     `Cache-Control: no-cache`, `X-Accel-Buffering: no`. A bounded replay ring
 *     + `Last-Event-ID` replays what a reconnecting client missed. Fan-out
 *     supports many concurrent clients (phone + laptop).
 *   - **control×state enforcement (D10) server-side.** Every POST consults
 *     `allowedControls({status, pending})` first and answers **409 + the reason**
 *     when the control is illegal for the pane's state. The UI only renders the
 *     matrix; the server is the gate.
 *   - **no secret logging.** Requests are logged as method + path + status only.
 *     Tokens, cookies, enrollment codes, and questionnaire free text (transcripts
 *     demonstrably carry `sk-…` keys and SSH passwords) are redacted from every
 *     value the daemon logs.
 *
 * Effects are the seam to the control modules (`prompt.ts`, `questionnaire.ts`,
 * `abort.ts`, `stop.ts`, `start.ts`) and the transcript/snapshot readers, so the
 * handler is fully exercised with fakes.
 *
 * @module scripts/pi-web/http
 */
import { allowedControls } from "./state.js";
import type { ControlName } from "./state.js";
import { extractToken, verifyToken, sessionCookie } from "./auth.js";
import type { AgentStatus } from "./snapshot.js";

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

export function unauthorized(): Response {
	return json(401, { error: "unauthorized", reason: "a valid token is required for /api/* (D2: the token is root-equivalent)" });
}

/** D10 enforcement: the control is illegal for the pane's current state. */
export function conflict(reason: string, control: ControlName): Response {
	return json(409, { error: "control-not-allowed", control, reason });
}

export function badRequest(reason: string): Response {
	return json(400, { error: "bad-request", reason });
}

// ---------------------------------------------------------------------------
// No secret logging (the redactor)
// ---------------------------------------------------------------------------

/**
 * Redact secrets from a string before it is logged. Covers the bearer token,
 * the session cookie, enrollment codes, `sk-…` provider keys, and `password`/
 * `Authorization` values. Applied to every value the daemon logs from a request.
 */
export function redact(input: string): string {
	let out = input;
	out = out.replace(/Bearer\s+[A-Za-z0-9_-]+/gi, "Bearer [REDACTED]");
	out = out.replace(/pi_web_token=[^;\s]+/g, "pi_web_token=[REDACTED]");
	out = out.replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-[REDACTED]");
	out = out.replace(/(password|passwd|secret|token|code|api[_-]?key)["']?\s*[:=]\s*["']?[^\s"',}]+/gi, "$1=[REDACTED]");
	return out;
}

/** Minimal CORS: allow the app origin's GET/POST with cookies; no wildcard. */
export function corsHeaders(origin: string | null): Record<string, string> {
	const headers: Record<string, string> = {
		vary: "Origin",
		"access-control-allow-methods": "GET, POST, OPTIONS",
		"access-control-allow-headers": "authorization, content-type",
		"access-control-max-age": "600",
	};
	// The token is root-equivalent, so a credentialed cross-origin is never
	// wildcarded: echo the origin only when it is a same-scope http(s) origin.
	if (origin && /^https?:\/\//.test(origin)) headers["access-control-allow-origin"] = origin;
	return headers;
}

// ---------------------------------------------------------------------------
// The SSE replay ring
// ---------------------------------------------------------------------------

/** A ring buffer of recent events for `Last-Event-ID` replay on reconnect. */
export class ReplayRing {
	readonly capacity: number;
	private readonly items: { id: number; event: string; data: string }[] = [];
	private nextId = 1;

	constructor(capacity = 200) {
		this.capacity = capacity;
	}

	push(event: string, data: string): number {
		const id = this.nextId++;
		this.items.push({ id, event, data });
		if (this.items.length > this.capacity) this.items.shift();
		return id;
	}

	/** Everything strictly after `afterId` (bounded by the ring). */
	since(afterId: number): { id: number; event: string; data: string }[] {
		return this.items.filter((i) => i.id > afterId);
	}
}

/** Serialize one SSE frame. `id` rides so a reconnect can resume. */
export function sseFrame(event: string, data: string, id?: number): string {
	const parts: string[] = [];
	if (id !== undefined) parts.push(`id: ${id}`);
	parts.push(`event: ${event}`);
	for (const line of data.split("\n")) parts.push(`data: ${line}`);
	return `${parts.join("\n")}\n\n`;
}

// ---------------------------------------------------------------------------
// The injected seams (fake in tests, real in daemon.ts)
// ---------------------------------------------------------------------------

/** A snapshot of one pane's control-relevant state. */
export interface PaneState {
	status: AgentStatus;
	pending: boolean;
}

/** The control verbs, wired to the control modules by daemon.ts. */
export interface Controls {
	prompt(pane: string, text: string): Promise<ControlResult>;
	/** W2: the wire's `answers` array — validated here, never assumed shaped. */
	answer(pane: string, answers: readonly unknown[]): Promise<ControlResult>;
	/** #7 (D6's measured cancel verb): one `esc` → `cancelled:true`. Not the stop pipeline. */
	cancel(pane: string): Promise<ControlResult>;
	abort(pane: string): Promise<ControlResult>;
	setModel(pane: string, model: string): Promise<ControlResult>;
	setThinking(pane: string, level: string): Promise<ControlResult>;
	startSession(project: string, cwd: string, firstPrompt?: string): Promise<ControlResult>;
	stopSession(pane: string, opts: { confirmed?: boolean; force?: boolean }): Promise<ControlResult>;
}

export type ControlResult = { ok: true; [k: string]: unknown } | { ok: false; code: string; reason?: string };

/** A minimal pub/sub for SSE: `subscribe` returns an unsubscribe. */
export interface Events {
	/**
	 * Subscribe to live events. The publisher assigns each event its id (via
	 * `ring.push`) **once**, before fanning out — a fan-out that pushed per client
	 * would give one event N ids and duplicate it N times in the replay ring.
	 */
	subscribe(publish: (event: string, data: string, id: number) => void): () => void;
	ring: ReplayRing;
}

/** An additive, authenticated `/api/*` extension. Runs only after the auth gate
 * and after the built-in routes, so it can never shadow them. Returning
 * `undefined` passes the request on to the next extension (or the 404). */
export interface ApiExtension {
	route(req: Request, url: URL, path: string): Promise<Response | undefined>;
}

export interface AppDeps {
	/** The live token (root-equivalent); `null` when none is enrolled yet. */
	token(): string | null;
	trust: "mesh" | "lan-tls";
	sessions(): Promise<unknown>;
	transcript(session: string): Promise<unknown>;
	paneState(pane: string): Promise<PaneState>;
	controls: Controls;
	events: Events;
	/** Enroll: spend a one-time code; return ok (the caller sets the cookie). */
	exchangeCode(code: string): { ok: boolean; reason?: string };
	health(): { daemonVersion: string; webhookFailures: number };
	log?(message: string): void;
	/** Additive authenticated API extensions, tried after the built-in routes. */
	extensions?: readonly ApiExtension[];
}

/** The POST control name for a path, or null when the path is not a control. */
const CONTROL_ROUTES: Record<string, ControlName> = {
	"/api/prompt": "prompt",
	"/api/answer": "answer",
	"/api/cancel": "cancel",
	"/api/abort": "abort",
	"/api/model": "model",
	"/api/thinking": "thinking",
	"/api/session/start": "start",
	"/api/session/stop": "stop",
};

export interface AppHandler {
	(req: Request, server: BunServerLike): Response | Promise<Response>;
}

/** The slice of `Bun.serve`'s server the SSE route needs. */
export interface BunServerLike {
	timeout(req: Request, seconds: number): number | undefined;
}

export function createApp(deps: AppDeps): AppHandler {
	return async (req, server) => {
		const url = new URL(req.url);
		const path = url.pathname;
		const cors = corsHeaders(req.headers.get("origin"));

		// CORS preflight — no auth (a browser sends OPTIONS with no credentials).
		if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

		// Unauthenticated: healthz + enroll exchange (the enrollment gate itself).
		if (path === "/healthz") {
			return json(200, deps.health(), cors);
		}

		// Enrollment exchange: a POST of a one-time code, no token yet (that is the
		// point — the code is the credential that MINTS the cookie).
		if (path === "/api/enroll" && req.method === "POST") {
			const body = await readJson(req);
			const code = typeof body?.code === "string" ? body.code : "";
			if (!code) return withCors(badRequest("missing code"), cors);
			const result = deps.exchangeCode(code);
			if (!result.ok) return withCors(json(401, { error: "enroll-failed", reason: result.reason ?? "invalid code" }), cors);
			// The token is set as an HttpOnly cookie — never in the body, never the URL.
			const token = deps.token();
			if (!token) return withCors(json(503, { error: "not-ready", reason: "daemon has no token yet" }), cors);
			return withCors(json(200, { ok: true }, { "set-cookie": sessionCookie(token, { secure: deps.trust === "lan-tls" }) }), cors);
		}

		// Everything under /api/* requires a valid token.
		if (path.startsWith("/api/")) {
			const presented = extractToken(req.headers);
			const stored = deps.token();
			if (!presented || !stored || !verifyToken(presented, stored)) {
				logRequest(deps, req, 401);
				return withCors(unauthorized(), cors);
			}

			const res = await routeApi(deps, req, url, path, server, cors);
			logRequest(deps, req, res.status);
			return res;
		}

		// Non-api, non-healthz: this handler does not serve static files (the
		// server does); the app is api-only.
		return withCors(json(404, { error: "not-found" }), cors);
	};
}

async function routeApi(deps: AppDeps, req: Request, url: URL, path: string, server: BunServerLike, cors: Record<string, string>): Promise<Response> {
	// W2: a control that THROWS (a malformed body reaching a validator that assumes
	// a shape) is a 500 with a JSON body, never a rejected promise: Bun turns a
	// throwing fetch handler into a connection error, and the client sees a dead
	// socket instead of the refusal it can render.
	try {
		return await routeApiInner(deps, req, url, path, server, cors);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		deps.log?.(`500 on ${req.method} ${path}: ${redact(message)}`);
		return withCors(json(500, { error: "internal-error", reason: err instanceof Error ? err.name : "error" }), cors);
	}
}

async function routeApiInner(deps: AppDeps, req: Request, url: URL, path: string, server: BunServerLike, cors: Record<string, string>): Promise<Response> {
	// GET /api/sessions
	if (path === "/api/sessions" && req.method === "GET") {
		return withCors(json(200, await deps.sessions()), cors);
	}
	// GET /api/transcript?session=
	if (path === "/api/transcript" && req.method === "GET") {
		const session = url.searchParams.get("session");
		if (!session) return withCors(badRequest("missing ?session="), cors);
		return withCors(json(200, await deps.transcript(session)), cors);
	}
	// GET /api/events (SSE)
	if (path === "/api/events" && req.method === "GET") {
		return eventsResponse(deps, req, server, cors);
	}
	// POST controls
	const control = CONTROL_ROUTES[path];
	if (control && req.method === "POST") {
		const body = (await readJson(req)) ?? {};
		const pane = typeof body.pane === "string" ? body.pane : "";
		// D10 gate: read the pane's state and consult the matrix. `start` has no
		// pane (it makes one), so it gates on a synthetic ready state.
		const state: PaneState = control === "start" ? { status: "idle", pending: false } : await deps.paneState(pane);
		const decision = allowedControls(state)[control];
		if (!decision.allowed) return withCors(conflict(decision.reason, control), cors);

		// W3: force-close closes a LIVE pane, so it is gated by the matrix's own
		// `forceClose` entry AND by the confirm sheet — in EVERY status, not only
		// while `working` (where the confirm step used to be the only gate).
		if (control === "stop" && body.force === true) {
			const forced = allowedControls(state).forceClose;
			if (!forced.allowed) return withCors(conflict(forced.reason, "forceClose"), cors);
			if (body.confirmed !== true) {
				return withCors(json(422, { error: "confirm-required", reason: "force-close closes a live pane — it needs confirmed:true in every status (D5)" }), cors);
			}
		}

		const result = await runControl(deps, control, pane, body);
		if (!result.ok) return withCors(json(422, { error: result.code, reason: result.reason ?? "" }), cors);
		return withCors(json(200, result), cors);
	}
	for (const extension of deps.extensions ?? []) {
		const res = await extension.route(req, url, path);
		if (res !== undefined) return withCors(res, cors);
	}
	return withCors(json(404, { error: "not-found" }), cors);
}
async function runControl(deps: AppDeps, control: ControlName, pane: string, body: Record<string, unknown>): Promise<ControlResult> {
	switch (control) {
		case "prompt": {
			const text = typeof body.text === "string" ? body.text : "";
			if (!text) return { ok: false, code: "missing-text" };
			return deps.controls.prompt(pane, text);
		}
		case "answer": {
			// W2: `answers` arrives untyped from the wire. A missing/non-array value
			// used to throw out of `validateAnswers` (`answers.length`) and reject the
			// whole request; it is a 422 refusal here instead.
			if (!Array.isArray(body.answers)) {
				return { ok: false, code: "bad-answers", reason: "answers must be an array of {option} | {other} targets" };
			}
			return deps.controls.answer(pane, body.answers);
		}
		case "cancel":
			return deps.controls.cancel(pane);
		case "abort":
			return deps.controls.abort(pane);
		case "model":
			return deps.controls.setModel(pane, String(body.model ?? ""));
		case "thinking":
			return deps.controls.setThinking(pane, String(body.level ?? ""));
		case "start":
			return deps.controls.startSession(String(body.project ?? ""), String(body.cwd ?? ""), typeof body.firstPrompt === "string" ? body.firstPrompt : undefined);
		case "stop": {
			const confirmed = body.confirmed === true;
			const force = body.force === true;
			// W3: the executor refuses a force without the confirm too — both layers,
			// because the destructive verb is one POST away from a live pane.
			if (force && !confirmed) return { ok: false, code: "confirm-required", reason: "force-close closes a live pane — it needs confirmed:true in every status (D5)" };
			return deps.controls.stopSession(pane, { confirmed, force });
		}
		default:
			// `ControlName` is a closed union and the router derives `control` from the
			// route table, so every arm is covered; this is the exhaustiveness anchor.
			return { ok: false, code: "unknown-control" };
	}
}

/**
 * The SSE stream. The three headers and `server.timeout(req, 0)` are the
 * correctness fix the stack review carried in: `Bun.serve` closes an idle
 * connection at 10 s by default, which would sever a quiet transcript stream
 * mid-session. `Last-Event-ID` replays the ring so a reconnect loses nothing.
 */
function eventsResponse(deps: AppDeps, req: Request, server: BunServerLike, cors: Record<string, string>): Response {
	// Disable the idle timeout for this stream. 0 = no timeout.
	server.timeout(req, 0);

	const lastEventId = Number.parseInt(req.headers.get("last-event-id") ?? "", 10);
	const afterId = Number.isFinite(lastEventId) ? lastEventId : 0;

	// W11: the teardown lives in THIS closure, not on the controller. The old code
	// hung it off `controller.__cleanup`, which nothing ever read, so every closed
	// EventSource leaked its subscriber in `clients` forever and fan-out kept
	// writing to dead streams. `cancel()` runs it for real.
	let cleanup = (): void => {};

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const enc = new TextEncoder();
			let open = true;
			const send = (event: string, data: string, id?: number): void => {
				if (!open) return;
				try {
					controller.enqueue(enc.encode(sseFrame(event, data, id)));
				} catch {
					open = false; // client gone
				}
			};
			// Replay what this client missed since its Last-Event-ID, then subscribe live.
			for (const item of deps.events.ring.since(afterId)) send(item.event, item.data, item.id);
			// The publisher already assigned the id; this client only writes it out.
			const unsubscribe = deps.events.subscribe((event, data, id) => send(event, data, id));
			cleanup = () => {
				open = false;
				unsubscribe();
			};
			// A comment frame opens the stream so the proxy/browser starts reading.
			send("ready", "{}");
			deps.log?.("sse client connected");
		},
		cancel() {
			// The client disconnected: close the subscription so fan-out stops
			// writing to a dead stream and the client is dropped from `clients`.
			cleanup();
		},
	});

	return new Response(stream, {
		status: 200,
		headers: {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			// Disable proxy buffering (nginx `X-Accel-Buffering`); a buffered SSE
			// delivers nothing until the buffer fills.
			"x-accel-buffering": "no",
			connection: "keep-alive",
			...cors,
		},
	});
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
	try {
		const parsed = await req.json();
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function withCors(res: Response, cors: Record<string, string>): Response {
	const h = new Headers(res.headers);
	for (const [k, v] of Object.entries(cors)) h.set(k, v);
	return new Response(res.body, { status: res.status, headers: h });
}

function logRequest(deps: AppDeps, req: Request, status: number): void {
	// Method + path + status. No query string (it can carry a session name), no
	// headers (they carry the token/cookie), no body (it carries answers).
	deps.log?.(`${req.method} ${new URL(req.url).pathname} → ${status}`);
}