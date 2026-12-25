/**
 * The remote `@` autocomplete provider wrapper (Task 4).
 *
 * `wrapRemoteAutocompleteProvider` wraps the built-in `AutocompleteProvider`
 * (pi-tui's `CombinedAutocompleteProvider` at runtime): locally, and for
 * remote text without an `@` prefix, every call delegates untouched to the
 * current provider. A remote `@` prefix is answered remotely instead — the
 * canonical remote cwd through `opsFor(host).cwd()`, fail-closed through
 * `remoteExecCwd`, and a bounded NUL-delimited `find` through the gated
 * `ops.exec` — and NEVER falls back to local suggestions. Every failure in
 * the remote-`@` branch returns `null`.
 *
 * The listing requires GNU `find` with `-printf` on Linux remotes (the
 * BSD/macOS `find` has no `-printf`); `-L` follows symlinked files and
 * directories like the local `fd --follow`. A nonzero exit, any stderr,
 * an abort, or a timeout returns `null` — fail-closed, never local.
 *
 * The token extraction (`extractAtPrefix`/`parsePathPrefix`), completion
 * quoting (`buildCompletionValue`) and ranking (`scoreEntry`) replicate the
 * 1.10.0 runtime `dist/autocomplete.js` exactly (the repo's 1.2.0 runtime
 * differs only in the `fd` query construction, not in these helpers).
 *
 * @module extensions/pi-remote/autocomplete
 */
import path from "node:path";

import type { AutocompleteProvider } from "@earendil-works/pi-tui";

import type { RemoteConfig } from "../lib/remote-config.js";
import type { RemoteOps } from "../lib/remote-protocol.js";
import { execRemoteHome, remoteExecCwd } from "./remote-exec.js";

/** The deps a wrapped provider is bound to. */
export interface RemoteAutocompleteDeps {
	config: RemoteConfig;
	currentHost: () => string | undefined;
	opsFor: (host: string) => RemoteOps;
	remoteHomeOf: (host: string) => string | undefined;
}

/** The remote listing's bound: `head -c` on the wire and the local collector agree. */
const FIND_OUTPUT_CAP_BYTES = 262144;

/** pi-tui's fuzzy cap: at most 20 suggestions. */
const MAX_SUGGESTIONS = 20;

// ---------------------------------------------------------------------------
// Token extraction — verbatim replication of pi-tui 1.10.0 dist/autocomplete.js
// ---------------------------------------------------------------------------

/** CJK scripts whose letters stay in a token; only CJK punctuation separates. */
const cjkBreakRegex = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
/** CJK punctuation and fullwidth separators. */
const cjkPunctuationRegex = new RegExp(`(?:(?=\\p{Punctuation})${cjkBreakRegex.source}|[，．：；！？（）［］｛｝“”‘’…—])`, "u");
/** A separator: whitespace or CJK punctuation. */
const autocompleteSeparatorRegex = new RegExp(`(?:\\s|${cjkPunctuationRegex.source})`, "u");
const autocompleteBoundaryRegex = new RegExp(`(?:^|${autocompleteSeparatorRegex.source})`, "u");

const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
const tokenStartRegex = new RegExp(`${autocompleteBoundaryRegex.source}$`, "u");
// Opening wrappers that may precede a path in prose, mapped to their closing counterpart.
const PATH_WRAPPERS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">", "`": "`" };

function findLastDelimiter(text: string): number {
	let lastDelimiter = -1;
	let index = 0;
	for (const character of text) {
		index += character.length;
		if (PATH_DELIMITERS.has(character) || autocompleteSeparatorRegex.test(character)) {
			lastDelimiter = index - 1;
		}
	}
	return lastDelimiter;
}

// Strip opening wrappers before a path, e.g. "(~/Dev" -> "~/Dev" or "`src/ma" -> "src/ma".
// Keep a wrapper if the token also contains its closer, e.g. "app/[slug]/pa" or "(group)/pa".
function stripLeadingWrappers(token: string): string {
	let result = token;
	while (result.length > 0) {
		const closer = PATH_WRAPPERS[result[0]!];
		if (!closer || result.includes(closer, 1)) {
			break;
		}
		result = result.slice(1);
	}
	return result;
}

