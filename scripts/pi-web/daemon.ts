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
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseTranscript } from "../../agent/extensions/lib/analytics.js";
import type { TranscriptEntry } from "../../agent/extensions/lib/analytics.js";
import { agentDir } from "../../agent/extensions/lib/layout.js";
import { readRunRecordFromDisk, runsDir } from "../../agent/extensions/subagent-herdr/rundir.js";
import type { RunRecord } from "../../agent/extensions/subagent-herdr/rundir.js";
import { enrollStoreForFiles, generateToken, readTokenFile, writeTokenFile } from "./auth.js";
import { activeBranch, capTail, compactionBoundaryIndex } from "./branch.js";
import { loadConfig, resolveBind } from "./config.js";

import { lockFilePath, resolveHerdrEndpoint } from "./endpoint.js";
import type { HerdrEndpoint } from "./endpoint.js";
import { scrubDaemonEnv } from "./env-scrub.js";
import { createHerdrSocket, defaultCliCall } from "./herdr-socket.js";
import { ReplayRing } from "./http.js";
import type { AppDeps, Controls } from "./http.js";
import type { AnswerTarget } from "./keys.js";
import { abortRun } from "./abort.js";
import { deliverPrompt } from "./prompt.js";
import { createQuestionnaireBridge, pendingQuestionnaire } from "./questionnaire.js";
import { createInjectQueue } from "./queue.js";
import type { BusyInfo } from "./queue.js";
import { classify } from "./sessions.js";
import { startSession } from "./start.js";
import { stopSession } from "./stop.js";
import { startServer } from "./server.js";
import { allowedControls } from "./state.js";
import type { ControlMatrix } from "./state.js";
import { createWebhook } from "./webhook.js";
import type { PaneObservation } from "./webhook.js";
import { GRACE_MS, acquireLock, createLifetimeWatch, parentCountOf, releaseLock } from "./lifecycle.js";
import type { LifetimeWatch } from "./lifecycle.js";
import type { AgentStatus, Snapshot, SnapshotPane } from "./snapshot.js";
import { configFile, enrollCodesFile, heartbeatFile, logFile, pidFile, stateDir, tokenFile } from "./paths.js";
import { snapshotFromReply } from "./snapshot.js";

