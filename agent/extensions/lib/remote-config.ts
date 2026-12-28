/**
 * pi-remote's policy layer: settings shape, host routing, path policy,
 * ssh argv, binary staleness, and the ownership self-check.
 *
 * Pure and load-safe (a lib rule: a throw at import is a startup failure):
 * `parseRemoteAgent`/`readRemoteConfig` never throw — a broken `remoteAgent`
 * key is a reported `problem`, and absence is inertness, the Global
 * Constraint that no configuration registers nothing.
 *
 * The path policy is Review Focus 1 + 2 and the plan's Task 4: the session's
 * local cwd is the shared coordinate system — a path under `localCwd` maps
 * into the TARGET's live cwd (the caller supplies it, `base`); the agent dir
 * and the project `.pi` dir stay **local** (pi reads them on this machine, the
 * remote never will); every other path is a loud error naming the host, the
 * path, the live cwd and both local roots — never a silent local fallback,
 * never quiet resolution on a remote. The out-of-root message names the
 * live cwd and the `cd` remedy (the agent can't observe a child's cd, so the
 * extension decides it — see `trackCwd`).
 *
 * The settings shape is the list: `["joseph@devbox", "ops:s3cr3t@prodbox"]`
 * — the first element is the primary, `user:password@host` splits at the
 * first `:`, the host part names the host (`-2`/`-3` on collision). The
 * legacy map (`{ hosts: { name: { remote, remoteCwd } } }`) is still read:
 * `remoteCwd` becomes the seed cwd (decision 1: MIGRATE — a silent drop
 * would write every file to the ssh login dir).
 *
 * The ssh argv is the Builder's Calls row verbatim: ControlMaster=auto,
 * machine-scoped ControlPath (no pid — rev 5, shared across pi processes so
 * subagent children join the existing master), ControlPersist=1800,
 * BatchMode=yes (the key path), ServerAliveInterval=30, ServerAliveCountMax=3;
 * everything else rides the user's `~/.ssh/config`. Key-then-password: a
 * `password` auth drops BatchMode and adds the three password options, and
 * `askpassEnv` keeps the password out of both argv and the env keys.
 *
 * `sshArgs`'s `mux: false` omits the three ControlMaster options — the
 * direct-ssh fallback for a mux-unsupported ssh (measured Windows OpenSSH
 * 9.5p2: every ControlMaster use exits 127 "getsockname failed").
 *
 * @module extensions/lib/remote-config
 */

import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { AsyncLocalStorage } from "node:async_hooks";
import { agentDir } from "./layout.js";
import { readSettingsKey } from "./settings.js";
import { SENTINEL, type LsPath, type ToolInfoLike } from "./remote-protocol.js";
import { commandWord, tokenize } from "./shell-tokens.js";
import { envHeadline, statusEnvToken } from "./remote-env.js";
import { getRemoteResourceProvider, getRemoteResourceSnapshot, isRemoteResourceMode, isRemoteResourceSnapshotFor, type RemoteResourceSnapshot } from "./remote-resource-view.js";
export { SENTINEL };
export type { ToolInfoLike };

/** The one `settings.json` key this whole feature lives under. */
export const SETTINGS_KEY = "remoteAgent";

export interface RemoteHostConfig {
	name: string;
	/** The ssh argv destination (the password stripped). */
	target: string;
	password?: string;
}

export interface RemoteConfig {
	default: string;
	hosts: Record<string, RemoteHostConfig>;
	/** The legacy map's `remoteCwd` per host: the initial/seed cwd (decision 1). */
	seedCwds?: Record<string, string>;
	localCwd: string;
	agentDir: string;
	projectPiDir: string;
	/**
	 * Registered global-local resource roots (host paths), populated only by
	 * `registerGlobalResourceRoot`. The virtual path policy treats these — and
	 * only these, beyond `agentDir` and the exact `~/.agents` installation —
	 * as local. Never a project path: registration refuses roots inside
	 * `localCwd`.
	 */
	globalResourceRoots?: string[];
}

/** `{ config }` when usable; `{ problem }` naming what is wrong; `{}` when inert. */
export interface ConfigProblem {
	config?: RemoteConfig;
	problem?: string;
}

/** `user@host`-shaped: an ssh target with an explicit user, the key-only contract. */
const REMOTE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** REMOTE_SHAPE's host part — a legacy map's host NAME rides the same class (one gate, both surfaces). */
const HOST_NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The settings element with any `user:password@` password masked. A problem
 * message names the input so it can be fixed, but must never echo the secret
 * into `ctx.ui.notify` or the logs (W6).
 */
function redactTarget(raw: string): string {
	const at = raw.lastIndexOf("@");
	const end = at < 0 ? raw.length : at;
	const colon = raw.indexOf(":");
	if (colon < 0 || colon > end) return raw;
	return `${raw.slice(0, colon)}:***${raw.slice(end)}`;
}

/**
 * Split one list element: the host part is the last `@`'s right side, the
 * local part splits at the first `:` into user/password. `user@host` → the
 * key path; `user:password@host` → the password path. The name is the host
 * part (decision 4).
 */
export function parseTarget(raw: string): { name: string; target: string; password?: string } | { problem: string } {
	const at = raw.lastIndexOf("@");
	if (at <= 0 || at === raw.length - 1) {
		return { problem: `remoteAgent target ${JSON.stringify(redactTarget(raw))} must be "user@host" (or "user:password@host")` };
	}
	const local = raw.slice(0, at);
	const host = raw.slice(at + 1);
	const colon = local.indexOf(":");
	const user = colon < 0 ? local : local.slice(0, colon);
	const password = colon < 0 ? undefined : local.slice(colon + 1);
	if (!user || !host) return { problem: `remoteAgent target ${JSON.stringify(redactTarget(raw))} must be "user@host" (or "user:password@host")` };
	// The same shape gate the legacy map applies to `remote` (C1): the target rides
	// ssh's argv in OPTION position, so a leading `-` is consumed by ssh's getopt as
	// an option — `-oProxyCommand=…` execs LOCALLY, automatically at session_start.
	// The same string reaches the filesystem (askpassEnv interpolates the host part
	// into `askpass-<name>.sh`) and the generated askpass script unquoted, so `..`
	// and metachars must not pass either. One gate, both surfaces.
	const target = `${user}@${host}`;
	if (!REMOTE_SHAPE.test(target)) {
		return { problem: `remoteAgent target ${JSON.stringify(target)} must be "user@host" (or "user:password@host") — user and host are plain names` };
	}
	return { name: host, target, password };
}

