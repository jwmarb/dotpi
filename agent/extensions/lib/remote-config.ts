/**
 * pi-remote's policy layer: settings shape, host routing, path policy,
 * ssh argv, binary staleness, and the ownership self-check.
 *
 * Pure and load-safe (a lib rule: a throw at import is a startup failure):
 * `parseRemoteAgent`/`readRemoteConfig` never throw — a broken `remoteAgent`
 * key is a reported `problem`, and absence is inertness, the Global
 * Constraint that no configuration registers nothing.
 *
 * The path policy is Review Focus 1 + 2 and the spec's user decision: the
 * session's local cwd is the shared coordinate system — a path under
 * `localCwd` maps into the *target host's* `remoteCwd`; the agent dir and
 * the project `.pi` dir stay **local** (pi reads them on this machine, the
 * remote never will); every other path is a loud error naming the host, the
 * path, both cwds and the allowed roots — never a silent local fallback,
 * never quiet resolution on a remote.
 *
 * Ownership follows the probe findings (`docs/superpowers/notes/
 * 2026-12-12-remote-ownership-probe.md`): the winner of a tool name is
 * readable from `pi.getAllTools()` as `description` + `sourceInfo.path`, so
 * `checkOwnership` is a pure function over that shape; package-owned names
 * cannot be won at all, so the check reports losers, it never assumes wins.
 *
 * The ssh argv is the Builder's Calls row verbatim: ControlMaster=auto,
 * machine-scoped ControlPath (no pid — rev 5, shared across pi processes so
 * subagent children join the existing master), ControlPersist=1800,
 * BatchMode=yes, ServerAliveInterval=30, ServerAliveCountMax=3; everything
 * else rides the user's `~/.ssh/config`.
 *
 * @module extensions/lib/remote-config
 */

import path from "node:path";

import { agentDir } from "./layout.js";
import { readSettingsKey } from "./settings.js";
import { SENTINEL, type ToolInfoLike } from "./remote-protocol.js";

export { SENTINEL };
export type { ToolInfoLike };

/** The one `settings.json` key this whole feature lives under. */
export const SETTINGS_KEY = "remoteAgent";

export interface RemoteHostConfig {
	name: string;
	remote: string;
	remoteCwd: string;
}

export interface RemoteConfig {
	default: string;
	hosts: Record<string, RemoteHostConfig>;
	localCwd: string;
	agentDir: string;
	projectPiDir: string;
}

/** `{ config }` when usable; `{ problem }` naming what is wrong; `{}` when inert. */
export interface ConfigProblem {
	config?: RemoteConfig;
	problem?: string;
}

/** `user@host`-shaped: an ssh target with an explicit user, the spec's key-only non-interactive contract. */
const REMOTE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Validate the raw `remoteAgent` settings value. Absent/empty is inert
 * (`config: undefined`, no problem — the Global Constraint); malformed is a
 * `problem` naming the host and field. Never throws.
 */
export function parseRemoteAgent(
	raw: unknown,
	opts: { localCwd: string; agentDir: string },
): ConfigProblem {
	if (raw === undefined || raw === null) return { config: undefined };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { problem: `remoteAgent must be an object, got ${Array.isArray(raw) ? "an array" : typeof raw}` };
	}
	const obj = raw as Record<string, unknown>;
	const rawHosts = obj.hosts;
	if (rawHosts === undefined || rawHosts === null) return { config: undefined };
	if (typeof rawHosts !== "object" || Array.isArray(rawHosts)) {
		return { problem: "remoteAgent.hosts must be an object of host entries" };
	}
	const names = Object.keys(rawHosts);
	if (names.length === 0) return { config: undefined }; // inert by absence

	const hosts: Record<string, RemoteHostConfig> = {};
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
		hosts[name] = { name, remote: e.remote, remoteCwd: path.posix.normalize(e.remoteCwd) };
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
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The ordered path policy (plan Task 7 Step 5): resolve against `localCwd`
 * first, then agent-dir/project-`.pi` exception → local-root prefix map with
 * a separator boundary → loud error. The error names everything the caller
 * needs and offers the only two moves: work under localCwd, or add a host
 * whose remoteCwd covers the path.
 */
