/**
 * The shared per-host tunnel registry: install, tunnels, reconnect, ops.
 *
 * One pi process holds one tunnel per configured host (N hosts = N ssh
 * children = N independent agents); every piece of pi-remote reaches a host
 * through {@link opsFor}, which is the single policy gate: refusal and
 * down-tunnel checks first, then `mapPath` on every path argument — remote
 * paths ride the tunnel, agent-dir/project-`.pi` paths run on local
 * `node:fs`, anything else throws the loud mapPath error. The one carve-out
 * is `readdir`, which takes an already-classified `LsPath` (see
 * `resolveLsPath`) and matches on its kind directly, never through `mapPath`.
 * path that falls back to local when the remote is unreachable (Global
 * Constraint: no silent local fallback, ever).
 *
 * The ControlMaster is machine-scoped (rev 5): `ControlMaster=auto` joins
 * the master another pi process (or a subagent child) already opened, and
 * **no process ever `ssh -O exit`s it** — `stopAll` sends stdin EOF to its
 * own serve children and stops; idle masters expire on `ControlPersist=1800`
 * (a sibling may still be riding the same master).
 *
 * A mux-UNsupported ssh (measured Windows OpenSSH 9.5p2: ANY ControlMaster
 * use exits non-zero with "getsockname failed: Not a socket") is detected on the first
 * probe (`muxUnsupported`): every ssh call of the process then runs DIRECT —
 * no ControlMaster/ControlPath/ControlPersist (`muxDisabled`).
 *
 * Failure isolation (Review Focus 3): a serve channel dying rejects only
 * that host's in-flight requests with the exact
 * `tunnel unavailable for host "<h>": <detail>` grammar, marks that host
 * down, and respawns it with exponential backoff (1 s doubling, 30 s cap);
 * other hosts and the untouched local tools keep working.
 *
 * `lib/` imports no pi package: `spawn` is injected (the on-halt
 * `HaltEffects` pattern), which is also what makes this module testable
 * without ssh, cargo, or a network.
 *
 * @module extensions/lib/remote-tunnel
 */

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, type Dirent } from "node:fs";
import { access as fsAccess, mkdir as fsMkdir, readFile as fsReadFile, readdir as fsReaddir, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";

import { agentDir } from "./layout.js";
import {
	AGENT_VERSION,
	PROTOCOL_VERSION,
	EXPECTED_VERSION_LINE,
	MAX_DATA_BYTES,
	MAX_FRAME_BYTES,
	MAX_SINGLE_FRAME_BYTES,
	createFrameReader,
	decodeB64,
	encodeB64,
	encodeFrame,
	exitCodeForSignal,
	type DoneFrame,
	type ErrorFrame,
	type FindResult,
	type Frame,
	type ReaddirEntry,
	type GrepResult,
	type RemoteExecResult,
	type RemoteOps,
	type RequestFrame,
	type ResponseFrame,
	type ResultFrame,
	type ToolInfoLike,
} from "./remote-protocol.js";
import {
	TUNNEL_STATES_SCHEMA_VERSION,
	tunnelStatesDir,
	writeStatesFile,
	type TunnelStateName,
} from "./tunnel-states.js";
import { currentEnv } from "./remote-env.js";
import {
	REMOTE_BINARY,
	checkOwnership,
	askpassEnv,
	controlPathFor,
	isLocalBinaryStale,
	mapPath,
	pendingRemoteTargetCwd,
	pushCommandFor,
	readRemoteConfig,
	resolveHost,
	sshArgs,
	versionLineMatches,
	type ConfigProblem,
	type OwnershipReport,
	type RemoteConfig,
	type RemoteHostConfig,
} from "./remote-config.js";

/** The names remote mode must own (Task 9 registers them, Task 11 owns the edit trio). */
export const OWNED_NAMES: readonly string[] = [
	"bash",
	"write",
	"grep",
	"find",
	"ls",
	"read",
	"edit",
	"undo_last_edit",
];

/** The per-host state a status line renders. */
export interface TunnelState {
	name: string;
	remote: string;
	/** The agent's live cwd — a DISPLAY mirror (the mirror's master is `t.cwd`). */
	cwd?: string;
	state: TunnelStateName;
	detail?: string;
	version?: string;
}
const TARGET_TRIPLE = "x86_64-unknown-linux-musl";
const PING_TIMEOUT_MS = 30_000;
/** Bound on one fs/search op frame: a hung agent must not wedge the session (W11). */
const OP_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 900_000;
/** Local-exception walks are bounded — pi's own config dirs are small. */
const MAX_LOCAL_WALK_FILES = 20_000;

type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** Injected effects (the test seam; production wires node:child_process + paths). */
export interface TunnelDeps {
	spawn: SpawnFn;
	controlPathFor: (host: RemoteHostConfig) => string;
	cwd: string;
	rustDir: string;
	binFile: string;
	logFile: string | undefined;
	/** Where the cross-session states file goes; `undefined` (the default) publishes nothing, like `logFile`. */
	statesDir: string | undefined;
}

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DEPS: TunnelDeps = {
	spawn: (command, args, options) => nodeSpawn(command, args, options),
	controlPathFor,
	cwd: process.cwd(),
	rustDir: path.join(LIB_DIR, "..", "pi-remote", "rust"),
	binFile: path.join(LIB_DIR, "..", "pi-remote", "bin", "pi-remote-agent"),
	logFile: undefined,
	statesDir: undefined,
};

let deps: TunnelDeps = DEFAULT_DEPS;
let configCache: ConfigProblem | undefined;
let refusal: string | undefined;
let stateListener: ((s: TunnelState) => void) | undefined;

/** The mux-unsupported flag: once a probe proves the ssh binary cannot do ControlMaster (measured Windows OpenSSH 9.5p2 — exit 127 "getsockname failed: Not a socket"), every ssh call of this process runs DIRECT. Reset by `setTunnelDepsForTesting`. */
let muxDisabled = false;

/**
 * The discovery-only allowance (Task 2): a per-host active set of normalized
 * exact paths, plus exact ancestor `.agents/skills` roots for directory
 * enumeration only. Transient by construction — `withRemoteDiscoveryAllowance`
 * installs one entry (in an AsyncLocalStorage slot) and an allowance never
 * becomes part of the committed `remoteAllowedRoots`; `buildOps.gate`
 * consults it only before falling through to `mapPath`, and only for
 * read/probe ops — never for mutating ops.
 */
interface DiscoveryAllowance {
	exact: Set<string>;
	skillRoots: Set<string>;
}
const discoveryAllowanceSlot = new AsyncLocalStorage<Map<string, DiscoveryAllowance>>();

export async function withRemoteDiscoveryAllowance<T>(
	host: string,
	input: { exact: readonly string[]; skillRoots?: readonly string[] },
	fn: (allowExact: (path: string) => void) => Promise<T>,
): Promise<T> {
	const allowance: DiscoveryAllowance = { exact: new Set(), skillRoots: new Set() };
	for (const p of input.exact) allowance.exact.add(path.posix.normalize(p));
	for (const root of input.skillRoots ?? []) allowance.skillRoots.add(path.posix.normalize(root));
	const allowExact = (p: string): void => {
		allowance.exact.add(path.posix.normalize(p));
	};
	// An AsyncLocalStorage slot (per-host map, copied on entry): concurrent
	// and nested allowances each carry their own set through every await,
	// so one call's exit never restores over another call's allowance.
	const next = new Map(discoveryAllowanceSlot.getStore());
	next.set(host, allowance);
	return discoveryAllowanceSlot.run(next, () => fn(allowExact));
}
/** A request without its id — the shape `request()` stamps and writes. */
type RequestSpec =
	| { op: "ping" }
	| { op: "exec"; command: string; cwd: string; timeoutSec?: number }
	| { op: "read_file"; path: string }
	| { op: "write_file"; path: string; data: string; size?: number; mode?: number }
	| { op: "mkdir"; path: string }
	| { op: "access"; path: string }
	| { op: "mime"; path: string }
	| { op: "stat"; path: string }
	| { op: "grep"; pattern: string; path: string; glob?: string | null; ignoreCase: boolean; literal: boolean; context: number; limit: number }
	| { op: "find"; pattern: string; path: string; limit: number }
	| { op: "readdir"; path: string }
	| { op: "cwd"; set?: string };

interface Pending {
	resolve: (frame: ResponseFrame) => void;
	reject: (err: Error) => void;
	onData?: (b: Buffer) => void;
	onStderr?: (b: Buffer) => void;
}

interface HostTunnel {
	host: RemoteHostConfig;
	current: TunnelState;
	child?: ChildProcess;
	reader: (chunk: Buffer) => Frame[];
	nextId: number;
	pending: Map<number, Pending>;
	attempt: number;
	timer?: ReturnType<typeof setTimeout>;
	timerGeneration?: number;
	stopping: boolean;
	generation: number;
	installing?: Promise<void>;
	/** The agent's live cwd — the mirror's master (T5): replay on reconnect. */
	cwd?: string;
	/** The agent's home (the ping's answer): the `~` fallback for trackCwd. */
	home?: string;
}

const tunnels = new Map<string, HostTunnel>();

/**
 * Replace injected deps (paths, cwd, spawn) — the test seam named in
 * `lib/remote-tunnel.test.ts`. Passing `undefined` restores the defaults.
 * Resets the cached config, the registry, and any in-flight state. Not for
 * production use.
 */
export function setTunnelDepsForTesting(next: Partial<TunnelDeps> | undefined): void {
	deps = next ? { ...deps, ...next } : DEFAULT_DEPS;
	configCache = undefined;
	refusal = undefined;
	buildPromise = undefined;
	stateListener = undefined;
	muxDisabled = false;
	for (const t of tunnels.values()) {
		t.stopping = true;
		clearReconnect(t);
	}
	tunnels.clear();
}

function cachedConfig(): ConfigProblem {
	if (!configCache) configCache = readRemoteConfig(deps.cwd);
	return configCache;
}

/** The parsed config; `undefined` ⇒ every piece of pi-remote is inert. */
export function remoteConfig(): RemoteConfig | undefined {
	return cachedConfig().config;
}

/** The config problem, if the `remoteAgent` key is malformed. */
export function configProblem(): string | undefined {
	return cachedConfig().problem;
}

export function hostNames(): string[] {
	const cfg = remoteConfig();
	return cfg ? Object.keys(cfg.hosts) : [];
}

/** The primary host name; "" when unconfigured (on-halt composes this without a config check). */
export function primaryHostName(): string {
	return remoteConfig()?.default ?? "";
}

/** Every host's live cwd from the mirror (T5): the prompt/status display + the trackCwd base. */
export function remoteCwds(): Record<string, string | undefined> {
	const cfg = remoteConfig();
	if (!cfg) return {};
	const out: Record<string, string | undefined> = {};
	for (const h of Object.values(cfg.hosts)) out[h.name] = tunnels.get(h.name)?.cwd;
	return out;
}

/** One host's live cwd from the mirror (T5); `undefined` when not established. */
export function remoteCwdOf(name: string): string | undefined {
	return tunnels.get(name)?.cwd;
}

/** One host's agent home (the ping's answer, T5): trackCwd's `~` fallback (T7). */
export function remoteHomeOf(name: string): string | undefined {
	return tunnels.get(name)?.home;
}

export function refusalReason(): string | undefined {
	return refusal;
}

/** Configured and not refused — the gate Task 9 checks before routing. */
export function isRemoteActive(): boolean {
	return remoteConfig() !== undefined && refusal === undefined;
}

/**
 * One transition, in the order that matters: publish FIRST, then tell the
 * listener. `stateListener` (pi-remote/index.ts's `onState`) re-emits
 * TUNNEL_STATE_EVENT synchronously and the kanban handler reads the file, so
 * the listener must see THIS transition's snapshot — the previous order left it
 * one transition behind and the board always repainted a stale row.
 */
function notify(t: HostTunnel): void {
	publishStates();
	stateListener?.({ ...t.current });
}

/**
 * The cross-session states file: the whole registry, written on EVERY
 * transition — and on every cwd refresh (a setCwd/get, W5): the reader is
 * another pi process (the kanban board), and the file is the only channel
 * between them.
 *
 * `notify` is the funnel every transition passes through (`stateListener` is a
 * single slot, so `pi-remote/index.ts`'s `onState` cannot be it). A publish
 * failure is swallowed: a write that cannot land must not fail a tunnel — the
 * board shows the last file it could read and the next transition tries again.
 */
function publishStates(): void {
	const dir = deps.statesDir;
	if (dir === undefined) return;
	try {
		writeStatesFile(dir, {
			schemaVersion: TUNNEL_STATES_SCHEMA_VERSION,
			pid: process.pid,
			writtenAt: new Date().toISOString(),
			// The writer's environment (schema v3): the reader's (here) mark source —
			// the board marks the host a live session works in.
			env: currentEnv(),
			states: tunnelStates(),
		});
	} catch {
		// best effort, like `appendLog`
	}
}

/**
 * Republish the states file WITHOUT a transition (W2): the environment switch
 * moves the slot AFTER a cwd refresh already published — the readiness gate's
 * `opsFor(name).cwd()` runs before `setEnv` — so the file's `env` (the (here)
 * mark's source) would ride the NEXT publish, one switch stale, and the board
 * would show the previous environment's mark until the session next refreshed
 * a cwd. This writes the snapshot under the NEW environment the moment the
 * slot moves.
 */
export function republishStates(): void {
	publishStates();
}

function setState(t: HostTunnel, state: TunnelState["state"], extra?: { detail?: string; version?: string }): void {
	t.current = { ...t.current, state, ...extra };
	// A recovery clears the failure detail — unless the transition CARRIES one
	// (W3: a ready tunnel whose cwd replay was refused keeps the refusal visible).
	if (state === "ready" && extra?.detail === undefined) t.current.detail = undefined;
	notify(t);
}

/**
 * The mirror update every successful cwd op goes through. W4: a replay refusal
 * names a cwd that no longer exists once a cwd op re-establishes the mirror, so
 * the stale detail must not survive the remedy it recommended. W5: `notify`
 * publishes the move, so the states FILE (the board's only channel from another
 * process) carries it before the next state transition.
 */
function mirrorCwd(t: HostTunnel, cwd: string): string {
	t.cwd = cwd;
	if (t.current.detail?.startsWith("cwd replay refused")) t.current.detail = undefined;
	notify(t);
	return cwd;
}

/** A snapshot of every configured host's tunnel state. */
export function tunnelStates(): TunnelState[] {
	const cfg = remoteConfig();
	if (!cfg) return [];
	return Object.values(cfg.hosts).map((h) => {
		const t = tunnels.get(h.name);
		const base = t?.current ?? idleState(h);
		// The live mirror (`t.cwd`) is the master of the display cwd — the
		// TunnelState.cwd doc. `current.cwd` carries the seed until a cwd is
		// established, so a non-empty `t.cwd` wins HERE: the status line, the
		// states file (→ the board's merged row) and W6's effectiveCwd all read
		// this snapshot, and a list-shaped config seeds nothing — without the
		// merge the board row reads as the LOCAL cwd even after a cd moved the
		// agent (measured: current.cwd stayed undefined while remoteCwdOf moved).
		return t?.cwd ? { ...base, cwd: t.cwd } : base;
	});
}

function idleState(h: RemoteHostConfig): TunnelState {
	return { name: h.name, remote: h.target, cwd: remoteConfig()?.seedCwds?.[h.name] ?? undefined, state: "idle" };
}

/**
 * The descendant-inherit seed (plan decision 3): `PI_REMOTE_CWD` is the parent
 * pi's published cwd map (host name → cwd). A child process seeds its tunnel
 * from it, so the connect REPLAYS the parent's cwd into the child's fresh
 * agent instead of adopting the launch dir. Only descendants ever see the
 * variable (the parent publishes it into its own process env, and children
 * inherit it); a top-level pi without it seeds nothing. A malformed map or an
 * empty entry seeds nothing — the adopt decides.
 */
function inheritedCwd(name: string): string | undefined {
	const raw = process.env.PI_REMOTE_CWD;
	if (!raw) return undefined;
	try {
		const map = JSON.parse(raw) as Record<string, unknown>;
		const cwd = map[name];
		return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
	} catch {
		return undefined;
	}
}

function ensureTunnel(h: RemoteHostConfig): HostTunnel {
	let t = tunnels.get(h.name);
	if (!t) {
		// Seed the cwd from the legacy map's remoteCwd (decision 1: MIGRATE) —
		// the T5 adopt/replay lands on top of this.
		t = {
			host: h,
			current: idleState(h),
			reader: createFrameReader(),
			nextId: 0,
			pending: new Map(),
			attempt: 0,
			stopping: false,
			generation: 0,
			// Seed order: the descendant-inherit env (decision 3) beats the legacy
			// map's seed (decision 1); neither beats the adopt — a child that sees
			// no PI_REMOTE_CWD entry seeds nothing and adopts the launch dir.
			cwd: inheritedCwd(h.name) ?? remoteConfig()?.seedCwds?.[h.name] ?? "",
		};
		tunnels.set(h.name, t);
	}
	return t;
}

function invalidateInstall(t: HostTunnel): void {
	t.generation++;
	t.installing = undefined;
	clearReconnect(t);
}

function assertInstallCurrent(t: HostTunnel, generation: number): void {
	if (t.generation !== generation || t.stopping || refusal !== undefined) {
		throw new Error("install cancelled");
	}
}

/**
 * Record the ownership refusal (Task 9's self-check). While set,
 * `opsFor` throws for every host — a partial remote mode is the failure
 * the probe note calls fatal, so the refusal outranks even a ready tunnel.
 */
export function setRefusal(reason: string | undefined): void {
	refusal = reason;
	if (reason !== undefined) {
		for (const t of tunnels.values()) {
			invalidateInstall(t);
			const child = t.child;
			t.child = undefined;
			try { child?.stdin?.end(); } catch {}
			const err = new Error(tunnelUnavailable(t.host.name, reason));
			for (const p of t.pending.values()) p.reject(err);
			t.pending.clear();
			clearReconnect(t);
		}
	}
	const cfg = remoteConfig();
	if (cfg && reason !== undefined) {
		for (const h of Object.values(cfg.hosts)) {
			const t = ensureTunnel(h);
			setState(t, "refused", { detail: reason });
		}
	}
}

/** The exact failure-isolation grammar (Review Focus 3). */
export function tunnelUnavailable(hostName: string, detail: string): string {
	return `tunnel unavailable for host "${hostName}": ${detail}`;
}

function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Append one line to the pi-remote log (`agent/logs/pi-remote.log`, or the
 * injected `logFile`): the tunnel's own diagnostics, plus the state
 * transitions its consumers log (Task 9's `startAll` callback). A log write
 * is never worth a louder failure.
 */
export function appendLog(line: string): void {
	try {
		const file = deps.logFile ?? path.join(agentDir(), "logs", "pi-remote.log");
		mkdirSync(path.dirname(file), { recursive: true });
		appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
	} catch {
		// A log write is never worth a louder failure.
	}
}

function firstLine(text: string, pattern?: RegExp): string {
	const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
	const hit = pattern ? lines.find((l) => pattern.test(l)) : undefined;
	return (hit ?? lines[0] ?? "(no output)").slice(0, 300);
}

class SshEndpointError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SshEndpointError";
	}
}