/**
 * Validate the raw `remoteAgent` settings value. An array is the list shape
 * (Task 4: the first element is the primary, `user:password@host` splits);
 * the legacy map (`{ hosts: { name: { remote, remoteCwd } } }`) migrates —
 * `remoteCwd` becomes the seed cwd. Absent/empty is inert (`config:
 * undefined`, no problem — the Global Constraint); malformed is a `problem`
 * naming the element. Never throws.
 */
export function parseRemoteAgent(raw: unknown, opts: { localCwd: string; agentDir: string }): ConfigProblem {
	if (raw === undefined || raw === null) return { config: undefined };

	if (Array.isArray(raw)) {
		if (raw.length === 0) return { config: undefined }; // inert by absence
		const hosts: Record<string, RemoteHostConfig> = {};
		const seedCwds: Record<string, string> = {};
		const names = new Set<string>();
		for (const item of raw) {
			if (typeof item !== "string") {
				return { problem: `remoteAgent must be an array of "user@host" strings, got ${JSON.stringify(item)}` };
			}
			const parsed = parseTarget(item);
			if ("problem" in parsed) return { problem: parsed.problem };
			// The host part names the host; a collision suffices -2/-3 (decision 4).
			let name = parsed.name;
			if (names.has(name)) {
				let n = 2;
				while (names.has(`${name}-${n}`)) n++;
				name = `${name}-${n}`;
			}
			names.add(name);
			hosts[name] = parsed.password === undefined ? { name, target: parsed.target } : { name, target: parsed.target, password: parsed.password };
		}
		return {
			config: {
				default: Object.keys(hosts)[0]!,
				hosts,
				seedCwds,
				localCwd: opts.localCwd,
				agentDir: opts.agentDir,
				projectPiDir: path.join(opts.localCwd, ".pi"),
			},
		};
	}

	if (typeof raw !== "object") {
		return { problem: `remoteAgent must be an array of "user@host" strings or the legacy map, got ${typeof raw}` };
	}
	const obj = raw as Record<string, unknown>;
	const rawHosts = obj.hosts;
	if (rawHosts === undefined || rawHosts === null) return { config: undefined };
	if (typeof rawHosts !== "object" || Array.isArray(rawHosts)) {
		return { problem: "remoteAgent.hosts must be an object of host entries" };
	}
	const names = Object.keys(rawHosts);
	// The name reaches display rows, the settings/log surfaces and the tool's host
	// parameter; the target's host part is already gated, so gate the map's NAME
	// with the same class (C1: one gate, both surfaces).
	for (const name of names) {
		if (!HOST_NAME_SHAPE.test(name)) {
			return { problem: `remoteAgent.hosts keys name the host and must be plain names ([A-Za-z0-9._-], starting alphanumeric), got ${JSON.stringify(name)}` };
		}
	}
	if (names.length === 0) return { config: undefined }; // inert by absence

	const hosts: Record<string, RemoteHostConfig> = {};
	const seedCwds: Record<string, string> = {};
	for (const name of names) {
		const entry = (rawHosts as Record<string, unknown>)[name];
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return { problem: `remoteAgent.hosts.${name} must be an object with remote and remoteCwd` };
		}
		const e = entry as Record<string, unknown>;
		if (typeof e.remote !== "string" || !REMOTE_SHAPE.test(e.remote)) {
			return {
				problem: `remoteAgent.hosts.${name}.remote must be "user@host" (key-based, non-interactive ssh), got ${JSON.stringify(e.remote ?? "")}`,
			};
		}
		if (typeof e.remoteCwd !== "string" || !e.remoteCwd.startsWith("/")) {
			return {
				problem: `remoteAgent.hosts.${name}.remoteCwd must be an absolute path on the remote, got ${JSON.stringify(e.remoteCwd ?? "")}`,
			};
		}
		const target = e.remote;
		hosts[name] = { name, target };
		seedCwds[name] = path.posix.normalize(e.remoteCwd);
	}

	let primary: string;
	if (obj.default !== undefined && obj.default !== null) {
		if (typeof obj.default !== "string" || !Object.hasOwn(hosts, obj.default)) {
			return {
				problem: `remoteAgent.default names "${String(obj.default)}" which is not in remoteAgent.hosts (${names.join(", ")})`,
			};
		}
		primary = obj.default;
	} else {
		// A one-entry map may omit `default` (spec); a multi-host map falls
		// back to its first entry — insertion order, the order the human wrote.
		primary = names[0]!;
	}

	return {
		config: {
			default: primary,
			hosts,
			seedCwds,
			localCwd: opts.localCwd,
			agentDir: opts.agentDir,
			projectPiDir: path.join(opts.localCwd, ".pi"),
		},
	};
}

/**
 * Read `remoteAgent` through the `lib/settings.ts` seam (project
 * `.pi/settings.json` replaces the whole key, so per-project host sets
 * work) and validate it. Never throws.
 */
export function readRemoteConfig(cwd: string = process.cwd()): ConfigProblem {
	try {
		return parseRemoteAgent(readSettingsKey(SETTINGS_KEY, cwd), { localCwd: cwd, agentDir: agentDir() });
	} catch (err) {
		// A lib module must not be a startup hazard even for an impossible
		// settings-layer surprise: report it, register nothing.
		return { problem: `remoteAgent: ${err instanceof Error ? err.message : String(err)}` };
	}
}

/** Resolve a `host` tool parameter (undefined ⇒ the primary). An unknown name is an error listing the valid ones. */
export function resolveHost(
	cfg: RemoteConfig,
	name?: string,
): { host: RemoteHostConfig } | { error: string } {
	const key = name ?? cfg.default;
	const host = cfg.hosts[key];
	if (!host) {
		return {
			error: `unknown host "${key}" — configured hosts: ${Object.keys(cfg.hosts).join(", ")} (default: ${cfg.default})`,
		};
	}
	return { host };
}

export type PathDecision = { kind: "remote"; path: string } | { kind: "local" } | { kind: "error"; message: string };

/** `p` is `root` itself or strictly under it — a path-separator boundary, so `/home/joe/pi` never matches `/home/joe/pi-other`. */
function isWithin(root: string, p: string): boolean {
	const relative = path.relative(root, p);
	if (relative === "") return true;
	if (path.isAbsolute(relative)) return false;
	// Only a `..` *segment* is an escape — `..data` is a valid in-root name.
	// The host separator is the only separator: on POSIX `..\name` is an
	// ordinary filename, while on win32 both separator forms count.
	if (relative !== ".." && !relative.startsWith(`..${path.sep}`)) {
		if (path.sep === "\\" && relative.startsWith("../")) return false;
		return true;
	}
	return false;
}

