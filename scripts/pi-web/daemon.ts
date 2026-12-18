#!/usr/bin/env bun
/**
 * pi-web daemon — the entrypoint the launcher spawns (design D11).
 *
 * This file is **wiring and startup order only**. Every rule it applies lives
 * in the module that owns it (`env-scrub`, `endpoint`, `lifecycle`, `sessions`),
 * so the order here is the design's, restated nowhere else:
 *
 *   1. **scrub** the environment (D8) — pane identity and provider keys belong
 *      to the parent session; the daemon keeps the endpoint and the runtime
 *      floor. This runs first: every later step reads `process.env`, so it must
 *      already be the scrubbed one.
 *   2. **resolve the endpoint** (D8) — env → lock file → CLI verbs
 *      (`endpoint.ts` records why the `.sock` path is never connectable).
 *   3. **single instance** (D11) — a live lock makes this a silent no-op exit
 *      0; a stale one is reclaimed.
 *   4. **the server seam** — Phase F's bind goes at the named point below and
 *      nowhere else: a daemon that binds before it owns the lock holds two
 *      listeners on one port.
 *   5. **the parent-count watchdog** (D3) — exit after `GRACE_MS` at zero
 *      parents; children never extend the life, and a herdr that cannot be read
 *      is a failed observation, not a zero.
 *   6. **clean shutdown** on SIGTERM/SIGINT — drop the lock, close the seam.
 *
 * `--selftest` runs steps 1–2 plus the config read, prints the decisions, and
 * exits 0 **without binding and without touching the lock**: it is the
 * operator's "would this daemon start, and where would it talk to herdr"
 * probe, and it must be safe to run beside a live daemon.
 *
 * Version skew after `auto-update` is documented in v1 (design D11): the daemon
 * re-reads code on restart, a running daemon may be older than the UI, and
 * {@link DAEMON_VERSION} is what `/healthz` reports in Phase F.
 *
 * Crash recovery is the launcher's re-check, so nothing here writes state that
 * needs repairing: the lock is the only file this process owns, and a kill -9
 * leaves a stale one for the next instance to reclaim.
 *
 * @module scripts/pi-web/daemon
 */

import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";

import { lockFilePath, resolveHerdrEndpoint } from "./endpoint.js";
import type { HerdrEndpoint } from "./endpoint.js";
import { scrubDaemonEnv } from "./env-scrub.js";
import { createHerdrSocket } from "./herdr-socket.js";
import { GRACE_MS, acquireLock, createLifetimeWatch, parentCountOf, releaseLock } from "./lifecycle.js";
import type { LifetimeWatch } from "./lifecycle.js";
import { configFile, heartbeatFile, logFile, pidFile, stateDir } from "./paths.js";
import { snapshotFromReply } from "./snapshot.js";

/** What this daemon is running: `/healthz` (Phase F) and the log both report it. */
export const DAEMON_VERSION = "phase-e-0.1";

/**
 * Step 4's seam. Phase F plugs `server.ts`/`http.ts`/`config.ts`/`auth.ts` in
 * at `serve()` in `main()`; the daemon owns only the ORDER — bind after the
 * lock is owned, close on shutdown. **Phase E binds nothing.**
 */
export interface DaemonServer {
	close(): void;
}

export type Serve = (context: { endpoint: HerdrEndpoint; log: (message: string) => void }) => DaemonServer | undefined;

// ---------------------------------------------------------------------------
// The log: names and decisions, never values (no secret logging)
// ---------------------------------------------------------------------------

function log(message: string): void {
	// The launcher spawns with `stdio: "ignore"`, so the log FILE is the only
	// record. A log we cannot write never costs the daemon its life.
	const line = `${new Date().toISOString()} ${message}\n`;
	try {
		mkdirSync(stateDir(), { recursive: true });
		// `"a"`, not `"append"`: `flag` takes a file-flags string, and `"append"` is
		// not one — it throws, straight into the catch below, which is how the
		// daemon ran its whole life with no log file and no complaint.
		writeFileSync(logFile(), line, { flag: "a" });
	} catch {
		// best effort
	}
	if (process.env.PI_WEB_DEBUG === "1") process.stderr.write(line);
}

// ---------------------------------------------------------------------------
// Step 1: scrub
// ---------------------------------------------------------------------------

