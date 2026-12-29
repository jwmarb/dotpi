/**
 * pi-remote — the routed tools: `bash`, `write`, `grep`, `find`, each with an
 * optional `host` parameter, over the per-host tunnels of
 * `lib/remote-tunnel.ts`.
 *
 * The whole extension is gated on configuration at import: no
 * `remoteAgent.hosts` means zero registrations and zero handlers — pi runs
 * untouched (Global Constraint). A MALFORMED `remoteAgent` key is not silence
 * though: it is reported once at `session_start`, because `readRemoteConfig`
 * promises a problem is "reported" and a typo'd host set that vanishes
 * quietly is how remote mode gets blamed for local behaviour.
 *
 * Registration follows the plan's Task 9: the built-in definitions are spread
 * (`createBashToolDefinition`/`createWriteToolDefinition`/…) and their
 * `parameters` gain a `host` literal union; the bash adapter honors pi's exec
 * contract exactly (`onData` streams, abort throws `aborted`, timeout throws
 * `timeout:<secs>` — the parameter is in SECONDS, per pi's own bash schema and
 * the built-in local ops, so `timeoutSec` is `Math.ceil(timeout)`); grep and
 * find carry their own execute over `opsFor(host).grep/find`, formatted with
 * pi's exported helpers so the model sees the built-in layout. `relativize-
 * FindResultPath` and `GREP_MAX_LINE_LENGTH` are mirrored locally because the
 * package's exports map blocks the deep imports that would reach them.
 *
 * Ownership (Review Focus 4): every routed name this extension owns must be
 * won by it — `pi.getAllTools()` is the channel (the probe's sentinel
 * finding). The check re-runs at `session_start` AND at every
 * `before_agent_start`, because pi-fff re-manages tools at `session_start`
 * and `/reload` re-registers; a loser refuses the whole mode (no partial
 * remote mode), naming each incumbent's source path. The active-set mandate
 * (no local-reading search tool stays active in remote mode) is re-asserted
 * on the same cadence — `setActiveTools` lives on `pi`, never on an event's
 * `ctx` (the probe measured it).
 *
 * No silent local fallback, ever: every call passes `opsFor`, the single
 * policy gate — refusal, unknown host, and down tunnels throw loudly there,
 * naming the host.
 */

import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	formatSize,
	truncateHead,
	truncateLine,
	type AgentToolResult,
	type BashOperations,
	type FindToolDetails,
	type GrepToolDetails,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import { SENTINEL, type GrepMatch, type RemoteOps } from "../lib/remote-protocol.js";
import { TUNNEL_STATE_EVENT } from "../lib/tunnel-states.js";
import { SESSION_ENV_EVENT } from "../lib/session-env.js";
import {
	LOCAL_ENV,
	currentEnv,
	currentEnvHost,
	envLabel,
	envFromConfig,
	initEnv,
	publishEnvVar,
	resolveEnvName,
	setEnv,
} from "../lib/remote-env.js";
import {
	hostsPromptSection,
	mapPath,
	parseTarget,
	pruneLocalSearchTools,
	restoreLocalSearchTools,
	resolveHost,
	resolveLsPath,
	isValidRemoteHome,
	statusLineText,
	trackCwd,
	withPendingRemoteTarget,
	type RemoteConfig,
	type RemoteHostConfig,
} from "../lib/remote-config.js";
import {
	OWNED_NAMES,
	appendLog,
	configProblem,
	hostNames,
	opsFor,
	remoteConfig,
	refusalReason,
	selfCheck,
	setRefusal,
	startAll,
	ensureReady,
	stopAll,
	tunnelStates,
	remoteCwdOf,
	remoteCwds,
	remoteHomeOf,
	republishStates,
	type TunnelState,
} from "../lib/remote-tunnel.js";
import { execRemoteHome } from "./remote-exec.js";
import { formatLsEntries } from "./ls.js";
import { hasAtPrefix, wrapRemoteAutocompleteProvider } from "./autocomplete.js";
import {
	formatRemoteCwdForFooter,
	notifyFooterCwdOverrideChanged,
	setFooterCwdOverrideProvider,
} from "../lib/footer-cwd.js";
import {
	clearRemoteResourceProvider,
	createRemoteResourceErrorSnapshot,
	commitRemoteResourceSnapshot,
	bumpRemoteResourceSwitchGeneration,
	isRemoteResourceSnapshotFor,
	getRemoteResourceProvider,
	getRemoteResourceRuntimeHooks,
	invalidateRemoteResourceSnapshot,
	prepareRemoteResourceSnapshot,
	type RemoteResourceSnapshot,
} from "../lib/remote-resource-view.js";
import { registerRemoteResourceViewProvider } from "./resource-view.js";

/** Fail the loader closed when a remote tunnel or refresh fails. */
function failRemoteSnapshot(reason: string): void {
	const provider = getRemoteResourceProvider();
	invalidateRemoteResourceSnapshot(reason);
	if (!provider) return;
	const current = provider.current();
	const cwd = current?.cwd ?? provider.currentCwd?.() ?? "";
	const host = current?.key.split("\u0000")[1] ?? process.env.PI_REMOTE_ENV;
	const snapshot = createRemoteResourceErrorSnapshot(cwd, reason, host);
	commitRemoteResourceSnapshot(snapshot);
	getRemoteResourceRuntimeHooks()?.applyRemoteSnapshot?.(snapshot);
}

/** Recover the remote snapshot after a tunnel that failed and is ready again. */
async function recoverRemoteSnapshot(host: string): Promise<void> {
	const provider = getRemoteResourceProvider();
	const hooks = getRemoteResourceRuntimeHooks();
	if (!provider || !hooks) return;
	const current = provider.current();
	if (!current?.error) return;
	const cwd = provider.currentCwd?.() ?? current.cwd;
	try {
		const snapshot = await prepareRemoteResourceSnapshot({ reason: "switch", target: { host, cwd } });
		if (!snapshot || snapshot.error) return;
		commitRemoteResourceSnapshot(snapshot);
		hooks.applyRemoteSnapshot?.(snapshot);
	} catch {
		// Recovery is best-effort; the tunnel state remains visible.
	}
}
/** The config read once at import: the whole extension is gated on it. */
const cfg = remoteConfig();

/** The status-line key every pi-remote status write shares. */
const STATUS_KEY = "pi-remote";

/**
 * PI_REMOTE_CWD: the env a subagent child seeds its tunnel cwd from at connect
 * (plan decision — the subagent gate honors it). Published on every cwd change:
 * a remoteCwds() diff in onState, after each setCwd the funnel drives, and after
 * the before_agent_start refresh. A JSON map of host → cwd.
 */
/** Host/cwd pair last published by `publishRemoteCwdEnv` (change detection for invalidation). */
let lastPublishedCwdPair: string | undefined;
/** True while a `switchEnvironment` commit is in flight: cwd publications then belong to the switch. */
let switchingEnvironment = false;

export function publishRemoteCwdEnv(): void {
	process.env.PI_REMOTE_CWD = JSON.stringify(remoteCwds());
	notifyFooterCwdOverrideChanged();
	// Outside a switch, a host/cwd change with no valid matching snapshot
	// invalidates the snapshot (fail closed) instead of leaving it stale.
	const host = currentEnvHost();
	if (host === undefined || switchingEnvironment) return;
	const provider = getRemoteResourceProvider();
	const liveCwd = remoteCwdOf(host);
	if (liveCwd !== undefined) provider?.observeLiveCwd?.(host, liveCwd);
	const cwd = liveCwd ?? provider?.currentCwd();
	const pair = `${host}\u0000${cwd ?? ""}`;
	// Validity against the pair being published, not against
	// `PI_REMOTE_ENV` seeding (which may lag the env slot).
	const matchesLivePair = (): boolean => {
		const snapshot = provider?.current();
		return Boolean(snapshot && cwd && isRemoteResourceSnapshotFor(snapshot, host, cwd));
	};
	if (lastPublishedCwdPair === undefined) {
		lastPublishedCwdPair = pair;
		// The first publish is not exempt: a mismatch already present
		// when publishing starts must invalidate, not wait for a change.
		if (provider && !matchesLivePair()) invalidateRemoteResourceSnapshot("cwd changed");
		return;
	}
	if (pair !== lastPublishedCwdPair) {
		lastPublishedCwdPair = pair;
		if (provider && !matchesLivePair()) invalidateRemoteResourceSnapshot("cwd changed");
	}
}