/**
 * The pending remote target (Task 2): a `{ host, cwd }` preparation is in
 * flight for a target the environment has not moved to yet. While set,
 * `mapPath`/`classifyAbsolute` use the virtual resource policy against the
 * pending target instead of the legacy local-first policy. The target
 * lives in an AsyncLocalStorage slot, so nested and concurrent
 * preparations each see their own target and exit cleanly.
 */
const pendingRemoteTargetSlot = new AsyncLocalStorage<{ host: string; cwd: string } | undefined>();

export async function withPendingRemoteTarget<T>(
	target: { host: string; cwd: string },
	fn: () => Promise<T>,
): Promise<T> {
	// An AsyncLocalStorage slot, not a module global: concurrent and nested
	// preparations each carry their own target through every await, so one
	// call's exit never restores over another call's target.
	return pendingRemoteTargetSlot.run(target, () => fn());
}

/** The pending target's cwd for one host, or undefined when no matching preparation is in flight. */
export function pendingRemoteTargetCwd(host: string): string | undefined {
	const pending = pendingRemoteTargetSlot.getStore();
	return pending && pending.host === host ? pending.cwd : undefined;
}

/**
 * Virtual mode: a pending-target preparation, or a remote session with the
 * resource-view provider installed. `PI_REMOTE_ENV` alone does NOT switch
 * the policy — without a provider there is no committed snapshot, and the
 * legacy exception table (project `.pi` stays local) must keep serving
 * `ls` in a plain remote session.
 */
function isVirtualResourceModeActive(): boolean {
	return pendingRemoteTargetSlot.getStore() !== undefined || (isRemoteResourceMode() && getRemoteResourceProvider() !== undefined);
}

/** Register a global-local resource root on `cfg`; refuses non-absolute paths, `localCwd`/`agentDir` roots, and ancestor roots containing either. */
export function registerGlobalResourceRoot(cfg: RemoteConfig, root: string): void {
	const normalized = path.normalize(root).replace(/[\\/]+$/, "") || "/";
	if (!path.isAbsolute(normalized)) return;
	if (isWithin(cfg.localCwd, normalized) || isWithin(cfg.agentDir, normalized) || isWithin(normalized, cfg.localCwd) || isWithin(normalized, cfg.agentDir)) return;
	cfg.globalResourceRoots ??= [];
	if (!cfg.globalResourceRoots.includes(normalized)) cfg.globalResourceRoots.push(normalized);
}

/** The exact local user `~/.agents` installation — a local exception, never a prefix guess. */
function localAgentsRoot(): string {
	return path.join(homedir(), ".agents");
}

/** Which local root `hostPath` falls under (agent dir, registered global root, or `~/.agents`), if any. */
function localExceptionRoot(cfg: RemoteConfig, hostPath: string): string | undefined {
	if (isWithin(cfg.agentDir, hostPath)) return cfg.agentDir;
	for (const root of cfg.globalResourceRoots ?? []) if (isWithin(root, hostPath)) return root;
	const agents = localAgentsRoot();
	if (isWithin(agents, hostPath)) return agents;
	return undefined;
}

/**
 * The committed snapshot for exactly `host` at the caller's live cwd,
 * fetched once per decision and fail-closed: no provider, a throwing
 * `current()`, an error snapshot, or a snapshot whose host/cwd/key does
 * not match the caller commits nothing. The discovery allowance
 * (remote-tunnel) is deliberately not consulted here — it is a transient
 * discovery set, never part of the committed roots.
 */
function committedSnapshotFor(host: RemoteHostConfig, liveCwd: string): RemoteResourceSnapshot | undefined {
	if (liveCwd === "" || !path.posix.isAbsolute(liveCwd)) return undefined;
	const live = path.posix.normalize(liveCwd);
	try {
		const snapshot = getRemoteResourceSnapshot();
		if (!snapshot || snapshot.error) return undefined;
		if (!isRemoteResourceSnapshotFor(snapshot, host.name, live)) return undefined;
		return snapshot;
	} catch {
		return undefined;
	}
}

/** Normalized POSIX committed roots from `snapshot`, for containment checks on remote paths. */
function committedRootPaths(snapshot: RemoteResourceSnapshot | undefined): string[] {
	if (!snapshot || !Array.isArray(snapshot.remoteAllowedRoots)) return [];
	return snapshot.remoteAllowedRoots.map((root) => path.posix.normalize(toPosixPath(root))).filter((root) => path.posix.isAbsolute(root));
}

/** Normalized POSIX committed roots for `host` at `liveCwd` (one fetch, validated). */
function committedRemoteRootPaths(host: RemoteHostConfig, liveCwd: string): string[] {
	return committedRootPaths(committedSnapshotFor(host, liveCwd));
}

/**
 * The virtual resource path policy (Task 2), fail-closed. Local exceptions
 * are exactly the agent dir, registered global-local roots, and the exact
 * `~/.agents` installation. Remote paths are allowed only under the live
 * cwd, a committed snapshot skill baseDir, or as an exact committed context
 * file. `localCwd`-relative paths map into the live cwd and are re-checked;
 * `projectPiDir` is not a general exception — a project `.pi` path maps
 * remote like any other `localCwd` path. `..` segments and sibling-prefix
 * overlaps fail containment (separator boundaries, never string prefixes).
 */