function hasNonEndpointFailureSignature(text: string): boolean {
	return /permission denied|host key verification failed|remote host identification has changed|protocol .*mismatch|version mismatch|cannot build|error frame/.test(text.toLowerCase());
}
function isEndpointSignature(text: string): boolean {
	const normalized = text.toLowerCase();
	if (hasNonEndpointFailureSignature(normalized)) return false;
	return /connection refused|connection timed out|connection timeout|operation timed out|timed out|no route to host|network is unreachable|connection reset|closed by remote host|connection closed by|disconnected from|read from remote host .*connection closed|read from remote host .*disconnected|broken pipe|epipe|econnreset|controlsocket connect|control socket connect|mux_client_request_session: read from master failed/.test(normalized);
}

function sshFailure(run: { stderr: string }, fallback: string): Error {
	return isEndpointSignature(run.stderr) ? new SshEndpointError(fallback) : new Error(fallback);
}

function endpointErrorFromUnknown(err: unknown): Error {
	if (err instanceof SshEndpointError) return err;
	const message = errMessage(err);
	if (isEndpointSignature(message)) return new SshEndpointError(message);
	return err instanceof Error ? err : new Error(message);
}

function isTransientPipeError(err: unknown): boolean {
	const code = (err as { code?: unknown } | null)?.code;
	const message = errMessage(err).toLowerCase();
	return code === "EPIPE" || code === "EOF" || code === "ERR_STREAM_DESTROYED" || /epipe|\beof\b|err_stream_destroyed|econnreset/.test(message);
}