/**
 * The footer-cwd override for the CURRENT environment: a remote env's live
 * mirror cwd, formatted with that host's home. Local is no override (the
 * footer's local pwd is correct); a remote host with no cwd yet (unestablished)
 * or an unknown host is the literal placeholder — never `undefined` in a
 * remote environment, or the footer would fall back to the misleading local
 * cwd. Read live by the footer through `lib/footer-cwd.ts`, so a `cd` shows
 * on the next render without a snapshot taken at registration.
 */
function footerCwdOverrideValue(): string | undefined {
	const host = currentEnvHost();
	if (host === undefined) return undefined;
	try {
		const cwd = remoteCwdOf(host);
		if (!cwd) return "(remote cwd unavailable)"; // undefined or "" (unestablished)
		return formatRemoteCwdForFooter(cwd, remoteHomeOf(host));
	} catch {
		return "(remote cwd unavailable)";
	}
}

/** Contexts that already registered the remote `@` autocomplete provider. */
const autocompleteRegisteredFor = new WeakSet<ExtensionContext>();

/**
 * A fail-closed autocomplete provider: in a remote environment an `@` prefix
 * yields no suggestions (never local); everything else delegates. Built
 * explicitly, not spread from `current` — `applyCompletion` /
 * `shouldTriggerFileCompletion` live on the prototype of the
 * `CombinedAutocompleteProvider` class.
 */
function failClosedAutocompleteProvider(current: AutocompleteProvider): AutocompleteProvider {
	return {
		...(current.triggerCharacters !== undefined ? { triggerCharacters: current.triggerCharacters } : {}),
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			if (currentEnvHost() !== undefined) {
				const line = lines[cursorLine] ?? "";
				if (hasAtPrefix(line.slice(0, cursorCol))) return null;
			}
			return current.getSuggestions(lines, cursorLine, cursorCol, options);
		},
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
			current.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
		...(current.shouldTriggerFileCompletion !== undefined
			? {
					shouldTriggerFileCompletion: (lines: string[], cursorLine: number, cursorCol: number) =>
						current.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol),
				}
			: {}),
	};
}

/**
 * Build the primary autocomplete factory. The fail-closed behavior lives
 * INSIDE this factory: pi's `addAutocompleteProvider` pushes the factory and
 * then re-runs setup over every registered wrapper, so a second
 * `addAutocompleteProvider` call after a throw would re-run over the same
 * failing wrapper and throw again. Degrading here is the only path that
 * actually takes effect.
 */
function remoteAutocompleteFactory(config: RemoteConfig): (current: AutocompleteProvider) => AutocompleteProvider {
	return (current) => {
		try {
			return wrapRemoteAutocompleteProvider(current, { config, currentHost: currentEnvHost, opsFor, remoteHomeOf });
		} catch {
			try {
				return failClosedAutocompleteProvider(current);
			} catch {
				// `current` itself is unusable: return a provider that can only
				// suppress remote `@` (no local suggestions).
				return {
					async getSuggestions(lines, cursorLine, cursorCol) {
						if (currentEnvHost() !== undefined) {
							const line = lines[cursorLine] ?? "";
							if (hasAtPrefix(line.slice(0, cursorCol))) return null;
						}
						return null;
					},
					applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
				};
			}
		}
	};
}

/**
 * Register the remote `@` autocomplete provider once per UI context. The
 * WeakSet guard keeps repeated `session_start` calls (e.g. `/reload`) from
 * stacking providers; `session_shutdown` deletes the context so a fresh
 * session can register again. Registration errors are reported, never thrown
 * into `session_start`; a failed registration leaves the context unregistered
 * so a later `session_start` retries.
 */
function registerRemoteAutocomplete(config: RemoteConfig, ctx: ExtensionContext): void {
	if (!ctx.hasUI || autocompleteRegisteredFor.has(ctx)) return;
	try {
		ctx.ui.addAutocompleteProvider(remoteAutocompleteFactory(config));
		autocompleteRegisteredFor.add(ctx);
	} catch (err) {
		try {
			ctx.ui.notify(`pi-remote: autocomplete registration failed: ${err instanceof Error ? err.message : String(err)}`, "error");
		} catch {
			// Contained: a failing notify must not throw into session_start either.
		}
	}
}
/**
 * The names this extension registers and the self-check guards. OWNED_NAMES in
 * full: the probe measured the edit trio as package-owned (no sentinel) when
 * the trio was excluded, but the vendored copy now carries the sentinel
 * (edit.ts/read.ts/edit-undo.ts) — so an incumbent winning `read`/`edit`/
 * `undo_last_edit` is a real split-brain (routed tools pass while the trio
 * silently does local I/O) and the check must refuse it.
 */
export const OWNED_HERE: readonly string[] = OWNED_NAMES;

/** The search names this extension owns remotely — they stay active in remote mode. */
const OWNED_SEARCH_NAMES = ["grep", "find"] as const;

/**
 * The pre-prune active set, captured ONCE at `session_start`: what
 * `restoreLocalSearchTools` puts back when the environment moves to local.
 * Once per process — a `/reload` must not capture a mid-prune set (the
 * restore would have nothing to restore).
 */
let savedSearchTools: string[] = [];

/**
 * Whether PI-REMOTE itself pruned the search family (W6b): the local restore
 * only undoes pi-remote's OWN prune, so the every-turn re-assertion never
 * resurrects a tool the user (or a sibling) removed mid-session. Module state,
 * like `savedSearchTools`.
 */
let prunedSearchTools = false;

/**
 * The active-set rule per environment (step 5c): local RESTORES the saved
 * search tools, remote PRUNES them. Re-asserted at `session_start`, every
 * `before_agent_start`, and after every environment switch — but the local
 * branch only restores what pi-remote itself pruned (W6b): with nothing of
 * ours pruned there is nothing to restore, and a mid-session removal stands.
 */
function applyActiveSet(pi: ExtensionAPI): void {
	const active = pi.getActiveTools();
	if (currentEnvHost() === undefined) {
		if (!prunedSearchTools) return;
		pi.setActiveTools(restoreLocalSearchTools(active, savedSearchTools));
		prunedSearchTools = false;
	} else {
		pi.setActiveTools(pruneLocalSearchTools(active, [...OWNED_SEARCH_NAMES]));
		prunedSearchTools = true;
	}
}

/**
 * The `[env …]` line (step 5h): where the call actually ran — the per-call
 * `host` override when the call carried one, else the current environment's
 * host, `local` when the environment is local.
 */
function envLine(config: RemoteConfig, target: string | undefined, localCwd?: string): string {
	// The LOCAL label names the cwd the call actually resolves against —
	// ctx.cwd, which /cd moves (the built-ins resolve
	// `resolveToCwd(path, ctx?.cwd || cwd)`) — not the launch cwd, which goes
	// stale after a /cd. The remote label keeps the mirror's live cwd.
	return `[env ${target === undefined ? `local ${localCwd ?? config.localCwd}` : envLabel(config, target, remoteCwds())}]`;
}

/**
 * Append the joined blocks to a tool result the way the vendored
 * `stampEnvLine` does (W3): ONE append to the LAST text block — a new text
 * block when the result carries none — so a multi-block result is not stamped
 * once per block and an image-only result still carries the line. The bash
 * funnel's notice behavior, reused for the `[env …]` line. Empty blocks drop;
 * an all-empty block list returns the result untouched.
 */