export function mapVirtualResourcePath(
	cfg: RemoteConfig,
	host: RemoteHostConfig,
	absPath: string,
	liveCwd: string,
): PathDecision {
	const resolved = path.resolve(cfg.localCwd, absPath);
	const localRoot = localExceptionRoot(cfg, resolved);
	if (localRoot !== undefined) return { kind: "local" };
	const live = liveCwd !== "" && path.posix.isAbsolute(liveCwd) ? path.posix.normalize(liveCwd) : "";
	const posixPath = path.posix.isAbsolute(absPath) || path.isAbsolute(absPath) ? path.posix.normalize(toPosixPath(absPath)) : undefined;
	if (posixPath !== undefined) {
		if (live !== "" && isWithinPosix(live, posixPath)) return { kind: "remote", path: posixPath };
		// One validated fetch for both committed checks in this decision.
		const committed = committedSnapshotFor(host, live);
		if (committedRootPaths(committed).some((root) => isWithinPosix(root, posixPath))) return { kind: "remote", path: posixPath };
		if (Array.isArray(committed?.remoteAllowedFiles) && committed.remoteAllowedFiles.some((file) => path.posix.normalize(toPosixPath(file)) === posixPath)) return { kind: "remote", path: posixPath };
	}
	if (isWithin(cfg.localCwd, resolved)) {
		if (live === "") return cwdNotEstablished(host);
		const relative = path.relative(cfg.localCwd, resolved);
		const mapped = relative === "" ? live : path.posix.join(live, relative.split(path.sep).join("/"));
		// Re-check the mapped path: a `..` that escaped `localCwd` never reaches
		// here (it resolved outside), and the mapping must stay under `live`.
		if (!isWithinPosix(live, mapped)) return cwdNotEstablished(host);
		return { kind: "remote", path: mapped };
	}
	return {
		kind: "error",
		message:
			`remote host "${host.name}": path ${JSON.stringify(posixPath ?? resolved)} is outside the virtual remote-resource roots. ` +
			`The target's live cwd is ${JSON.stringify(live === "" ? "(unset)" : live)}. ` +
			`localCwd ${JSON.stringify(cfg.localCwd)} maps into the target's cwd; remote paths are allowed only under the live cwd, a committed snapshot skill baseDir, or an exact committed context file. ` +
			`local roots (served from this machine): agent dir ${JSON.stringify(cfg.agentDir)}${cfg.globalResourceRoots?.length ? `, global resource roots ${JSON.stringify(cfg.globalResourceRoots)}` : ""}, and the exact ${JSON.stringify(localAgentsRoot())} installation. ` +
			`The project .pi dir ${JSON.stringify(cfg.projectPiDir)} is not a general exception. ` +
			`To work on this file: cd on the target to a directory that covers the path, or work under localCwd ${JSON.stringify(cfg.localCwd)} (relative paths resolve there). ` +
			`Nothing was resolved on any host.`,
	};
}


/**
 * The ordered path policy (Review Focus 1 + 2, Task 4): resolve against
 * `localCwd` first, then agent-dir/project-`.pi` exception → local-root prefix
 * map with a separator boundary into the target's LIVE cwd (`base`, the
 * caller supplies it — the function stays pure) → loud error. The error names
 * the host, the path, the live cwd and both local roots, and offers the two
 * moves: cd on the target to a directory that covers the path, or work under
 * localCwd.
 */
