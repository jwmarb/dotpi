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
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	formatSize,
	truncateHead,
	truncateLine,
	type BashOperations,
	type FindToolDetails,
	type GrepToolDetails,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { SENTINEL, type GrepMatch, type RemoteOps } from "../lib/remote-protocol.js";
import { TUNNEL_STATE_EVENT } from "../lib/tunnel-states.js";
import { currentEnv } from "../lib/remote-env.js";
import {
	hostsPromptSection,
	mapPath,
	pruneLocalSearchTools,
	resolveHost,
	statusLineText,
	trackCwd,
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
	stopAll,
	tunnelStates,
	remoteCwdOf,
	remoteCwds,
	remoteHomeOf,
	type TunnelState,
} from "../lib/remote-tunnel.js";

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
function publishRemoteCwdEnv(): void {
	process.env.PI_REMOTE_CWD = JSON.stringify(remoteCwds());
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

/** The description suffix: the ownership sentinel + the default-host sentence (plan Task 9 Step 2). */
function remoteDescription(src: string, config: RemoteConfig): string {
	return `${src} ${SENTINEL} Optional \`host\` defaults to the primary \`${config.default}\`.`;
}

/** The one promptGuidelines bullet naming the host set. */
function hostGuideline(config: RemoteConfig): string {
	return `Route this call to a remote host with the optional \`host\` parameter — configured hosts: ${hostNames().join(", ")} (default: ${config.default}).`;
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
			// The built-in bash reads only `exitCode` from the operations' result —
			// the funnel's cwdNotice rides out through the callback and is appended
			// to the text the model sees (plan T7: registerBash appends the notice).
			let notice: string | undefined;
			const operations = bashOperations(config, host, (n) => {
				notice = n;
			});
			// The built-in bash implementation over this call's host tunnel. The
			// definition's execute (not the wrapped tool's) keeps the fifth `ctx`
			// argument, so the built-in's ctx?.cwd resolution is preserved.
			const toolResult = await createBashToolDefinition(config.localCwd, { operations }).execute(toolCallId, rest, signal, onUpdate, ctx);
			if (notice === undefined) return toolResult;
			return {
				...toolResult,
				content: toolResult.content.map((c) => (c.type === "text" ? { ...c, text: `${c.text}\n\n${notice}` } : c)),
			};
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
			const { ops } = opsForHost(config, host);
			// RemoteOps.writeFile/mkdir are structurally pi's WriteOperations;
			// the gate maps every path through mapPath at call time.
			return createWriteToolDefinition(config.localCwd, { operations: ops }).execute(toolCallId, rest, signal, onUpdate, ctx);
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
			const { host, pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = params;
			const { ops, host: target } = opsForHost(config, host);
			const { searchPath, root } = searchRoot(config, target, ctx, searchDir);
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
				return { content: [{ type: "text", text: "No matches found" }], details: undefined };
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
			return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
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
			const { host, pattern, path: searchDir, limit } = params;
			const { ops, host: target } = opsForHost(config, host);
			const { searchPath, root } = searchRoot(config, target, ctx, searchDir);
			if (signal?.aborted) throw new Error("Operation aborted");
			const effectiveLimit = limit ?? FIND_DEFAULT_LIMIT;
			const result = await ops.find({ pattern, path: searchPath, limit: effectiveLimit, ...(signal ? { signal } : {}) });
			if (signal?.aborted) throw new Error("Operation aborted");
			if (result.paths.length === 0) {
				return { content: [{ type: "text", text: "No files found matching pattern" }], details: undefined };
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
			return { content: [{ type: "text", text: output }], details: Object.keys(details).length > 0 ? details : undefined };
		},
	});
}

export default function (pi: ExtensionAPI): void {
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

	registerBash(pi, cfg);
	registerWrite(pi, cfg);
	registerGrep(pi, cfg);
	registerFind(pi, cfg);

	pi.on("session_start", (_event, ctx) => {
		const setStatus = (): void => {
			ctx.ui.setStatus(STATUS_KEY, statusLineText(cfg, currentEnv(), tunnelStates()));
		};
		const onState = (s: TunnelState): void => {
			// A refusal outranks every tunnel state: the REFUSED line stays put.
			if (refusalReason() === undefined) setStatus();
			appendLog(`host ${s.name} → ${s.state}${s.detail ? `: ${s.detail}` : ""}`);
			publishRemoteCwdEnv();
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
		// The active-set mandate: no local-reading search tool stays active in
		// remote mode. The fff family is deactivated; grep/find are ours and stay.
		pi.setActiveTools(pruneLocalSearchTools(pi.getActiveTools(), [...OWNED_SEARCH_NAMES]));
		void startAll(onState);
		runSelfCheck(pi, ctx, () => {
			// A refusal at an earlier check blocked the install; a passing re-check
			// lifts it, so the tunnels start now.
			void startAll(onState);
		});
	});

	pi.on("before_agent_start", (event, ctx) => {
		// Every run, not just startup: pi-fff re-manages tools at session_start
		// and /reload re-registers — ownership and the search mandate are
		// re-asserted per run (Review Focus 4).
		runSelfCheck(pi, ctx, undefined);
		event.systemPromptOptions.cwd = remoteCwdOf(cfg.default) ?? cfg.localCwd;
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
		pi.setActiveTools(pruneLocalSearchTools(pi.getActiveTools(), [...OWNED_SEARCH_NAMES]));
	});

	// `!` commands ride the primary tunnel; a user command carries no `host`
	// (noted, not fixed in v1). A refusal or a down tunnel throws loudly here.
	pi.on("user_bash", () => ({ operations: bashOperations(cfg, cfg.default) }));

	pi.on("session_shutdown", () => {
		void stopAll();
	});
}