export function appendResultText<T extends { content: ReadonlyArray<{ type: string; text?: string }> }>(result: T, blocks: Array<string | undefined>): T {
	const text = blocks.filter((b): b is string => b !== undefined && b !== "").join("\n\n");
	if (text === "") return result;
	const content = result.content.map((block) => ({ ...block }));
	let appended = false;
	for (let i = content.length - 1; i >= 0; i--) {
		const block = content[i]!;
		if (block.type === "text") {
			content[i] = { ...block, text: `${block.text ?? ""}\n\n${text}` };
			appended = true;
			break;
		}
	}
	if (!appended) content.push({ type: "text", text });
	// SAFETY: the append only touches text blocks' `text`; the element type
	// widens structurally, which the pi boundary revalidates.
	return { ...result, content } as T;
}

// pi's built-in defaults, mirrored because the package root does not export
// them and its exports map blocks deep imports (measured 2026-12-12):
// grep.js DEFAULT_LIMIT, find.js DEFAULT_LIMIT, truncate.ts
// GREP_MAX_LINE_LENGTH.
const GREP_DEFAULT_LIMIT = 100;
const FIND_DEFAULT_LIMIT = 1000;
const GREP_MAX_LINE_CHARS = 500;

/** The `host` parameter every routed tool carries: an optional literal union of the configured host names. */
function hostParameter() {
	return Type.Optional(Type.Union(hostNames().map((name) => Type.Literal(name))));
}

/** The description suffix: the ownership sentinel + the environment rule (step 5g). */
function remoteDescription(src: string, config: RemoteConfig): string {
	return `${src} ${SENTINEL} Routes to the current environment; \`host\` overrides this call only; \`set_environment\`/\`/remote-env\` moves the environment.`;
}

/** The one promptGuidelines bullet: the environment rule + the host set (step 5g). */
function hostGuideline(config: RemoteConfig): string {
	return `This call routes to the current environment; the optional \`host\` parameter overrides this call only. Configured hosts: ${hostNames().join(", ")}. \`set_environment\` (tool) or \`/remote-env\` (human) moves the environment.`;
}

/** The cd-guidance bullet: how the remote cwd moves (plan decision 2: PARSE). */
function cwdGuideline(): string {
	return "The remote cwd is tracked from your commands: the last `cd` in a command moves that host's cwd, and later calls run there. `cd -`, `$VAR`/`$(…)`, subshells and braces are not tracked (the result says so); a bare `cd` or `~` returns to the agent's home.";
}

/**
 * resolveHost + opsFor: the loud gate every routed call passes. Unknown
 * host, refusal, and a down tunnel all throw here, naming the host — there
 * is no branch that falls back to local.
 */
function opsForHost(config: RemoteConfig, host: string | undefined): { ops: RemoteOps; host: RemoteHostConfig } {
	const resolved = resolveHost(config, host);
	if ("error" in resolved) throw new Error(resolved.error);
	return { ops: opsFor(resolved.host.name), host: resolved.host };
}

/**
 * The bash adapter: pi's exec contract honored over a tunnel. `timeout`
 * arrives in SECONDS — pi's bash schema says so and the built-in local ops
 * multiply it by 1000 (bash.js `resolveTimeoutMs`) — so the wire's
 * `timeoutSec` is `Math.ceil(timeout)`, and the throws are the built-in's
 * grammar: `aborted`, and `timeout:${timeout}` with the same seconds value
 * (the agent already reports signal deaths as 128 + signum). `env` is
 * dropped: the remote agent runs with its own environment.
 */
function bashOperations(config: RemoteConfig, host: string | undefined, onNotice?: (notice: string) => void): BashOperations {
	const { ops, host: target } = opsForHost(config, host);
	return {
		exec: async (command, cwd, { onData, signal, timeout }) => {
			if (signal?.aborted) throw new Error("aborted");
			const result = await ops.exec({
				command,
				cwd,
				...(timeout !== undefined ? { timeoutSec: Math.ceil(timeout) } : {}),
				...(signal ? { signal } : {}),
				onData,
			});
			if (result.aborted) throw new Error("aborted");
			if (result.timedOut) throw new Error(`timeout:${timeout}`);
			// The tunnel owns the cwd; the extension only drives it (plan decision).
			const current = remoteCwdOf(target.name);
			// trackCwd's `~` fallback is the AGENT's home (the ping's answer, cached
			// on the tunnel) — not the mirror's cwd and not a config seed.
			const home = remoteHomeOf(target.name) ?? config.localCwd;
			// The exit-0 gate (C2): a command that failed never moved the shell —
			// `git checkout main && cd sub` that fails at checkout, or
			// `test -d /srv/x && cd /srv/x` whose test fails — left bash in the OLD
			// directory, so tracking its `cd` would move the mirror (and every later
			// relative path) to a base the model did not choose.
			const tracked = result.exitCode === 0 && current !== undefined ? trackCwd(command, current, home) : null;
			let cwdNotice: string | undefined;
			if (tracked?.kind === "move") {
				try {
					cwdNotice = `remote cwd → ${await ops.setCwd(tracked.cwd)}`;
					// PI_REMOTE_CWD follows the mirror (W2): a subagent delegated
					// after this cd must seed the NEW cwd, not the pre-cd one.
					publishRemoteCwdEnv();
				} catch (err) {
					// The target refused the move (W1): the command already ran, and
					// a rejected setCwd must not discard its output out of `exec` —
					// the refusal rides the notice channel instead.
					cwdNotice = `remote cwd not moved: the target refused ${tracked.cwd} (${err instanceof Error ? err.message : String(err)})`;
				}
			} else if (tracked?.kind === "untracked") {
				cwdNotice = `remote cwd not tracked: ${tracked.untracked}`;
			}
			if (cwdNotice !== undefined) onNotice?.(cwdNotice);
			return { exitCode: result.exitCode, ...(cwdNotice !== undefined ? { cwdNotice } : {}) };
		},
	};
}

/** The search root: pi's own resolution of the call's `path`, plus the mapPath decision its results relativize against. */
interface SearchRoot {
	searchPath: string;
	root: { kind: "remote"; path: string } | { kind: "local" };
}

function searchRoot(config: RemoteConfig, host: RemoteHostConfig, ctx: { cwd?: string } | undefined, searchDir: string | undefined): SearchRoot {
	// The search path resolves LOCALLY (pi's own resolution of the call's `path`);
	// mapPath maps it into the target's LIVE cwd — the dynamic base (T7). The ops'
	// own gate maps the same path with the same base, so the two agree.
	const searchPath = path.resolve(ctx?.cwd || config.localCwd, searchDir || ".");
	const decision = mapPath(config, host, searchPath, remoteCwdOf(host.name) ?? "");
	if (decision.kind === "error") throw new Error(decision.message);
	return { searchPath, root: decision };
}

/**
 * One result path as the model sees it in the built-in layout: relative to
 * the search root when under it, the file's own name otherwise. Remote paths
 * are posix (the agent's world); local-exception paths are platform paths.
 * Mirrors pi's built-in formatPath / relativizeFindResultPath — neither is
 * exported from the package root, and the exports map blocks deep imports.
 */
function displayPath(root: { kind: "remote"; path: string } | { kind: "local" }, searchPath: string, p: string): string {
	if (root.kind === "remote") {
		const rel = path.posix.relative(root.path, p);
		return rel !== "" && !rel.startsWith("..") ? rel : path.posix.basename(p);
	}
	const rel = path.relative(searchPath, p);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : path.basename(p);
}

/**
 * The ownership self-check (Review Focus 4), re-run at `session_start` and at
 * every `before_agent_start`. A loser refuses the whole mode — every routed
 * call then throws, naming each incumbent's source path — and the status line
 * says so. A passing check after a refusal lifts it: the incumbent is gone,
 * so the mode resumes (the session_start caller restarts the tunnels the
 * refusal had blocked).
 */
