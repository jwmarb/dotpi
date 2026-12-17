#!/usr/bin/env bun
/**
 * pi-web spike 2 — herdr endpoint discovery, measured against the live server.
 *
 *     bun scripts/pi-web-probe-pipe.ts
 *
 * The daemon (Phase C, `scripts/pi-web/endpoint.ts`) must find herdr's control
 * endpoint without guessing. The design (D8) claims three things; this probe
 * proves or disproves each against herdr 0.9.3 on Windows:
 *
 *   (a) HERDR_SOCKET_PATH (injected by herdr into every pane it launches) is a
 *       Windows file path; the real endpoint is the named pipe
 *       `\\.\pipe\<HERDR_SOCKET_PATH>`. Connect, send a `session.snapshot`
 *       request, print the reply.
 *   (b) The `%APPDATA%\herdr\herdr.sock` file is a `pid:timestamp` LOCK file,
 *       not a socket. Its *path* is still the pipe name (same value as (a) when
 *       the env var is present); parse the lock to confirm the format and derive
 *       the pipe name the no-env fallback (scheduler / post-crash restart) uses.
 *   (c) Connecting to the `.sock` path *directly* (as a file, not a pipe) must
 *       fail — it is not a socket. Capture the exact error code.
 *
 * Prints three labelled outcomes and exits non-zero if (a)/(b) do not return a
 * snapshot or (c) unexpectedly succeeds. Standalone: node: builtins only, never
 * imported by check.sh (shebang ⇒ parsed as a CLI entrypoint, not imported).
 */
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

/** One NDJSON reply frame: the first complete newline-terminated line on the wire. */
interface Frame {
	readonly raw: string;
	readonly json: Record<string, unknown> | null;
}

const SNAPSHOT_REQUEST = JSON.stringify({ id: "probe-pipe", method: "session.snapshot", params: {} });

/**
 * Connect to a Windows named pipe, write one NDJSON request line, and resolve
 * the first reply line. Rejects with the connection error (never hangs: a
 * timeout bounds the wait for a reply that never comes).
 */
function requestOverPipe(pipeName: string, requestLine: string, timeoutMs = 5_000): Promise<Frame> {
	return new Promise<Frame>((resolve, reject) => {
		const sock = net.connect(pipeName);
		let buf = "";
		let settled = false;
		const finish = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
			try {
				sock.destroy();
			} catch {
				// best effort
			}
		};
		const timer = setTimeout(() => finish(() => reject(new Error(`TIMEOUT: no reply in ${timeoutMs}ms`))), timeoutMs);
		sock.on("connect", () => sock.write(requestLine + "\n"));
		sock.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				const raw = buf.slice(0, nl);
				let json: Record<string, unknown> | null = null;
				try {
					const parsed: unknown = JSON.parse(raw);
					if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
				} catch {
					json = null;
				}
				finish(() => resolve({ raw, json }));
			}
		});
		sock.on("error", (err: NodeJS.ErrnoException) => finish(() => reject(err)));
	});
}

/** Pull a nested string out of a reply without throwing. */
function pick(obj: unknown, path: string[]): string | undefined {
	let cur: unknown = obj;
	for (const key of path) {
		if (typeof cur !== "object" || cur === null) return undefined;
		cur = (cur as Record<string, unknown>)[key];
	}
	return typeof cur === "string" ? cur : undefined;
}

function lockFilePath(): string {
	const appdata = process.env.APPDATA;
	if (!appdata) return "<APPDATA unset>";
	return join(appdata, "herdr", "herdr.sock");
}

async function outcome(label: string, fn: () => Promise<string>): Promise<boolean> {
	console.log(`\n===== ${label} =====`);
	try {
		const detail = await fn();
		console.log(detail);
		return true;
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		console.log(`FAILED: code=${e.code ?? "?"} message=${e.message}`);
		return false;
	}
}

