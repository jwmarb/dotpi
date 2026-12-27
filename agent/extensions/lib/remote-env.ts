/**
 * The environment axis: an explicit `local` — the machine pi runs on, the
 * unconditional default (decision 1: NO settings key, no migration, no
 * notify) — or a named host from `remoteAgent`, that the orchestrator switches
 * with the `set_environment` tool and the human with `/remote-env user@host
 * [path]` (omitted `path` defaults to the remote user's home). Every routed tool routes by the current environment; the
 * per-call `host` parameter stays a one-call override that never moves it.
 *
 * The environment is per-pi-process module state (like the tunnel registry),
 * not shared across sessions: a subagent inherits its parent's through
 * `PI_REMOTE_ENV` (the `PI_REMOTE_CWD` pattern), validated against ITS config
 * at `initEnv` — a var naming no known host falls back to local, never to a
 * phantom.
 *
 * Pure and dependency-free by construction: `lib/remote-config.ts` imports
 * this module's prompt text, so this module must import nothing from `lib/`
 * (the module-graph test's cycle check would refuse the pair) — the config it
 * renders is the structural {@link EnvConfig} below, which `RemoteConfig`
 * satisfies. The slot's init is explicit ({@link initEnv}, called when the
 * config is first read and at `session_start`); before that, and until any
 * switch, the environment is local — the default every consumer falls back
 * to, and `currentEnvHost()`'s `undefined` is the local signal the ops gate,
 * `remoteEnabled` and the on-halt watchdog pick already understand.
 *
 * @module extensions/lib/remote-env
 */

/** The local environment's name. */
export const LOCAL_ENV = "local";

/** The env var a subagent child inherits the parent's environment through. */
export const ENV_VAR = "PI_REMOTE_ENV";

/**
 * The config fields the environment reads. Structural on purpose: a type
 * import of `remote-config.ts` would close an import cycle (that module
 * imports {@link envHeadline} below), and a lib-internal import is an edge the
 * module-graph test counts.
 */
export interface EnvConfig {
	readonly default: string;
	readonly hosts: Record<string, { name: string; target: string }>;
	/** The legacy map's seed cwds: the display fallback while no live cwd exists. */
	readonly seedCwds?: Record<string, string>;
	readonly localCwd: string;
}

/**
 * The slot. `undefined` until the first read or init: a read seeds it from
 * `PI_REMOTE_ENV` alone (no host set is known yet — the validation happens at
 * `initEnv`, which a phantom name cannot pass), so a process that never meets
 * a config reads local, the unconditional default.
 */
let current: string | undefined;

/** The `PI_REMOTE_ENV` value that can seed an environment: a non-empty name that is not `local`. */
function envFromVar(raw: string | undefined): string {
	if (raw === undefined || raw === "" || raw === LOCAL_ENV) return LOCAL_ENV;
	return raw;
}

/** The current environment's name; `local` until an init or a switch names otherwise. */
export function currentEnv(): string {
	if (current === undefined) current = envFromVar(process.env[ENV_VAR]);
	return current;
}

/**
 * The initial environment from a config: `PI_REMOTE_ENV` when it names a
 * KNOWN host (the subagent inheritance), else `local` (decision 1 — there is
 * no settings key, so a fresh session is always local first). Unconfigured is
 * always local.
 */
export function envFromConfig(cfg: EnvConfig | undefined, hostNames: readonly string[]): string {
	if (!cfg) return LOCAL_ENV;
	const raw = process.env[ENV_VAR];
	if (raw !== undefined && raw !== "" && raw !== LOCAL_ENV && hostNames.includes(raw)) return raw;
	return LOCAL_ENV;
}

/**
 * Seed the slot from a config — the validated form of {@link envFromConfig}.
 * Called when the config is first read and at `session_start`; a `/reload`
 * re-runs it, and because every switch publishes `PI_REMOTE_ENV`, the reload
 * lands on the environment the session was in (the var is the carrier).
 */
export function initEnv(cfg: EnvConfig | undefined): string {
	current = envFromConfig(cfg, cfg ? Object.keys(cfg.hosts) : []);
	return current;
}

/**
 * The current environment's host name, or `undefined` for local — that
 * `undefined` is the local signal every consumer understands (the ops gate,
 * `remoteEnabled`, the watchdog pick): no consumer has to compare names.
 */
export function currentEnvHost(): string | undefined {
	const env = currentEnv();
	return env === LOCAL_ENV ? undefined : env;
}

/**
 * Resolve a requested environment name: `local`, a configured host, or an
 * error naming the valid ones (`local, dev, prod`). The set_environment tool
 * and `/remote-env` validate through this before the environment moves.
 */