function runSelfCheck(pi: ExtensionAPI, ctx: ExtensionContext | undefined, onRestored: (() => void) | undefined): void {
	const report = selfCheck(pi.getAllTools(), OWNED_HERE);
	if (report.ok) {
		if (refusalReason() !== undefined) {
			setRefusal(undefined);
			ctx?.ui.notify("pi-remote: routed-tool ownership restored — remote mode resumed", "info");
			onRestored?.();
		}
		return;
	}
	const held = report.missing.map((m) => `${m.name}: ${m.winner}`).join("; ");
	setRefusal(`every routed call will throw — ${held}`);
	ctx?.ui.setStatus(STATUS_KEY, `remote: REFUSED — ${report.missing.map((m) => m.name).join(", ")}`);
	ctx?.ui.notify(`pi-remote: REFUSED — ${held}`, "error");
}

function registerBash(pi: ExtensionAPI, config: RemoteConfig): void {
	const src = createBashToolDefinition(config.localCwd);
	const parameters = Type.Object({ ...src.parameters.properties, host: hostParameter() });
	pi.registerTool({
		...src,
		description: remoteDescription(src.description, config),
		parameters,
		promptGuidelines: [...(src.promptGuidelines ?? []), hostGuideline(config), cwdGuideline()],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { host, ...rest } = params;
			const target = host ?? currentEnvHost();
			if (target === undefined) {
				// LOCAL branch: the built-in bash over pi's LOCAL ops — no operations
				// override, no trackCwd, no opsForHost: the local branch never touches
				// the tunnel gate (step 5a).
				const toolResult = await createBashToolDefinition(config.localCwd).execute(toolCallId, rest, signal, onUpdate, ctx);
				return appendResultText(toolResult, [envLine(config, undefined, ctx?.cwd)]);
			}
			// The built-in bash reads only `exitCode` from the operations' result —
			// the funnel's cwdNotice rides out through the callback and is appended
			// to the text the model sees (plan T7), together with the [env …] line.
			let notice: string | undefined;
			const operations = bashOperations(config, target, (n) => {
				notice = n;
			});
			// The built-in bash implementation over this call's host tunnel. The
			// definition's execute (not the wrapped tool's) keeps the fifth `ctx`
			// argument, so the built-in's ctx?.cwd resolution is preserved.
			const toolResult = await createBashToolDefinition(config.localCwd, { operations }).execute(toolCallId, rest, signal, onUpdate, ctx);
			return appendResultText(toolResult, [notice, envLine(config, target)]);
		},
	});
}

function registerWrite(pi: ExtensionAPI, config: RemoteConfig): void {
	const src = createWriteToolDefinition(config.localCwd);
	const parameters = Type.Object({ ...src.parameters.properties, host: hostParameter() });
	pi.registerTool({
		...src,
		description: remoteDescription(src.description, config),
		parameters,
		promptGuidelines: [...(src.promptGuidelines ?? []), hostGuideline(config)],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { host, ...rest } = params;
			const target = host ?? currentEnvHost();
			if (target === undefined) {
				// LOCAL branch: pi's built-in write over pi's local ops (step 5a).
				const toolResult = await createWriteToolDefinition(config.localCwd).execute(toolCallId, rest, signal, onUpdate, ctx);
				return appendResultText(toolResult, [envLine(config, undefined, ctx?.cwd)]);
			}
			const { ops } = opsForHost(config, target);
			// RemoteOps.writeFile/mkdir are structurally pi's WriteOperations;
			// the gate maps every path through mapPath at call time.
			const toolResult = await createWriteToolDefinition(config.localCwd, { operations: ops }).execute(toolCallId, rest, signal, onUpdate, ctx);
			return appendResultText(toolResult, [envLine(config, target)]);
		},
	});
}

