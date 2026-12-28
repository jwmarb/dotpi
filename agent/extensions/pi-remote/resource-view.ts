/**
 * Remote-B resource discovery and merge for the remote-resource view.
 *
 * `prepare` builds a snapshot from the remote target (host B) through
 * `RemoteOps` only — never local `fs` for B paths — plus global-local
 * resources obtained exclusively through `input.loadLocal`. B
 * `.pi/settings.json` is read only for skill overrides; B packages are
 * never installed. Discovery runs inside `withPendingRemoteTarget` and
 * `withRemoteDiscoveryAllowance`: every exact path is registered with
 * `allowExact` before the I/O that touches it, and every discovered path
 * is canonicalized with remote `realpath --` and checked against the
 * live cwd, the discovered skill baseDirs, or exact context files.
 * Only `not_found` is optional absence; any other failure aborts the
 * prepare, invalidates the provider, and stores an empty error snapshot
 * — never the previous snapshot.
 *
 * Merge order is first-name-wins by rank: B settings entries (0), B
 * `.pi`/`.agents` auto-discovery (1), global user settings (2), global
 * user auto-discovery (3), and global packages (4). Losers produce
 * `collision` diagnostics naming `winnerPath`/`loserPath`.
 */
import { homedir } from "node:os";
import path from "node:path";

import {
	registerGlobalResourceRoot as registerConfigGlobalResourceRoot,
	withPendingRemoteTarget,
	type RemoteConfig,
} from "../lib/remote-config.js";
import type { RemoteOps } from "../lib/remote-protocol.js";
import {
	createRemoteResourceErrorSnapshot,
	isRemoteResourceMode,
	makeRemoteResourceSnapshotKey,
	registerRemoteResourceProvider as registerRemoteResourceProviderInBridge,
	type RemotePrepareCallbacks,
	type RemoteResourceDiagnostic,
	type RemoteResourcePrepareInput,
	type RemoteResourceProvider,
	type RemoteResourceSkill,
	type RemoteResourceSnapshot,
} from "../lib/remote-resource-view.js";
import { ensureReady, withRemoteDiscoveryAllowance } from "../lib/remote-tunnel.js";

export interface RemoteResourceViewDeps {
	/** Test seam: production uses `ensureReady` from `../lib/remote-tunnel.js`. */
	ensureReady?: (host?: string) => Promise<RemoteOps>;
}

type AllowExact = (p: string) => void;

const CONTEXT_FILE_CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

// ── POSIX helpers (remote paths are POSIX, never host paths) ────────────────

function norm(p: string): string {
	return path.posix.normalize(p);
}

function joinPosix(...parts: string[]): string {
	return norm(path.posix.join(...parts));
}

function resolvePosix(base: string, p: string): string {
	return path.posix.isAbsolute(p) ? norm(p) : joinPosix(base, p);
}

function dirnamePosix(p: string): string {
	return path.posix.dirname(norm(p));
}

function basenamePosix(p: string): string {
	return path.posix.basename(norm(p));
}

/** `p` is `root` itself or strictly under it — a separator boundary, never a string prefix. */
function isWithinPosix(root: string, p: string): boolean {
	const relative = path.posix.relative(norm(root), norm(p));
	if (relative === "") return true;
	if (path.posix.isAbsolute(relative)) return false;
	return relative !== ".." && !relative.startsWith("../");
}

function relativePosix(root: string, p: string): string {
	return path.posix.relative(norm(root), norm(p));
}