export function resolveEnvName(raw: string, hostNames: readonly string[]): { env: string } | { error: string } {
	if (raw === LOCAL_ENV) return { env: LOCAL_ENV };
	if (hostNames.includes(raw)) return { env: raw };
	return { error: `unknown environment "${raw}" — valid: ${[LOCAL_ENV, ...hostNames].join(", ")}` };
}

/**
 * Move the environment. The callers validate first ({@link resolveEnvName})
 * and publish ({@link publishEnvVar}) right after; this is the slot move
 * alone, so a test or a seam can drive it directly.
 */
export function setEnv(name: string): void {
	current = name;
}

/** @internal — test seam: return the process to the uninitialized local default. */
export function resetEnvForTesting(): void {
	current = undefined;
}

/** Publish the slot to `PI_REMOTE_ENV` — the channel a subagent child seeds from. */
export function publishEnvVar(): void {
	process.env[ENV_VAR] = currentEnv();
}

/**
 * The `[env …]` label: `local <localCwd>`, or `<name> <target>:<cwd>` with
 * the live cwd from the mirror and the legacy seed as fallbacks (never a
 * fabricated path — no cwd at all renders the bare target).
 */
export function envLabel(cfg: EnvConfig, env: string, cwds: Record<string, string | undefined> = {}): string {
	if (env === LOCAL_ENV) return `local ${cfg.localCwd}`;
	const target = cfg.hosts[env]?.target ?? env;
	const cwd = cwds[env] ?? cfg.seedCwds?.[env];
	return cwd !== undefined && cwd !== "" ? `${env} ${target}:${cwd}` : `${env} ${target}`;
}

/**
 * The prompt's first line: `Current environment: LOCAL machine (/work/repo)`
 * or `Current environment: REMOTE dev (u@dev:/srv/a)`, a refused-cwd-replay
 * notice (W3) riding the line when the mirror carries one.
 */
export function envHeadline(
	cfg: EnvConfig,
	env: string,
	cwds: Record<string, string | undefined> = {},
	notices?: Record<string, string | undefined>,
): string {
	if (env === LOCAL_ENV) return `Current environment: LOCAL machine (${cfg.localCwd})`;
	const target = cfg.hosts[env]?.target ?? env;
	const cwd = cwds[env] ?? cfg.seedCwds?.[env];
	const where = cwd !== undefined && cwd !== "" ? `${target}:${cwd}` : target;
	const notice = notices?.[env];
	return `Current environment: REMOTE ${env} (${where})${notice !== undefined ? ` — ${notice}` : ""}`;
}

/**
 * The `## Environment` section body (dynamic-prompt renders it under its own
 * heading — the sections pi-remote writes are SUPPRESSED by the forced
 * prompt, so this module is the every-turn channel's source): the headline,
 * what runs where, that the other filesystem is unreachable except by a
 * per-call `host=` (which never moves the environment), that
 * `set_environment`/`/remote-env` moves it, and the host list with the
 * current environment marked.
 */
export function envPromptSection(
	cfg: EnvConfig,
	env: string,
	cwds: Record<string, string | undefined> = {},
	notices?: Record<string, string | undefined>,
): string {
	const body =
		env === LOCAL_ENV
			? "bash, write, grep, find, ls, read, edit, undo_last_edit and on_halt run on this machine. " +
			  "A remote host's filesystem is unreachable from here except through a one-call `host=` override — which never moves the environment."
			: `bash, write, grep, find, ls, read, edit, undo_last_edit and on_halt route to ${env}; paths resolve against its live cwd. ` +
			  "This machine's filesystem is unreachable except for pi's own config (the agent dir and the project `.pi`) and a one-call `host=` override — which never moves the environment.";
	const lines = [
		envHeadline(cfg, env, cwds, notices),
		"",
		body,
		"`set_environment` (tool) or `/remote-env user@host [path]` (human — omitted `path` defaults to the remote user's home) moves the environment. Hosts:"
	];
	for (const h of Object.values(cfg.hosts)) {
		const cwd = cwds[h.name];
		const mark = h.name === env ? " (current)" : h.name === cfg.default ? " (default)" : "";
		lines.push(cwd !== undefined && cwd !== "" ? `- ${h.name} ${h.target}:${cwd}${mark}` : `- ${h.name} ${h.target}${mark}`);
	}
	return lines.join("\n");
}

/** The status line's prefix: `env: local` / `env: dev` — the environment's name alone. */
export function statusEnvToken(env: string): string {
	return `env: ${env}`;
}