function registerGrep(pi: ExtensionAPI, config: RemoteConfig): void {
	const src = createGrepToolDefinition(config.localCwd);
	const parameters = Type.Object({ ...src.parameters.properties, host: hostParameter() });
	pi.registerTool({
		...src,
		description: remoteDescription(src.description, config),
		parameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { host, ...rest } = params;
			const target = host ?? currentEnvHost();
			if (target === undefined) {
				// LOCAL branch: the built-in grep over pi's local ops (step 5a) —
				// no searchRoot, no opsForHost, no tunnel gate.
				const toolResult = await createGrepToolDefinition(config.localCwd).execute(_toolCallId, rest, signal, _onUpdate, ctx);
				return appendResultText(toolResult, [envLine(config, undefined, ctx?.cwd)]);
			}
			const { pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = rest;
			const { ops, host: hostCfg } = opsForHost(config, target);
			const { searchPath, root } = searchRoot(config, hostCfg, ctx, searchDir);
			if (signal?.aborted) throw new Error("Operation aborted");
			const contextLines = context && context > 0 ? context : 0;
			const effectiveLimit = Math.max(1, limit ?? GREP_DEFAULT_LIMIT);
			const result = await ops.grep({
				pattern,
				path: searchPath,
				glob: glob ?? null,
				ignoreCase: ignoreCase ?? false,
				literal: literal ?? false,
				context: contextLines,
				limit: effectiveLimit,
				...(signal ? { signal } : {}),
			});
			if (signal?.aborted) throw new Error("Operation aborted");
			if (result.matches.length === 0) {
				// The annotation keeps the literals exact: appendResultText's generic
				// infers T from the argument, and an unannotated literal would widen
				// `type: "text"` to `string` — the pi boundary refuses the widened shape.
				const empty: AgentToolResult<GrepToolDetails | undefined> = { content: [{ type: "text", text: "No matches found" }], details: undefined };
				return appendResultText(empty, [envLine(config, target)]);
			}
			// Context lines per match window, as the built-in's formatBlock prints
			// them: the agent returns matches and context as separate arrays, so
			// each match re-collects its own ±window (overlaps repeat, as they
			// do in the built-in's per-match blocks).
			const contextByPath = new Map<string, GrepMatch[]>();
			for (const c of result.context) {
				const list = contextByPath.get(c.path) ?? [];
				list.push(c);
				contextByPath.set(c.path, list);
			}
			let linesTruncated = false;
			const outputLines: string[] = [];
			const emit = (rel: string, line: number, text: string, isMatch: boolean): void => {
				const { text: truncated, wasTruncated } = truncateLine(text.replace(/\r/g, "").replace(/\n$/, ""));
				if (wasTruncated) linesTruncated = true;
				outputLines.push(isMatch ? `${rel}:${line}: ${truncated}` : `${rel}-${line}- ${truncated}`);
			};
			for (const match of result.matches) {
				const rel = displayPath(root, searchPath, match.path);
				if (contextLines > 0) {
					const window = (contextByPath.get(match.path) ?? [])
						.filter((c) => c.line !== match.line && c.line >= match.line - contextLines && c.line <= match.line + contextLines)
						.sort((a, b) => a.line - b.line);
					for (const c of window) emit(rel, c.line, c.text, false);
				}
				emit(rel, match.line, match.text, true);
			}
			const rawOutput = outputLines.join("\n");
			// Byte cap only: the match limit already capped the rows (the built-in's reasoning).
			const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
			let output = truncation.content;
			const details: GrepToolDetails = {};
			const notices: string[] = [];
			if (result.limitReached) {
				notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
				details.matchLimitReached = effectiveLimit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (linesTruncated) {
				notices.push(`Some lines truncated to ${GREP_MAX_LINE_CHARS} chars. Use read tool to see full lines`);
				details.linesTruncated = true;
			}
			if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
			const final: AgentToolResult<GrepToolDetails | undefined> = { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
			return appendResultText(final, [envLine(config, target)]);
		},
	});
}

function registerFind(pi: ExtensionAPI, config: RemoteConfig): void {
	const src = createFindToolDefinition(config.localCwd);
	const parameters = Type.Object({ ...src.parameters.properties, host: hostParameter() });
	pi.registerTool({
		...src,
		description: remoteDescription(src.description, config),
		parameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { host, ...rest } = params;
			const target = host ?? currentEnvHost();
			if (target === undefined) {
				// LOCAL branch: the built-in find over pi's local ops (step 5a).
				const toolResult = await createFindToolDefinition(config.localCwd).execute(_toolCallId, rest, signal, _onUpdate, ctx);
				return appendResultText(toolResult, [envLine(config, undefined, ctx?.cwd)]);
			}
			const { pattern, path: searchDir, limit } = rest;
			const { ops, host: hostCfg } = opsForHost(config, target);
			const { searchPath, root } = searchRoot(config, hostCfg, ctx, searchDir);
			if (signal?.aborted) throw new Error("Operation aborted");
			const effectiveLimit = limit ?? FIND_DEFAULT_LIMIT;
			const result = await ops.find({ pattern, path: searchPath, limit: effectiveLimit, ...(signal ? { signal } : {}) });
			if (signal?.aborted) throw new Error("Operation aborted");
			if (result.paths.length === 0) {
				const empty: AgentToolResult<FindToolDetails | undefined> = { content: [{ type: "text", text: "No files found matching pattern" }], details: undefined };
				return appendResultText(empty, [envLine(config, target)]);
			}
			const relativized = result.paths.map((p) => displayPath(root, searchPath, p));
			const resultLimitReached = relativized.length >= effectiveLimit;
			const rawOutput = relativized.join("\n");
			const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
			let output = truncation.content;
			const details: FindToolDetails = {};
			const notices: string[] = [];
			if (resultLimitReached) {
				notices.push(`${effectiveLimit} results limit reached`);
				details.resultLimitReached = effectiveLimit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
			const final: AgentToolResult<FindToolDetails | undefined> = { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
			return appendResultText(final, [envLine(config, target)]);
		},
	});
}

/** Race `work` against an abort signal, rejecting with exactly `Error("Operation aborted")`. The listener is removed in `finally`; the underlying promise may still settle late (its rejection is absorbed by the race), but its result is never used after an abort. No wire cancel is added for `readdir` — the protocol has none. A no-op catch is attached to the returned promise so a caller that attaches a rejection handler after a tick does not trip unhandled-rejection detection; the promise's state is unchanged for later handlers. */
function withAbort<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
	if (!signal) return work();
	if (signal.aborted) {
		const rejected = Promise.reject<T>(new Error("Operation aborted"));
		rejected.catch(() => {});
		return rejected;
	}
	const raced = (async (): Promise<T> => {
		let onAbort: (() => void) | undefined;
		const abortPromise = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new Error("Operation aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([work(), abortPromise]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
	})();
	raced.catch(() => {});
	return raced;
}

function registerLs(pi: ExtensionAPI, config: RemoteConfig): void {
	const src = createLsToolDefinition(config.localCwd);
	const parameters = Type.Object({ ...src.parameters.properties, host: hostParameter() });
	pi.registerTool({
		...src,
		description: remoteDescription(src.description, config),
		parameters,
		execute(toolCallId, params, signal, onUpdate, ctx) {
			const { host, ...rest } = params;
			const target = host ?? currentEnvHost();
			if (target === undefined) {
				// LOCAL branch: the built-in ls over pi's local ops (step 5a).
				return createLsToolDefinition(config.localCwd).execute(toolCallId, rest, signal, onUpdate, ctx).then((toolResult) =>
					appendResultText(toolResult, [envLine(config, undefined, ctx?.cwd)]),
				);
			}
			return withAbort(signal, async () => {
				// Inside the callback (not the synchronous prefix): an
				// unknown host / down tunnel must reject the returned
				// promise, never throw out of `execute` before one exists.
				const { ops, host: hostCfg } = opsForHost(config, target);
				if (signal?.aborted) throw new Error("Operation aborted");
				// The live cwd/home mirrors. A tilde input needs a home; only then
				// is the remote $HOME lookup run, and only against a live remote cwd.
				let remoteCwd = remoteCwdOf(hostCfg.name);
				let remoteHome = remoteHomeOf(hostCfg.name);
				const rawPath = typeof rest.path === "string" ? rest.path : undefined;
				const tildeInput = (rawPath?.startsWith("@") ? rawPath.slice(1) : rawPath);
				const isWin32 = process.platform === "win32" || path.sep === "\\";
				const needsHome = tildeInput === "~" || tildeInput?.startsWith("~/") === true || (isWin32 && tildeInput?.startsWith("~\\") === true);
				if (needsHome && !isValidRemoteHome(remoteHome) && remoteCwd !== undefined && remoteCwd !== "" && path.posix.isAbsolute(remoteCwd)) {
					remoteHome = await execRemoteHome(config, hostCfg.name, ops, remoteCwd, remoteHome, signal);
				}
				if (signal?.aborted) throw new Error("Operation aborted");
				const decision = resolveLsPath(config, hostCfg, rawPath, ctx?.cwd, remoteCwd ?? "", remoteHome);
				if (decision.kind === "error") throw new Error(decision.message);
				if (signal?.aborted) throw new Error("Operation aborted");
				let entries;
				try {
					entries = await ops.readdir(decision);
				} catch (err) {
					const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
					if (code === "not_found" || code === "ENOENT") throw new Error(`Path not found: ${decision.path}`);
					if (code === "not_a_directory" || code === "ENOTDIR") throw new Error(`Not a directory: ${decision.path}`);
					throw err;
				}
				if (signal?.aborted) throw new Error("Operation aborted");
				return appendResultText(formatLsEntries(entries, rest.limit), [envLine(config, target)]);
			});
		},
	});
}

/**
 * The environment report (the `set_environment` no-argument form and
 * `/remote-env` with no argument): the current environment, its cwd, and the
 * host list — the three facts a reader needs before moving the environment.
 * Both forms state the same `/remote-env` help: `path` is optional and an
 * omitted `path` defaults to the remote user's home.
 */
function environmentReport(config: RemoteConfig): string {
	const env = currentEnv();
	const cwds = remoteCwds();
	const cwd = env === LOCAL_ENV ? config.localCwd : cwds[env] ?? config.seedCwds?.[env] ?? "(not established)";
	const moveLine = "Move it with `set_environment` (tool) or `/remote-env user@host [path]` (human — path is optional: omitted `path` defaults to the remote user's home; it moves the target's cwd as part of the switch; local ignores a cwd and rides this machine's own); the per-call `host` parameter overrides one call only and never moves the environment.";
	return [
		`Current environment: ${env}`,
		`cwd: ${cwd}`,
		`Hosts: ${Object.values(config.hosts).map((h) => `${h.name} ${h.target}`).join(", ")}`,
		moveLine,
	].join("\n");
}

/**
 * Readiness gate + cwd move for a remote switch: `opsFor(name).cwd()` throws
 * the tunnelUnavailable grammar before anything moves, and a requested cwd
 * is set as part of the switch. Returns the effective target cwd.
 */
async function gateTargetCwd(name: string, requestedCwd: string | undefined): Promise<string> {
	// Readiness only: the tunnel cwd moves in moveTargetCwd AFTER preparation.
	const current = await opsFor(name).cwd();
	if (requestedCwd !== undefined && requestedCwd !== "") return requestedCwd;
	return current;
}

/**
 * Move the target tunnel cwd, called only after the target snapshot prepared.
 * Returns the cwd captured before the move, so a later commit-step failure
 * can restore it; `undefined` when no move was requested.
 */
async function moveTargetCwd(name: string, requestedCwd: string | undefined): Promise<string | undefined> {
	if (requestedCwd === undefined || requestedCwd === "") return undefined;
	const previous = await opsFor(name).cwd();
	await opsFor(name).setCwd(requestedCwd);
	return previous;
}

/** Restore a tunnel cwd captured by {@link moveTargetCwd}. */
async function restoreTargetCwd(name: string, previousCwd: string | undefined): Promise<void> {
	if (previousCwd === undefined || previousCwd === "") return;
	await opsFor(name).setCwd(previousCwd);
}

/**
 * Prepare the target snapshot before the environment moves, under a pending
 * target override. No provider/hooks means no snapshot preparation is
 * available (the loader has not registered yet) and the switch proceeds on
 * the legacy env move alone. A failed preparation restores the previous
 * snapshot and rejects, leaving the old environment untouched.
 */
async function prepareTargetSnapshot(name: string, cwd: string): Promise<RemoteResourceSnapshot | undefined> {
	const provider = getRemoteResourceProvider();
	const hooks = getRemoteResourceRuntimeHooks();
	if (!provider || !hooks) return undefined;
	const previous = provider.current();
	const previousLastTarget = provider.getLastTarget?.();
	const previousLiveTarget = provider.getLiveTarget?.();
	const restorePrevious = (): void => {
		try {
			if (previous) provider.commit(previous);
			if (typeof provider.setLastTarget === "function") provider.setLastTarget(previousLastTarget);
			if (typeof provider.setLiveTarget === "function") provider.setLiveTarget(previousLiveTarget);
		} catch {
			// Restoration is best-effort; the original failure still propagates.
		}
	};
	try {
		const snapshot = await withPendingRemoteTarget({ host: name, cwd }, () =>
			prepareRemoteResourceSnapshot({ reason: "switch", target: { host: name, cwd } }),
		);
		if (!snapshot) return undefined;
		if (snapshot.error) {
			restorePrevious();
			throw new Error(snapshot.error);
		}
		return snapshot;
	} catch (error) {
		restorePrevious();
		throw error;
	}
}

/** Local switches reload through the loader hooks, never `AgentSession.reload`. */
async function reloadLocalResourcesForSwitch(): Promise<void> {
	const hooks = getRemoteResourceRuntimeHooks();
	if (!hooks) return;
	await hooks.reloadLocalResources();
	hooks.rebuildSystemPrompt();
}

export interface SwitchEnvironmentOptions {
	/** Requested remote cwd for the switch; ignored for local. */
cwd?: string;
	/** Test seam: readiness gate returning the effective target cwd. */
gateTarget?: (name: string, cwd: string | undefined) => Promise<string>;
	/** Test seam: target snapshot preparation. */
	prepareTarget?: (target: { host: string; cwd: string }) => Promise<RemoteResourceSnapshot | undefined>;
	/** Test seam: tunnel cwd move, run only after preparation succeeds. */
	/** Test seam: tunnel cwd move, run only after preparation succeeds. Returns the previous cwd. */
	moveTargetCwd?: (name: string, cwd: string | undefined) => Promise<string | undefined>;
	/** Test seam: restore a tunnel cwd captured by `moveTargetCwd` after a later failure. */
	restoreTargetCwd?: (name: string, previousCwd: string | undefined) => Promise<void>;
}

/** Serializes `switchEnvironment` commits so concurrent movers never interleave. */
let switchChain: Promise<void> = Promise.resolve();

/**
 * The switch both movers perform: prepare the target snapshot (remote)
 * before moving, then invalidate, move the slot, publish env/state/cwd,
 * commit the prepared snapshot, and refresh the active set. Tool switches
 * never trigger a session reload; local switches reload via the bridge hooks.
 * Serialized: a second switch waits for the first to commit.
 */
export async function switchEnvironment(
	config: RemoteConfig,
	name: string,
	pi: ExtensionAPI,
	setStatus: (text: string) => void,
	ui?: { refreshAutocomplete?: () => void },
	options: SwitchEnvironmentOptions = {},
): Promise<void> {
	const run = switchChain.then(
		() => doSwitchEnvironment(config, name, pi, setStatus, ui, options),
		() => doSwitchEnvironment(config, name, pi, setStatus, ui, options),
	);
	switchChain = run.catch(() => {});
	return run;
}

async function doSwitchEnvironment(
	config: RemoteConfig,
	name: string,
	pi: ExtensionAPI,
	setStatus: (text: string) => void,
	ui: { refreshAutocomplete?: () => void } | undefined,
	options: SwitchEnvironmentOptions,
): Promise<void> {
	switchingEnvironment = true;
	const previousEnv = currentEnv();
	const previousSnapshot = getRemoteResourceProvider()?.current();
	const previousLastTarget = getRemoteResourceProvider()?.getLastTarget?.();
	const previousLiveTarget = getRemoteResourceProvider()?.getLiveTarget?.();
	let moved = false;
	let previousTargetCwd: string | undefined;
	try {
		let snapshot: RemoteResourceSnapshot | undefined;
		if (name !== LOCAL_ENV) {
			// Custom switch options own their lifecycle seam; production switches still require readiness.
			if (!options.gateTarget && !options.prepareTarget && !options.moveTargetCwd) await ensureReady(name, config);
			const targetCwd = await (options.gateTarget ?? gateTargetCwd)(name, options.cwd);
			snapshot = await (options.prepareTarget
				? options.prepareTarget({ host: name, cwd: targetCwd })
				: prepareTargetSnapshot(name, targetCwd));
			if (snapshot?.error) throw new Error(snapshot.error);
			// Tunnel cwd moves only after preparation succeeds.
			// Tunnel cwd moves only after preparation succeeds; keep the
			// previous cwd so a later commit-step failure can restore it.
			previousTargetCwd = await (options.moveTargetCwd ?? moveTargetCwd)(name, options.cwd);
			bumpRemoteResourceSwitchGeneration();
			invalidateRemoteResourceSnapshot("switch");
		} else {
			bumpRemoteResourceSwitchGeneration();
			invalidateRemoteResourceSnapshot("switch:local");
		}
		setEnv(name);
		moved = true;
		publishEnvVar();
		republishStates();
		pi.events?.emit(SESSION_ENV_EVENT, { env: currentEnv(), host: currentEnvHost(), at: new Date().toISOString() });
		publishRemoteCwdEnv();
		if (snapshot) {
			commitRemoteResourceSnapshot(snapshot);
			getRemoteResourceRuntimeHooks()?.applyRemoteSnapshot?.(snapshot);
			getRemoteResourceRuntimeHooks()?.rebuildSystemPrompt?.();
			bumpRemoteResourceSwitchGeneration();
		}
		if (name === LOCAL_ENV) await reloadLocalResourcesForSwitch();
		applyActiveSet(pi);
		setStatus(statusLineText(config, currentEnv(), tunnelStates()));
		ui?.refreshAutocomplete?.();
	} catch (error) {
		if (moved) {
			try {
				setEnv(previousEnv);
				publishEnvVar();
				republishStates();
				const provider = getRemoteResourceProvider();
				if (provider && previousSnapshot) provider.commit(previousSnapshot);
				if (provider && typeof provider.setLastTarget === "function") provider.setLastTarget(previousLastTarget);
				if (provider && typeof provider.setLiveTarget === "function") provider.setLiveTarget(previousLiveTarget);
				if (previousEnv === LOCAL_ENV) {
					// Restore the local loader and prompt state after a failed remote switch.
					try {
						await reloadLocalResourcesForSwitch();
					} catch {
						// Rollback is best-effort; the original failure still propagates.
					}
				} else if (previousSnapshot) {
					try {
						getRemoteResourceRuntimeHooks()?.applyRemoteSnapshot?.(previousSnapshot);
						getRemoteResourceRuntimeHooks()?.rebuildSystemPrompt?.();
					} catch {
						// Loader restoration is best-effort; the original failure still propagates.
					}
				}
				applyActiveSet(pi);
				publishRemoteCwdEnv();
				setStatus(statusLineText(config, previousEnv, tunnelStates()));
				ui?.refreshAutocomplete?.();
			} catch {
				// Rollback is best-effort; the original failure still propagates.
			}
			// Invalidate any refresh captured before this rollback so it cannot
			// reclaim the new snapshot over the restored previous one.
			bumpRemoteResourceSwitchGeneration();
		}
		if (previousTargetCwd !== undefined) {
			// The cwd move is not covered by the env/snapshot rollback above:
			// restore it whenever the move happened, even if `setEnv` itself
			// never ran.
			try {
				await (options.restoreTargetCwd ?? restoreTargetCwd)(name, previousTargetCwd);
			} catch {
				// Rollback is best-effort; the original failure still propagates.
			}
		}
		throw error;
	} finally {
		switchingEnvironment = false;
	}
}

/**
 * Local `/remote-env` only: reload the session after an idle wait. A reload
 * failure invalidates the snapshot into an error state instead of
 * throwing into the command handler. Remote `/remote-env` switches never
 * call this — they prepare and move the target cwd without a session
 * reload or idle wait.
 */
export async function reloadAfterRemoteEnvCommand(ctx: {
	waitForIdle?: () => Promise<void>;
	reload?: () => Promise<void>;
}): Promise<void> {
	if (typeof ctx.waitForIdle === "function") await ctx.waitForIdle();
	const reloadFn = ctx.reload;
	if (typeof reloadFn !== "function") return;
	try {
		await reloadFn();
	} catch (error) {
		failRemoteSnapshot(`reload failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * The environment switch tool (decision 2): with `environment`, move the axis
 * every routed tool follows — validated via resolveEnvName, and for a remote
 * target gated behind `opsFor(name).cwd()` so an unready tunnel throws the
 * existing tunnelUnavailable grammar BEFORE the environment moves; an optional
 * `cwd` moves the target's cwd as part of the switch. Without it, report.
 */
function registerSetEnvironment(pi: ExtensionAPI, config: RemoteConfig): void {
	pi.registerTool({
		name: "set_environment",
		label: "Set Environment",
		description:
			"Show or move the session's environment — the axis every routed tool (bash, write, grep, find, ls, read, edit, undo_last_edit, on_halt) follows. " +
			"With `environment`: move it to \"local\" (this machine) or a configured host; an optional `cwd` sets a remote target's cwd as part of the switch. " +
			"Without it: report the current environment, its cwd and the host list. The per-call `host` parameter never moves the environment.",
		promptSnippet: "Show or move the session's environment (local or a named host) that every routed tool follows",
		promptGuidelines: [
			"Use `set_environment` to move the session's environment — `local` (this machine, the default) or a configured host; routed tools follow the environment, and the per-call `host` parameter overrides one call only.",
		],
		parameters: Type.Object({
			environment: Type.Optional(Type.Union([Type.Literal(LOCAL_ENV), ...hostNames().map((name) => Type.Literal(name))])),
			cwd: Type.Optional(Type.String({ description: "For a remote target: set the target's cwd to this directory as part of the switch." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const raw = typeof params.environment === "string" ? params.environment : undefined;
			if (raw === undefined) {
				return { content: [{ type: "text", text: environmentReport(config) }], details: { environment: currentEnv() } };
			}
			const resolved = resolveEnvName(raw, [LOCAL_ENV, ...hostNames()]);
			if ("error" in resolved) throw new Error(resolved.error);
			const name = resolved.env;
			// The switch gates a remote target behind tunnel readiness and
			// moves its cwd as part of the switch, preparing the target
			// snapshot before the environment moves. Tool switches never reload.
			await switchEnvironment(
				config,
				name,
				pi,
				(text) => ctx.ui.setStatus(STATUS_KEY, text),
				ctx.ui,
				{ cwd: typeof params.cwd === "string" ? params.cwd : undefined },
			);
			const where = name === LOCAL_ENV ? config.localCwd : remoteCwdOf(name) ?? "(not established)";
			// A `cwd` applies to a REMOTE target only: local rides this machine's own
			// cwd (pi's session cwd), so a cwd given with `local` would be silently
			// dropped — the result says so instead (the reviewer's suggestion).
			const ignoredCwd = name === LOCAL_ENV && typeof params.cwd === "string" && params.cwd !== "";
			return {
				content: [{ type: "text", text: `Environment → ${name} (${where}). Routed tools follow it; the per-call \`host\` parameter still overrides one call only.${ignoredCwd ? " The `cwd` was ignored: it sets a remote target's cwd, and local rides this machine's own cwd." : ""}` }],
				details: { environment: name },
			};
		},
	});
}