/** newest mtime among `rust/src/**.rs` + `Cargo.toml`; 0 when the crate is absent. */
function newestSourceMtime(rustDir: string): number {
	let newest = 0;
	const consider = (file: string): void => {
		try {
			newest = Math.max(newest, statSync(file).mtimeMs);
		} catch {
			// absent contributes nothing
		}
	};
	consider(path.join(rustDir, "Cargo.toml"));
	// A Cargo.lock-only change (a dependency bump) must rebuild too — the
	// lock is a source the artifact depends on.
	consider(path.join(rustDir, "Cargo.lock"));
	const srcDir = path.join(rustDir, "src");
	try {
		for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".rs")) consider(path.join(srcDir, entry.name));
		}
	} catch {
		// absent src dir: the crate is not built, staleness is moot below
	}
	return newest;
}

function fileMtime(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

/** Run one child to completion, collecting stdout/stderr; never throws. */
function runTool(
	command: string,
	args: string[],
	opts: { cwd?: string; stdinFile?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = deps.spawn(command, args, {
				cwd: opts.cwd,
				stdio: [opts.stdinFile !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
				// The askpass pair rides the child's env (ensureMaster's password
				// retry) — merged over the process env so ssh keeps PATH/HOME.
				...(opts.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}),
			});
		} catch (err) {
			reject(err instanceof Error ? err : new Error(String(err)));
			return;
		}
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer =
			opts.timeoutMs !== undefined
				? setTimeout(() => {
						if (settled) return;
						settled = true;
						try {
							child.kill("SIGKILL");
						} catch {
							// dead is dead
						}
						reject(new Error(`${command} timed out after ${Math.round(opts.timeoutMs! / 1000)}s`));
					}, opts.timeoutMs)
				: undefined;
		const settle = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			fn();
		};
		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString("utf8");
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString("utf8");
		});
		child.on("error", (err) => settle(() => reject(err)));
		const onExit = (code: number | null): void => settle(() => resolve({ stdout, stderr, code: code ?? -1 }));
		if (child.stdout?.readable === true && child.stderr?.readable === true) {
			child.on("close", onExit);
		} else {
			child.on("exit", onExit);
		}
		if (opts.stdinFile !== undefined) {
			let bytes: Buffer;
			try {
				bytes = readFileSync(opts.stdinFile);
			} catch (err) {
				settle(() => reject(err instanceof Error ? err : new Error(String(err))));
				return;
			}
			child.stdin?.on?.("error", () => {
				// EPIPE after the remote command exits early surfaces via exit code.
			});
			child.stdin?.end(bytes);
		}
	});
}

/** The LAZY build: build the static artifact when the crate sources are newer — ensureRemoteBinary's version-mismatch arm is its ONLY caller (a matching remote version is adopted, never rebuilt). */
async function buildIfStale(t: HostTunnel): Promise<void> {
	const srcMtime = newestSourceMtime(deps.rustDir);
	const binMtime = fileMtime(deps.binFile);
	if (binMtime > 0 && !isLocalBinaryStale(srcMtime, binMtime)) return;
	setState(t, "building");
	await runSharedBuild();
}

/**
 * The artifact is shared by every host, so the cargo run is a module-level
 * shared promise: one build per process (parallel hosts join it), retried
 * after a failure — a failed build must not poison later installs.
 */
let buildPromise: Promise<void> | undefined;

function runSharedBuild(): Promise<void> {
	if (!buildPromise) {
		buildPromise = (async () => {
			const artifact = path.join(deps.rustDir, "target", TARGET_TRIPLE, "release", "pi-remote-agent");
			const run = await runTool(
				"cargo",
				["build", "--release", "--target", TARGET_TRIPLE],
				{ cwd: deps.rustDir, timeoutMs: BUILD_TIMEOUT_MS },
			);
			if (run.code !== 0) {
				throw new Error(firstLine(run.stderr, /error/));
			}
			if (!existsSync(artifact)) {
				throw new Error(`cargo build exited 0 but produced no ${path.basename(artifact)}`);
			}
			mkdirSync(path.dirname(deps.binFile), { recursive: true });
			copyFileSync(artifact, deps.binFile);
		})();
		buildPromise.catch(() => {
			buildPromise = undefined;
		});
	}
	return buildPromise;
}

/**
 * The mux-unsupported signature (measured Windows OpenSSH 9.5p2): ANY
 * ControlMaster use fails with the getsockname stderr. The EXIT CODE varies
 * with the caller: 127 on a console, 255 when the child's stdio is piped
 * (bun's spawnSync), and 4294967295 (-1 as an unsigned 32-bit Windows exit
 * code) when Node's child_process reports it — so any non-zero exit plus the
 * stderr signature is the discriminator.
 */
function muxUnsupported(run: { code: number; stderr: string }): boolean {
	return run.code !== 0 && /getsockname failed/i.test(run.stderr);
}

/**
 * The master-liveness check: `ssh -O check` answers whether the ControlPath's
 * master SURVIVES. Windows OpenSSH (measured, OpenSSH_10.0p2) can print
 * "mux_client_request_session: read from master failed" and exit non-zero on
 * the FIRST probe while the master it started lives on — the confirmation keeps
 * that master instead of failing the install.
 *
 * Total: `runTool` REJECTS on a timeout or a spawn failure, and an unanswerable
 * liveness probe reads as "no master" — never a down host. A rejection escaping
 * here would skip the 255 password arm entirely (and replace the first probe's
 * real stderr with `ssh timed out after 15s`).
 *
 * Only the MUX path calls it: the direct path carries no ControlPath, and
 * this helper's own ssh call carries the very options a mux-unsupported ssh
 * fails on.
 */
interface MasterCheck {
	status: "running" | "not_running" | "unknown";
	endpoint: boolean;
}

async function controlMasterCheck(host: RemoteHostConfig, controlPath: string): Promise<MasterCheck> {
	try {
		const run = await runTool("ssh", ["-o", `ControlPath=${controlPath}`, "-O", "check", host.target], { timeoutMs: 15_000 });
		const endpoint = isEndpointSignature(run.stderr);
		if (run.code === 0) return { status: "running", endpoint };
		return { status: endpoint ? "not_running" : "unknown", endpoint };
	} catch (err) {
		return { status: "unknown", endpoint: isEndpointSignature(errMessage(err)) };
	}
}


/** Install step 2: the ControlMaster probe — key first, the DIRECT-ssh fallback when the ssh binary cannot do ControlMaster (127 + "getsockname failed"), the master-liveness confirmation on a noisy failure, the askpass pair on 255. */
async function ensureMaster(t: HostTunnel, generation: number): Promise<void> {
	assertInstallCurrent(t, generation);
	const controlPath = deps.controlPathFor(t.host);
	const probe = async (auth?: "key" | "password") => {
		const args = sshArgs(t.host, "mux", { controlPath, remoteCommand: "true", mux: !muxDisabled, ...(auth === "password" ? { auth } : {}) });
		try {
			return await runTool("ssh", args, {
				timeoutMs: 60_000,
				...(auth === "password" ? { env: askpassEnv(t.host, askpassDir()).env } : {}),
			});
		} catch (err) {
			throw endpointErrorFromUnknown(err);
		}
	};
	let first = await probe();
	assertInstallCurrent(t, generation);
	if (muxUnsupported(first)) {
		// Measured (Windows OpenSSH 9.5p2): ANY ControlMaster use fails with
		// "getsockname failed: Not a socket" — the direct-ssh fallback: every
		// ssh call of this process drops the ControlMaster options.
		// (No `!muxDisabled` guard here: parallel hosts' probes can fail with
		// 127 while a sibling has already flipped the flag — each failing
		// probe retries direct, the flag is idempotent.)
		muxDisabled = true;
		first = await probe();
		assertInstallCurrent(t, generation);
	}
	if (first.code === 0) return;
	// The Windows OpenSSH mux noise: the first probe can print
	// "mux_client_request_session: read from master failed" and exit non-zero
	// while the master it started survives. Confirm before failing. The
	// DIRECT path has no master to confirm — controlMasterCheck's own ssh
	// carries the very ControlPath options a mux-unsupported ssh fails on.
	if (!muxDisabled && first.code !== 0) {
		const check = await controlMasterCheck(t.host, controlPath);
		assertInstallCurrent(t, generation);
		if (check.status === "running") return;
		if (check.status === "not_running" && check.endpoint) {
			const recheck = await controlMasterCheck(t.host, controlPath);
			assertInstallCurrent(t, generation);
			if (recheck.status === "not_running") {
				try {
					unlinkSync(controlPath);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				}
			}
		}
	}
	if (first.code === 255 && t.host.password !== undefined) {
		// Key-then-password: write the askpass pair (0700/0600, never /tmp), retry.
		// The states dir may not exist yet — installs run in parallel and the
		// first publishStates to create it can lose this race — so the writer
		// owns its directory's existence, exactly like writeStatesFile does.
		// The per-pid subdir (W10) is what makes the sweep able to reclaim it.
		const dir = askpassDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const ap = askpassEnv(t.host, dir);
		writeFileSync(ap.script, `#!/bin/sh\ncat ${ap.passFile}\n`, { mode: 0o700 });
		writeFileSync(ap.passFile, `${t.host.password}\n`, { mode: 0o600 });
		const second = await probe("password");
		assertInstallCurrent(t, generation);
		if (second.code === 0) return;
		throw sshFailure(second, firstLine(second.stderr));
	}
	throw sshFailure(first, firstLine(first.stderr));
}