/**
 * Scrub the environment in place, and report the NAMES that went (never values:
 * `env-scrub`'s own rule — a secret logged is a secret leaked twice).
 */
export function scrubProcessEnv(env: NodeJS.ProcessEnv = process.env): { kept: number; stripped: string[] } {
	const { kept, stripped } = scrubDaemonEnv(env);
	for (const key of Object.keys(env)) delete env[key];
	Object.assign(env, kept);
	return { kept: Object.keys(kept).length, stripped };
}

// ---------------------------------------------------------------------------
// Step 2: the endpoint
// ---------------------------------------------------------------------------

/** The endpoint ladder, over the *scrubbed* env plus the lock file's text. */
export function resolveEndpoint(env: NodeJS.ProcessEnv): HerdrEndpoint {
	const path = lockFilePath(env);
	let lockFileText: string | null = null;
	if (path) {
		try {
			lockFileText = readFileSync(path, "utf8");
		} catch {
			lockFileText = null; // absent/unreadable: no evidence, fall through to the CLI arm
		}
	}
	return resolveHerdrEndpoint({ env, lockFileText });
}

// ---------------------------------------------------------------------------
// Step 3: the lock, over the real state dir
// ---------------------------------------------------------------------------

/** `lifecycle`'s probe wired to the state dir: three readings, no policy here. */
function lockProbe() {
	return {
		readPid: (): number | undefined => {
			try {
				const pid = Number(readFileSync(pidFile(), "utf8").trim());
				return Number.isFinite(pid) ? pid : undefined;
			} catch {
				return undefined;
			}
		},
		isPidAlive: (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (err) {
				return (err as NodeJS.ErrnoException).code === "EPERM";
			}
		},
		heartbeatAgeMs: (): number | undefined => {
			try {
				return Math.max(0, Date.now() - statSync(heartbeatFile()).mtimeMs);
			} catch {
				return undefined;
			}
		},
	};
}

/** Claim the lock. The state dir is created here — never by a path getter. */
function claimLock(pid: number): void {
	mkdirSync(stateDir(), { recursive: true });
	writeFileSync(pidFile(), `${pid}\n`);
	writeFileSync(heartbeatFile(), `${new Date().toISOString()}\n`);
}