async function main(): Promise<void> {
	let ok = true;

	// (a) HERDR_SOCKET_PATH env → named pipe.
	ok = (await outcome("(a) HERDR_SOCKET_PATH env → \\\\.\\pipe\\<path> → session.snapshot", async () => {
		const envPath = process.env.HERDR_SOCKET_PATH;
		if (!envPath) throw new Error("HERDR_SOCKET_PATH is not set in this environment");
		const pipeName = `\\\\.\\pipe\\${envPath}`;
		const frame = await requestOverPipe(pipeName, SNAPSHOT_REQUEST);
		if (!frame.json) throw new Error(`reply is not JSON: ${frame.raw.slice(0, 120)}`);
		const version = pick(frame.json, ["result", "snapshot", "version"]);
		const protocol = pick(frame.json, ["result", "snapshot", "protocol"]);
		const replyId = frame.json["id"];
		const workspaces = frame.json["result"] && typeof frame.json["result"] === "object"
			? (frame.json["result"] as Record<string, unknown>)["snapshot"]
			: undefined;
		const wsCount = Array.isArray((workspaces as Record<string, unknown> | undefined)?.["workspaces"])
			? ((workspaces as Record<string, unknown>)["workspaces"] as unknown[]).length
			: -1;
		if (replyId !== "probe-pipe") throw new Error(`id did not echo: got ${JSON.stringify(replyId)}`);
		return [
			`pipe      = ${pipeName}`,
			`reply id  = ${JSON.stringify(replyId)} (echoed — request/reply correlate by id)`,
			`snapshot  = version=${version} protocol=${protocol} workspaces=${wsCount}`,
			`replyLen  = ${frame.raw.length} bytes (NDJSON, one line, \\n-terminated)`,
			`first200  = ${frame.raw.slice(0, 200)}`,
		].join("\n");
	})) && ok;

	// (b) lock file → confirm pid:timestamp, derive the pipe name from its path.
	ok = (await outcome("(b) %APPDATA%\\herdr\\herdr.sock lock file → derive pipe name → session.snapshot", async () => {
		const path = lockFilePath();
		if (!existsSync(path)) throw new Error(`lock file not found at ${path}`);
		const content = readFileSync(path, "utf8").trim();
		const m = /^(\d+):(\d+)$/.exec(content);
		if (!m) throw new Error(`lock file is not pid:timestamp — got ${JSON.stringify(content.slice(0, 60))}`);
		const [, pid, ts] = m as unknown as [string, string, string];
		const pipeName = `\\\\.\\pipe\\${path}`;
		const frame = await requestOverPipe(pipeName, SNAPSHOT_REQUEST);
		if (!frame.json) throw new Error(`reply is not JSON: ${frame.raw.slice(0, 120)}`);
		const version = pick(frame.json, ["result", "snapshot", "version"]);
		return [
			`lock path = ${path}`,
			`lock body = ${content}  → format pid:timestamp CONFIRMED (pid=${pid}, ts=${ts})`,
			`derived   = pipe name is the lock file's PATH under \\\\.\\pipe\\ (env var not required)`,
			`pipe      = ${pipeName}`,
			`snapshot  = version=${version} (reply id echoed=${JSON.stringify(frame.json["id"])})`,
		].join("\n");
	})) && ok;

	// (c) connect to the .sock path directly (as a file) → must fail.
	ok = (await outcome("(c) net.connect the .sock path DIRECTLY (not a pipe) → expect failure", async () => {
		const path = lockFilePath();
		// Deliberately NOT prefixed with \\.\pipe\ — treat it as the raw path, the
		// mistake a naive daemon would make. Capture whatever herdr/libuv returns.
		try {
			const frame = await requestOverPipe(path, SNAPSHOT_REQUEST, 3_000);
			// Reaching here means the "lock file" accepted a socket connection — a
			// contradiction of the design; report it loudly rather than pass.
			throw new Error(`UNEXPECTED: direct .sock connect returned a reply: ${frame.raw.slice(0, 120)}`);
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e.message?.startsWith("UNEXPECTED")) throw err;
			return [
				`attempt   = net.connect(${JSON.stringify(path)})`,
				`error     = code=${e.code ?? "?"} message=${e.message}`,
				`verdict   = direct .sock connect FAILS as expected (it is a lock file, not a socket)`,
			].join("\n");
		}
	})) && ok;

	console.log(`\n===== SUMMARY =====`);
	console.log(ok ? "PASS — (a) and (b) returned a snapshot; (c) failed as expected" : "FAIL — see outcomes above");
	process.exit(ok ? 0 : 1);
}

await main();