export function mapPath(
	cfg: RemoteConfig,
	host: RemoteHostConfig,
	absPath: string,
): PathDecision {
	const resolved = path.resolve(cfg.localCwd, absPath);
	// Local-config exception first: a project `.pi` under the local cwd must
	// not be mapped into the project's remote cwd — pi reads it here.
	if (isWithin(cfg.agentDir, resolved) || isWithin(cfg.projectPiDir, resolved)) {
		return { kind: "local" };
	}
	if (isWithin(cfg.localCwd, resolved)) {
		const relative = path.relative(cfg.localCwd, resolved);
		const mapped = relative === "" ? host.remoteCwd : path.posix.join(host.remoteCwd, relative.split(path.sep).join("/"));
		return { kind: "remote", path: mapped };
	}
	return {
		kind: "error",
		message:
			`remote host "${host.name}": path ${JSON.stringify(resolved)} is outside the roots this session can reach. ` +
			`Mapped root: localCwd ${JSON.stringify(cfg.localCwd)} → remoteCwd ${JSON.stringify(host.remoteCwd)} on "${host.name}"; ` +
			`local roots (pi's own config, served from this machine): agent dir ${JSON.stringify(cfg.agentDir)} and project dir ${JSON.stringify(cfg.projectPiDir)}. ` +
			`To work on this file: work under localCwd ${JSON.stringify(cfg.localCwd)} (relative paths resolve there), or add a host whose remoteCwd ${JSON.stringify(host.remoteCwd)}-style root covers the path to ${SETTINGS_KEY}.hosts. ` +
			`Nothing was resolved on any host.`,
	};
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
/**
 * The machine-scoped ControlPath (rev 5): `/tmp/pi-remote-<uid>-<fnv1a8(remote)>.sock`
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
	return `/tmp/pi-remote-${uid}-${fnv1a8(host.remote)}.sock`;
}

export type SshMode = "control" | "mux" | "serve";

/**
 * The ssh argv (the Builder's Calls row verbatim), without the `ssh`
 * program name. `control` opens the master (`-N`, no command); `mux` runs
 * one command over it — a stdin-consuming command (the binary push) gets
 * its bytes from the caller piping the child's stdin, never an ssh flag:
 * `-n` takes no argument, and a bare file path would parse as the ssh
 * destination; `serve` opens the framed tunnel channel. `-T` on command
 * modes: a pty would corrupt the byte stream. `BatchMode=yes` means a
 * passphrase prompt can never hang a session.
 */
export function sshArgs(
	host: RemoteHostConfig,
	mode: SshMode,
	o: { controlPath: string; remoteCommand?: string },
): string[] {
	const args = [
		"-o", "ControlMaster=auto",
		"-o", `ControlPath=${o.controlPath}`,
		"-o", "ControlPersist=1800",
		"-o", "BatchMode=yes",
		"-o", "ServerAliveInterval=30",
		"-o", "ServerAliveCountMax=3",
	];
	if (mode === "control") {
		return [...args, "-N", host.remote];
	}
	args.push("-T");
	if (o.remoteCommand === undefined) {
		throw new Error(`sshArgs: mode "${mode}" requires a remoteCommand`);
	}
	return [...args, host.remote, o.remoteCommand];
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
 * can name it; a name no one registered reports `(not registered)`.
 */
export function checkOwnership(tools: ToolInfoLike[], ownedNames: string[]): OwnershipReport {
	const missing: { name: string; winner: string }[] = [];
	for (const name of ownedNames) {
		const winner = tools.find((t) => t.name === name);
		if (!winner) {
			missing.push({ name, winner: "(not registered)" });
		} else if (!winner.description.includes(SENTINEL)) {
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

/** The `<remote_agents>` system-prompt section: every host as `name user@host:/cwd`, default marked, routing stated. */
export function hostsPromptSection(cfg: RemoteConfig): string {
	const lines = Object.values(cfg.hosts).map(
		(h) => `- ${h.name} ${h.remote}:${h.remoteCwd}${h.name === cfg.default ? " (default)" : ""}`,
	);
	return [
		`Commands and file operations run on remote hosts. Pass host="${cfg.default}" or another name to route a call; paths under the session cwd map into the target host's remoteCwd. Hosts:`,
		...lines,
	].join("\n");
}

/**
 * The status line: `remote: dev user@devhost:/srv/a · prod user@prodhost:/opt/a`,
 * with any host not ready marked with its state (and detail) — down hosts
 * must be visible in the same glance that shows the healthy ones.
 */
export function statusLineText(
	cfg: RemoteConfig,
	states: { name: string; state: string; detail?: string }[],
): string {
	const byName = new Map(states.map((s) => [s.name, s]));
	const parts = Object.values(cfg.hosts).map((h) => {
		const state = byName.get(h.name)?.state ?? "idle";
		const detail = byName.get(h.name)?.detail;
		const mark = state === "ready" ? "" : ` ${state}${detail ? `: ${detail}` : ""}`;
		return `${h.name} ${h.remote}:${h.remoteCwd}${mark}`;
	});
	return `remote: ${parts.join(" · ")}`;
}
