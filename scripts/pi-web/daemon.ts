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
import type { HerdrSocket, SubscriptionSpec } from "./herdr-socket.js";
import { ReplayRing } from "./http.js";
import type { AppDeps, ControlResult, Controls } from "./http.js";
import type { AnswerTarget } from "./keys.js";
import { abortRun } from "./abort.js";
import { deliverPrompt } from "./prompt.js";
import { createQuestionnaireBridge, pendingQuestionnaire } from "./questionnaire.js";
import type { PendingQuestionnaire, QuestionnaireBridge } from "./questionnaire.js";
import { createInjectQueue } from "./queue.js";
import type { BusyInfo } from "./queue.js";
import { classify } from "./sessions.js";
import { startSession } from "./start.js";
import { stopSession } from "./stop.js";
import { startServer } from "./server.js";
import { createTranscriptCache } from "./transcript-cache.js";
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
 * W13 (D10): the window in which a model/thinking switch must appear on the
 * transcript to be PROVEN. The switch is a slash command whose entry pi writes
 * with the turn's first record, so this is the prompt path's own bound plus the
 * late-turn-start slack `prompt.ts` already measures.
 */
export const SWITCH_PROOF_MS = 20_000;
/** Proof-poll cadence inside that window (the same cadence the questionnaire proof uses). */
export const SWITCH_PROOF_POLL_MS = 500;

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
	/**
	 * #6 (D6 fail-loud): the pane's questionnaire modal is latched DISABLED —
	 * a delivery went `unproven` and a blind re-send is the C6/C7/C1b corruption
	 * class. Rides the row so the UI can open the modal already disabled.
	 */
	modalDisabled: boolean;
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
		/**
		 * D6's two JSONL signals from ONE branch read per pane: `pending` (the
		 * unanswered `questionnaire` toolCall) and `modalDisabled` (the pane's
		 * bridge unproven-latch, #6 — reading it also evicts spent latches).
		 * Two separate effects would parse every transcript twice per request.
		 */
		questionnaireOf(paneId: string): Promise<{ pending: boolean; modalDisabled: boolean }>;
		busyInfo(paneId: string): BusyInfo;
		/** D1's alert observation, fired per pane (the caller makes it fire-and-forget). */
		observe(observation: PaneObservation): void;
	},
): Promise<{ panes: SessionRow[] }> {
	const owners = new Map<string, string>();
	for (const [ownerPane, children] of classify(panes, effects.metaFor).childrenByOwnerPane) {
		for (const child of children) owners.set(child.pane.paneId, ownerPane);
	}
	const rows: SessionRow[] = [];
	for (const pane of panes) {
		const q = await effects.questionnaireOf(pane.paneId);
		const ownerPane = owners.get(pane.paneId);
		rows.push({
			pane: pane.paneId,
			status: pane.status,
			label: pane.label ?? "",
			name: pane.name ?? "",
			cwd: pane.cwd ?? "",
			sessionPath: pane.sessionPath ?? "",
			pending: q.pending,
			modalDisabled: q.modalDisabled,
			busy: effects.busyInfo(pane.paneId),
			controls: allowedControls({ status: pane.status, pending: q.pending }),
			...(ownerPane === undefined ? {} : { ownerPane }),
		});
	}

	/**
	 * W5 (D1): the alert observation is PARENT-ROLLED-UP. Observing a child pane
	 * under the CHILD's id meant N children with an open question fired N alerts for
	 * one parent — the alert storm D1 exists to prevent — and the payload named a
	 * child the owner never sees in the bell. So: a child whose `ownerPane` is a row
	 * in this payload contributes its `pending` to the PARENT's observation and
	 * fires nothing of its own; an orphan (no live parent) alerts for itself, or a
	 * pending child question would be invisible.
	 */
	const byPane = new Map(rows.map((row) => [row.pane, row]));
	const rolled = new Map<string, PaneObservation>();
	const merge = (key: string, meta: { session: string; label: string; status: string }, pending: boolean, authoritative: boolean): void => {
		const existing = rolled.get(key);
		if (existing) {
			existing.pending = existing.pending || pending; // the parent's own question OR any child's
			// A child never rewrites the parent's metadata; the owner's own row does.
			if (authoritative) Object.assign(existing, meta);
			return;
		}
		rolled.set(key, { pane: key, ...meta, pending });
	};
	for (const row of rows) {
		const meta = { session: row.name || row.label, label: row.label, status: row.status };
		const parent = row.ownerPane === undefined ? undefined : byPane.get(row.ownerPane);
		// A child whose owner is a row in THIS payload rolls up: it fires nothing of
		// its own, and its `pending` lands on the parent's observation.
		const rollup = parent !== undefined && row.pane !== parent.pane;
		merge(rollup ? parent!.pane : row.pane, meta, row.pending, !rollup);
	}
	for (const observation of rolled.values()) effects.observe(observation);

	return { panes: rows };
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
export interface ServeSeams {
	/** The herdr transport (`herdr-socket`). Default: the real pipe/CLI socket. */
	socket?: HerdrSocket;
	/** The bind. Default: `server.ts`'s `startServer`. */
	startServer?: typeof startServer;
	/** Clocks for the control loops. Default: real time. */
	now?(): number;
	sleep?(ms: number): Promise<void>;
	/**
	 * The CLI verb arm (W13's proof loop needs a delivery to run at all). Default:
	 * `defaultCliCall`, the repo's herdr seam.
	 */
	cliCall?: typeof defaultCliCall;
}

/**
 * Injectable seams for the contract tests (the repo's standing pattern: pure
 * over injected effects). Every default is the real thing and `main()` passes
 * none. They exist because the bugs this wiring fixes passed a green suite by
 * injecting fake EFFECTS and never asserting the daemon's OWN herdr calls —
 * method names, param shapes, reply reads, and subscription specs are the
 * contract `docs/pi-web-herdr-protocol.md` §4 records, and the tests pin them.
 */
export function serve(context: { endpoint: HerdrEndpoint; log: (message: string) => void; seams?: ServeSeams }): ServeResult {
	const { endpoint, log } = context;
	const seams = context.seams ?? {};

	const parsed = loadConfig(configFile());
	for (const warning of parsed.warnings) log(warning);
	const config = parsed.config;

	// The token is root-equivalent: mint once at 0600, and never print it.
	const initialToken = readTokenFile(tokenFile());
	if (!initialToken) {
		try {
			writeTokenFile(tokenFile(), generateToken());
			log("auth: minted a new token (mode 0600)");
		} catch (err) {
			return { fatal: { reason: `cannot write the token file (${err instanceof Error ? err.name : "error"})` } };
		}
	}

	/**
	 * W4: the LIVE token, re-read per request — not closed over at startup.
	 *
	 * `pi-web token --rotate` writes a new file (docs/pi-web.md §3: "--rotate mints
	 * a new one and kills the old"), and a daemon holding the startup value kept
	 * accepting the stolen token until it was restarted — rotation was not a
	 * revocation. One small file read per request is the cost of that being true.
	 */
	const currentToken = (): string | null => readTokenFile(tokenFile());

	const enroll = enrollStoreForFiles({ tokenFile: tokenFile(), enrollCodesFile: enrollCodesFile() });
	const socket: HerdrSocket = seams.socket ?? createHerdrSocket(endpoint, { log });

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

	/**
	 * W7: one parsed transcript per session, invalidated by a tailer's growth — not
	 * a whole-file parse per request. The old read path parsed every pane's JSONL
	 * on every /api/sessions and the whole file again on every /api/transcript, on
	 * a 30 s poll, for files this repo measures at 32 MB (D9): a synchronous
	 * multi-MB parse on the event loop, blocking every other request behind it.
	 *
	 * A tailer per transcript path reports `append` / `rewrite`; each one invalidates
	 * the cached branch and fans an `append` SSE event out, so a growing transcript
	 * streams instead of appearing on the next reload.
	 */
	const transcripts = createTranscriptCache(
		{
			parse: (path) => activeBranch(parseTranscript(path)),
			log,
		},
		(growth) => {
			// Metadata only: the pane the transcript belongs to, never its text.
			const pane = snapshot.panes.find((p) => p.sessionPath === growth.path);
			if (!pane) return; // not a tracked pane (yet): nothing to fan out to
			publish("append", JSON.stringify({ pane: pane.paneId, kind: growth.kind }));
		},
	);

	/**
	 * #3 (D3/D5): keep the subscription set in step with the snapshot. There is
	 * no global status firehose — status subscriptions are PANE-SCOPED and
	 * REQUIRE `pane_id` (§3/§4.9) — so the daemon holds one
	 * `pane.agent_status_changed` per tracked pane, plus the global lifecycle
	 * types for discovery. `herdr-socket.subscribe` dedupes and re-handshakes
	 * only when the set grows, so calling this on every observation is cheap.
	 */
	const syncSubscriptions = (): void => {
		const specs: SubscriptionSpec[] = [
			{ type: "pane.created" },
			{ type: "pane.closed" },
			{ type: "pane.exited" },
			{ type: "pane.agent_detected" },
			...snapshot.panes.map((pane) => ({ type: "pane.agent_status_changed", pane_id: pane.paneId })),
		];
		const { rejected } = socket.subscribe(specs);
		for (const r of rejected) log(`subscription rejected: ${r.spec.type} — ${r.reason}`);
	};

	/**
	 * One snapshot observation: adopt it, re-sync the subscription set. A failed
	 * observation is not an empty world (D3) — the cache stays and `false`
	 * returns. No SSE publish here: the readers that poll (the D10 gate, the
	 * control loops' status reads) must not fan status events back onto the bus.
	 */
	const fetchSnapshot = async (): Promise<boolean> => {
		// #1: the method is `session.snapshot` (§4.1) — `readParentCount` already
		// spelled it. The old `"snapshot"` name errored on every call, so the
		// cache stayed empty forever: /api/sessions empty, every control
		// 409-refused, the watchdog counting zero parents.
		const next = snapshotFromReply(await socket.call("session.snapshot", {}));
		if (!next) return false;
		snapshot = next;
		syncSubscriptions();
		// W7: memory follows the snapshot — a transcript whose pane left the tree is
		// dropped (tailer stopped), so a long-lived daemon does not hold every
		// session it ever listed.
		transcripts.prune(
			snapshot.panes.map((pane) => pane.sessionPath).filter((path): path is string => typeof path === "string" && path !== ""),
		);
		return true;
	};

	/** fetchSnapshot + fan the tree's status out to SSE (the push-driven tree, D3). */
	const refresh = async (): Promise<void> => {
		if (!(await fetchSnapshot())) return;
		// W7: the cheap signal over every watched transcript. One `stat` per pane —
		// growth fires the `append` event even when no request is in flight.
		transcripts.poll();
		for (const pane of snapshot.panes) {
			publish("status", JSON.stringify({ pane: pane.paneId, status: pane.status, label: pane.label ?? "" }));
		}
	};

	const paneById = (paneId: string): SnapshotPane | undefined => snapshot.panes.find((p) => p.paneId === paneId);

	/**
	 * #4: a status read that consults herdr, never a cache that only changed on
	 * the last /api/sessions. The D10 gate calls `paneState` (which refreshes)
	 * before every control, and these reads keep the control loops (prompt's
	 * transition proof, stop's poll-exit) on herdr's live state.
	 */
	const statusOf = async (paneId: string): Promise<AgentStatus | "not_found"> => {
		await fetchSnapshot();
		return paneById(paneId)?.status ?? "not_found";
	};

	// #3: subscribe BEFORE start — `herdr-socket` opens the push connection only
	// when the maintained set is non-empty (§3: `start()` with zero specs opens
	// nothing, and `subscribe()` on a null connection never opens one). The
	// global lifecycle specs give discovery from t=0; the per-pane status specs
	// ride every observation. The initial fetch populates the cache so the
	// daemon is push-driven before the first client arrives.
	syncSubscriptions();
	socket.start();
	void refresh();

	/** The pane's session JSONL, as its active branch (the branch the UI renders). */
	const branchOf = async (paneId: string): Promise<readonly TranscriptEntry[]> => {
		const path = paneById(paneId)?.sessionPath;
		if (!path) return [];
		return transcripts.branch(path); // cached; re-parsed only when the tailer saw growth
	};

	/** D6: pending is the JSONL signal, and it rolls up to the parent (D1/D3). */
	const pendingQuestionnaireOf = async (paneId: string): Promise<PendingQuestionnaire | null> => pendingQuestionnaire(await branchOf(paneId));
	const pendingOf = async (paneId: string): Promise<boolean> => (await pendingQuestionnaireOf(paneId)) !== null;

	/**
	 * #6 (D6 fail-loud): ONE bridge per pane, keyed by the pending
	 * questionnaire's toolCallId. A fresh bridge per POST reset the
	 * modal-disabled latch every time, so a reload/re-render re-opened the
	 * modal and the second POST re-sent the key program — the blind retry
	 * C6/C7/C1b measured as corruption. Evict when the toolCallId changes (a
	 * NEW questionnaire earns a fresh latch) or pending clears (the spent
	 * questionnaire's latch is gone).
	 */
	const bridges = new Map<string, { bridge: QuestionnaireBridge; toolCallId: string | null }>();
	const registerBridge = (paneId: string, pending: PendingQuestionnaire | null): QuestionnaireBridge | null => {
		const existing = bridges.get(paneId);
		if (existing && (pending === null || existing.toolCallId !== pending.toolCallId)) bridges.delete(paneId);
		if (!pending) return null; // nothing to answer or cancel: no bridge to keep
		const kept = bridges.get(paneId);
		if (kept) return kept.bridge;
		const bridge = createQuestionnaireBridge(paneId, {
			call: (m, p) => socket.call(m, p),
			branch: () => branchOf(paneId),
			sleep: seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
			now: seams.now ?? Date.now,
			queue,
			log,
		});
		bridges.set(paneId, { bridge, toolCallId: pending.toolCallId });
		return bridge;
	};
	const bridgeFor = async (paneId: string): Promise<QuestionnaireBridge | null> => registerBridge(paneId, await pendingQuestionnaireOf(paneId));

	/**
	 * W13 (D10): a model/thinking switch is PROVEN from the transcript, not assumed
	 * from a delivered slash command. The design names the entries —
	 * `model_change` / `thinking_level_change` — and `lib/analytics.ts` types the
	 * first and records the second as `unknown` carrying the raw line, so the match
	 * reads both shapes.
	 *
	 * The delivery is the prompt loop's (its own proof: a new user entry or a status
	 * transition); this adds the SWITCH's proof on top. Unproven is reported, never
	 * retried — a second `/model` is a second switch, and the pane may have moved on.
	 */
	const verifiedSwitch = async (pane: string, command: string, what: string, matches: (entry: TranscriptEntry) => boolean): Promise<ControlResult> => {
		const known = new Set((await branchOf(pane)).map((entry) => entry.id ?? ""));
		const delivered = await controls.prompt(pane, command);
		if (!delivered.ok) return delivered;
		const deadline = (seams.now ?? Date.now)() + SWITCH_PROOF_MS;
		for (;;) {
			for (const entry of await branchOf(pane)) {
				if (entry.id !== undefined && known.has(entry.id)) continue; // an entry that was already there
				if (!matches(entry)) continue;
				return { ...delivered, proof: "transcript" };
			}
			if ((seams.now ?? Date.now)() >= deadline) break;
			await (seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(SWITCH_PROOF_POLL_MS);
		}
		log(`${what} switch on ${pane}: delivered but UNVERIFIED — no ${what} entry on the branch within ${SWITCH_PROOF_MS / 1000}s`);
		return { ...delivered, proof: "unverified", reason: `no ${what}_change entry appeared on the transcript within ${SWITCH_PROOF_MS / 1000}s — the switch may not have taken` };
	};

	const controls: Controls = {
		prompt: async (pane, text) => {
			const outcome = await deliverPrompt(pane, text, {
				call: (m, p) => socket.call(m, p),
				cliCall: seams.cliCall ?? defaultCliCall,
				status: statusOf, // #4: refreshed — a stale `idle` could pass the 409 gate mid-run
				branch: branchOf,
				sleep: seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
				now: seams.now ?? Date.now,
				queue,
				log,
			});
			return outcome.ok ? { ok: true, proof: outcome.proof } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		answer: async (pane, answers) => {
			// W2: the wire's `answers` is untyped all the way down to
			// `validateAnswers`, which reads `answers.length` — a non-array used to
			// throw out of the control. Guarded here as well as in http.ts, because
			// this seam is the daemon's, not the router's.
			if (!Array.isArray(answers)) return { ok: false, code: "bad-answers", reason: "answers must be an array of {option} | {other} targets" };
			// #6: the pane's ONE bridge — the unproven latch survives a second
			// POST, so a blind re-send of the key program can never fire.
			const bridge = await bridgeFor(pane);
			if (!bridge) return { ok: false, code: "no-questionnaire", reason: "no questionnaire is pending on the JSONL" };
			const outcome = await bridge.answer(answers as readonly AnswerTarget[]);
			return outcome.ok ? { ok: true, delivered: outcome.result } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		// #7 (D6's measured cancel verb): one `esc` → the widget submits
		// `cancelled:true`, proven the same way — behind its own confirm, and
		// NOT the stop pipeline, which would terminate a healthy session and
		// discard an in-flight turn to cancel one questionnaire. The D10 matrix
		// gates `cancel` on `pending` (http.ts routes it through the same gate).
		cancel: async (pane) => {
			const bridge = await bridgeFor(pane);
			if (!bridge) return { ok: false, code: "no-questionnaire", reason: "no questionnaire is pending on the JSONL" };
			const outcome = await bridge.cancel();
			return outcome.ok ? { ok: true, delivered: outcome.result } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		abort: async (pane) => {
			// W6: the D7 queue. `abortRun` already takes one and the daemon was not
			// passing it, so an abort's Esc could interleave with a prompt's 4-Enter
			// loop or a questionnaire key program on the same pane.
			const outcome = await abortRun(pane, { call: (m, p) => socket.call(m, p), branch: branchOf, log, queue });
			return outcome.ok ? { ok: true } : { ok: false, code: outcome.code, reason: outcome.reason };
		},
		// A model/thinking switch is a slash command through the SAME verified
		// delivery loop as a prompt — and D10 requires the SWITCH itself to be
		// proven from the transcript afterwards (W13), not merely delivered.
		setModel: async (pane, model) => verifiedSwitch(pane, `/model ${model}`, "model", (entry) => entry.kind === "model_change"),
		setThinking: async (pane, level) => verifiedSwitch(pane, `/thinking ${level}`, "thinking", (entry) => entry.kind === "unknown" && entry.line.includes("thinking_level_change")),
		startSession: async (project, cwd, firstPrompt) => {
			const outcome = await startSession(
				{ project, cwd, firstPrompt },
				{
					call: (m, p) => socket.call(m, p),
					start: async (name, paneId, argv, timeoutMs) => {
						// #2 (§4.4): the params are {name, kind, pane_id, args?,
						// timeout_ms?} — `kind:"pi"` is REQUIRED and the key is
						// `args`, NOT `argv`. And the reply is
						// {ok:true;result} | {ok:false;code;message} (herdr-socket)
						// — there is no `error` key, so reading one made every
						// failed start report SUCCESS: name-collision retries never
						// fired and cleanup never ran.
						const reply = await socket.call("agent.start", { name, kind: "pi", pane_id: paneId, args: argv, timeout_ms: timeoutMs });
						return reply.ok ? { ok: true, error: null } : { ok: false, error: reply.code };
					},
					agentSeen: async (paneId) => {
						// #2b: the stale snapshot cannot contain the pane this call
						// just created — always false meant cleanup could close a
						// pane that DID host an agent (D4: close only when no agent
						// was ever detected). Refresh, then ask herdr directly
						// (§4.5: `target` accepts the pane id).
						await fetchSnapshot();
						if (paneById(paneId)?.agentKind !== undefined) return true;
						const reply = await socket.call("agent.get", { target: paneId });
						return reply.ok;
					},
					prompt: async (paneId, text) => {
						const delivered = await controls.prompt(paneId, text);
						return delivered.ok ? { ok: true } : { ok: false, code: delivered.code };
					},
					close: async (paneId) => {
						// #2b: `pane.close` answers {type:"ok"} (§4.8) — an error
						// reply is an object too, so `!== undefined` read every
						// refusal as closed. Check `reply.ok`.
						const reply = await socket.call("pane.close", { pane_id: paneId });
						return reply.ok;
					},
					workspaceId: async () => {
						// #2b: `panes[0]` is an arbitrary pane, not the caller's.
						// The snapshot's `focused_workspace_id` (§4.1) is herdr's
						// own record of the caller's current workspace (D4:
						// tab.create targets the current workspace); refresh first
						// — focus moves.
						await fetchSnapshot();
						return snapshot.focusedWorkspaceId;
					},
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
					/**
					 * W1: the drain's absence PROOF. The snapshot's `agent_status` is a
					 * turn state — a `done` pane hosts a live agent — so it can never
					 * answer "is the process gone". §5: "absence is proven by a request's
					 * `agent_not_found` error code, not by a push", and §4.5: `agent.get`
					 * takes the pane id as `target`. So the two readings that could mean
					 * "exited" are cross-checked, and only herdr's own error promotes them
					 * to `not_found` — the one reading `stop.ts` closes on.
					 */
					status: async (id) => {
						const s = await statusOf(id);
						if (s !== "done" && s !== "unknown") return s;
						const reply = await socket.call("agent.get", { target: id });
						return !reply.ok && reply.code === "agent_not_found" ? "not_found" : s;
					},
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
					sleep: seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
					now: seams.now ?? Date.now,
					// W6: the drain holds the pane's lease, so a prompt's Enter loop or an
					// abort's Esc cannot interleave with its keystrokes.
					queue,
					log,
				},
			);
			return outcome.ok
				? { ok: true, stopped: outcome.stopped, paneClosed: outcome.paneClosed, stepsRun: outcome.stepsRun }
				: { ok: false, code: outcome.code ?? "stop-failed", reason: outcome.detail };
		},
	};

	// herdr's own events drive the SSE bus and the webhook's edge detection.
	// #3: these pushes only arrive because serve() subscribed before start() and
	// every observation re-syncs the set. Push names come on BOTH spellings (§5:
	// dotted `pane.agent_status_changed`; underscored `pane_agent_detected` /
	// `pane_exited` / `pane_closed`) — herdr-socket canonicalises them
	// (`normalizeEventName`, pinned in its suite) before this handler sees
	// them, so routing on the canonical name routes both; never match a literal
	// spelling. Any push is a state change: re-observe (which re-syncs the
	// subscription set inside).
	socket.onEvent((event) => {
		publish("herdr", JSON.stringify({ event: event.name, pane: typeof event.data.pane_id === "string" ? event.data.pane_id : "" }));
		void refresh();
	});

	const app: AppDeps = {
		// W4: re-read per request, so `pi-web token --rotate` revokes the old token
		// against a RUNNING daemon instead of waiting for a restart.
		token: currentToken,
		trust: config.trust,
		sessions: async () => {
			await refresh();
			// D3's attribution rides the payload: a child pane carries `ownerPane`
			// (the live parent's pane id) when its run record names one — read
			// through the run-dir's ONE parser, the seam sessions.ts expects.
			return buildSessionsPayload(snapshot.panes, {
				metaFor: runMetaFor,
				questionnaireOf: async (paneId) => {
					// ONE branch read per pane feeds both D6 signals (#6):
					// pending, and the bridge's unproven latch — registerBridge
					// evicts spent latches on the same read.
					const pending = await pendingQuestionnaireOf(paneId);
					const bridge = registerBridge(paneId, pending);
					return { pending: pending !== null, modalDisabled: bridge?.modalDisabled() ?? false };
				},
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
			// W7: the cached branch — a 32 MB transcript is not re-parsed per request.
			const branch = transcripts.branch(pane.sessionPath);
			return transcriptPayload(pane.sessionPath, branch, config.maxInitialEntries, await pendingOf(pane.paneId));
		},
		paneState: async (pane) => {
			// #4: refresh BEFORE consulting — the D10 gate must see herdr's live
			// state, not a cache that only changed on the last /api/sessions
			// (the old code refreshed only when the pane was MISSING, so a prompt
			// POST could pass the 409 gate on a stale `idle`, or be refused
			// after the turn had ended).
			await fetchSnapshot();
			const found = paneById(pane);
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

	const running = (seams.startServer ?? startServer)({ config, app, webRoot: webDistDir(), log });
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
				// W7: drop the tailers (watchers/poll timers) with the server.
				transcripts.stop();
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