function findUnclosedQuoteStart(text: string): number | null {
	let inQuotes = false;
	let quoteStart = -1;
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === '"') {
			inQuotes = !inQuotes;
			if (inQuotes) {
				quoteStart = i;
			}
		}
	}
	return inQuotes ? quoteStart : null;
}

function isTokenStart(text: string, index: number): boolean {
	let start = index;
	while (start > 0 && PATH_WRAPPERS[text[start - 1]!]) {
		start -= 1;
	}
	return PATH_DELIMITERS.has(text[start - 1] ?? "") || tokenStartRegex.test(text.slice(0, start));
}

function extractQuotedPrefix(text: string): string | null {
	const quoteStart = findUnclosedQuoteStart(text);
	if (quoteStart === null) {
		return null;
	}
	if (quoteStart > 0 && text[quoteStart - 1] === "@") {
		if (!isTokenStart(text, quoteStart - 1)) {
			return null;
		}
		return text.slice(quoteStart - 1);
	}
	if (!isTokenStart(text, quoteStart)) {
		return null;
	}
	return text.slice(quoteStart);
}

interface ParsedPathPrefix {
	rawPrefix: string;
	isAtPrefix: boolean;
	isQuotedPrefix: boolean;
}

function parsePathPrefix(prefix: string): ParsedPathPrefix {
	if (prefix.startsWith('@"')) {
		return { rawPrefix: prefix.slice(2), isAtPrefix: true, isQuotedPrefix: true };
	}
	if (prefix.startsWith('"')) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: false, isQuotedPrefix: true };
	}
	if (prefix.startsWith("@")) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: true, isQuotedPrefix: false };
	}
	return { rawPrefix: prefix, isAtPrefix: false, isQuotedPrefix: false };
}

function extractAtPrefix(text: string): string | null {
	const quotedPrefix = extractQuotedPrefix(text);
	if (quotedPrefix?.startsWith('@"')) {
		return quotedPrefix;
	}
	const lastDelimiterIndex = findLastDelimiter(text);
	const token = stripLeadingWrappers(lastDelimiterIndex === -1 ? text : text.slice(lastDelimiterIndex + 1));
	if (token.startsWith("@")) {
		return token;
	}
	return null;
}

/** Whether the text before the cursor ends in an `@` prefix. */
export function hasAtPrefix(textBeforeCursor: string): boolean {
	return extractAtPrefix(textBeforeCursor) !== null;
}

function buildCompletionValue(
	p: string,
	options: { isAtPrefix: boolean; isQuotedPrefix: boolean },
): string {
	const needsQuotes = options.isQuotedPrefix || autocompleteSeparatorRegex.test(p);
	const prefix = options.isAtPrefix ? "@" : "";
	if (!needsQuotes) {
		return `${prefix}${p}`;
	}
	return `${prefix}"${p}"`;
}

// Score an entry against the query (higher = better match).
// isDirectory adds bonus to prioritize folders.
function scoreEntry(filePath: string, query: string, isDirectory: boolean): number {
	const fileName = path.posix.basename(filePath);
	const lowerFileName = fileName.toLowerCase();
	const lowerQuery = query.toLowerCase();
	let score = 0;
	// Exact filename match (highest)
	if (lowerFileName === lowerQuery) {
		score = 100;
	}
	// Filename starts with query
	else if (lowerFileName.startsWith(lowerQuery)) {
		score = 80;
	}
	// Substring match in filename
	else if (lowerFileName.includes(lowerQuery)) {
		score = 50;
	}
	// Substring match in full path
	else if (filePath.toLowerCase().includes(lowerQuery)) {
		score = 30;
	}
	// Directories get a bonus to appear first
	if (isDirectory && score > 0) {
		score += 10;
	}
	return score;
}

// ---------------------------------------------------------------------------
// Remote listing
// ---------------------------------------------------------------------------

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A bounded byte collector: bytes past the cap are dropped, never retained. */
function cappedCollector(): { append: (b: Buffer) => void; buffer: () => Buffer } {
	const chunks: Buffer[] = [];
	let length = 0;
	return {
		append: (b: Buffer) => {
			if (length >= FIND_OUTPUT_CAP_BYTES) return;
			const take = b.subarray(0, FIND_OUTPUT_CAP_BYTES - length);
			chunks.push(Buffer.from(take));
			length += take.length;
		},
		buffer: () => Buffer.concat(chunks),
	};
}