/**
 * The human's mover (decision 2): `/remote-env user@host [path]` or
 * `/remote-env local`. The target is the ssh destination — its host part names
 * the configured host — and the directory moves the target's cwd as part of
 * the switch, through the same gates the tool performs. An omitted `path`
 * defaults to the remote user's home. With no argument it reports the
 * current environment.
 */
function registerRemoteEnvCommand(pi: ExtensionAPI, config: RemoteConfig): void {
	pi.registerCommand("remote-env", {
		description: "Show or move the session's environment: /remote-env user@host [path] (omitted `path` defaults to the remote user's home), or /remote-env local",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const setStatus = (text: string): void => ctx.ui.setStatus(STATUS_KEY, text);
			if (raw === "") {
				ctx.ui.notify(environmentReport(config), "info");
				return;
			}
			if (raw === LOCAL_ENV) {
				await switchEnvironment(config, LOCAL_ENV, pi, setStatus, ctx.ui);
				ctx.ui.notify(`pi-remote: environment → local (${config.localCwd})`, "info");
				await reloadAfterRemoteEnvCommand(ctx);
				return;
			}
			const [targetPart, dir] = raw.split(/\s+/);
			const parsed = parseTarget(targetPart ?? "");
			if ("problem" in parsed) {
				ctx.ui.notify(`pi-remote: ${parsed.problem} — or /remote-env local (configured hosts: ${hostNames().join(", ")})`, "error");
				return;
			}
			const resolved = resolveEnvName(parsed.name, [LOCAL_ENV, ...hostNames()]);
			if ("error" in resolved) {
				ctx.ui.notify(`pi-remote: ${resolved.error}`, "error");
				return;
			}
			let targetDir: string | undefined;
			try {
				// The same gates the tool performs: readiness first, then the cwd.
				// An omitted path defaults to the remote user's home (cached from
				// the ping, else a remote `$HOME` exec through the same gate);
				// `ops.setCwd` sends the path directly, ungated by `mapPath`, so
				// a remote absolute home path is correct here.
				await ensureReady(resolved.env, config);
				const ops = opsFor(resolved.env);
				const remoteCwd = await ops.cwd();
				targetDir = dir || (await execRemoteHome(config, resolved.env, ops, remoteCwd, remoteHomeOf(resolved.env)));
				// Do NOT setCwd here: the switch prepares the target snapshot first
				// and only then moves the tunnel cwd (deferred setCwd).
			} catch (err) {
				ctx.ui.notify(`pi-remote: ${err instanceof Error ? err.message : String(err)}`, "error");
				return;
			}
			// Hand the switch the resolved target; it prepares that cwd, then moves
			// the tunnel cwd, without a session reload or idle wait.
			await switchEnvironment(config, resolved.env, pi, setStatus, ctx.ui, {
				cwd: targetDir,
				gateTarget: async () => targetDir as string,
			});
			ctx.ui.notify(`pi-remote: environment → ${resolved.env} (${remoteCwdOf(resolved.env) ?? dir})`, "info");
		},
	});
}