export function mapPath(
	cfg: RemoteConfig,
	host: RemoteHostConfig,
	absPath: string,
	base: string,
	home?: string,
): PathDecision {
	// Remote / pending-target mode: the virtual policy (Task 2) replaces the
	// legacy local-first exception table. The pending target's cwd is the
	// fallback live cwd when the caller supplies neither base nor home.
	if (isVirtualResourceModeActive()) {
		// The pending target's cwd is the fallback live cwd only for its own host.
		const pending = pendingRemoteTargetSlot.getStore();
		const pendingCwd = pending && pending.host === host.name ? pending.cwd : "";
		return mapVirtualResourcePath(cfg, host, absPath, base !== "" ? base : (home ?? "") || pendingCwd || "");
	}
	const resolved = path.resolve(cfg.localCwd, absPath);
	// Local-config exception first: a project `.pi` under the local cwd must
	// not be mapped into the project's remote cwd — pi reads it here.
	if (isWithin(cfg.agentDir, resolved) || isWithin(cfg.projectPiDir, resolved)) {
		return { kind: "local" };
	}
	const liveCwd = base !== "" ? base : home ?? "";
	if (isWithin(cfg.localCwd, resolved)) {
		if (liveCwd === "") {
			return {
				kind: "error",
				message:
					`remote host "${host.name}": the target's cwd is not established (the agent died, the reconnect has not replayed it). ` +
					`Run a command (its first cd moves the agent), or wait for the reconnect.`,
			};
		}
		const relative = path.relative(cfg.localCwd, resolved);
		const mapped = relative === "" ? liveCwd : path.posix.join(liveCwd, relative.split(path.sep).join("/"));
		return { kind: "remote", path: mapped };
	}
	return {
		kind: "error",
		message:
			`remote host "${host.name}": path ${JSON.stringify(resolved)} is outside the roots this session can reach. ` +
			`The target's live cwd is ${JSON.stringify(liveCwd === "" ? "(unset)" : liveCwd)}. ` +
			`localCwd ${JSON.stringify(cfg.localCwd)} maps into the target's cwd. ` +
			`local roots (pi's own config, served from this machine): agent dir ${JSON.stringify(cfg.agentDir)} and project dir ${JSON.stringify(cfg.projectPiDir)}. ` +
			`To work on this file: cd on the target to a directory that covers the path, or work under localCwd ${JSON.stringify(cfg.localCwd)} (relative paths resolve there). ` +
			`Nothing was resolved on any host.`,
	};
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** POSIX analogue of `isWithin` — remote paths are POSIX, never host paths. */
function isWithinPosix(root: string, p: string): boolean {
	const relative = path.posix.relative(root, p);
	if (relative === "") return true;
	if (path.posix.isAbsolute(relative)) return false;
	return relative !== ".." && !relative.startsWith("../");
}

/**
 * A host path as POSIX text: on win32 only, backslashes become `/` so a
 * win32-flavored path (e.g. `fileURLToPath`'s `\\srv\\a`) can enter POSIX
 * containment and POSIX joins. On POSIX a backslash is an ordinary filename
 * character, so the path is returned untouched.
 */
function toPosixPath(p: string): string {
	return process.platform === "win32" || path.sep === "\\" ? p.replace(/\\/g, "/") : p;
}

function cwdNotEstablished(host: RemoteHostConfig): { kind: "error"; message: string } {
	return {
		kind: "error",
		message:
			`remote host "${host.name}": the target's cwd is not established (the agent died, the reconnect has not replayed it). ` +
			`Run a command (its first cd moves the agent), or wait for the reconnect.`,
	};
}

function lsEscapeError(host: RemoteHostConfig, rawPath: string | undefined, joined: string, root: string, base: string): { kind: "error"; message: string } {
	return {
		kind: "error",
		message:
			`remote host "${host.name}": path ${JSON.stringify(rawPath ?? ".")} escapes ${JSON.stringify(root)} ` +
			`(base ${JSON.stringify(base)}): the joined path ${JSON.stringify(joined)} is outside the selected base. ` +
			`Nothing was resolved on any host.`,
	};
}
/** A valid remote home: a single-line absolute POSIX path. */
export function isValidRemoteHome(value: string | undefined): value is string {
	return value !== undefined && value !== "" && value.startsWith("/") && !/[\r\n\0]/.test(value);
}

type AbsoluteClassification =
	| { kind: "local"; path: string; root: string }
	| { kind: "remote"; path: string }
	| { kind: "error"; message: string };

/**
 * The absolute-path decision table for `resolveLsPath`: explicit local
 * config roots first (they may resolve with no remote cwd), then
 * containment in the live remote cwd (sent unchanged, no mapping), then
 * the localCwd display mapping through `mapPath` (remote result required,
 * its error propagated). `absPath` is lexically normalized by the caller;
 * `mapPath` is only ever called from here, never on a joined relative path.
 */
function classifyAbsolute(cfg: RemoteConfig, host: RemoteHostConfig, absPath: string, remoteCwd: string): AbsoluteClassification {
	// Remote / pending-target mode: the virtual policy decides (Task 2).
	// `projectPiDir` is not a local exception here; local results carry the
	// exception root `resolveLsPath`'s local-base join needs.
	if (isVirtualResourceModeActive()) {
		const decision = mapVirtualResourcePath(cfg, host, absPath, remoteCwd);
		if (decision.kind === "remote") return { kind: "remote", path: decision.path };
		if (decision.kind === "error") return decision;
		return { kind: "local", path: path.normalize(absPath), root: localExceptionRoot(cfg, path.normalize(absPath)) ?? cfg.agentDir };
	}
	// Dual normalization: the host flavor for local roots / `mapPath`,
	// the POSIX flavor for remote containment — win32 backslashes must
	// never enter POSIX containment. On win32 the POSIX flavor converts
	// them first (a win32 `fileURLToPath` result is `\\srv\\a`, which
	// `path.posix.normalize` alone leaves as one backslash segment);
	// on POSIX a backslash stays an ordinary filename character.
	const hostNormalized = path.normalize(absPath);
	const posixPath = path.posix.normalize(toPosixPath(absPath));
	if (isWithin(cfg.agentDir, hostNormalized)) return { kind: "local", path: hostNormalized, root: cfg.agentDir };
	if (isWithin(cfg.projectPiDir, hostNormalized)) return { kind: "local", path: hostNormalized, root: cfg.projectPiDir };
	const validRemoteCwd = remoteCwd !== "" && path.posix.isAbsolute(remoteCwd);
	if (validRemoteCwd) {
		const liveCwd = path.posix.normalize(remoteCwd);
		if (isWithinPosix(liveCwd, posixPath)) return { kind: "remote", path: posixPath };
	}
	const decision = mapPath(cfg, host, hostNormalized, validRemoteCwd ? remoteCwd : "");
	if (decision.kind === "remote") return { kind: "remote", path: decision.path };
	if (decision.kind === "error") return decision;
	// Defensive: the local exception was checked above, so `mapPath` should
	// not reach its local arm here; if it does, the host-normalized path is local.
	return { kind: "local", path: hostNormalized, root: isWithin(cfg.agentDir, hostNormalized) ? cfg.agentDir : cfg.projectPiDir };
}

/**
 * Classify one `ls` path (planner step 4). Pure: no I/O, no `realpath`, no
 * trim. Only the raw `path` is normalized, like pi's `resolveToCwd`:
 * strip one leading `@`, replace Unicode spaces, expand `~`/`~/` against
 * the supplied remote home (never the local homedir), then lexically
 * resolve `.`/`..`. Absolute paths follow the overlap decision table
 * (local config roots → live remote cwd → `mapPath` display → loud error).
 * Relative paths join in the namespace selected by `ctx.cwd` (absent ⇒
 * live remote cwd; relative ⇒ localCwd-relative display, classified as an
 * absolute path; absolute ⇒ classified as an absolute path), and a `..`
 * that leaves the live remote cwd or the applicable local exception root
 * is a loud escape error. A joined remote path is never rerun through
 * `mapPath` or the local-config check.
 */
export function resolveLsPath(
	cfg: RemoteConfig,
	host: RemoteHostConfig,
	rawPath: string | undefined,
	ctxCwd: string | undefined,
	remoteCwd: string,
	remoteHome: string | undefined,
): LsPath | { kind: "error"; message: string } {
	let raw = rawPath ?? ".";
	if (raw.startsWith("@")) raw = raw.slice(1);
	raw = raw.replace(UNICODE_SPACES, " ");
	if (raw.startsWith("file://")) {
		try {
			raw = fileURLToPath(raw);
		} catch {
			return {
				kind: "error",
				message:
					`remote host "${host.name}": path ${JSON.stringify(rawPath ?? ".")} is a malformed file URL. ` +
					`Nothing was resolved on any host.`,
			};
		}
	}
	const isWin32 = process.platform === "win32" || path.sep === "\\";
	const isWin32Tilde = isWin32 && raw.startsWith("~\\");
	if (raw === "~" || raw.startsWith("~/") || isWin32Tilde) {
		if (!isValidRemoteHome(remoteHome)) {
			return {
				kind: "error",
				message:
					`remote host "${host.name}": path ${JSON.stringify(rawPath ?? ".")} expands "~" but the target's home is invalid home ${JSON.stringify(remoteHome ?? "")} (not a single-line absolute POSIX path). ` +
					`Nothing was resolved on any host.`,
			};
		}
		const home = path.posix.normalize(remoteHome);
		const remainder = isWin32 ? raw.slice(2).replace(/\\/g, "/") : raw.slice(2);
		raw = raw === "~" ? home : path.posix.normalize(path.posix.join(home, remainder));
	}
	if (path.posix.isAbsolute(raw) || path.isAbsolute(raw)) {
		const classified = classifyAbsolute(cfg, host, raw, remoteCwd);
		if (classified.kind === "error") return classified;
		return { kind: classified.kind, path: classified.path };
	}
	type Base = { kind: "local"; path: string; root: string } | { kind: "remote"; path: string };
	let base: Base;
	if (ctxCwd === undefined) {
		if (remoteCwd === "" || !path.posix.isAbsolute(remoteCwd)) return cwdNotEstablished(host);
		base = { kind: "remote", path: path.posix.normalize(remoteCwd) };
	} else if (path.posix.isAbsolute(ctxCwd) || path.isAbsolute(ctxCwd)) {
		const classified = classifyAbsolute(cfg, host, ctxCwd, remoteCwd);
		if (classified.kind === "error") return classified;
		base = classified.kind === "local" ? { kind: "local", path: classified.path, root: classified.root } : { kind: "remote", path: classified.path };
	} else {
		const classified = classifyAbsolute(cfg, host, path.resolve(cfg.localCwd, ctxCwd), remoteCwd);
		if (classified.kind === "error") return classified;
		base = classified.kind === "local" ? { kind: "local", path: classified.path, root: classified.root } : { kind: "remote", path: classified.path };
	}
	if (base.kind === "local") {
		const joined = path.normalize(path.join(base.path, raw));
		if (!isWithin(base.root, joined)) return lsEscapeError(host, rawPath, joined, base.root, base.path);
		return { kind: "local", path: joined };
	}
	if (remoteCwd === "" || !path.posix.isAbsolute(remoteCwd)) return cwdNotEstablished(host);
	const liveCwd = path.posix.normalize(remoteCwd);
	const joined = path.posix.normalize(path.posix.join(base.path, toPosixPath(raw)));
	// Virtual mode: a committed snapshot skill baseDir outside the live cwd is
	// a valid remote base too (the committed-root containment, Task 2).
	if (!isWithinPosix(liveCwd, joined) && !(isVirtualResourceModeActive() && committedRemoteRootPaths(host, liveCwd).some((root) => isWithinPosix(root, joined)))) return lsEscapeError(host, rawPath, joined, liveCwd, base.path);
	return { kind: "remote", path: joined };
}

/**
 * The undo/hash-anchor key (Review Focus 6): the same path on two hosts is
 * two files. Remote mode keys `host::path`; local mode (no host) is the
 * plain path, byte-identical to today — no store migration.
 */
export function fileKey(host: RemoteHostConfig | undefined, absPath: string): string {
	return host ? `${host.name}::${absPath}` : absPath;
}

/**
 * FNV-1a (32-bit) as 8 hex digits — stable across processes and machines,
 * so the socket name is computable by every pi process on this machine
 * (rev 5: the ControlMaster is shared, and a pid-scoped socket multiplied
 * the handshakes this design exists to avoid).
 */
function fnv1a8(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i) & 0xff;
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * The machine-scoped ControlPath (rev 5): `/tmp/pi-remote-<uid>-<fnv1a8(target)>.sock`
 * — the hash input is the ssh TARGET, not the host name: a project-level
 * `.pi/settings.json` (whole-object replace) may define the same host name
 * with a different remote in another checkout (W5), and two names for one
 * target share the one master this design exists for. No pid — shared across
 * pi processes so subagent children join the existing master;
 * `ControlPersist=1800` expires it when idle. Under the 104-byte `sun_path`
 * limit by construction (15 + uid + 8 + 5 chars).
 */
export function controlPathFor(host: RemoteHostConfig): string {
	const uid = process.getuid?.() ?? 0;
	return `/tmp/pi-remote-${uid}-${fnv1a8(host.target)}.sock`;
}

export type SshMode = "mux" | "serve";

/**
 * The ssh argv (the Builder's Calls row verbatim), without the `ssh`
 * program name. `mux` runs one command over the shared master (the probe,
 * the push — a stdin-consuming command gets its bytes from the caller
 * piping the child's stdin, never an ssh flag: `-n` takes no argument, and a
 * bare file path would parse as the ssh destination); `serve` opens the
 * framed tunnel channel. `-T` on command modes: a pty would corrupt the byte
 * stream. The key path adds `BatchMode=yes` (a passphrase prompt can never
 * hang a session); the password path drops it and adds the three password
 * options — the password rides neither argv nor the env keys (`askpassEnv`).
 * `mux: false` (the default is true) omits the three ControlMaster options —
 * the direct-ssh fallback for a mux-unsupported ssh (measured Windows
 * OpenSSH 9.5p2: every ControlMaster use exits 127 "getsockname failed").
 */
export function sshArgs(
	host: RemoteHostConfig,
	mode: SshMode,
	o: { controlPath: string; remoteCommand?: string; auth?: "key" | "password"; mux?: boolean },
): string[] {
	const args: string[] = [];
	// `mux: false` — the direct-ssh fallback for a mux-unsupported ssh: the
	// three ControlMaster options are OMITTED. The default (undefined) keeps
	// the argv byte-identical to the Builder's Calls row.
	if (o.mux !== false) {
		args.push(
			"-o", "ControlMaster=auto",
			"-o", `ControlPath=${o.controlPath}`,
			"-o", "ControlPersist=1800",
		);
	}
	args.push("-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3");
	if (o.auth === "password") {
		args.push("-o", "PubkeyAuthentication=no", "-o", "PreferredAuthentications=password", "-o", "NumberOfPasswordPrompts=1");
	} else {
		args.push("-o", "BatchMode=yes");
	}
	args.push("-T");
	if (o.remoteCommand === undefined) {
		throw new Error(`sshArgs: mode "${mode}" requires a remoteCommand`);
	}
	// The `--` belt (C1): options end here, so even a target that slipped past
	// REMOTE_SHAPE could never be consumed by ssh's getopt as an option.
	return [...args, "--", host.target, o.remoteCommand];
}

/** Where the agent binary lives on every host — the same artifact pushed to all. */
export const REMOTE_BINARY = "~/.pi-remote/bin/pi-remote-agent";

/**
 * The push command (spec: `umask 077 && mkdir -p … && cat > …tmp &&
 * chmod +x … && mv …`): binary arrives on stdin, lands user-owned 0700 by
 * umask, replaces atomically, no scp dependency. The `.tmp.$$` suffix is the
 * remote shell's pid, so concurrent pushes from sibling pi processes cannot
 * collide. Paths are module constants, never model input, so they are not
 * quoted — quoting would also defeat the remote `~` expansion.
 */
export function pushCommandFor(remotePath: string): string {
	const dir = remotePath.slice(0, remotePath.lastIndexOf("/"));
	const tmp = `${remotePath}.tmp.$$`;
	return (
		`umask 077 && mkdir -p ${dir} && cat > ${tmp} && chmod +x ${tmp} && mv -f ${tmp} ${remotePath}`
	);
}

/**
 * The askpass pair (key-then-password): SSH_ASKPASS points at a script that
 * prints the password file, `SSH_ASKPASS_REQUIRE=force` makes ssh use it with
 * no display. The script (0700) and the `.pass` file (0600) live under the
 * tunnel-states dir family — never a world-writable `/tmp` (the runtime.ts
 * rule). The pair is named PER HOST (`askpass-<name>.sh` / `.pass-<name>`):
 * hosts install in parallel, so one shared pair would let host B's ensureMaster
 * overwrite host A's password mid-auth — and one host's stopAll would unlink
 * the pair another host's retry still needs. The password rides neither the
 * argv nor these env keys: the writer (`ensureMaster` in remote-tunnel.ts)
 * writes the files.
 */
export interface AskpassFiles {
	/** The SSH_ASKPASS program (0700). */
	readonly script: string;
	/** The password file it prints (0600). */
	readonly passFile: string;
	readonly env: Record<string, string>;
}

export function askpassEnv(host: RemoteHostConfig, dir: string): AskpassFiles {
	const script = `${dir}/askpass-${host.name}.sh`;
	const passFile = `${dir}/.pass-${host.name}`;
	return {
		script,
		passFile,
		env: { SSH_ASKPASS: script, SSH_ASKPASS_REQUIRE: "force" },
	};
}

/**
 * Did the probe's `--version` print the expected line? A login-shell banner
 * may surround it, so any exact line counts; an older version never matches
 * a prefix, so a `0.1.0` expectation cannot be satisfied by `0.1.0-beta`.
 */
export function versionLineMatches(remote: string, local: string): boolean {
	const want = local.trim();
	return remote.split("\n").some((line) => line.trim() === want);
}

/**
 * Build-if-stale rule (spec install flow 2): crate sources newer than the
 * artifact. A missing binary is mtime 0 — stale by the same comparison.
 */
export function isLocalBinaryStale(srcMtimeMs: number, binMtimeMs: number): boolean {
	return srcMtimeMs > binMtimeMs;
}

export interface OwnershipReport {
	ok: boolean;
	missing: { name: string; winner: string }[];
}

/**
 * The ownership self-check over the `getAllTools()` winner rows (probe:
 * sentinel channel): every owned name's winner must carry SENTINEL. A loser
 * is reported with the incumbent's `sourceInfo.path` so the refusal message
 * can name it; a name absent from `tools` is ignored (a filtered
 * `getAllTools()` result may not include it).
 */
export function checkOwnership(tools: ToolInfoLike[], ownedNames: string[]): OwnershipReport {
	const missing: { name: string; winner: string }[] = [];
	for (const name of ownedNames) {
		const winner = tools.find((t) => t.name === name);
		if (winner && !winner.description.includes(SENTINEL)) {
			missing.push({ name, winner: winner.sourceInfo.path });
		}
	}
	return { ok: missing.length === 0, missing };
}

/** The search tool names a remote session must not keep reading the local tree with. */
export const LOCAL_SEARCH_NAMES: readonly string[] = [
	"grep",
	"find",
	"ffgrep",
	"fffind",
	"fff-multi-grep",
	"multi_grep",
];

/**
 * The active-set rule for remote mode (Builder's Calls `batt` row + probe):
 * the names pi-remote owns remotely stay active (`ownedRemotely`), the fff
 * family is deactivated, and everything that is not a search tool — bash,
 * read, edit, todo — is untouched: the probe's fatal-co-registration finding
 * bars touching package-owned names' registrations, and this prunes the
 * *active set*, which is exactly what `pi.setActiveTools` accepts.
 */
export function pruneLocalSearchTools(active: string[], ownedRemotely: string[]): string[] {
	return active.filter((name) => !LOCAL_SEARCH_NAMES.includes(name) || ownedRemotely.includes(name));
}

/**
 * The active-set rule's inverse (the environment axis): when the environment
 * is local again, the search tools a remote switch deactivated come BACK —
 * the union that puts `saved ∩ LOCAL_SEARCH_NAMES` into `active`, deduped,
 * the added names in `saved`'s order. `saved` is the pre-prune active set,
 * captured once at `session_start`; everything that was never pruned (bash,
 * read, edit, todo) is untouched, because this is the same membership test
 * `pruneLocalSearchTools` applied in reverse.
 */
export function restoreLocalSearchTools(active: string[], saved: string[]): string[] {
	const out = [...active];
	for (const name of saved) {
		if (LOCAL_SEARCH_NAMES.includes(name) && !out.includes(name)) out.push(name);
	}
	return out;
}

/** The cd tracker's answer: a move, an untracked reason, or null (no cd). */
export type TrackCwdResult = { kind: "move"; cwd: string } | { kind: "untracked"; untracked: string } | null;

/**
 * The cd decision from the command text (decision 2: PARSE). The agent can't
 * observe a child's cd, so the extension decides: the LAST cd in the
 * command moves the agent; `~`/no-arg → home; absolute → normalized;
 * relative → join+normalize; `-`/`$VAR`/`$(…)`/backticks/brace/glob →
 * untracked (never a guess); a `cd` that is not a segment's command word
 * (control flow, a wrapper) or a `pushd`/`popd` dir-stack move → untracked;
 * a subshell segment is not a move; a backgrounded `&` untracks the move;
 * an unclosed quote is untracked (the tokenizer's null: the caller must
 * allow). Every "cannot know" answer is a NOTICE, never a silent stale mirror.
 */

/** Commands that move the cwd through a mechanism this reader does not model (W9). */
const DIR_STACK_CMDS = new Set(["pushd", "popd"]);

/**
 * How the trackCwd reader finds the command word (W2). A wrapper runs its
 * argument (`sudo cd /x`, `builtin cd /x`), a control word commands nothing
 * itself (`do`, `then`, `if`, `!`) — the shell's own vocabulary, so a `cd` in
 * that seat is a real move the reader must not silently skip. Crucially this is
 * a WALK, not a scan: a `cd` in an argument position (`grep -rn cd src`,
 * `echo cd`) is data, not a wrapper.
 */
const CD_WRAPPERS = new Set(["sudo", "time", "nice", "nohup", "command", "builtin", "env", "exec"]);
const CD_CONTROL_WORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "for", "case", "{", "(", "!"]);
const CD_WORD_OPTIONS = { wrappers: CD_WRAPPERS, isNoise: CD_CONTROL_WORDS };