interface RemoteEntry {
	isDirectory: boolean;
	/** Absolute POSIX path. */
	absolutePath: string;
}

/**
 * Parse complete NUL-terminated type/path pairs only: a trailing segment
 * without its NUL (a partial pair or a UTF-8 fragment cut by `head -c`) is
 * discarded, as is a pair whose type is not a file or directory.
 */
function parseFindOutput(raw: Buffer, baseDir: string): RemoteEntry[] {
	const segments: Buffer[] = [];
	let offset = 0;
	while (offset < raw.length) {
		const nul = raw.indexOf(0, offset);
		if (nul === -1) break; // trailing partial segment: discard
		segments.push(raw.subarray(offset, nul));
		offset = nul + 1;
	}
	const baseNormalized = path.posix.normalize(baseDir);
	const seen = new Set<string>();
	const entries: RemoteEntry[] = [];
	for (let i = 0; i + 1 < segments.length; i += 2) {
		const type = segments[i]!.toString("utf8").toLowerCase();
		const rawPath = segments[i + 1]!.toString("utf8");
		if (rawPath === "") continue;
		let isDirectory: boolean;
		if (type === "d" || type === "dir" || type === "directory") {
			isDirectory = true;
		} else if (type === "f" || type === "file") {
			isDirectory = false;
		} else {
			continue;
		}
		const absolutePath = path.posix.normalize(path.posix.isAbsolute(rawPath) ? rawPath : path.posix.resolve(baseDir, rawPath));
		const rel = path.posix.relative(baseNormalized, absolutePath);
		if (rel === "" || path.posix.isAbsolute(rel) || rel === ".." || rel.startsWith("../")) continue;
		if (absolutePath.split("/").includes(".git")) continue;
		if (seen.has(absolutePath)) continue;
		seen.add(absolutePath);
		entries.push({ isDirectory, absolutePath });
	}
	return entries;
}

/**
 * Resolve the base directory, mirroring pi-tui's `resolveScopedFuzzyQuery`
 * split at the last `/` into a base directory and a fuzzy query, with POSIX
 * semantics against the canonical remote cwd.
 */
async function resolveRemoteBase(
	config: RemoteConfig,
	host: string,
	ops: RemoteOps,
	remoteCwd: string,
	rawPrefix: string,
	homeOf: (host: string) => string | undefined,
	signal: AbortSignal,
): Promise<{ baseDir: string; query: string; displayBase: string; scoped: boolean }> {
	const normalizedQuery = rawPrefix.replace(/\\/g, "/");
	const slashIndex = normalizedQuery.lastIndexOf("/");
	if (slashIndex === -1) {
		// No slash: an unscoped fuzzy query in the remote cwd. A bare `~`
		// is such a query, not the home directory (pi-tui only expands `~/`).
		return { baseDir: remoteCwd, query: normalizedQuery, displayBase: "", scoped: false };
	}
	const displayBase = normalizedQuery.slice(0, slashIndex + 1);
	const query = normalizedQuery.slice(slashIndex + 1);
	if (displayBase.startsWith("~/")) {
		const home = await execRemoteHome(config, host, ops, remoteCwd, homeOf(host), signal);
		return {
			baseDir: displayBase === "~/" ? home : path.posix.join(home, displayBase.slice(2)),
			query,
			displayBase,
			scoped: true,
		};
	}
	if (displayBase.startsWith("/")) {
		return { baseDir: path.posix.normalize(displayBase), query, displayBase, scoped: true };
	}
	return { baseDir: path.posix.resolve(remoteCwd, displayBase), query, displayBase, scoped: true };
}

/**
 * Wrap `current` so a remote `@` prefix lists remotely and everything else
 * delegates untouched. The remote branch never delegates to `current`:
 * every failure (tunnel down, policy exception, aborted, nonzero/stderr
 * exec) returns `null`.
 */