/**
 * Whether factory load should seed the environment before tool registration /
 * any resource reload. Pure (takes the raw var value, defaults to the
 * process env): true only when `PI_REMOTE_ENV` names a known host — the same
 * validation `envFromConfig` applies. Unset, `"local"`, and unknown names
 * return false: the factory then calls neither `initEnv` nor `publishEnvVar`
 * and leaves the current slot untouched. (That is NOT what `session_start`
 * does — it calls `initEnv(cfg)` unconditionally, so an unknown var becomes
 * local there; the factory's restraint is only until then.)
 */
export function shouldSeedFactoryEnv(cfg: RemoteConfig | undefined, rawEnv: string | undefined = process.env.PI_REMOTE_ENV): boolean {
	if (!cfg) return false;
	if (rawEnv === undefined || rawEnv === "" || rawEnv === LOCAL_ENV) return false;
	return Object.keys(cfg.hosts).includes(rawEnv);
}

export default function (pi: ExtensionAPI): void {
	// Clear a previous load's footer-cwd provider first: an inert reload must
	// not leave a stale remote cwd behind for the footer to show.
	setFooterCwdOverrideProvider(undefined);
	if (!cfg) {
		const problem = configProblem();
		if (problem) {
			// Inert without configuration — but a malformed key is reported, not
			// swallowed (readRemoteConfig's contract).
			pi.on("session_start", (_event, ctx) => {
				ctx.ui.notify(`pi-remote: ${problem}`, "error");
			});
		}
		return; // inert: zero registrations, zero handlers
	}

	// Seed the environment at factory load, before any resource reload can
	// run: when PI_REMOTE_ENV names a known host it must already be in force
	// when the resource loader bootstraps, so remote mode never starts from a
	// local-first view. An unset/invalid var leaves the current slot alone
	// until session_start re-seeds unconditionally (initEnv -> local for an
	// unknown/unset var, the host for a known one).
	if (shouldSeedFactoryEnv(cfg)) {
		initEnv(cfg);
		publishEnvVar();
	}

	// Register the remote-resource provider before any tool registration, so
	// the resource loader can bootstrap remote mode at first reload.
	registerRemoteResourceViewProvider(cfg);

	setFooterCwdOverrideProvider(footerCwdOverrideValue);

	registerBash(pi, cfg);
	registerWrite(pi, cfg);
	registerGrep(pi, cfg);
	registerFind(pi, cfg);
	registerLs(pi, cfg);
	registerSetEnvironment(pi, cfg);
	registerRemoteEnvCommand(pi, cfg);

	pi.on("session_start", (_event, ctx) => {
		// The environment axis (step 5d): seed the slot from the config —
		// PI_REMOTE_ENV when it names a known host (the subagent inheritance),
		// else local (decision 1: no key, no notify — a new session is local
		// first, unconditionally) — and publish it for the descendants.
		initEnv(cfg);
		registerRemoteAutocomplete(cfg, ctx);
		publishEnvVar();
		// The pre-prune active set, captured ONCE per process (a /reload must
		// not capture a mid-prune set).
		if (savedSearchTools.length === 0) savedSearchTools = pi.getActiveTools();
		const setStatus = (): void => {
			ctx.ui.setStatus(STATUS_KEY, statusLineText(cfg, currentEnv(), tunnelStates()));
		};
		const onState = (s: TunnelState): void => {
			// A refusal outranks every tunnel state: the REFUSED line stays put.
			if (refusalReason() === undefined) setStatus();
			appendLog(`host ${s.name} → ${s.state}${s.detail ? `: ${s.detail}` : ""}`);
			publishRemoteCwdEnv();

			if (currentEnvHost() === s.name && s.state !== "ready") {
				const current = getRemoteResourceProvider()?.current();
				if (current && !current.error) failRemoteSnapshot(`tunnel ${s.name} ${s.state}${s.detail ? `: ${s.detail}` : ""}`);
			}
			if (currentEnvHost() === s.name && s.state === "ready") {
				const current = getRemoteResourceProvider()?.current();
				if (current?.error) void recoverRemoteSnapshot(s.name);
			}
			// `pi.events` is a per-process EventEmitter, so this event reaches the
			// kanban handler in THIS process only — and it fires after `publishStates`
			// wrote, so that handler reads this transition's snapshot. Another process's
			// board learns on its own 5 s poll; the file is that channel.
			pi.events?.emit(TUNNEL_STATE_EVENT, undefined);
		};
		setStatus();
		const hostList = Object.values(cfg.hosts)
			.map((h) => `${h.name} ${h.target}${h.name === cfg.default ? " (default)" : ""}`)
			.join(", ");
		ctx.ui.notify(`pi-remote: hosts — ${hostList}`, "info");
		// PI_REMOTE_CWD: the child seeds its tunnel cwd from this at connect (plan
		// decision — the subagent gate honors it). Published on every cwd change.
		publishRemoteCwdEnv();
		// The active-set rule per environment (step 5c): local restores the saved
		// search tools, remote prunes them (grep/find are ours and stay).
		applyActiveSet(pi);
		// preserveReady: a tunnel an early ensureReady already started stays up.
		void startAll(onState, { preserveReady: true });
		runSelfCheck(pi, ctx, () => {
			// A refusal at an earlier check blocked the install; a passing re-check
			// lifts it, so the tunnels start now.
			void startAll(onState, { preserveReady: true });
		});
	});

	pi.on("before_agent_start", (event, ctx) => {
		// Every run, not just startup: pi-fff re-manages tools at session_start
		// and /reload re-registers — ownership and the search mandate are
		// re-asserted per run (Review Focus 4).
		runSelfCheck(pi, ctx, undefined);
		// The cwd follows the ENVIRONMENT: a local environment leaves pi's own
		// resolution untouched; a remote one shows the environment host's mirror
		// (step 5c).
		const envHost = currentEnvHost();
		if (envHost !== undefined) {
			// The bridge's current cwd wins; fall back to the tunnel mirror.
			// No cfg.localCwd fallback: a remote run never shows local-A.
			const bridgeCwd = getRemoteResourceProvider()?.currentCwd() ?? remoteCwdOf(envHost);
			if (bridgeCwd !== undefined) event.systemPromptOptions.cwd = bridgeCwd;
		}
		ctx.ui.refreshAutocomplete?.();
		// W3: a ready tunnel can carry a detail — the cwd replay's refusal — and the
		// model must see it where its routing decision reads (the status line and the
		// board show it too).
		const cwdNotices = Object.fromEntries(tunnelStates().filter((s) => s.state === "ready" && s.detail !== undefined).map((s) => [s.name, s.detail as string]));
		event.systemPromptOptions.sections["remote_agents"] = hostsPromptSection(cfg, currentEnv(), remoteCwds(), cwdNotices);
		// Best-effort refresh so the NEXT run sees a cwd a cd moved this one; never
		// await it — a down tunnel must not stall the run. opsFor throws
		// SYNCHRONOUSLY (not configured / refused / tunnel unavailable), so the throw
		// rides the same chain instead of escaping the handler (W4) — and a refresh
		// that lands republishes PI_REMOTE_CWD (W2), the mirror being the agent's
		// answer, so a subagent seeded from a stale env cannot inherit a pre-refresh
		// cwd.
		for (const name of Object.keys(cfg.hosts)) {
			void Promise.resolve()
				.then(() => opsFor(name).cwd())
				.then(() => publishRemoteCwdEnv())
				.catch(() => {});
		}
		applyActiveSet(pi);
	});

	// `!` commands ride the CURRENT environment (step 5b): a local environment
	// returns undefined so pi runs them locally; a remote one rides that host's
	// tunnel. A user command carries no `host` (noted, not fixed in v1); a
	// refusal or a down tunnel throws loudly.
	pi.on("user_bash", () => {
		const target = currentEnvHost();
		if (target === undefined) return undefined;
		return { operations: bashOperations(cfg, target) };
	});

	pi.on("session_shutdown", (event, ctx) => {
		autocompleteRegisteredFor.delete(ctx);
		setFooterCwdOverrideProvider(undefined);
		if (event?.reason === "reload") {
			// Invalidate the snapshot but keep the provider and tunnels, so
			// the reloaded session re-bootstraps on the same install.
			invalidateRemoteResourceSnapshot("reload");
			return;
		}
		clearRemoteResourceProvider();
		void stopAll();
	});
}