/** The cd options this reader models. `--` ends the options; `-P`/`-L`/`-e`/`-s` take a target. */
const CD_OPTIONS = new Set(["-P", "-L", "-e", "-s"]);

/**
 * Does the command background anything with a bare `&` (not `&&`) outside
 * quotes? A backgrounded `cd` runs in a subshell: bash does not move, and
 * which cd moves the agent is not this reader's to guess (W9).
 */
function hasBareAmpersand(command: string): boolean {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") i++;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (ch === "'") inSingle = true;
		else if (ch === '"') inDouble = true;
		else if (ch === "\\") i++;
		else if (ch === "&") {
			const next = command[i + 1];
			const prev = command[i - 1];
			// `&&` is a separator run, not a background.
			if (next === "&") i++;
			// A redirection's ampersand is not a control operator: `2>&1`, `>&2`,
			// `&>file`, `&>>file` and the `|&` pipe all leave the shell in place.
			else if (next === ">" || next === "<" || prev === ">" || prev === "|") continue;
			else return true;
		}
	}
	return false;
}

export function trackCwd(command: string, currentCwd: string, home: string): TrackCwdResult {
	const segments = tokenize(command);
	if (segments === null) return { kind: "untracked", untracked: "the quoting never closed" };
	let result: TrackCwdResult = null;
	for (const segment of segments) {
		const { word, at } = commandWord(segment, CD_WORD_OPTIONS);
		if (word === undefined) continue;
		if (word.text !== "cd") {
			// A dir-stack move (`pushd`/`popd`): the mirror cannot be trusted to
			// stay current, so say so instead of going stale in silence (W9). A
			// `cd` in an ARGUMENT position (`grep -rn cd src`, `echo cd`) is data,
			// not a wrapper — the walk never lands on it, and no notice is owed.
			if (DIR_STACK_CMDS.has(word.text)) {
				return { kind: "untracked", untracked: `${word.text} moves the cwd through the dir stack — this reader does not track it` };
			}
			continue;
		}
		if (at > 0) {
			// The walk stepped over control flow (`if cd /x; then`, `do cd x`,
			// `! cd x`), a wrapper (`builtin cd`) or an assignment prefix to find
			// the cd: the move is the shell's, not this reader's (W9).
			return { kind: "untracked", untracked: "a `cd` that is not the command (control flow or a wrapper) — the move is the shell's, not this reader's" };
		}
		// `cd`'s own options are not the target: `cd -- /x`, `cd -P /x`, `cd -L /x`
		// read the option as a path and fabricated `/srv/a/--` (W9). Walk the
		// modelled options; `--` ends them, so what follows is literal.
		let argIndex = 1;
		let optionsEnded = false;
		while (argIndex < segment.length) {
			const token = segment[argIndex]!;
			if (token.text === "--") {
				optionsEnded = true;
				argIndex++;
				break;
			}
			if (!CD_OPTIONS.has(token.text)) break;
			argIndex++;
		}
		const arg = segment[argIndex];
		if (arg === undefined) {
			result = { kind: "move", cwd: home }; // bare `cd` (or options alone) → home
			continue;
		}
		if (!optionsEnded && arg.text.startsWith("-") && arg.text !== "-") {
			result = { kind: "untracked", untracked: "a cd option this reader does not model — which directory it moves to is the shell's" };
			continue;
		}
		if (arg.expanded) {
			result = { kind: "untracked", untracked: "$VAR / $(…) / backtick — the value does not exist yet" };
			continue;
		}
		if (arg.text === "-") {
			result = { kind: "untracked", untracked: "cd - — the old directory is the agent's to know" };
			continue;
		}
		if (arg.text === "~") {
			result = { kind: "move", cwd: home };
			continue;
		}
		if (arg.text.startsWith("~/")) {
			result = { kind: "move", cwd: `${home}/${arg.text.slice(2)}` };
			continue;
		}
		if (arg.text.startsWith("~")) {
			result = { kind: "untracked", untracked: "~otheruser — another user's home is not this reader's to resolve" };
			continue;
		}
		if (/[{}]/.test(arg.text)) {
			result = { kind: "untracked", untracked: "brace — the shell expands it, not this reader" };
			continue;
		}
		if (/[*?[]/.test(arg.text)) {
			result = { kind: "untracked", untracked: "a glob — the shell expands it, not this reader" };
			continue;
		}
		if (!arg.text.startsWith("/") && currentCwd === "") {
			// A relative cd with no base would fabricate `/x`: the agent's cwd is
			// not established, so there is nothing to resolve against — say so
			// instead of inventing a root.
			result = { kind: "untracked", untracked: "the agent's cwd is not established — a relative cd has no base to resolve against" };
			continue;
		}
		const target = arg.text.startsWith("/") ? path.posix.normalize(arg.text) : path.posix.normalize(`${currentCwd}/${arg.text}`);
		result = { kind: "move", cwd: target };
	}
	// A bare `&` backgrounds the segment: bash runs its `cd` in a subshell, which
	// does not move the agent (W9). Conservative: a move in a command with a bare
	// `&` is untracked — this reader cannot tell which cd moves.
	if (result?.kind === "move" && hasBareAmpersand(command)) {
		return { kind: "untracked", untracked: "a background `&` — bash runs it in a subshell; which cd moves the agent is not this reader's to guess" };
	}
	return result;
}

/**
 * The `<remote_agents>` system-prompt section: it LEADS with the environment
 * headline (the env module's first line — the section's reader must see which
 * environment routes before the host list), then the routing rule and every
 * host as `name target:cwd`, the primary marked, notices riding their lines.
 */
export function hostsPromptSection(cfg: RemoteConfig, env: string, cwds: Record<string, string | undefined>, notices?: Record<string, string | undefined>): string {
	const lines = Object.values(cfg.hosts).map((h) => {
		const cwd = cwds[h.name];
		const mark = h.name === cfg.default ? " (default)" : "";
		// A notice rides the line (W3: a refused cwd replay) — the model must see
		// that the cwd it was promised is not the cwd the agent is in.
		const note = notices?.[h.name];
		const tail = note ? ` — ${note}` : "";
		return cwd ? `- ${h.name} ${h.target}:${cwd}${mark}${tail}` : `- ${h.name} ${h.target}${mark}${tail}`;
	});
	return [
		envHeadline(cfg, env, cwds, notices),
		"",
		`Commands and file operations route by the current environment; pass host="${cfg.default}" or another name to route this call only — it never moves the environment. Paths under the session cwd map into the target host's current cwd; \`set_environment\`/\`/remote-env\` moves the environment. Hosts:`,
		...lines,
	].join("\n");
}

/**
 * The status line: `env: local remote: devbox user@devhost:/srv/a · prodbox …` —
 * the environment token leads (the footer's first fact), then each host's
 * row with its cwd from the mirror; any host not ready is marked with its
 * state (and detail) — down hosts must be visible in the same glance that
 * shows the healthy ones.
 */
export function statusLineText(
	cfg: RemoteConfig,
	env: string,
	states: { name: string; state: string; detail?: string; cwd?: string }[],
): string {
	const byName = new Map(states.map((s) => [s.name, s]));
	const parts = Object.values(cfg.hosts).map((h) => {
		const s = byName.get(h.name);
		const state = s?.state ?? "idle";
		const detail = s?.detail;
		// A ready host can still carry a detail (W3: a refused cwd replay) — it
		// belongs in the same glance as the states.
		const mark = state === "ready" ? (detail ? ` (${detail})` : "") : ` ${state}${detail ? `: ${detail}` : ""}`;
		const cwd = s?.cwd;
		return `${h.name} ${h.target}${cwd ? `:${cwd}` : ""}${mark}`;
	});
	return `${statusEnvToken(env)} remote: ${parts.join(" · ")}`;
}