function touchHeartbeat(): void {
	try {
		writeFileSync(heartbeatFile(), `${new Date().toISOString()}\n`);
	} catch (err) {
		log(`heartbeat failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function dropLock(): void {
	releaseLock({
		release: () => {
			for (const file of [pidFile(), heartbeatFile()]) {
				try {
					unlinkSync(file);
				} catch {
					// already gone
				}
			}
		},
		log,
	});
}

// ---------------------------------------------------------------------------
// Step 5: the parent count
// ---------------------------------------------------------------------------

/**
 * Live parent count over one snapshot. A snapshot we cannot read is a FAILED
 * observation and throws: the watchdog stays up, because exiting on a
 * transport failure would take the daemon down every time herdr blinked.
 */
async function readParentCount(): Promise<number> {
	const socket = createHerdrSocket(resolveEndpoint(process.env));
	try {
		const reply = await socket.call("session.snapshot");
		const snapshot = snapshotFromReply(reply);
		if (!snapshot) throw new Error(reply.ok ? "snapshot reply carries no snapshot" : `snapshot failed: ${reply.code}`);
		return parentCountOf(snapshot.panes);
	} finally {
		socket.close();
	}
}

// ---------------------------------------------------------------------------
// Step 6: shutdown
// ---------------------------------------------------------------------------

let shuttingDown = false;

/** Idempotent: the grace, a signal, and a watchdog failure all route here. */
function shutdown(reason: string, server: DaemonServer | undefined, watch: LifetimeWatch): void {
	if (shuttingDown) return;
	shuttingDown = true;
	log(`shutdown: ${reason}`);
	watch.stop();
	try {
		server?.close();
	} catch (err) {
		log(`server close failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	// Drop the lock so the next parent session's launcher sees an honest
	// absence rather than a stale claim it would have to reclaim.
	dropLock();
	process.exit(0);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

/** The `--selftest` report: the decisions an operator needs, with no values. */
function selftest(): number {
	const scrub = scrubProcessEnv();
	const endpoint = resolveEndpoint(process.env);
	const config = (() => {
		try {
			JSON.parse(readFileSync(configFile(), "utf8"));
			return "parsed";
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			// Malformed config is a warning with defaults, never a refusal
			// (`config.ts`'s load-safe contract, Phase F).
			return code === "ENOENT" ? "absent — defaults apply" : "unreadable/unparsable — defaults apply + one warning";
		}
	})();
	const lines = [
		`pi-web ${DAEMON_VERSION} selftest`,
		`  runtime   ${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`}`,
		`  scrub     kept ${scrub.kept} vars; stripped ${scrub.stripped.length} (${scrub.stripped.join(", ") || "none"})`,
		`  endpoint  ${endpoint.kind === "pipe" ? `pipe ${endpoint.pipeName} (source: ${endpoint.source})` : "CLI verbs (no pipe evidence)"}`,
		`  config    ${config}`,
		`  auth      Phase F — auth.ts owns the token and enrollment files`,
		`  lock      NOT touched: a selftest must be safe beside a live daemon`,
		`  bind      NOT bound: --selftest never opens a port`,
		`  lifetime  grace ${GRACE_MS / 1000}s at zero parents; state dir ${stateDir()}`,
	];
	for (const line of lines) process.stdout.write(`${line}\n`);
	return 0;
}

/**
 * What startup decided. `stay: false` means this process is DONE (a selftest
 * report, or a live daemon already owns the lock) and should exit with
 * `exitCode`; `stay: true` means the lock is ours and the watchdog is running,
 * so the process must NOT exit — its own `shutdown()` is what ends it.
 *
 * The distinction exists because `main` is synchronous and the daemon's life is
 * not: the entrypoint that called `process.exit(main(…))` killed the daemon on
 * the tick it started, before the watchdog's first observation.
 */
export type StartupOutcome = { readonly stay: boolean; readonly exitCode: number };

/** The startup order. Returns what the entrypoint must do, never a promise. */
export function main(argv: readonly string[]): StartupOutcome {
	if (argv.includes("--selftest")) return { stay: false, exitCode: selftest() };

	// 1. Scrub first, so every later step reads the scrubbed env.
	const scrub = scrubProcessEnv();
	log(`start ${DAEMON_VERSION} pid ${process.pid}: scrub kept ${scrub.kept}, stripped [${scrub.stripped.join(", ")}]`);

	// 2. The endpoint, resolved before anything can talk to herdr.
	const endpoint = resolveEndpoint(process.env);
	log(`endpoint: ${endpoint.kind === "pipe" ? `pipe (source ${endpoint.source})` : "CLI verbs"}`);

	// 3. One instance. A live daemon makes this process a silent no-op.
	const lock = acquireLock({ probe: lockProbe(), now: Date.now, claim: claimLock, log });
	if (lock.status === "already-running") return { stay: false, exitCode: 0 };

	// 4. PHASE-F SEAM — `server.ts` binds here, after the lock is owned:
	//      const server = serve({ endpoint, log });
	let server: DaemonServer | undefined;

	// 5. The parent-count watchdog: exit after the grace at zero parents.
	const watch = createLifetimeWatch({
		parentCount: readParentCount,
		now: Date.now,
		sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
		heartbeat: touchHeartbeat,
		log,
		onExit: (reason) => shutdown(reason, server, watch),
	});
	touchHeartbeat();

	// 6. Clean shutdown.
	process.on("SIGTERM", () => shutdown("SIGTERM", server, watch));
	process.on("SIGINT", () => shutdown("SIGINT", server, watch));

	watch.start().catch((err: unknown) => shutdown(`watchdog failed: ${err instanceof Error ? err.message : String(err)}`, server, watch));
	return { stay: true, exitCode: 0 };
}

// A CLI entrypoint: the shebang marks it, so check.sh PARSES this file and
// never imports it — `main` runs exactly when the launcher or a human invokes
// it, never when a test or the load gate loads a module beside it.
if (import.meta.main) {
	const outcome = main(process.argv.slice(2));
	// Honour the outcome, never the return value alone: `process.exit(main(…))`
	// ran on the tick main() returned, which ended the daemon before the watchdog
	// ever observed a parent count. A daemon that owns the lock stays alive; only
	// a finished report or a no-op lock check exits here.
	if (!outcome.stay) process.exit(outcome.exitCode);
}