function errorCode(err: unknown): string | undefined {
	if (typeof err === "object" && err !== null && "code" in err) {
		const code = (err as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

function isNotFound(err: unknown): boolean {
	return errorCode(err) === "not_found";
}

function stripBom(text: string): string {
	return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function shellQuote(p: string): string {
	return `'${p.replace(/'/g, `'\\''`)}'`;
}

// ── RemoteOps wrappers: register every exact path before I/O ────────────────

async function execText(ops: RemoteOps, command: string, cwd: string): Promise<string> {
	const chunks: string[] = [];
	const result = await ops.exec({
		command,
		cwd,
		onData: (b: Buffer) => chunks.push(b.toString("utf8")),
	});
	if (result.exitCode !== 0) {
		throw new Error(`remote exec failed (exit ${result.exitCode}): ${command}`);
	}
	return chunks.join("");
}

async function realpathRemote(ops: RemoteOps, allowExact: AllowExact, liveCwd: string, p: string): Promise<string> {
	allowExact(p);
	const output = await execText(ops, `realpath -- ${shellQuote(p)}`, liveCwd);
	const canonical = output.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "";
	if (!path.posix.isAbsolute(canonical)) {
		throw new Error(`remote realpath returned a non-absolute path for ${JSON.stringify(p)}: ${JSON.stringify(output)}`);
	}
	return norm(canonical);
}

async function statOrUndefined(
	ops: RemoteOps,
	allowExact: AllowExact,
	p: string,
): Promise<{ isDir: boolean; size: number } | undefined> {
	allowExact(p);
	try {
		const st = await ops.stat(p);
		return { isDir: st.isDir, size: st.size };
	} catch (err) {
		if (isNotFound(err)) return undefined;
		throw err;
	}
}

async function readFileText(ops: RemoteOps, allowExact: AllowExact, p: string): Promise<string> {
	allowExact(p);
	return (await ops.readFile(p)).toString("utf8");
}

// ── Ignore rules ────────────────────────────────────────────────────────────

function patternToRegExp(pattern: string): RegExp {
	let source = "";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					source += "(?:.*/)?";
					i += 2;
				} else {
					source += ".*";
					i++;
				}
			} else {
				source += "[^/]*";
			}
		} else if (ch === "?") {
			source += "[^/]";
		} else {
			source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${source}$`);
}

function patternMatchesPath(pattern: string, rel: string, isDir: boolean): boolean {
	let p = pattern;
	const dirOnly = p.endsWith("/");
	if (dirOnly) p = p.slice(0, -1);
	if (dirOnly && !isDir) return false;
	if (p.startsWith("/")) p = p.slice(1);
	// A pattern with a slash is anchored at the rule's root; one without
	// matches the basename at any depth below it.
	const target = p.includes("/") ? rel : rel.slice(rel.lastIndexOf("/") + 1);
	return patternToRegExp(p).test(target);
}

class IgnoreState {
	private readonly patterns: Array<{ negated: boolean; pattern: string }> = [];

	add(patterns: readonly string[]): void {
		for (const pattern of patterns) {
			if (pattern.startsWith("!")) this.patterns.push({ negated: true, pattern: pattern.slice(1) });
			else this.patterns.push({ negated: false, pattern });
		}
	}

	ignores(rel: string, isDir: boolean): boolean {
		let ignored = false;
		for (const { negated, pattern } of this.patterns) {
			if (patternMatchesPath(pattern, rel, isDir)) ignored = !negated;
		}
		return ignored;
	}
}

async function addIgnoreRulesFromEntries(
	ops: RemoteOps,
	allowExact: AllowExact,
	input: RemotePrepareCallbacks,
	dir: string,
	root: string,
	entries: Array<{ name: string; isDir: boolean }>,
	ig: IgnoreState,
): Promise<void> {
	const names = new Set(entries.map((e) => e.name.toLowerCase()));
	if (!IGNORE_FILE_NAMES.some((name) => names.has(name))) return;
	const relDir = relativePosix(root, dir);
	const prefix = relDir ? `${relDir}/` : "";
	for (const filename of IGNORE_FILE_NAMES) {
		if (!names.has(filename.toLowerCase())) continue;
		const ignorePath = joinPosix(dir, filename);
		let content: string;
		try {
			content = await readFileText(ops, allowExact, ignorePath);
		} catch (err) {
			if (isNotFound(err)) continue;
			throw err;
		}
		const patterns = input.ignoreRulesFromContent(content, prefix);
		if (patterns.length > 0) ig.add(patterns);
	}
}

// ── Skill collection (port of core `collectSkillEntries`) ───────────────────

async function collectSkillEntries(
	ops: RemoteOps,
	allowExact: AllowExact,
	input: RemotePrepareCallbacks,
	dir: string,
	mode: "pi" | "agents",
	root: string,
	ig: IgnoreState,
): Promise<string[]> {
	allowExact(dir);
	let entries: Array<{ name: string; isDir: boolean }>;
	try {
		entries = await ops.readdir({ kind: "remote", path: dir });
	} catch (err) {
		if (isNotFound(err)) return [];
		throw err;
	}
	await addIgnoreRulesFromEntries(ops, allowExact, input, dir, root, entries, ig);
	const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

	// A SKILL.md in this directory makes it a skill root: do not recurse.
	for (const entry of sorted) {
		if (entry.name !== "SKILL.md") continue;
		const fullPath = joinPosix(dir, entry.name);
		const st = await statOrUndefined(ops, allowExact, fullPath);
		if (!st || st.isDir) continue;
		if (ig.ignores(relativePosix(root, fullPath), false)) continue;
		return [fullPath];
	}

	const found: string[] = [];
	for (const entry of sorted) {
		if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const fullPath = joinPosix(dir, entry.name);
		const st = await statOrUndefined(ops, allowExact, fullPath);
		if (!st) continue;
		const looseMarkdown =
			!st.isDir &&
			entry.name.endsWith(".md") &&
			!ig.ignores(relativePosix(root, fullPath), false) &&
			(mode === "pi" ? dir === root : dir !== root);
		if (looseMarkdown) {
			found.push(fullPath);
			continue;
		}
		if (!st.isDir) continue;
		if (ig.ignores(relativePosix(root, fullPath), true)) continue;
		found.push(...(await collectSkillEntries(ops, allowExact, input, fullPath, mode, root, ig)));
	}
	return found;
}

// ── Git discovery (port of `findGitPaths` / `findShadowedContextFile`) ──────

interface GitPaths {
	repoDir: string;
	commonGitDir: string;
	headPath: string;
}

/**
 * Existence-only git-root walk, porting core `findGitRepoRoot`: any `.git`
 * (directory or file) stops the ancestor `.agents/skills` walk, whether or
 * not it is a valid repo (no HEAD check). `statOrUndefined` returns
 * `undefined` only on `not_found`; permission/other errors throw and abort.
 */
async function findGitRepoRootRemote(ops: RemoteOps, allowExact: AllowExact, cwd: string): Promise<string | null> {
	let dir = norm(cwd);
	for (;;) {
		if (await statOrUndefined(ops, allowExact, joinPosix(dir, ".git"))) return dir;
		const parent = dirnamePosix(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * Port of core `findGitPaths` (HEAD-valid) for worktree shadow detection.
 * Only `not_found` (absent `.git`/`HEAD`/`commondir`) or malformed
 * `gitdir:`/`commondir` content returns `null`; permission and other
 * errors throw and abort the prepare — no catch-all swallow.
 */
async function findGitPathsRemote(ops: RemoteOps, allowExact: AllowExact, cwd: string): Promise<GitPaths | null> {
	let dir = norm(cwd);
	for (;;) {
		const gitPath = joinPosix(dir, ".git");
		const st = await statOrUndefined(ops, allowExact, gitPath);
		if (st) {
			if (!st.isDir) {
				let content: string;
				try {
					content = await readFileText(ops, allowExact, gitPath);
				} catch (err) {
					if (isNotFound(err)) return null;
					throw err;
				}
				const trimmed = content.trim();
				if (!trimmed.startsWith("gitdir: ")) return null;
				const gitDir = resolvePosix(dir, trimmed.slice("gitdir: ".length).trim());
				const headPath = joinPosix(gitDir, "HEAD");
				if (!(await statOrUndefined(ops, allowExact, headPath))) return null;
				const commondirPath = joinPosix(gitDir, "commondir");
				let commonGitDir = gitDir;
				const commondir = await statOrUndefined(ops, allowExact, commondirPath);
				if (commondir) {
					if (commondir.isDir) return null;
					let commondirContent: string;
					try {
						commondirContent = await readFileText(ops, allowExact, commondirPath);
					} catch (err) {
						if (isNotFound(err)) return null;
						throw err;
					}
					const target = commondirContent.trim();
					if (!target) return null;
					commonGitDir = resolvePosix(gitDir, target);
				}
				return { repoDir: dir, commonGitDir, headPath };
			}
			const headPath = joinPosix(gitPath, "HEAD");
			if (!(await statOrUndefined(ops, allowExact, headPath))) return null;
			return { repoDir: dir, commonGitDir: gitPath, headPath };
		}
		const parent = dirnamePosix(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

async function loadContextFileFromDir(
	ops: RemoteOps,
	allowExact: AllowExact,
	dir: string,
): Promise<{ path: string; content: string } | undefined> {
	const dirStat = await statOrUndefined(ops, allowExact, dir);
	if (!dirStat?.isDir) return undefined;
	for (const filename of CONTEXT_FILE_CANDIDATES) {
		const filePath = joinPosix(dir, filename);
		const st = await statOrUndefined(ops, allowExact, filePath);
		if (!st || st.isDir) continue;
		let content: string;
		try {
			content = await readFileText(ops, allowExact, filePath);
		} catch (err) {
			if (isNotFound(err)) continue;
			throw err;
		}
		return { path: filePath, content: stripBom(content) };
	}
	return undefined;
}

async function findShadowedContextFileRemote(
	ops: RemoteOps,
	allowExact: AllowExact,
	liveCwd: string,
): Promise<string | undefined> {
	const gitPaths = await findGitPathsRemote(ops, allowExact, liveCwd);
	if (!gitPaths) return undefined;
	if (dirnamePosix(gitPaths.commonGitDir) === gitPaths.repoDir) return undefined;
	const commonGitDir = await realpathRemote(ops, allowExact, liveCwd, gitPaths.commonGitDir);
	const worktreeRoot = await realpathRemote(ops, allowExact, liveCwd, gitPaths.repoDir);
	const mainRepoRoot = dirnamePosix(commonGitDir);
	if (!isWithinPosix(mainRepoRoot, worktreeRoot) || worktreeRoot === mainRepoRoot) return undefined;
	if ((await realpathRemote(ops, allowExact, liveCwd, joinPosix(mainRepoRoot, ".git"))) !== commonGitDir) return undefined;
	const worktreeContextFile = await loadContextFileFromDir(ops, allowExact, worktreeRoot);
	return worktreeContextFile ? joinPosix(mainRepoRoot, basenamePosix(worktreeContextFile.path)) : undefined;
}

// ── B settings: skill overrides only ────────────────────────────────────────

function isSettingsPattern(entry: string): boolean {
	return entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-") || entry.includes("*") || entry.includes("?");
}

async function readBSettings(
	ops: RemoteOps,
	allowExact: AllowExact,
	hostName: string,
	liveCwd: string,
): Promise<{ explicit: string[]; patterns: string[] }> {
	const settingsPath = joinPosix(liveCwd, ".pi/settings.json");
	let raw: string;
	try {
		raw = await readFileText(ops, allowExact, settingsPath);
	} catch (err) {
		if (isNotFound(err)) return { explicit: [], patterns: [] };
		throw err;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(
			`remote host "${hostName}": malformed .pi/settings.json at ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`remote host "${hostName}": malformed .pi/settings.json at ${settingsPath}: expected a JSON object`);
	}
	const skills = (parsed as Record<string, unknown>).skills;
	if (skills === undefined) return { explicit: [], patterns: [] };
	if (!Array.isArray(skills) || skills.some((entry) => typeof entry !== "string")) {
		throw new Error(`remote host "${hostName}": malformed .pi/settings.json at ${settingsPath}: "skills" must be an array of strings`);
	}
	// `patterns` is the full `skills` array, mirroring core passing
	// `projectSettings.skills` to `isEnabledByOverrides`; that function keeps
	// only `!`/`+`/`-` overrides, so bare glob/plain entries are inert there.
	return {
		explicit: skills.filter((entry) => !isSettingsPattern(entry)),
		patterns: [...skills],
	};
}

function segmentMatches(patternSeg: string, pathSeg: string): boolean {
	let source = "";
	for (const ch of patternSeg) {
		if (ch === "*") source += "[^/]*";
		else if (ch === "?") source += "[^/]";
		else source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`).test(pathSeg);
}

function globMatches(pattern: string, value: string): boolean {
	const pSegs = pattern.split("/");
	const vSegs = value.split("/");
	const walk = (pi: number, vi: number): boolean => {
		if (pi === pSegs.length) return vi === vSegs.length;
		if (pSegs[pi] === "**") {
			for (let next = vi; next <= vSegs.length; next++) if (walk(pi + 1, next)) return true;
			return false;
		}
		if (vi >= vSegs.length) return false;
		return segmentMatches(pSegs[pi]!, vSegs[vi]!) && walk(pi + 1, vi + 1);
	};
	return walk(0, 0);
}

/** Strip a leading `./` and POSIX-normalize, as core `normalizePattern` does. */
function normalizePattern(pattern: string): string {
	const stripped = pattern.startsWith("./") ? pattern.slice(2) : pattern;
	return norm(stripped);
}

/** Core `matchesAnyPattern`: minimatch against relative path, basename, and absolute path — plus, for SKILL.md, its parent's relative path, name, and absolute path. */
function matchesAnyPattern(filePath: string, patterns: readonly string[], baseDir: string): boolean {
	const rel = relativePosix(baseDir, filePath);
	const name = basenamePosix(filePath);
	const filePathPosix = norm(filePath);
	const isSkillFile = name === "SKILL.md";
	const parentDir = isSkillFile ? dirnamePosix(filePath) : undefined;
	const parentRel = isSkillFile ? relativePosix(baseDir, parentDir!) : undefined;
	const parentName = isSkillFile ? basenamePosix(parentDir!) : undefined;
	const parentDirPosix = isSkillFile ? norm(parentDir!) : undefined;
	return patterns.some((pattern) => {
		const normalizedPattern = normalizePattern(pattern);
		if (globMatches(normalizedPattern, rel) || globMatches(normalizedPattern, name) || globMatches(normalizedPattern, filePathPosix)) return true;
		if (!isSkillFile) return false;
		return globMatches(normalizedPattern, parentRel!) || globMatches(normalizedPattern, parentName!) || globMatches(normalizedPattern, parentDirPosix!);
	});
}

/** Core `matchesAnyExactPattern` (`+`/`-` only): exact equality against relative or absolute path — plus, for SKILL.md, the parent's relative or absolute path. No basename, no glob. */
function matchesAnyExactPattern(filePath: string, patterns: readonly string[], baseDir: string): boolean {
	if (patterns.length === 0) return false;
	const rel = relativePosix(baseDir, filePath);
	const filePathPosix = norm(filePath);
	const isSkillFile = basenamePosix(filePath) === "SKILL.md";
	const parentDir = isSkillFile ? dirnamePosix(filePath) : undefined;
	const parentRel = isSkillFile ? relativePosix(baseDir, parentDir!) : undefined;
	const parentDirPosix = isSkillFile ? norm(parentDir!) : undefined;
	return patterns.some((pattern) => {
		const normalized = normalizePattern(pattern);
		if (normalized === rel || normalized === filePathPosix) return true;
		if (!isSkillFile) return false;
		return normalized === parentRel || normalized === parentDirPosix;
	});
}

/**
 * Core `isEnabledByOverrides` against auto-discovered B skills, per root:
 * `.pi/skills` candidates use the `.pi` directory as `baseDir`, ancestor
 * `.agents/skills` candidates use the `.agents` directory. Only `!`/`+`/`-`
 * entries are overrides — bare glob/plain entries are inert (core
 * `getOverridePatterns`). `!` matches by minimatch, `+`/`-` are exact only,
 * in `!` -> `+` -> `-` order.
 */
function isEnabledBySettingsPatterns(filePath: string, patterns: readonly string[], baseDir: string): boolean {
	const overrides = patterns.filter((p) => p.startsWith("!") || p.startsWith("+") || p.startsWith("-"));
	if (overrides.length === 0) return true;
	const excludes = overrides.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
	const forceIncludes = overrides.filter((p) => p.startsWith("+")).map((p) => p.slice(1));
	const forceExcludes = overrides.filter((p) => p.startsWith("-")).map((p) => p.slice(1));
	let enabled = true;
	if (excludes.length > 0 && matchesAnyPattern(filePath, excludes, baseDir)) enabled = false;
	if (forceIncludes.length > 0 && matchesAnyExactPattern(filePath, forceIncludes, baseDir)) enabled = true;
	if (forceExcludes.length > 0 && matchesAnyExactPattern(filePath, forceExcludes, baseDir)) enabled = false;
	return enabled;
}

/** Port of core `resourcePrecedenceRank` for global-local skills: builtin 5, package 4, scope base 0 for `project` else 2 (so `temporary`/other scopes are not collapsed to global-auto), plus 0 for `source: "local"` else 1. */
function globalRank(skill: RemoteResourceSkill): number {
	const info = (skill.sourceInfo ?? {}) as Record<string, unknown>;
	if (info.source === "builtin") return 5;
	if (info.origin === "package") return 4;
	const scopeBase = info.scope === "project" ? 0 : 2;
	return scopeBase + (info.source === "local" ? 0 : 1);
}

// ── Provider ────────────────────────────────────────────────────────────────

const createdProviders = new Set<{ reset(): void }>();

export function resetRemoteResourceViewForTesting(): void {
	for (const provider of createdProviders) provider.reset();
}

/** Create the provider for `config` and register it in the shared bridge store. */
export function registerRemoteResourceViewProvider(config: RemoteConfig): RemoteResourceProvider {
	const provider = createRemoteResourceProvider(config);
	registerRemoteResourceProviderInBridge(provider);
	return provider;
}

export function createRemoteResourceProvider(config: RemoteConfig, deps: RemoteResourceViewDeps = {}): RemoteResourceProvider {
	const getOps = deps.ensureReady ?? ensureReady;
	let current: RemoteResourceSnapshot | undefined;
	let lastTarget: { host: string; cwd: string } | undefined;
	let liveTarget: { host: string; cwd: string } | undefined;

	const reset = (): void => {
		current = undefined;
		lastTarget = undefined;
		liveTarget = undefined;
	};
	createdProviders.add({ reset });

	const targetOf = (snapshot: RemoteResourceSnapshot | undefined): { host: string; cwd: string } | undefined => {
		if (!snapshot) return undefined;
		const parts = snapshot.key.split("\u0000");
		if (parts.length === 3 && parts[0] === "remote" && parts[2] === snapshot.cwd) return { host: parts[1]!, cwd: snapshot.cwd };
		return undefined;
	};
	/** Store an empty error snapshot from an explicit target only — never a stale `lastTarget`. */
	const storeErrorSnapshot = (reason: string, target: { host: string; cwd: string } | undefined): RemoteResourceSnapshot => {
		current = createRemoteResourceErrorSnapshot(target?.cwd ?? "", reason, target?.host ?? process.env.PI_REMOTE_ENV ?? undefined);
		return current;
	};
	const provider: RemoteResourceProvider = {
		async prepare(input: RemoteResourcePrepareInput): Promise<RemoteResourceSnapshot> {
			const envHost = process.env.PI_REMOTE_ENV;
			const hostName = input.target?.host ?? (envHost !== undefined && envHost !== "" && envHost !== "local" ? envHost : config.default);
			// Only a fully resolved {host, cwd} may build the error snapshot;
			// failures before resolution must not reuse a stale `lastTarget`.
			let resolvedTarget: { host: string; cwd: string } | undefined;
			try {
				const host = config.hosts[hostName];
				if (!host) throw new Error(`unknown host "${hostName}" — configured hosts: ${Object.keys(config.hosts).join(", ")} (default: ${config.default})`);
				const ops = await getOps(hostName);
				// Resolve and normalize the live cwd exactly once, then use it everywhere.
				const liveCwd = norm(input.target?.cwd ?? (await ops.cwd()));
				if (!path.posix.isAbsolute(liveCwd)) {
					throw new Error(`remote host "${hostName}": live cwd is not an absolute path: ${JSON.stringify(liveCwd)}`);
				}
				resolvedTarget = { host: hostName, cwd: liveCwd };
				lastTarget = resolvedTarget;
				liveTarget = resolvedTarget;
				return await withPendingRemoteTarget({ host: hostName, cwd: liveCwd }, () =>
					withRemoteDiscoveryAllowance(
						hostName,
						{ exact: [liveCwd, joinPosix(liveCwd, ".pi/settings.json"), joinPosix(liveCwd, ".pi/skills")], skillRoots: [joinPosix(liveCwd, ".pi/skills")] },
						async (allowExact) => discoverRemoteB(ops, allowExact, input, hostName, liveCwd),
					),
				);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return storeErrorSnapshot(message, resolvedTarget);
			}
		},

		current(): RemoteResourceSnapshot | undefined {
			return current;
		},

		commit(snapshot: RemoteResourceSnapshot): void {
			current = snapshot;
			const target = targetOf(snapshot);
			if (target) lastTarget = target;
		},

		invalidate(reason: string): void {
			storeErrorSnapshot(reason, lastTarget ?? targetOf(current));
		},

		skillContent(filePath: string): string | undefined {
			if (!current || current.error) return undefined;
			return current.skillContents.get(norm(filePath)) ?? current.skillContents.get(filePath);
		},

		isRemoteRequested(): boolean {
			return isRemoteResourceMode();
		},

		currentCwd(): string | undefined {
			if (liveTarget) {
				const envHost = process.env.PI_REMOTE_ENV;
				return !envHost || envHost === "local" || envHost === liveTarget.host ? liveTarget.cwd : undefined;
			}
			return undefined;
		},

		observeLiveCwd(host: string, cwd: string): void {
			if (host && cwd) liveTarget = { host, cwd };
		},

		getLastTarget(): { host: string; cwd: string } | undefined {
			return lastTarget ? { ...lastTarget } : undefined;
		},

		setLastTarget(target: { host: string; cwd: string } | undefined): void {
			lastTarget = target ? { ...target } : undefined;
		},

		getLiveTarget(): { host: string; cwd: string } | undefined {
			return liveTarget ? { ...liveTarget } : undefined;
		},

		setLiveTarget(target: { host: string; cwd: string } | undefined): void {
			liveTarget = target ? { ...target } : undefined;
		},


		allowLocalResource(p: string): boolean {
			if (!path.isAbsolute(p)) return false;
			const normalized = path.normalize(p);
			if (isLocalWithin(config.agentDir, normalized)) return true;
			for (const root of config.globalResourceRoots ?? []) {
				if (isLocalWithin(root, normalized)) return true;
			}
			return isLocalWithin(path.join(homedir(), ".agents"), normalized);
		},

		registerGlobalResourceRoot(root: string): void {
			registerConfigGlobalResourceRoot(config, root);
		},
	};
	return provider;
}

function isLocalWithin(root: string, p: string): boolean {
	const relative = path.relative(path.normalize(root), p);
	if (relative === "") return true;
	if (path.isAbsolute(relative)) return false;
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !relative.startsWith("../");
}

// ── Discovery ───────────────────────────────────────────────────────────────

interface Candidate {
	filePath: string;
	rank: number;
	source: "local" | "auto";
	/** `isEnabledByOverrides` baseDir for rank-1 candidates: `.pi` for `.pi/skills`, the `.agents` dir for ancestor `.agents/skills`. */
	baseDir: string;
}

async function discoverRemoteB(
	ops: RemoteOps,
	allowExact: AllowExact,
	input: RemotePrepareCallbacks,
	hostName: string,
	liveCwd: string,
): Promise<RemoteResourceSnapshot> {
	const piDir = joinPosix(liveCwd, ".pi");

	// Remote home (for the ~/.agents/skills exclusion), via RemoteOps only.
	const homeRaw = (await execText(ops, `printf '%s' "$HOME"`, liveCwd)).trim();
	if (!path.posix.isAbsolute(homeRaw)) {
		throw new Error(`remote host "${hostName}": remote home is not an absolute path: ${JSON.stringify(homeRaw)}`);
	}
	const home = norm(homeRaw);

	const gitRepoRoot = await findGitRepoRootRemote(ops, allowExact, liveCwd);
	const settings = await readBSettings(ops, allowExact, hostName, liveCwd);

	// Candidate skill roots, live-first: `.pi/skills`, then ancestor
	// `.agents/skills` down to (and including) the git root, excluding the
	// remote global ~/.agents/skills.
	const rootCandidates: Array<{ root: string; mode: "pi" | "agents"; baseDir: string }> = [{ root: joinPosix(piDir, "skills"), mode: "pi", baseDir: piDir }];
	{
		let dir = liveCwd;
		for (;;) {
			const root = joinPosix(dir, ".agents/skills");
			if (root !== joinPosix(home, ".agents/skills")) rootCandidates.push({ root, mode: "agents", baseDir: dirnamePosix(root) });
			if (gitRepoRoot && dir === gitRepoRoot) break;
			const parent = dirnamePosix(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}

	const candidates: Candidate[] = [];
	const discoveredSkillRoots: string[] = [];
	const missingSettingsPaths: string[] = [];
	// Rank 0: settings explicit entries (files or directories).
	for (const entry of settings.explicit) {
		const resolved = path.posix.isAbsolute(entry) ? norm(entry) : joinPosix(piDir, entry);
		const st = await statOrUndefined(ops, allowExact, resolved);
		if (!st) {
			missingSettingsPaths.push(resolved);
			continue;
		}
		if (!st.isDir) {
			if (resolved.endsWith(".md")) {
				// Register the file's dirname so canonicalization accepts an
				// explicit `.md` file outside the live cwd (core `loadSkillFromFile`).
				discoveredSkillRoots.push(dirnamePosix(resolved));
				candidates.push({ filePath: resolved, rank: 0, source: "local", baseDir: piDir });
			}
			continue;
		}
		discoveredSkillRoots.push(resolved);
		for (const found of await collectSkillEntries(ops, allowExact, input, resolved, "pi", resolved, new IgnoreState())) {
			candidates.push({ filePath: found, rank: 0, source: "local", baseDir: piDir });
		}
	}

	// Rank 1: auto-discovery.
	for (const { root, mode, baseDir } of rootCandidates) {
		const st = await statOrUndefined(ops, allowExact, root);
		if (!st?.isDir) continue;
		discoveredSkillRoots.push(root);
		for (const found of await collectSkillEntries(ops, allowExact, input, root, mode, root, new IgnoreState())) {
			candidates.push({ filePath: found, rank: 1, source: "auto", baseDir });
		}
	}

	// Global-local resources, through input.loadLocal only.
	const local = await input.loadLocal();

	const diagnostics: RemoteResourceDiagnostic[] = [...(local.diagnostics ?? [])];
	for (const missing of missingSettingsPaths) {
		diagnostics.push({ type: "warning", message: `remote host "${hostName}": settings skill entry not found: ${missing}`, path: missing });
	}

	const skillContents = new Map<string, string>();
	const discoveredPaths: string[] = [];
	const skills: RemoteResourceSkill[] = [];
	const seenPaths = new Set<string>();
	const winnersByName = new Map<string, string>();
	for (const candidate of candidates) {
		if (candidate.rank === 1 && !isEnabledBySettingsPatterns(candidate.filePath, settings.patterns, candidate.baseDir)) continue;
		if (seenPaths.has(candidate.filePath)) continue;
		seenPaths.add(candidate.filePath);
		discoveredPaths.push(candidate.filePath);
		const content = await readFileText(ops, allowExact, candidate.filePath);
		skillContents.set(candidate.filePath, content);
		const parsed = input.parseSkillContent(candidate.filePath, content, {
			source: candidate.source,
			scope: "project",
			origin: "top-level",
		});
		diagnostics.push(...parsed.diagnostics);
		if (!parsed.skill) continue;
		const winner = winnersByName.get(parsed.skill.name);
		if (winner !== undefined) {
			diagnostics.push({
				type: "collision",
				message: `skill name "${parsed.skill.name}" already provided by ${winner}; ignoring ${candidate.filePath}`,
				path: candidate.filePath,
				collision: { winnerPath: winner, loserPath: candidate.filePath, name: parsed.skill.name },
			});
			continue;
		}
		winnersByName.set(parsed.skill.name, candidate.filePath);
		skills.push(parsed.skill);
	}
	for (const globalSkill of [...(local.skills ?? [])].sort((a, b) => globalRank(a) - globalRank(b))) {
		const winner = winnersByName.get(globalSkill.name);
		if (winner !== undefined) {
			diagnostics.push({
				type: "collision",
				message: `skill name "${globalSkill.name}" already provided by ${winner}; ignoring ${globalSkill.filePath}`,
				path: globalSkill.filePath,
				collision: { winnerPath: winner, loserPath: globalSkill.filePath, name: globalSkill.name },
			});
			continue;
		}
		winnersByName.set(globalSkill.name, globalSkill.filePath);
		skills.push(globalSkill);
	}

	// B context files, root-first, one per directory, worktree-shadow aware.
	const shadowed = await findShadowedContextFileRemote(ops, allowExact, liveCwd);
	const remoteContextFiles: Array<{ path: string; content: string }> = [];
	{
		const foundUpward: Array<{ path: string; content: string }> = [];
		let dir = liveCwd;
		for (;;) {
			const found = await loadContextFileFromDir(ops, allowExact, dir);
			if (found && shadowed === undefined) {
				foundUpward.push(found);
			} else if (found) {
				const canonicalDir = await realpathRemote(ops, allowExact, liveCwd, dir);
				if (joinPosix(canonicalDir, basenamePosix(found.path)) !== shadowed) foundUpward.push(found);
			}
			const parent = dirnamePosix(dir);
			if (parent === dir) break;
			dir = parent;
		}
		remoteContextFiles.push(...foundUpward.reverse());
	}

	// Canonicalize every discovered path; fail closed on any escape.
	const allowedRoots = [liveCwd, ...discoveredSkillRoots];
	for (const filePath of discoveredPaths) {
		const canonical = await realpathRemote(ops, allowExact, liveCwd, filePath);
		if (!allowedRoots.some((root) => isWithinPosix(root, canonical))) {
			throw new Error(
				`remote host "${hostName}": canonical path ${JSON.stringify(canonical)} for discovered skill ${JSON.stringify(filePath)} escapes the live cwd and discovered skill baseDirs`,
			);
		}
	}
	for (const file of remoteContextFiles) {
		const canonical = await realpathRemote(ops, allowExact, liveCwd, file.path);
		if (!isWithinPosix(liveCwd, canonical) && canonical !== norm(file.path)) {
			throw new Error(
				`remote host "${hostName}": canonical path ${JSON.stringify(canonical)} for discovered context file ${JSON.stringify(file.path)} escapes the live cwd`,
			);
		}
	}
	return {
		key: makeRemoteResourceSnapshotKey("remote", hostName, liveCwd),
		cwd: liveCwd,
		skills,
		contextFiles: [...(local.contextFiles ?? []), ...remoteContextFiles],
		skillContents,
		diagnostics,
		projectResourcesPresent: discoveredPaths.length > 0 || remoteContextFiles.length > 0,
		remoteAllowedRoots: [...new Set(allowedRoots)],
		remoteAllowedFiles: remoteContextFiles.map((f) => f.path),
	};
}