export function wrapRemoteAutocompleteProvider(
	current: AutocompleteProvider,
	deps: RemoteAutocompleteDeps,
): AutocompleteProvider {
	const wrapped: AutocompleteProvider = {
		...(current.triggerCharacters !== undefined ? { triggerCharacters: current.triggerCharacters } : {}),
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			const host = deps.currentHost();
			if (host === undefined) {
				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			}
			const currentLine = lines[cursorLine] || "";
			const textBeforeCursor = currentLine.slice(0, cursorCol);
			const atPrefix = extractAtPrefix(textBeforeCursor);
			if (!atPrefix) {
				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			}
			// Remote-`@` branch: fail closed, never delegate locally.
			try {
				if (options.signal.aborted) return null;
				const ops = deps.opsFor(host);
				const remoteCwd = await ops.cwd();
				remoteExecCwd(deps.config, host, remoteCwd);
				const { rawPrefix, isQuotedPrefix } = parsePathPrefix(atPrefix);
				const { baseDir, query, displayBase, scoped } = await resolveRemoteBase(
					deps.config,
					host,
					ops,
					remoteCwd,
					rawPrefix,
					deps.remoteHomeOf,
					options.signal,
				);
				if (options.signal.aborted) return null;
				const stdout = cappedCollector();
				let hasStderr = false;
				const result = await ops.exec({
					// The absolute remote base rides inside the command, shell-quoted;
					// `cwd: "."` is the only cwd the gate maps (a remote POSIX
					// absolute path as `cwd` fails the gate).
					command:
						`find -L ${shellQuote(baseDir)} \\( -name .git -prune \\) -o \\( -type f -o -type d \\) ` +
						`-printf '%y\\0%p\\0' | head -c ${FIND_OUTPUT_CAP_BYTES}`,
					cwd: ".",
					timeoutSec: 20,
					...(options.signal !== undefined ? { signal: options.signal } : {}),
					onData: (b) => stdout.append(b),
					onStderr: () => {
						hasStderr = true;
					},
				});
				if (
					options.signal.aborted ||
					result.aborted ||
					result.timedOut ||
					result.signal !== null ||
					result.exitCode !== 0 ||
					hasStderr
				) {
					return null;
				}
				const entries = parseFindOutput(stdout.buffer(), baseDir);
				const scored = entries
					.map((entry) => {
						const relativeToBase = path.posix.relative(baseDir, entry.absolutePath);
						if (relativeToBase === "") return null;
						const displayPath = !scoped
							? path.posix.relative(remoteCwd, entry.absolutePath)
							: displayBase === "/"
								? `/${relativeToBase}`
								: `${displayBase}${relativeToBase}`;
						return {
							...entry,
							relativeToBase,
							displayPath,
							score: query ? scoreEntry(relativeToBase, query, entry.isDirectory) : 1,
						};
					})
					.filter((entry): entry is NonNullable<typeof entry> => entry !== null && entry.score > 0);
				// Score and sort against the base-relative path (pi-tui's fd
				// path), not the remoteCwd-relative path: a scoped query must
				// not match on the base prefix, and displays keep the typed
				// prefix (`~/`, `/`, `docs/`).
				scored.sort((a, b) => {
					const scoreDiff = b.score - a.score;
					if (scoreDiff !== 0) return scoreDiff;
					const aDepth = a.relativeToBase.split("/").filter(Boolean).length;
					const bDepth = b.relativeToBase.split("/").filter(Boolean).length;
					const depthDiff = aDepth - bDepth;
					if (depthDiff !== 0) return depthDiff;
					const aSortPath = a.isDirectory ? `${a.relativeToBase}/` : a.relativeToBase;
					const bSortPath = b.isDirectory ? `${b.relativeToBase}/` : b.relativeToBase;
					const lengthDiff = aSortPath.length - bSortPath.length;
					if (lengthDiff !== 0) return lengthDiff;
					return aSortPath.localeCompare(bSortPath);
				});
				const topEntries = scored.slice(0, MAX_SUGGESTIONS);
				if (topEntries.length === 0) return null;
				return {
					items: topEntries.map((entry) => {
						const completionPath = entry.displayPath + (entry.isDirectory ? "/" : "");
						return {
							value: buildCompletionValue(completionPath, { isAtPrefix: true, isQuotedPrefix }),
							label: path.posix.basename(entry.relativeToBase) + (entry.isDirectory ? "/" : ""),
							description: entry.displayPath,
						};
					}),
					prefix: atPrefix,
				};
			} catch {
				return null;
			}
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
		...(current.shouldTriggerFileCompletion !== undefined
			? {
					shouldTriggerFileCompletion: (lines: string[], cursorLine: number, cursorCol: number) =>
						current.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol),
				}
			: {}),
	};
	return wrapped;
}