/** What this daemon is running: `/healthz` (Phase F) and the log both report it. */
export const DAEMON_VERSION = "0.1.0";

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
	const parsed = loadConfig(configFile());
	// Load-safe: a missing or malformed file is defaults + warnings, never a
	// refusal (`config.ts`'s contract), so the report names the fallback.
	const configReport = parsed.warnings.length === 0 ? "parsed" : parsed.warnings.join("; ");

	// The bind decision, computed and printed — never applied. This is the line
	// that answers "would the daemon refuse to start, and why" (D2).
	const bind = resolveBind(parsed.config);
	const bindReport = bind.ok
		? `would bind ${bind.bind.tls ? "https" : "http"}://${bind.bind.hosts.join(", ")}:${bind.bind.port} (trust=${bind.bind.trust})`
		: `REFUSED [${bind.code}] ${bind.reason}${bind.firewallHint ? ` | elevated firewall step: ${bind.firewallHint}` : ""}`;

	// Token state, by existence only: the value is root-equivalent, so it is
	// never read into this report.
	const tokenReport = readTokenFile(tokenFile()) === null ? "not minted yet (the first serve mints one)" : "present (mode 0600)";
	const lines = [
		`pi-web ${DAEMON_VERSION} selftest`,
		`  runtime   ${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`}`,
		`  scrub     kept ${scrub.kept} vars; stripped ${scrub.stripped.length} (${scrub.stripped.join(", ") || "none"})`,
		`  endpoint  ${endpoint.kind === "pipe" ? `pipe ${endpoint.pipeName} (source: ${endpoint.source})` : "CLI verbs (no pipe evidence)"}`,
		`  config    ${configReport}`,
		`  auth      token ${tokenReport}; enrollment codes at ${enrollCodesFile()}`,
		`  lock      NOT touched: a selftest must be safe beside a live daemon`,
		`  bind      ${bindReport} — NOT bound: --selftest never opens a port`,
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

// ---------------------------------------------------------------------------
// Step 4: the server seam (Phase F) — `server.ts` binds here, after the lock
// ---------------------------------------------------------------------------

/**
 * What the seam reports: a bound server, or a **fatal** bind refusal. A refusal
 * is not a degraded start — D2's guard refusing `0.0.0.0` / a certless `lan-tls`
 * means the daemon must not run, and `main` exits nonzero with the reason (and
 * the firewall command, for the `lan-tls` case) in the log.
 */
export interface ServeResult {
	server?: DaemonServer;
	fatal?: { reason: string; firewallHint?: string };
}
/**
 * The SPA's source dir. The plan is explicit that the UI has **no build step**,
 * so `web/` is served as it is checked in (there is no `web/dist`).
 */
function webDistDir(): string {
	// `import.meta.url`, not Bun's `import.meta.dir`: the repo's tsc base types
	// `import.meta` as Node's, which has no `dir`.
	return fileURLToPath(new URL("web", import.meta.url));
}

// ---------------------------------------------------------------------------
// The HTTP payloads — the shapes `http.ts` serves and `web/` reads
// ---------------------------------------------------------------------------

/**
 * The `metaFor` seam `sessions.ts`'s `classify` expects: the run record for a
 * run id, read through the run-dir's ONE parser (`subagent-herdr/rundir.ts`) —
 * never a second meta.json reader. `undefined` (no dir, no record, an id that
 * fails the grammar) is the orphan arm, not an error.
 */
export function runMetaFor(runId: string): RunRecord | undefined {
	return readRunRecordFromDisk(runsDir(agentDir()), runId);
}

/** One `/api/sessions` row — the shape `web/assets/view-model.js`'s `groupSessions` reads. */
export interface SessionRow {
	pane: string;
	status: AgentStatus;
	label: string;
	name: string;
	cwd: string;
	sessionPath: string;
	pending: boolean;
	busy: BusyInfo;
	controls: ControlMatrix;
	/** D3: the LIVE parent's pane id — present on child rows only. */
	ownerPane?: string;
}

/**
 * The `/api/sessions` payload: one row per snapshot pane, in snapshot order —
 * the `{panes}` envelope the UI reads, unchanged. What the rows carry is D3's
 * attribution: a child pane whose run record names a LIVE parent carries
 * `ownerPane` (the parent's pane id), so the UI nests by the real ownership
 * hierarchy instead of falling back to a cwd match. The rule is `sessions.ts`'s
 * `classify`; this only supplies its `metaFor` seam and spreads the verdict
 * onto the rows. A child whose owner is not a live parent carries no
 * `ownerPane`: D3's "orphans, never top level" is the server's to enforce, and
 * a stale pointer would only mislead the UI's attribution order.
 *
 * Pure over injected effects — no socket, no queue, no webhook of its own —
 * so the suite pins the payload shape without a live herdr.
 */
export async function buildSessionsPayload(
	panes: readonly SnapshotPane[],
	effects: {
		metaFor(runId: string): RunRecord | undefined;
		pendingOf(paneId: string): Promise<boolean>;
		busyInfo(paneId: string): BusyInfo;
		/** D1's alert observation, fired per pane (the caller makes it fire-and-forget). */
		observe(observation: PaneObservation): void;
	},
): Promise<{ panes: SessionRow[] }> {
	const owners = new Map<string, string>();
	for (const [ownerPane, children] of classify(panes, effects.metaFor).childrenByOwnerPane) {
		for (const child of children) owners.set(child.pane.paneId, ownerPane);
	}
	return {
		panes: await Promise.all(
			panes.map(async (pane) => {
				const pending = await effects.pendingOf(pane.paneId);
				effects.observe({ pane: pane.paneId, session: pane.name ?? pane.label ?? "", label: pane.label ?? "", status: pane.status, pending });
				const ownerPane = owners.get(pane.paneId);
				return {
					pane: pane.paneId,
					status: pane.status,
					label: pane.label ?? "",
					name: pane.name ?? "",
					cwd: pane.cwd ?? "",
					sessionPath: pane.sessionPath ?? "",
					pending,
					busy: effects.busyInfo(pane.paneId),
					controls: allowedControls({ status: pane.status, pending }),
					...(ownerPane === undefined ? {} : { ownerPane }),
				};
			}),
		),
	};
}

/**
 * The `/api/transcript` payload for one pane's active branch (D9).
 *
 * `entries` is the capped slice the UI renders and `compaction` is the
 * boundary `web/assets/view-model.js`'s `boundaryFor` consumes — the two must
 * address the SAME array, so the boundary is computed on the capped slice
 * first: when the cap kept the last compaction, `compaction` is its index
 * within `entries`, and `boundaryFor`'s trust path fires on it directly.
 *
 * When the cap cut the marker out of the slice, the uncapped computation is
 * the only one that can still answer "did this branch compact at all" — and
 * that answer must be taken BEFORE capping, because `capTail` discards the
 * head (branch.ts: a capped payload can cut the boundary out of the slice).
 * The uncapped index (>= 0) then rides along as exactly the signal
 * `boundaryFor` reads as `beforeWindow` — "compacted earlier, outside the
 * loaded payload" — where -1 would mean "never compacted" and silently drop
 * the boundary. It can never be mistaken for a slice index: the uncapped
 * boundary is the LAST compaction, so the slice position it names holds a
 * later entry, never a compaction — the trust check fails and the scan
 * decides. -1 only when the branch never compacted.
 */
export function transcriptPayload(
	sessionPath: string,
	branch: readonly TranscriptEntry[],
	maxInitialEntries: number,
	pending: boolean,
): { session: string; entries: TranscriptEntry[]; compaction: number; pending: boolean } {
	const entries = capTail(branch, maxInitialEntries);
	const inSlice = compactionBoundaryIndex(entries);
	return { session: sessionPath, entries, compaction: inSlice >= 0 ? inSlice : compactionBoundaryIndex(branch), pending };
}

/**
 * Build the Phase F server from the modules that own each rule, and bind it.
 * This is wiring only: config from `config.ts`, the token and enrollment codes
 * from `auth.ts`, the control×state gate from `state.ts` (through `http.ts`),
 * the queue from `queue.ts`, the alert from `webhook.ts`, the transport from
 * `herdr-socket.ts`.
 *
 * Every effect below is the seam a control module already defines; none of them
 * invents a verb. Transcript reads are the repo's own `parseTranscript` +
 * `activeBranch`, and the questionnaire signal is JSONL-primary (D6) — never the
 * `blocked` status, which is dead in the field (0/20).
 */
export function serve(context: { endpoint: HerdrEndpoint; log: (message: string) => void }): ServeResult {
	const { endpoint, log } = context;

	const parsed = loadConfig(configFile());
	for (const warning of parsed.warnings) log(warning);
	const config = parsed.config;

	// The token is root-equivalent: mint once at 0600, and never print it.
	let token = readTokenFile(tokenFile());
	if (!token) {
		token = generateToken();
		try {
			writeTokenFile(tokenFile(), token);
			log("auth: minted a new token (mode 0600)");
		} catch (err) {
			return { fatal: { reason: `cannot write the token file (${err instanceof Error ? err.name : "error"})` } };
		}
	}

	const enroll = enrollStoreForFiles({ tokenFile: tokenFile(), enrollCodesFile: enrollCodesFile() });
	const socket = createHerdrSocket(endpoint, { log });
	socket.start();

	// D7: one queue per daemon; every mutating keystroke runs under its lease.
	const queue = createInjectQueue({
		now: Date.now,
		// The payload is the caller's thunk: the queue arbitrates ORDER, the
		// control module owns the delivery.
		send: (cmd) => (cmd.payload as (() => void) | undefined)?.(),
		log,
	});

	// The SSE bus. One id per event, assigned here at the publisher (fan-out
	// must not re-push the ring per client, or one event gets N ids).
	const ring = new ReplayRing(200);
	const clients = new Set<(event: string, data: string, id: number) => void>();
	const publish = (event: string, data: string): number => {
		const id = ring.push(event, data);
		for (const client of clients) client(event, data, id);
		return id;
	};

	const webhook = createWebhook(config.webhook, {
		fetch: (url, init) => fetch(url, init),
		now: Date.now,
		sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
		log,
	});

	// The snapshot cache: the source for `paneState`, the session list, and the
	// session-path lookup the transcript route needs.
	let snapshot: Snapshot = { panes: [] };
	const refresh = async (): Promise<void> => {
		const next = snapshotFromReply(await socket.call("snapshot", {}));
		if (!next) return; // a failed observation is not an empty world (D3)
		snapshot = next;
		for (const pane of next.panes) {
			publish("status", JSON.stringify({ pane: pane.paneId, status: pane.status, label: pane.label ?? "" }));
		}
	};
	const paneById = (paneId: string): SnapshotPane | undefined => snapshot.panes.find((p) => p.paneId === paneId);

	/** The pane's session JSONL, as its active branch (the branch the UI renders). */
	const branchOf = async (paneId: string): Promise<readonly TranscriptEntry[]> => {
		const path = paneById(paneId)?.sessionPath;
		if (!path) return [];
		try {
			return activeBranch(parseTranscript(path));
		} catch {
			return []; // unreadable transcript: no evidence, not an error to the caller
		}
	};

	/** D6: pending is the JSONL signal, and it rolls up to the parent (D1/D3). */
	const pendingOf = async (paneId: string): Promise<boolean> => (await pendingQuestionnaire(await branchOf(paneId))) !== null;

	const controls: Controls = {
		prompt: async (pane, text) => {
			const outcome = await deliverPrompt(pane, text, {
				call: (m, p) => socket.call(m, p),
				cliCall: defaultCliCall,
				status: async (id) => paneById(id)?.status ?? "not_found",
				branch: branchOf,
				sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
				now: Date.now,
				queue,
				log,
			});
			return outcome.ok ? { ok: true, proof: outcome.proof } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		answer: async (pane, answers) => {
			const bridge = createQuestionnaireBridge(pane, {
				call: (m, p) => socket.call(m, p),
				branch: () => branchOf(pane),
				sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
				now: Date.now,
				queue,
				log,
			});
			const outcome = await bridge.answer(answers as readonly AnswerTarget[]);
			return outcome.ok ? { ok: true, delivered: outcome.result } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		abort: async (pane) => {
			const outcome = await abortRun(pane, { call: (m, p) => socket.call(m, p), branch: branchOf, log });
			return outcome.ok ? { ok: true } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		// A model/thinking switch is a slash command through the SAME verified
		// delivery loop as a prompt (D10: verified from the transcript afterwards).
		setModel: async (pane, model) => controls.prompt(pane, `/model ${model}`),
		setThinking: async (pane, level) => controls.prompt(pane, `/thinking ${level}`),
		startSession: async (project, cwd, firstPrompt) => {
			const outcome = await startSession(
				{ project, cwd, firstPrompt },
				{
					call: (m, p) => socket.call(m, p),
					start: async (name, paneId, argv, timeoutMs) => {
						const reply = await socket.call("agent.start", { name, pane_id: paneId, argv, timeout_ms: timeoutMs });
						return { ok: !("error" in reply), error: "error" in reply ? String(reply.error) : null };
					},
					agentSeen: async (paneId) => (await paneById(paneId)?.agentKind) !== undefined,
					prompt: async (paneId, text) => {
						const delivered = await controls.prompt(paneId, text);
						return delivered.ok ? { ok: true } : { ok: false, code: delivered.code };
					},
					close: async (paneId) => (await socket.call("pane.close", { pane_id: paneId })) !== undefined,
					workspaceId: async () => paneById(snapshot.panes[0]?.paneId ?? "")?.workspaceId,
					random: Math.random,
					log,
				},
			);
			return outcome.ok ? { ok: true, pane: outcome.paneId, name: outcome.name } : { ok: false, code: outcome.code, reason: outcome.detail };
		},
		stopSession: async (pane, opts) => {
			const outcome = await stopSession(
				pane,
				{ confirmed: opts.confirmed, force: opts.force },
				{
					call: (m, p) => socket.call(m, p),
					status: async (id) => paneById(id)?.status ?? "not_found",
					pending: pendingOf,
					readLastLine: async (id) => {
						const path = paneById(id)?.sessionPath;
						if (!path) return null;
						try {
							const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "");
							return lines.at(-1) ?? null;
						} catch {
							return null;
						}
					},
					sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
					now: Date.now,
					log,
				},
			);
			return outcome.ok
				? { ok: true, stopped: outcome.stopped, paneClosed: outcome.paneClosed, stepsRun: outcome.stepsRun }
				: { ok: false, code: outcome.code ?? "stop-failed", reason: outcome.detail };
		},
	};

	// herdr's own events drive the SSE bus and the webhook's edge detection.
	socket.onEvent((event) => {
		publish("herdr", JSON.stringify({ event: event.name, pane: typeof event.data.pane_id === "string" ? event.data.pane_id : "" }));
		void refresh();
	});

	const app: AppDeps = {
		token: () => token,
		trust: config.trust,
		sessions: async () => {
			await refresh();
			// D3's attribution rides the payload: a child pane carries `ownerPane`
			// (the live parent's pane id) when its run record names one — read
			// through the run-dir's ONE parser, the seam sessions.ts expects.
			return buildSessionsPayload(snapshot.panes, {
				metaFor: runMetaFor,
				pendingOf,
				busyInfo: (paneId) => queue.busyInfo(paneId),
				observe: (observation) => {
					// D1's alert: the observation the webhook keys on, parent-rolled-up.
					void webhook.observe(observation);
				},
			});
		},
		transcript: async (session) => {
			const pane = snapshot.panes.find((p) => p.paneId === session || p.name === session || p.sessionPath === session);
			if (!pane?.sessionPath) return { error: "not-found", session };
			const branch = activeBranch(parseTranscript(pane.sessionPath));
			return transcriptPayload(pane.sessionPath, branch, config.maxInitialEntries, await pendingOf(pane.paneId));
		},
		paneState: async (pane) => {
			const found = paneById(pane) ?? (await refresh().then(() => paneById(pane)));
			return { status: found?.status ?? "unknown", pending: await pendingOf(pane) };
		},
		controls,
		events: { subscribe: (cb) => (clients.add(cb), () => clients.delete(cb)), ring },
		exchangeCode: (code) => {
			const result = enroll.consume(code);
			return result.ok ? { ok: true } : { ok: false, reason: "reason" in result ? String(result.reason) : "invalid code" };
		},
		health: () => ({ daemonVersion: DAEMON_VERSION, webhookFailures: webhook.failures() }),
		log,
	};

	const running = startServer({ config, app, webRoot: webDistDir(), log });
	// `RunningServer` has no `ok` member, so the presence of one IS the refusal.
	if ("ok" in running) {
		socket.close();
		return { fatal: { reason: running.reason, firewallHint: running.firewallHint } };
	}
	log(`web: ${running.url}`);
	return {
		server: {
			close: () => {
				running.close();
				socket.close();
			},
		},
	};
}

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

	// 4. PHASE-F SEAM — the server binds here, after the lock is owned.
	const served = serve({ endpoint, log });
	if (served.fatal) {
		// D2: a bind refusal is not a degraded start. Refuse, say why, and leave
		// the lock honest for the next launcher check.
		log(`web: refusing to start — ${served.fatal.reason}`);
		if (served.fatal.firewallHint) log(`web: to serve on a LAN, run elevated: ${served.fatal.firewallHint}`);
		dropLock();
		return { stay: false, exitCode: 2 };
	}
	let server: DaemonServer | undefined = served.server;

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