/** Where the states family lives (never /tmp — the runtime.ts rule). */
function statesDir(): string {
	return deps.statesDir ?? tunnelStatesDir();
}

/**
 * Where the askpass pair lives: a PER-PID subdirectory of the states dir (W10).
 * The pair's only other exit path was stopAll — a session that died without it
 * leaked a plaintext password file in $XDG_RUNTIME_DIR indefinitely, because
 * the states sweep's grammar is `^(\d+)\.json$` and never looks at an
 * `askpass-*` / `.pass-*` name. Naming the family by the pid reuses the sweep's
 * liveness rule: readMergedTunnelStates removes a dead pid's directory together
 * with its states file.
 */
function askpassDir(): string {
	return path.join(statesDir(), String(process.pid));
}

/** The remedy sentence for a host that cannot build (or place) the musl artifact. */
function cannotBuild(why?: string): string {
	return (
		`cannot build the musl artifact on this host; run \`cargo build --release --target ${TARGET_TRIPLE}\` on a Linux host, or place the artifact at \`${deps.binFile}\`` +
		(why === undefined ? "" : ` — ${why}`)
	);
}

/** Install step 3: probe `--version` over the mux (or DIRECT once the mux is unsupported — `muxDisabled`); on mismatch build the artifact LAZILY (this mismatch arm is the build's only caller), push it, and re-probe. */
async function ensureRemoteBinary(t: HostTunnel, generation: number): Promise<void> {
	assertInstallCurrent(t, generation);
	const controlPath = deps.controlPathFor(t.host);
	const probe = async (): Promise<string> => {
		try {
			const run = await runTool("ssh", sshArgs(t.host, "mux", { controlPath, remoteCommand: `${REMOTE_BINARY} --version`, mux: !muxDisabled }), {
				timeoutMs: 60_000,
			});
			if (isEndpointSignature(run.stderr)) {
				throw new SshEndpointError(firstLine(run.stderr));
			}
			return run.stdout;
		} catch (err) {
			throw endpointErrorFromUnknown(err);
		}
	};
	setState(t, "connecting");
	let out = await probe();
	assertInstallCurrent(t, generation);
	if (!versionLineMatches(out, EXPECTED_VERSION_LINE)) {
		assertInstallCurrent(t, generation);

		setState(t, "installing");
		// The LAZY build: the artifact is built ONLY here — the push is its only
		// consumer. A host that cannot build (Windows: no cargo, no musl linker)
		// is told the remedy, never a raw `spawn cargo ENOENT`.
		try {
			await buildIfStale(t);
			assertInstallCurrent(t, generation);
		} catch (err) {
			throw new Error(cannotBuild(errMessage(err)));
		}
		// A host with no crate at all no-ops buildIfStale (isLocalBinaryStale(0,0)
		// is false) and leaves nothing to push: without this the raw ENOENT from
		// `readFileSync(deps.binFile)` below would stand in for the remedy this
		// arm already knows.
		if (!existsSync(deps.binFile)) throw new Error(cannotBuild());
		const push = await runTool(
			"ssh",
			sshArgs(t.host, "mux", { controlPath, remoteCommand: pushCommandFor(REMOTE_BINARY), mux: !muxDisabled }),
			{ stdinFile: deps.binFile, timeoutMs: 300_000 },
		).catch((err) => {
			throw endpointErrorFromUnknown(err);
		});
		assertInstallCurrent(t, generation);
		if (push.code !== 0) {
			if (isEndpointSignature(push.stderr)) {
				throw new SshEndpointError(`push to ${t.host.name} failed (exit ${push.code}): ${firstLine(push.stderr)}`);
			}
			throw new Error(`push to ${t.host.name} failed (exit ${push.code}): ${firstLine(push.stderr)}`);
		}
		out = await probe();
		assertInstallCurrent(t, generation);
		if (!versionLineMatches(out, EXPECTED_VERSION_LINE)) {
			throw new Error(
				`remote agent version mismatch — expected "${EXPECTED_VERSION_LINE}" (AGENT_VERSION ${AGENT_VERSION}), got "${firstLine(out)}"`,
			);
		}
	}
}
/**
 * Send one request, resolve on its single terminal frame. Data frames
 * stream to the pending entry's `onData` before the terminal settles it.
 * `afterWrite` runs after the request frame is written — the chunked-write
 * payload rides `data` frames there (C1).
 */
function request(t: HostTunnel, frame: RequestSpec, timeoutMs?: number, onData?: (b: Buffer) => void, afterWrite?: (id: number) => void, onStderr?: (b: Buffer) => void): Promise<ResponseFrame> {
	return new Promise<ResponseFrame>((resolve, reject) => {
		const id = ++t.nextId; // monotonic per tunnel
		const timer =
			timeoutMs !== undefined
				? setTimeout(() => {
						t.pending.delete(id);
						reject(endpointErrorFromUnknown(new Error(`request \"${frame.op}\" timed out after ${Math.round(timeoutMs / 1000)}s`)));
					}, timeoutMs)
				: undefined;
		t.pending.set(id, {
			resolve: (f) => {
				if (timer) clearTimeout(timer);
				resolve(f);
			},
			reject: (e) => {
				if (timer) clearTimeout(timer);
				reject(e);
			},
			onData,
			onStderr,
		});
		try {
			// The id rides FIRST: an over-cap line's id is recovered by the
			// agent's extract_id before its reader poisons (C1 bad_request).
			t.child!.stdin!.write(encodeFrame({ id, ...frame } as RequestFrame));
			afterWrite?.(id);
		} catch (err) {
			t.pending.delete(id);
			if (timer) clearTimeout(timer);
			reject(endpointErrorFromUnknown(new Error(tunnelUnavailable(t.host.name, errMessage(err)))));
		}
	});
}

function dispatch(t: HostTunnel, frame: Frame): void {
	if ("op" in frame) return; // our own requests echoed back are not a thing; ignore defensively
	const pending = t.pending.get(frame.id);
	if (!pending) return; // a late frame for a settled/timed-out request
	if (frame.type === "data") {
		if (frame.stream === "stderr") {
			(pending.onStderr ?? pending.onData)?.(decodeB64(frame.data));
		} else {
			pending.onData?.(decodeB64(frame.data));
		}
		return;
	}
	if (frame.type === "result" || frame.type === "done" || frame.type === "error") {
		t.pending.delete(frame.id);
		pending.resolve(frame);
	}
	// `cancel` is our own control tag; the agent never sends it.
}

function failTunnel(t: HostTunnel, detail: string): void {
	const err = new Error(tunnelUnavailable(t.host.name, detail));
	for (const p of t.pending.values()) p.reject(err);
	t.pending.clear();
	setState(t, "down", { detail });
}

/** Exponential backoff: 1 s, doubling, capped at 30 s (plan Task 8 Step 2). */
export function backoffDelayMs(attempt: number): number {
	return Math.min(1000 * 2 ** Math.max(0, attempt), 30_000);
}

function clearReconnect(t: HostTunnel, generation?: number): void {
	if (generation !== undefined && t.timerGeneration !== generation) return;
	if (t.timer) clearTimeout(t.timer);
	t.timer = undefined;
	t.timerGeneration = undefined;
}

function scheduleReconnect(t: HostTunnel, generation = t.generation): void {
	if (t.stopping || t.timer || refusal !== undefined || t.generation !== generation) return;
	const delay = backoffDelayMs(t.attempt++);
	appendLog(`${t.host.name}: reconnect in ${delay}ms (attempt ${t.attempt})`);
	t.timer = setTimeout(() => {
		if (t.timerGeneration !== generation || t.generation !== generation) return;
		clearReconnect(t, generation);
		if (t.stopping || refusal !== undefined) return;
		void installHost(t.host).catch(() => {
			// failTunnel already recorded the state
		});
	}, delay);
	t.timerGeneration = generation;
	t.timer.unref?.();
}

/** Install step 4: the serve channel — spawn, frame reader, ping, ready. */
async function openServeChannel(t: HostTunnel, generation: number): Promise<void> {
	assertInstallCurrent(t, generation);
	setState(t, "connecting");
	// A replacement channel (a second startAll on a ready tunnel) inherits
	// nothing: the previous channel's stdin gets the same EOF discipline
	// stopAll/restartHost use, so the previous agent exits 0 instead of
	// lingering until teardown. Its exit is guarded stale in the handler
	// below and cannot touch the new channel's state.
	const stale = t.child;
	if (stale) {
		t.child = undefined;
		try {
			stale.stdin?.end();
		} catch {
			// EPIPE: the channel already closed; its exit (if any) already fired
		}
	}
	const child = deps.spawn(
		"ssh",
		sshArgs(t.host, "serve", { controlPath: deps.controlPathFor(t.host), remoteCommand: `${REMOTE_BINARY} serve`, mux: !muxDisabled }),
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
	t.child = child;
	let serveStderr = "";
	let terminalError: { message: string; endpoint: boolean } | undefined;
	let livenessFailed = false;
	let finalized = false;
	let drainTimer: ReturnType<typeof setTimeout> | undefined;
	let exitCode: number | null | undefined;
	let exitSignal: NodeJS.Signals | null | undefined;
	let exitDetail: string | undefined;
	const current = (): boolean => t.generation === generation && !t.stopping && refusal === undefined;
	const clearDrain = (): void => {
		if (drainTimer) clearTimeout(drainTimer);
		drainTimer = undefined;
	};
	const finalize = (code?: number | null, signal?: NodeJS.Signals | null): void => {
		if (finalized) return;
		finalized = true;
		clearDrain();
		if (t.child === child) t.child = undefined;
		if (!current()) return;
		if (!livenessFailed) {
			livenessFailed = true;
			const detail = exitDetail ?? `agent channel closed (exit ${code ?? `signal ${signal ?? "unknown"}`})`;
			failTunnel(t, detail);
		}
		if (t.stopping) {
			setState(t, "idle");
			return;
		}
		if (refusal !== undefined) return;
		const stderrEndpoint = isEndpointSignature(serveStderr);
		const stderrNonEndpoint = hasNonEndpointFailureSignature(serveStderr);
		const terminalNonEndpoint = terminalError !== undefined && !terminalError.endpoint;
		const nonEndpoint = stderrNonEndpoint || (terminalNonEndpoint && !stderrEndpoint);
		const retry = stderrEndpoint || terminalError === undefined || terminalError.endpoint;
		if (!nonEndpoint && retry) scheduleReconnect(t, generation);
	};
	const armDrain = (delayMs: number): void => {
		if (finalized || drainTimer !== undefined || !current()) return;
		drainTimer = setTimeout(() => {
			drainTimer = undefined;
			finalize(exitCode, exitSignal);
		}, delayMs);
		drainTimer.unref?.();
	};
	const failTerminal = (detail: string): void => {
		if (!current() || livenessFailed) return;
		livenessFailed = true;
		if (t.child === child) {
			t.child = undefined;
			try { child.stdin?.end(); } catch {}
		}
		failTunnel(t, detail);
	};
	const onTerminalError = (err: unknown): void => {
		if (!current() || livenessFailed) return;
		const message = errMessage(err);
		terminalError = { message, endpoint: isTransientPipeError(err) || isEndpointSignature(message) };
		exitDetail = message;
		failTerminal(message);
		armDrain(100);
	};
	const failInstall = (err: unknown): never => {
		onTerminalError(err);
		throw err;
	};
	child.stdin?.on?.("error", onTerminalError);
	t.reader = createFrameReader();
	child.stdout!.on("data", (d: Buffer) => {
		let frames: Frame[];
		if (t.child !== child || t.generation !== generation) return;
		try {
			frames = t.reader(d);
		} catch (err) {
			failTunnel(t, `frame decode failed: ${errMessage(err)}`);
			try {
				child.kill("SIGKILL");
			} catch {
				// dying already
			}
			return;
		}
		for (const f of frames) dispatch(t, f);
	});
	child.stderr!.on("data", (d: Buffer) => {
		serveStderr = (serveStderr + d.toString("utf8")).slice(-16_000);
		appendLog(`${t.host.name}: ${d.toString("utf8").trimEnd()}`);
		if (hasNonEndpointFailureSignature(serveStderr) && t.generation === generation) {
			clearReconnect(t, generation);
			if (livenessFailed) finalize();
		}
	});
	child.on("error", onTerminalError);
	child.on("exit", (code, signal) => {
		if (!current()) return;
		exitCode = code;
		exitSignal = signal;
		const detail = `agent channel closed (exit ${code ?? `signal ${signal ?? "unknown"}`})`;
		exitDetail = detail;
		failTerminal(detail);
		armDrain(child.stdout!.readable === true && child.stderr!.readable === true ? PING_TIMEOUT_MS : 100);
	});
	child.on("close", (code, signal) => {
		exitCode = code;
		exitSignal = signal;
		clearDrain();
		finalize(code, signal);
	});
	const ping = await request(t, { op: "ping" }, PING_TIMEOUT_MS).catch((err) => failInstall(err));
	assertInstallCurrent(t, generation);
	if (!("type" in ping) || ping.type !== "result") {
		const message =
			"type" in ping && ping.type === "error"
				? ping.message
				: `unexpected ping response: ${"type" in ping ? ping.type : "request frame"}`;
		throw failInstall(new Error(message));
	}
	const result = ping;
	if (result.protocol !== PROTOCOL_VERSION) {
		throw failInstall(new Error(
			`agent speaks protocol ${String(result.protocol)}, extension speaks protocol ${PROTOCOL_VERSION} — rebuild the agent`,
		));
	}
	t.attempt = 0;
	// The cwd client (T5): cache the agent's home (the ping's answer) — the `~`
	// and bare-`cd` base trackCwd resolves against, and its only writer — then
	// adopt (a get) or replay (a set with the pre-drop value). The mirror is
	// `t.cwd`; the agent's own copy dies with the agent (finding 2), so the
	// reconnect replays what the mirror knows.
	//
	// The replay is best-effort (W3) for a REFUSAL only: an error frame carries a
	// code (not_found/bad_request/not_a_directory) and names a directory this
	// host no longer has — downing the tunnel forever would leave mapPath's "run a
	// command, its first cd moves the agent" remedy unreachable. Transport death
	// is not a refusal: failTunnel already marked the host down and scheduled the
	// reconnect, so swallowing it here would report a dead host ready.
	t.home = result.home;
	let cwdDetail: string | undefined;
	const adopt = async (): Promise<void> => {
		const frame = await opFrame(t, { op: "cwd" }, { timeoutMs: PING_TIMEOUT_MS });
		assertInstallCurrent(t, generation);
		if (frame.type === "result" && typeof frame.cwd === "string") t.cwd = frame.cwd;
	};
	if (t.cwd !== undefined && t.cwd !== "") {
		try {
			const frame = await opFrame(t, { op: "cwd", set: t.cwd }, { timeoutMs: PING_TIMEOUT_MS });
			assertInstallCurrent(t, generation);
			if (frame.type === "result" && typeof frame.cwd === "string") t.cwd = frame.cwd;
		} catch (err) {
			if (!isAgentRefusal(err)) throw failInstall(err);
			cwdDetail = `cwd replay refused (${t.cwd}): ${errMessage(err)}`;
			appendLog(`${t.host.name}: ${cwdDetail} — adopting the agent's cwd instead`);
			try {
				await adopt();
				assertInstallCurrent(t, generation);
			} catch (adoptErr) {
				if (!isAgentRefusal(adoptErr)) throw failInstall(adoptErr);
				t.cwd = undefined; // even the get was refused: the mirror stays unestablished
			}
		}
	} else {
		try {
			await adopt();
			assertInstallCurrent(t, generation);
		} catch (err) {
			if (!isAgentRefusal(err)) throw failInstall(err);
			t.cwd = undefined;
		}
	}
	assertInstallCurrent(t, generation);

	setState(t, "ready", { version: result.version, ...(cwdDetail !== undefined ? { detail: cwdDetail } : {}) });
}

/** The per-host install flow, run once per host, isolated: one failure marks one host down. */
async function installHost(h: RemoteHostConfig): Promise<void> {
	const t = ensureTunnel(h);
	clearReconnect(t);
	if (refusal !== undefined) return;
	if (t.installing) return t.installing;
	const oldChild = t.child;
	if (oldChild || t.current.state === "ready") {
		t.child = undefined;
		const err = new Error(tunnelUnavailable(t.host.name, "reinstalling"));
		for (const p of t.pending.values()) p.reject(err);
		t.pending.clear();
		setState(t, "connecting");
	}
	const generation = ++t.generation;
	t.stopping = false;
	if (oldChild) {
		try { oldChild.stdin?.end(); } catch {}
	}
	t.installing = (async () => {
		try {
			// The ControlMaster probe runs FIRST (plan T5): a key host is up with
			// no auth later; a password host gets its askpass pair here, so the
			// serve channel never authenticates. The build is LAZY: it rides
			// ensureRemoteBinary's version-mismatch arm — the push is its only
			// consumer, and a matching remote version is adopted, never rebuilt.
			await ensureMaster(t, generation);
			assertInstallCurrent(t, generation);
			await ensureRemoteBinary(t, generation);
			assertInstallCurrent(t, generation);
			await openServeChannel(t, generation);
		} catch (err) {
			if (t.generation !== generation) return;
			if (t.child) {
				try {
					t.child.stdin?.end();
				} catch {
					// dying already
				}
				t.child = undefined;
			}
			if (t.stopping) {
				setState(t, "idle");
				return;
			}
			if (refusal !== undefined) {
				setState(t, "refused", { detail: refusal });
				return;
			}
			let detail = errMessage(err);
			const prefix = `tunnel unavailable for host "${t.host.name}": `;
			while (detail.startsWith(prefix)) detail = detail.slice(prefix.length);
			failTunnel(t, detail);
			if (err instanceof SshEndpointError) scheduleReconnect(t, generation);
		} finally {
			if (t.generation === generation) t.installing = undefined;
		}
	})();
	return t.installing;
}

/**
 * Install every host (parallel, isolated): ControlMaster, version probe, push
 * (the musl build is LAZY — it rides the mismatch arm), serve + ping. Never
 * rejects — a host that fails is
 * marked down with the reason in its state, and calls aimed at it error
 * naming it (Review Focus 3).
 */
export async function startAll(onState: (s: TunnelState) => void, options?: { preserveReady?: boolean }): Promise<void> {
	stateListener = onState;
	const cfg = remoteConfig();
	if (!cfg || refusal !== undefined) return;
	// Resolve the target ONCE, here: a process that cannot publish must not
	// re-resolve (and re-fail) on every transition, and a process with no
	// configuration never gets here at all.
	if (deps.statesDir === undefined) deps = { ...deps, statesDir: tunnelStatesDir() };
	await Promise.all(Object.values(cfg.hosts).map((h) => {
		// `preserveReady` (Task 2): a host already `ready` with a live child
		// keeps its channel — the early `ensureReady` install is not restarted.
		if (options?.preserveReady) {
			const t = tunnels.get(h.name);
			if (t && t.current.state === "ready" && t.child) return Promise.resolve();
		}
		return installHost(h).catch(() => {});
	}));
}

/**
 * Ready ops for one host (default: the primary), installing it first if
 * needed. Initializes `deps.statesDir` exactly like `startAll` (so an early
 * caller does not depend on `session_start`), awaits an in-flight
 * `installHost` (or starts one), then loops rechecking readiness — awaiting
 * any install that started while the first was settling — and throws the
 * existing `tunnelUnavailable` grammar when the host is not ready — never
 * a local fallback.
 */
export async function ensureReady(host?: string, configOverride?: RemoteConfig): Promise<RemoteOps> {
	if (deps.statesDir === undefined) deps = { ...deps, statesDir: tunnelStatesDir() };
	const cfg = configOverride ?? remoteConfig();
	if (!cfg) {
		const problem = configProblem();
		throw new Error(
			problem
				? `remote mode is not configured — settings problem: ${problem}`
				: "remote mode is not configured (settings.json has no remoteAgent.hosts)",
		);
	}
	if (refusal !== undefined) throw new Error(`remote mode refused: ${refusal}`);
	const resolved = resolveHost(cfg, host ?? cfg.default);
	if ("error" in resolved) throw new Error(resolved.error);
	const h = resolved.host;
	const existing = tunnels.get(h.name);
	if (existing && existing.current.state === "ready" && existing.child) return opsFor(h.name);
	await installHost(h);
	// Loop on the recheck: a new install may have started between the
	// `installHost` await above and this check. Await any such install and
	// recheck; only when no install is in flight and the host is not ready
	// is this a real failure. This never starts a second install.
	for (;;) {
		const t = tunnels.get(h.name);
		if (t && t.current.state === "ready" && t.child) return opsFor(h.name);
		if (t?.installing) {
			await t.installing;
			continue;
		}
		throw new Error(tunnelUnavailable(h.name, t?.current.detail ?? "not started — pi-remote installs tunnels at session_start"));
	}
}

/**
 * Stop every serve channel with stdin EOF (the agent exits 0 on its own
 * channel) and stop reconnect timers. The ControlMaster sockets are
 * machine-scoped and shared (rev 5): this function never kills a master and
 * never runs `ssh -O exit` — idle masters expire via ControlPersist=1800.
 * (a mux-unsupported ssh has no master at all — its every ssh is direct).
 */
export async function stopAll(): Promise<void> {
	const exits: Promise<void>[] = [];
	for (const t of tunnels.values()) {
		t.stopping = true;
		invalidateInstall(t);
		clearReconnect(t);
		if (t.child) {
			const child = t.child;
			t.child = undefined;
			exits.push(
				new Promise<void>((resolve) => {
					child.once("exit", () => resolve());
					try {
						child.stdin?.end();
					} catch {
						// EPIPE: the channel already closed; the exit (if any) already fired
						resolve();
					}
				}),
			);
		}
		const err = new Error(tunnelUnavailable(t.host.name, "stopped"));
		for (const p of t.pending.values()) p.reject(err);
		t.pending.clear();
		// The askpass pair goes with the tunnel (a password host's files); the
		// per-pid directory itself is the sweep's to reclaim when this pid dies.
		const ap = askpassEnv(t.host, askpassDir());
		try {
			unlinkSync(ap.script);
			unlinkSync(ap.passFile);
		} catch {
			// best effort — absent for a key host, already gone for a restart
		}
		setState(t, "idle");
	}
	await Promise.all(exits);
}

/** Bring one host down and up again with a fresh channel, backoff reset. */
export async function restartHost(name: string): Promise<void> {
	const cfg = remoteConfig();
	const h = cfg?.hosts[name];
	if (!h) throw new Error(`unknown host "${name}" — configured hosts: ${hostNames().join(", ")}`);
	const t = tunnels.get(name);
	if (t) {
		t.stopping = true;
		invalidateInstall(t);
		clearReconnect(t);
		if (t.child) {
			const child = t.child;
			t.child = undefined;
			await new Promise<void>((resolve) => {
				child.once("exit", () => resolve());
				try {
					child.stdin?.end();
				} catch {
					resolve();
				}
			});
		}
		const err = new Error(tunnelUnavailable(t.host.name, "restarting"));
		for (const p of t.pending.values()) p.reject(err);
		t.pending.clear();
		t.attempt = 0;
		setState(t, "idle");
	}
	await installHost(h).catch(() => {
		// state carries the failure
	});
}

/**
 * The ownership self-check over `pi.getAllTools()` winner rows (Task 9's
 * seam). `ownedNames` defaults to the whole family; a caller checks a subset
 * when only part of it has landed. The edit trio IS checked: the vendored
 * copy carries the sentinel, so an incumbent winning one of them refuses the
 * mode (the e2e pins the winner map).
 */
export function selfCheck(
	tools: ToolInfoLike[],
	ownedNames: readonly string[] = [...OWNED_NAMES],
): OwnershipReport {
	return checkOwnership(tools, [...ownedNames]);
}

/**
 * The single policy gate. Checks arrive in order: configured, not refused,
 * host name resolves, that host's tunnel is ready — every check **before**
 * any path is touched, and no branch falls back to local. The returned
 * `RemoteOps` maps every path argument through `mapPath` at call time
 * (remote → the mapped path over the tunnel; local exception → node:fs;
 * out-of-root → the loud error), except `readdir`, which consumes an
 * already-classified `LsPath` and matches on its kind directly.
 */
export function opsFor(host?: string): RemoteOps {
	const cfg = remoteConfig();
	if (!cfg) {
		const problem = configProblem();
		throw new Error(
			problem
				? `remote mode is not configured — settings problem: ${problem}`
				: "remote mode is not configured (settings.json has no remoteAgent.hosts)",
		);
	}
	if (refusal !== undefined) throw new Error(`remote mode refused: ${refusal}`);
	const resolved = resolveHost(cfg, host ?? cfg.default);
	if ("error" in resolved) throw new Error(resolved.error);
	const h = resolved.host;
	const t = tunnels.get(h.name);
	if (!t || t.current.state !== "ready" || !t.child) {
		throw new Error(tunnelUnavailable(h.name, t?.current.detail ?? "not started — pi-remote installs tunnels at session_start"));
	}
	return buildOps(cfg, h, t);
}

/** Quote one constant-ish path for a remote `bash -c` (single-quote style). */
function shellQuote(p: string): string {
	return `'${p.replace(/'/g, `'\\''`)}'`;
}

async function tunnelExec(
	t: HostTunnel,
	expectedChild: ChildProcess,
	expectedGeneration: number,
	req: { command: string; cwd: string; timeoutSec?: number; signal?: AbortSignal; onData: (b: Buffer) => void; onStderr?: (b: Buffer) => void },
): Promise<RemoteExecResult> {
	if (t.child !== expectedChild || t.generation !== expectedGeneration || t.current.state !== "ready") {
		throw new Error(tunnelUnavailable(t.host.name, t.current.detail ?? "channel changed"));
	}

	const id = ++t.nextId;
	const terminal = new Promise<ResponseFrame>((resolve, reject) => {
		t.pending.set(id, { resolve, reject, onData: req.onData, onStderr: req.onStderr });
	});
	try {
		expectedChild.stdin!.write(
			encodeFrame({
				id,
				op: "exec",
				command: req.command,
				cwd: req.cwd,
				...(req.timeoutSec !== undefined ? { timeoutSec: req.timeoutSec } : {}),
			}),
		);
	} catch (err) {
		t.pending.delete(id);
		throw new Error(tunnelUnavailable(t.host.name, errMessage(err)));
	}
	const onAbort = (): void => cancelFrame(t, id);
	if (req.signal) {
		if (req.signal.aborted) onAbort();
		else req.signal.addEventListener("abort", onAbort, { once: true });
	}
	let frame: ResponseFrame;
	try {
		frame = await terminal;
	} finally {
		req.signal?.removeEventListener("abort", onAbort);
	}
	if (frame.type === "done") {
		const done = frame;
		return {
			exitCode: done.exitCode,
			signal: done.signal,
			timedOut: done.timedOut,
			aborted: false,
			pid: done.pid,
			stdoutBytes: done.stdoutBytes,
		};
	}
	if (frame.type === "error") {
		const ef = frame;
		// pi's bash contract: timeout and abort are outcomes the adapter
		// throws on; every other code is a hard failure.
		if (ef.code === "timeout") return { exitCode: 1, signal: null, timedOut: true, aborted: false, stdoutBytes: 0 };
		if (ef.code === "aborted") return { exitCode: 1, signal: null, timedOut: false, aborted: true, stdoutBytes: 0 };
		const error = new Error(ef.message) as Error & { code?: string };
		error.code = ef.code;
		throw error;
	}
	throw new Error(`unexpected terminal frame for exec: ${frame.type}`);
}

/**
 * One op frame: the default `OP_TIMEOUT_MS` bounds a hung agent (W11);
 * `onData` accumulates a streamed payload; `afterWrite` rides the request
 * frame's write (the chunked-write payload, C1).
 */
async function opFrame(
	t: HostTunnel,
	frame: RequestSpec,
	opts: { timeoutMs?: number; onData?: (b: Buffer) => void; afterWrite?: (id: number) => void } = {},
): Promise<ResultFrame> {
	const terminal = await request(t, frame, opts.timeoutMs ?? OP_TIMEOUT_MS, opts.onData, opts.afterWrite);
	if (terminal.type === "error") {
		// The code rides the thrown error so callers can discriminate (the
		// remote valAccess maps not_found/permission onto DomainError).
		const error = new Error((terminal as ErrorFrame).message) as Error & { code?: string };
		error.code = (terminal as ErrorFrame).code;
		throw error;
	}
	if (terminal.type !== "result") throw new Error(`unexpected terminal frame for ${frame.op}: ${terminal.type}`);
	return terminal as ResultFrame;
}

/** W3's discriminator: an error frame carries a code; transport death and a timeout do not. */
function isAgentRefusal(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const code = (err as { code?: unknown }).code;
	return typeof code === "string" && ["not_found", "bad_request", "not_a_directory", "is_a_directory"].includes(code);
}

/** The wire's cancel frame for one request id (W11: abort ⇒ cancel). */
function cancelFrame(t: HostTunnel, id: number): void {
	try {
		t.child?.stdin?.write(encodeFrame({ id, type: "cancel" }));
	} catch {
		// the channel is already gone; the exit path rejects
	}
}

/** One cancellable op frame: an abort sends the wire's `cancel` for that id (W11). */
async function opFrameCancellable(t: HostTunnel, frame: RequestSpec, signal?: AbortSignal): Promise<ResultFrame> {
	let onAbort: (() => void) | undefined;
	try {
		return await opFrame(t, frame, {
			afterWrite: (id) => {
				if (!signal) return;
				onAbort = () => cancelFrame(t, id);
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			},
		});
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}
/** Local exec: the same `RemoteExecResult` contract on a local bash. */
function localExec(req: {
	command: string;
	cwd: string;
	timeoutSec?: number;
	signal?: AbortSignal;
	onData: (b: Buffer) => void;
	onStderr?: (b: Buffer) => void;
}): Promise<RemoteExecResult> {
	return new Promise<RemoteExecResult>((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = deps.spawn("bash", ["-c", req.command], { cwd: req.cwd, stdio: ["ignore", "pipe", "pipe"] });
		} catch (err) {
			reject(err instanceof Error ? err : new Error(String(err)));
			return;
		}
		let timedOut = false;
		let aborted = false;
		let stdoutBytes = 0;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const termTimer =
			req.timeoutSec !== undefined
				? setTimeout(() => {
						timedOut = true;
						child.kill("SIGTERM");
						killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
						killTimer.unref?.();
					}, req.timeoutSec * 1000)
				: undefined;
		termTimer?.unref?.();
		const onAbort = (): void => {
			aborted = true;
			child.kill("SIGTERM");
		};
		if (req.signal) {
			if (req.signal.aborted) onAbort();
			else req.signal.addEventListener("abort", onAbort, { once: true });
		}
		child.stdout?.on("data", (d: Buffer) => {
			stdoutBytes += d.length;
			req.onData(d);
		});
		child.stderr?.on("data", (d: Buffer) => (req.onStderr ?? req.onData)(d));
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			if (termTimer) clearTimeout(termTimer);
			if (killTimer) clearTimeout(killTimer);
			req.signal?.removeEventListener("abort", onAbort);
			const signum = signal ? (osConstants.signals as Record<string, number | undefined>)[signal] : undefined;
			resolve({
				exitCode: code ?? (signum !== undefined ? exitCodeForSignal(signum) : 1),
				signal: signal ?? null,
				timedOut,
				aborted,
				pid: child.pid,
				stdoutBytes,
			});
		});
	});
}

/** pi's `detectImageMimeType` mirror over magic bytes (PNG/JPEG/GIF/WebP). */
function detectImageMagic(head: Buffer): string | null {
	if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "image/png";
	if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
	const tag = head.subarray(0, 4).toString("latin1");
	if (tag === "GIF8") return "image/gif";
	if (tag === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
	return null;
}

interface WalkStats {
	files: number;
	truncated: boolean;
}

function globToRegExp(pattern: string): RegExp {
	let re = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i]!;
		if (c === "*") {
			if (pattern[i + 1] === "*") {
				re += ".*";
				i++;
			} else re += "[^/]*";
		} else if (c === "?") re += "[^/]";
		else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}

/** Walk a local tree for the local-exception ops; bounded, symlink-safe. */
function walkFiles(root: string, ignore: Set<string>, limit: number, visit: (abs: string, rel: string) => boolean): WalkStats {
	const stats: WalkStats = { files: 0, truncated: false };
	const walk = (dir: string, relDir: string): boolean => {
		let entries: Dirent[] = [];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return true;
		}
		for (const entry of entries) {
			if (stats.files >= limit) {
				stats.truncated = true;
				return false;
			}
			const abs = path.join(dir, entry.name);
			const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
			if (entry.isDirectory()) {
				if (ignore.has(entry.name) || entry.name === ".git" || entry.name === "node_modules") continue;
				if (!walk(abs, rel)) return false;
			} else if (entry.isFile()) {
				stats.files++;
				if (!visit(abs, rel)) return false;
			}
		}
		return true;
	};
	walk(root, "");
	return stats;
}

function localGrep(req: {
	pattern: string;
	path: string;
	glob?: string | null;
	ignoreCase: boolean;
	literal: boolean;
	context: number;
	limit: number;
}): GrepResult {
	const matches: GrepResult["matches"] = [];
	const context: GrepResult["context"] = [];
	const re = req.literal
		? new RegExp(req.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), req.ignoreCase ? "i" : "")
		: new RegExp(req.pattern, req.ignoreCase ? "i" : "");
	const globRe = req.glob ? globToRegExp(req.glob) : undefined;
	let truncated = false;
	const isMatchFile = (abs: string): boolean => {
		if (!globRe) return true;
		return globRe.test(path.basename(abs)) || globRe.test(path.relative(req.path, abs));
	};
	const stats = walkFiles(req.path, new Set(), MAX_LOCAL_WALK_FILES, (abs) => {
		if (!isMatchFile(abs)) return true;
		let lines: string[];
		try {
			lines = readFileSync(abs, "utf8").split("\n");
		} catch {
			return true; // binary/unreadable: grep's answer for that file is "no match"
		}
		for (let i = 0; i < lines.length && matches.length < req.limit; i++) {
			if (!re.test(lines[i]!)) continue;
			matches.push({ path: abs, line: i + 1, text: lines[i]! });
			for (let c = Math.max(0, i - req.context); c < Math.min(lines.length, i + 1 + req.context); c++) {
				if (c === i) continue;
				context.push({ path: abs, line: c + 1, text: lines[c]! });
			}
		}
		return matches.length < req.limit;
	});
	truncated = stats.truncated;
	return { matches, context, truncated, limitReached: matches.length >= req.limit, engine: "grep" };
}

function localFind(req: { pattern: string; path: string; limit: number }): FindResult {
	const re = globToRegExp(req.pattern);
	const paths: string[] = [];
	const stats = walkFiles(req.path, new Set(), MAX_LOCAL_WALK_FILES, (abs, rel) => {
		if (re.test(path.basename(abs)) || re.test(rel)) paths.push(abs);
		return paths.length < req.limit;
	});
	return { paths, truncated: stats.truncated, engine: "find" };
}

function localGlob(pattern: string, cwd: string, opts: { ignore: string[]; limit: number }): string[] {
	const re = globToRegExp(pattern);
	const out: string[] = [];
	walkFiles(cwd, new Set(opts.ignore), Math.max(opts.limit, 1), (abs, rel) => {
		if (re.test(path.basename(abs)) || re.test(rel)) out.push(abs);
		return out.length < opts.limit;
	});
	return out.slice(0, opts.limit);
}

/**
 * Local-exception readdir: local `fs.readdir` plus a local `fs.stat` per
 * entry (following symlinks). Errors propagate — never a partial list.
 * Local I/O only; a remote `readdir` makes no per-entry stat wire calls.
 */
async function localReaddir(dir: string): Promise<ReaddirEntry[]> {
	const names = await fsReaddir(dir);
	const entries: ReaddirEntry[] = [];
	for (const name of names) {
		const meta = await fsStat(path.join(dir, name));
		entries.push({ name, isDir: meta.isDirectory() });
	}
	return entries;
}

/** Assemble the gated ops for one ready tunnel. */
function buildOps(cfg: RemoteConfig, h: RemoteHostConfig, t: HostTunnel): RemoteOps {
	const child = t.child!;
	const generation = t.generation;
	// Op-kind gate: only read/probe ops may bypass `mapPath` through the
	// discovery allowance. "read" allows exact paths (readFile, search);
	// "probe" also allows skill roots (stat/isDirectory/access); "mutating"
	// (exec/writeFile/mkdir/…) never bypasses — it falls through to `mapPath`.
	// Directory traversal itself goes through classified `readdir`, which
	// never passes here.
	type GateKind = "read" | "probe" | "mutating";
	const gate = (p: string, kind: GateKind = "mutating"): { remote: string } | { local: true } => {
		const allowance = discoveryAllowanceSlot.getStore()?.get(h.name);
		if (allowance && kind !== "mutating") {
			const candidate = path.posix.normalize(p);
			if (allowance.exact.has(candidate)) return { remote: candidate };
			if (kind === "probe" && allowance.skillRoots.has(candidate)) return { remote: candidate };
		}
		const d = mapPath(cfg, h, p, pendingRemoteTargetCwd(h.name) ?? (t.cwd ?? ""));
		if (d.kind === "error") throw new Error(d.message);
		return d.kind === "remote" ? { remote: d.path } : { local: true };
	};
	return {
		host: h.name,
		exec: async (req) => {
			const g = gate(req.cwd, "mutating");
			if ("local" in g) return localExec(req);
			return tunnelExec(t, child, generation, { ...req, cwd: g.remote });
		},
		readFile: async (p) => {
			const g = gate(p, "read");
			if ("local" in g) return await fsReadFile(p);
			// A streamed payload accumulates in `onData`; the result's own
			// `data` (the small-file path) is appended after (C1).
			const chunks: Buffer[] = [];
			const r = await opFrame(t, { op: "read_file", path: g.remote }, { onData: (b) => chunks.push(b) });
			if (r.data) chunks.push(decodeB64(r.data));
			return Buffer.concat(chunks);
		},
		access: async (p) => {
			const g = gate(p, "probe");
			if ("local" in g) {
				await fsAccess(p);
				return;
			}
			// `ok: false` is the agent's "exists but unreadable": surface it as a
			// permission error so callers can map it (valAccess → E_ACCESS).
			const r = await opFrame(t, { op: "access", path: g.remote });
			if (r.ok === false) {
				const error = new Error(`access denied: ${g.remote}`) as Error & { code?: string };
				error.code = "permission";
				throw error;
			}
		},
		writeFile: async (p, content) => {
			const g = gate(p, "mutating");
			if ("local" in g) {
				await fsWriteFile(p, content);
				return;
			}
			const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
			// The single-frame boundary (the Rust RESULT_FRAME_OVERHEAD mirror) is
			// the frame's envelope — it ignores the path, and the request frame
			// carries it. Decide from the ENCODED length (a 20-digit id is the
			// cap): a long path pushes a near-cap write over 1 MiB → the agent
			// poisons the line → a 120 s hang. Chunk earlier instead.
			const probe = encodeFrame({ id: 0, op: "write_file", path: g.remote, data: encodeB64(raw), size: raw.length });
			if (probe.length + 20 <= MAX_FRAME_BYTES) {
				const r = await opFrame(t, { op: "write_file", path: g.remote, data: encodeB64(raw), size: raw.length });
				verifyWriteBytes(r, raw.length);
				return;
			}
			// Over the single-frame cap: the request declares the raw size and
			// the payload rides `data` frames (C1).
			const chunks: string[] = [];
			for (let off = 0; off < raw.length; off += MAX_DATA_BYTES) chunks.push(encodeB64(raw.subarray(off, off + MAX_DATA_BYTES)));
			const r = await opFrame(t, { op: "write_file", path: g.remote, data: "", size: raw.length }, {
				afterWrite: (id) => {
					for (const c of chunks) t.child!.stdin!.write(encodeFrame({ id, type: "data", stream: "file", data: c }));
				},
			});
			// The stale agent's answer: `bytes: 0` for a chunked write it did not
			// understand — detect, do not resolve silently (C1).
			verifyWriteBytes(r, raw.length);
		},
		mkdir: async (p) => {
			const g = gate(p, "mutating");
			if ("local" in g) {
				await fsMkdir(p, { recursive: true });
				return;
			}
			await opFrame(t, { op: "mkdir", path: g.remote });
		},
		detectImageMimeType: async (p) => {
			const g = gate(p, "read");
			if ("local" in g) {
				const head = (await fsReadFile(p)).subarray(0, 16);
				return detectImageMagic(head);
			}
			const r = await opFrame(t, { op: "mime", path: g.remote });
			return r.mime ?? null;
		},
		stat: async (p) => {
			const g = gate(p, "probe");
			if ("local" in g) {
				const meta = await fsStat(p);
				return {
					ino: meta.ino,
					size: meta.size,
					mtimeMs: meta.mtimeMs,
					ctimeMs: meta.ctimeMs,
					isDir: meta.isDirectory(),
				};
			}
			const r = await opFrame(t, { op: "stat", path: g.remote });
			return {
				ino: r.ino ?? 0,
				size: r.size ?? 0,
				mtimeMs: r.mtimeMs ?? 0,
				ctimeMs: r.ctimeMs ?? 0,
				isDir: r.isDir ?? false,
			};
		},
		isDirectory: async (p) => {
			const g = gate(p, "probe");
			if ("local" in g) return isDirectoryLocal(p);
			// The stat op answers the directory question with one round trip.
			return (await opFrame(t, { op: "stat", path: g.remote })).isDir ?? false;
		},
		glob: async (pattern, cwd, opts) => {
			const g = gate(cwd, "read");
			if ("local" in g) return localGlob(pattern, cwd, opts);
			const r = await opFrame(t, { op: "find", pattern, path: g.remote, limit: Math.max(opts.limit, 1) * 4 });
			const filtered = (r.paths ?? []).filter((p) => !opts.ignore.some((seg) => p.includes(`/${seg}/`)));
			return filtered.slice(0, opts.limit);
		},
		grep: async (req) => {
			const g = gate(req.path, "read");
			if ("local" in g) return localGrep(req);
			const r = await opFrameCancellable(
				t,
				{ op: "grep", pattern: req.pattern, path: g.remote, glob: req.glob ?? null, ignoreCase: req.ignoreCase, literal: req.literal, context: req.context, limit: req.limit },
				req.signal,
			);
			return {
				matches: r.matches ?? [],
				context: r.context ?? [],
				truncated: r.truncated ?? false,
				limitReached: r.limitReached ?? false,
				engine: r.engine === "grep" ? "grep" : "rg",
			};
		},
	find: async (req) => {
		const g = gate(req.path, "read");
		if ("local" in g) return localFind(req);
		const r = await opFrameCancellable(t, { op: "find", pattern: req.pattern, path: g.remote, limit: req.limit }, req.signal);
		return { paths: r.paths ?? [], truncated: r.truncated ?? false, engine: r.engine === "find" ? "find" : "rg" };
	},

		// Classified readdir: match the `LsPath` kind directly — never `gate`,
		// never `mapPath`. A remote path rides one `readdir` frame unchanged;
		// a local exception reads locally. Malformed results are loud.
		readdir: async (p) => {
			// Fail closed before any I/O: a non-null object with kind exactly
			// "local" or "remote" and a string absolute path — remote paths
			// must be absolute POSIX and reject NUL/CR/LF; local paths must
			// be host-absolute. Never call gate/mapPath here.
			if (
				typeof p !== "object" || p === null ||
				(p.kind !== "local" && p.kind !== "remote") ||
				typeof p.path !== "string"
			) {
				throw new Error("unexpected readdir path");
			}
			if (p.kind === "remote") {
				if (!path.posix.isAbsolute(p.path) || /[\0\r\n]/.test(p.path)) {
					throw new Error("unexpected readdir path");
				}
				const r = await opFrame(t, { op: "readdir", path: p.path });
				const entries = r.entries;
				if (
					!Array.isArray(entries) ||
					entries.some((entry) => typeof entry !== "object" || entry === null || typeof entry.name !== "string" || typeof entry.isDir !== "boolean")
				) {
					throw new Error("unexpected readdir result");
				}
				return entries;
			}
			if (!path.isAbsolute(p.path)) throw new Error("unexpected readdir path");
			return localReaddir(p.path);
		},
	// The cwd client (T5): the mirror IS the agent's copy (get/set through the
	// tunnel); the extension refreshes it, so every reader sees the same cwd.
	cwd: async () => {
		const r = await opFrame(t, { op: "cwd" });
		if (r.type !== "result" || typeof r.cwd !== "string") throw new Error(`unexpected cwd result: ${r.type}`);
		return mirrorCwd(t, r.cwd);
	},
	setCwd: async (p: string) => {
		const r = await opFrame(t, { op: "cwd", set: p });
		if (r.type !== "result" || typeof r.cwd !== "string") throw new Error(`unexpected cwd result: ${r.type}`);
		return mirrorCwd(t, r.cwd);
		},
	ping: async () => {
		const r = await opFrame(t, { op: "ping" });
		if (r.protocol !== PROTOCOL_VERSION || r.version !== AGENT_VERSION) {
			throw new Error(`unexpected ping result: protocol ${String(r.protocol)}, version ${String(r.version)}`);
		}
		return undefined;
	},
};
}
/** The agent's reported bytes against the declared size: a stale agent that
 * writes nothing answers 0, and the client must not resolve silently (C1). */
function verifyWriteBytes(result: ResultFrame, expected: number): void {
	if (result.bytes !== undefined && result.bytes !== expected) {
		throw new Error(`write_file reported ${String(result.bytes)} bytes, expected ${expected}`);
	}
}

// Local-exception fs helpers (the paths are local, so node:fs is the tool).
function isDirectoryLocal(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}
