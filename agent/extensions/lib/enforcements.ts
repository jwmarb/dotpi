/**
 * Pure core for runtime-executed TypeScript enforcement rules.
 *
 * Owns path resolution, trust-aware root merging, `state.json` toggling,
 * runtime-import rejection, dual-runtime TypeScript stripping
 * (`Bun.Transpiler` on Pi-Bolt, `node:module.stripTypeScriptTypes` on plain
 * Node) + `data:` URL loading/caching, `checkPrePost` and shell-tokenizer helpers, rule evaluation (fail-closed per
 * enabled rule), `SKILL.md` generation/sync, prompt section rendering, and the
 * `globalThis` `Symbol.for(...)` cross-extension hooks.
 *
 * Imports no pi package and nothing from `subagent-herdr/`: `lib/` modules stay
 * pure so startup and tests never depend on pi packages or extension loaders.
 * `Bun.Transpiler` is read through a local structural type on `globalThis` so
 * `tsc -p tsconfig.json` succeeds without `@types/bun`; the Node stripper is
 * reached through a namespace import so an older Node without it still loads.
 *
 * @module extensions/lib/enforcements
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { agentDir } from "./layout.js";
import { ASSIGNMENT, HEREDOC, commandWord, separatorRunEnd, tokenize, type Token } from "./shell-tokens.js";
import { isRemoteResourceMode } from "./remote-resource-view.js";
/** Tools guarded by runtime enforcement rules. */
export const ENFORCEMENT_TOOLS = ["bash", "powershell", "on_halt"] as const;

/** Allowed rule id pattern (matches filename stem `<id>.ts`). */
export const ENFORCEMENT_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

/** Directory under an enforcements root holding generated `SKILL.md` files. */
export const GENERATED_SKILLS_DIR = "generated-skills";

/** Per-root toggle file overriding rule `enabled` defaults without editing `.ts`. */
export const STATE_FILE = "state.json";

/** Process-wide hook invoked by the orchestrator when a rule is fixed, disabled, or removed. */
export const RESUME_HOOK_KEY = Symbol.for("dotpi.enforcements.resume");

/** Process-wide hook invoked by a subagent when an enabled rule breaks and pauses the child. */
export const REPORT_HOOK_KEY = Symbol.for("dotpi.enforcements.report");

export type EnforcementToolName = (typeof ENFORCEMENT_TOOLS)[number];

export type EnforcementScope = "global" | "project";

export type EnforcementVerdict =
	| { readonly kind: "allow" }
	| { readonly kind: "block"; readonly reason: string };

export interface EnforcementCall {
	readonly toolName: EnforcementToolName;
	readonly command: string;
	readonly cwd: string;
	readonly host?: string;
	readonly isSubagent: boolean;
	readonly runId?: string;
	readonly agent?: string;
}

export interface EnforcementMeta {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly enabled?: boolean;
	readonly tools?: readonly EnforcementToolName[];
	readonly skill?: string;
}

export interface CheckPrePostOptions {
	readonly target: (segment: readonly Token[], rawSegment: string) => boolean;
	readonly pre: (segment: readonly Token[], rawSegment: string) => boolean;
	readonly post: (segment: readonly Token[], rawSegment: string) => boolean;
	readonly reason: string;
	readonly requireOrder?: boolean;
	readonly requireAnd?: boolean;
	readonly onUnbalanced?: "allow" | "block";
}

export interface EnforcementHelpers {
	readonly tokenize: typeof tokenize;
	readonly commandWord: typeof commandWord;
	readonly HEREDOC: typeof HEREDOC;
	readonly ASSIGNMENT: typeof ASSIGNMENT;
	readonly basename: (text: string) => string;
	readonly checkPrePost: (command: string, opts: CheckPrePostOptions) => EnforcementVerdict;
}

export interface EnforcementState {
	enabled: string[];
	disabled: string[];
}

export interface EnforcementRoot {
	readonly scope: EnforcementScope;
	readonly dir: string;
}

export interface DiscoveredEnforcement {
	readonly id: string;
	readonly scope: EnforcementScope;
	readonly rulePath: string;
	readonly canonicalPath: string;
	readonly skillPath?: string;
	readonly status: "enabled" | "disabled" | "broken" | "shadowed";
	readonly enabled: boolean;
	readonly meta?: EnforcementMeta;
	readonly error?: string;
	readonly shadowedBy?: string;
}

export interface EnforcementFailure {
	readonly ruleId: string;
	readonly scope: EnforcementScope;
	readonly rulePath: string;
	readonly canonicalPath: string;
	readonly error: string;
}

export type EnforcementEvalResult =
	| { readonly kind: "allow" }
	| {
			readonly kind: "block";
			readonly reason: string;
			readonly blockedRules: readonly string[];
			readonly failures: readonly EnforcementFailure[];
	  };

export interface EnforcementResumeRequest {
	readonly ruleId: string;
	readonly scope: EnforcementScope;
	readonly canonicalPath: string;
	readonly action: "fixed" | "disabled" | "removed";
}

export interface EnforcementResumeReport {
	readonly resumed: string[];
	readonly stillPaused: Array<{ runId: string; remaining: string[] }>;
	readonly failed: Array<{ runId: string; error: string }>;
}

export type EnforcementResumeHook = (req: EnforcementResumeRequest) => Promise<EnforcementResumeReport>;

export type EnforcementReportHook = (message: string, opts?: { directToRoot?: boolean }) => boolean;

type RuleCheckFn = (call: EnforcementCall, helpers: EnforcementHelpers) => unknown;

type LoadedRuleResult =
	| { ok: true; meta: EnforcementMeta; check: RuleCheckFn }
	| { ok: false; error: string };

/** One runtime import found by an enforcement runtime's import scan. */
export interface RuntimeImportHit {
	readonly kind: string;
	readonly path: string;
}

/**
 * The TypeScript-stripping seam: `Bun.Transpiler` on Pi-Bolt, or
 * `node:module.stripTypeScriptTypes` on plain Node. Tests inject a runtime here
 * to exercise either path without changing the host runtime.
 */
export interface EnforcementRuntime {
	readonly label: string;
	/** Runtime imports found in `source`; may throw on malformed syntax. */
	scanImports(source: string): readonly RuntimeImportHit[];
	/** TypeScript source to plain JavaScript; may throw on malformed syntax. */
	transform(source: string): string;
}

/** Options shared by the reject/validate/discover/evaluate entry points. */
export interface EnforcementRuntimeOptions {
	/** Overrides auto-detection (`Bun.Transpiler` first, then `node:module.stripTypeScriptTypes`). */
	readonly runtime?: EnforcementRuntime;
}

interface BunTranspilerLike {
	scanImports(code: string): ReadonlyArray<{ kind: string; path: string }>;
	transformSync(code: string): string;
}

type BunTranspilerCtor = new (opts: { loader: "ts" }) => BunTranspilerLike;

interface CacheEntry {
	readonly sha256: string;
	readonly result: LoadedRuleResult;
}

const ALLOW: EnforcementVerdict = { kind: "allow" };
const VALID_TOOLS: ReadonlySet<string> = new Set(ENFORCEMENT_TOOLS);
const RULE_CACHE = new Map<string, CacheEntry>();

let tmpCounter = 0;

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

function getBunTranspiler(): BunTranspilerCtor | undefined {
	const ctor = (globalThis as { Bun?: { Transpiler?: BunTranspilerCtor } }).Bun?.Transpiler;
	return typeof ctor === "function" ? ctor : undefined;
}

/** The `Bun.Transpiler`-backed runtime, or `undefined` when not running under Bun. */
export function createBunTranspilerRuntime(): EnforcementRuntime | undefined {
	const Transpiler = getBunTranspiler();
	if (!Transpiler) return undefined;
	const transpiler = new Transpiler({ loader: "ts" });
	return {
		label: "Bun.Transpiler",
		scanImports: (source) => transpiler.scanImports(source),
		transform: (source) => transpiler.transformSync(source),
	};
}

type StripTypeScriptTypes = (code: string, options?: { mode?: "strip" | "transform" }) => string;

function getStripTypeScriptTypes(): StripTypeScriptTypes | undefined {
	const strip = (nodeModule as { stripTypeScriptTypes?: unknown }).stripTypeScriptTypes;
	return typeof strip === "function" ? (strip as StripTypeScriptTypes) : undefined;
}

/**
 * The `node:module.stripTypeScriptTypes`-backed runtime, or `undefined` when
 * neither that nor an injected `stripOverride` exists. The mode probe runs at
 * most once per instance, and the stripped output is memoized per source, so a
 * validate that scans and then transforms the same source strips it once.
 */
export function createNodeStripRuntime(stripOverride?: StripTypeScriptTypes): EnforcementRuntime | undefined {
	const strip = stripOverride ?? getStripTypeScriptTypes();
	if (!strip) return undefined;
	let mode: "transform" | "strip" | undefined;
	const stripped = new Map<string, string>();
	const stripTypeScript = (source: string): string => {
		if (mode === undefined) {
			try {
				strip("const probe: number = 1;", { mode: "transform" });
				mode = "transform";
			} catch {
				mode = "strip";
			}
		}
		const cached = stripped.get(source);
		if (cached !== undefined) return cached;
		const out = strip(source, { mode });
		stripped.set(source, out);
		return out;
	};
	return {
		label: "node:module.stripTypeScriptTypes",
		scanImports: (source) => scanRuntimeImports(stripTypeScript(source)),
		transform: stripTypeScript,
	};
}
/**
 * Resolve the enforcement runtime: `Bun.Transpiler` when present (Pi-Bolt),
 * otherwise `node:module.stripTypeScriptTypes` (plain Node). Throws a
 * fail-closed error when neither exists.
 */
export function resolveEnforcementRuntime(): EnforcementRuntime {
	const runtime = createBunTranspilerRuntime() ?? createNodeStripRuntime();
	if (!runtime) {
		throw new Error(
			"No TypeScript stripping runtime is available; enforcement rules require Bun.Transpiler (Pi-Bolt) or node:module.stripTypeScriptTypes (Node 22.13+).",
		);
	}
	return runtime;
}

/**
 * Characters after which a `/` is division, not a regex start: an identifier
 * character, the closing brackets of a value (`)`/`]`), and the two value
 * terminators the scanners record as `"` (a string, template or regex just
 * ended) and `}` (an object literal just ended — a statement block's `}` is
 * recorded as `;`, which allows a regex). A regex may still follow a keyword
 * from {@link REGEX_AFTER_KEYWORDS} whatever precedes it.
 */
const REGEX_NOT_ALLOWED_AFTER = /[A-Za-z0-9_$)\]"}]/;
/** Characters that make a following `import`/`export`/`require` a property or argument, not a declaration. */
const NON_DECLARATION_AFTER = new Set([":", ",", "}", ")", ";", "="]);
/** Tokens after which `/` starts a regex literal rather than division: the keywords that cannot be followed by an operand, plus the arrow token. */
const REGEX_AFTER_KEYWORDS = new Set([
	"return",
	"typeof",
	"instanceof",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"case",
	"do",
	"else",
	"yield",
	"await",
	// The arrow token: a regex may follow an arrow's expression body (`x => /re/`).
	"=>",
]);

/** Words after which a `{` opens a statement block rather than an object literal. */
const BLOCK_AFTER_WORDS = new Set(["else", "do", "try", "finally"]);

/**
 * Does a `{` at this token context open a statement block rather than an
 * object literal? Blocks follow a control header's `)`, a statement `;`, an
 * arrow `=>`, or the block keywords above; every other position — after `=`,
 * `(`, `,`, `:`, an identifier — is an object/expression opener. Ambiguous
 * positions (the start of a scan range, after a close) default to object:
 * fail-closed, since a misread block close can only let a regex be read as
 * division (extra hits), never hide one.
 */
function braceIsBlock(prev: string, prevWord: string): boolean {
	return prevWord === "=>" || BLOCK_AFTER_WORDS.has(prevWord) || prev === ")" || prev === ";";
}

function isIdentStart(ch: string): boolean {
	return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
	return /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Lexical runtime-import scanner for JavaScript (the stripped Node path).
 *
 * Skips comments, strings, template literals — recursing into every `${...}`
 * interpolation so an `import(...)`/`require(...)` inside one is found — and
 * regex literals; flags static/side-effect imports, `export ... from`
 * re-exports, dynamic `import(...)` and `require(...)`. Whitespace and comments
 * never clobber the previous significant-token context, so `a / b` stays
 * division and a later dynamic import is still seen; `/` opens a regex only
 * where a value cannot stand (after an operator, a keyword such as `return`,
 * or a control header), never after a value. Member access (`obj.import`,
 * `obj?.import`, `obj . import`) and property keys are positions, not
 * declarations. Only true type-only declarations are skipped (`import type {…}`,
 * `import type * as ns`, `import type Foo`) and true type-only re-exports
 * (`export type { X } from`, `export type * from`, `export type * as ns from`);
 * `import type, { x } from "m"` bind `type` and are runtime imports. `import.meta`
 * is allowed.
 *
 * **The value-context heuristic and its limit.** Every scanner helper asks one
 * question — can a value stand at this position? — through `regexAllowedAfter`:
 * an identifier character, `)`, `]`, a just-ended string/template/regex (the
 * `"` the helpers record) and a just-ended object literal `}` all say no, so a
 * `/` after them is division and never opens a regex that would swallow the
 * rest of the line. `scan` and `findInterpolationEnd` track the brace kind so
 * the two `}` terminators are told apart: a `{` is classified as a block or an
 * object opener from the token before it (a control header's `)`, a statement
 * `;`, an arrow `=>`, or `else`/`do`/`try`/`finally` opens a block; anything
 * else opens an object), a block's close is recorded as `;` — a regex may
 * follow — and an object's close as `}` — division. `=>` is consumed as one
 * token so an arrow body's braces are blocks. The limit: an ambiguous opener
 * (a `{` at the start of a scan range, after a close, or after an identifier
 * such as a class body) defaults to object, fail-closed — a misread close can
 * only let a regex be read as division (extra hits), never hide one; a regex
 * literal written immediately after such a close is still read as division.
 * After a keyword (`return`, `typeof`, …) a regex is always allowed.
 */
export function scanRuntimeImports(code: string): readonly RuntimeImportHit[] {
	const hits: RuntimeImportHit[] = [];
	const n = code.length;

	const skipToEndOfLine = (from: number): number => {
		const nl = code.indexOf("\n", from);
		return nl < 0 ? n : nl + 1;
	};

	const skipBlockComment = (from: number): number => {
		const end = code.indexOf("*/", from + 2);
		return end < 0 ? n : end + 2;
	};

	const skipString = (from: number): number => {
		const quote = code[from];
		let j = from + 1;
		while (j < n) {
			const ch = code[j];
			if (ch === "\\") {
				j += 2;
				continue;
			}
			if (ch === quote) return j + 1;
			j += 1;
		}
		return n;
	};

	/**
	 * Is the `/` at a position with this token context the start of a regex
	 * literal? After an identifier it is one only for the keywords that cannot
	 * be followed by an operand; after anything else it depends on whether a
	 * value can stand there — `)`/`]`/alnum/`_`/`$`, a just-ended string,
	 * template or regex (recorded as `"`), and a just-ended object literal `}`
	 * (a statement block's close is recorded as `;`) all say no, so the `/`
	 * after them is division.
	 */
	const regexAllowedAfter = (prevCh: string, prevWord: string): boolean =>
		prevWord !== "" ? REGEX_AFTER_KEYWORDS.has(prevWord) : !REGEX_NOT_ALLOWED_AFTER.test(prevCh);

	const skipRegex = (from: number): number => {
		let j = from + 1;
		let inClass = false;
		while (j < n) {
			const ch = code[j] as string;
			if (ch === "\\") {
				j += 2;
				continue;
			}
			if (ch === "[") {
				inClass = true;
				j += 1;
				continue;
			}
			if (ch === "]") {
				inClass = false;
				j += 1;
				continue;
			}
			if (ch === "/" && !inClass) return j + 1;
			if (ch === "\n") return j;
			j += 1;
		}
		return n;
	};

	/**
	 * The index of the `}` closing the `${` whose body starts at `from`, or `n`
	 * when it never closes. Strings, templates (with their own interpolations),
	 * comments and regex literals — division-aware — are skipped, so a `}`
	 * inside any of them does not end the interpolation.
	 */
	const findInterpolationEnd = (from: number): number => {
		let j = from;
		// The interpolation's own `{` is implicit; the stack tracks nested
		// braces so a block's close can be recorded as a value terminator.
		const braceStack: ("block" | "object")[] = [];
		let prevCh = "";
		let prevWord = "";
		while (j < n) {
			const ch = code[j] as string;
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
				j += 1;
				continue;
			}
			if (ch === "/" && code[j + 1] === "/") {
				j = skipToEndOfLine(j);
				continue;
			}
			if (ch === "/" && code[j + 1] === "*") {
				j = skipBlockComment(j);
				continue;
			}
			if (ch === "'" || ch === '"') {
				j = skipString(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "`") {
				j = skipTemplate(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "/" && regexAllowedAfter(prevCh, prevWord)) {
				j = skipRegex(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (isIdentStart(ch)) {
				const word = readIdent(j);
				prevCh = word[word.length - 1] ?? ch;
				prevWord = word;
				j += word.length;
				continue;
			}
			if (ch === "=" && code[j + 1] === ">") {
				j += 2;
				prevCh = ">";
				prevWord = "=>";
				continue;
			}
			if (ch === "{") {
				braceStack.push(braceIsBlock(prevCh, prevWord) ? "block" : "object");
				prevCh = ch;
				prevWord = "";
				j += 1;
				continue;
			}
			if (ch === "}") {
				if (braceStack.length === 0) return j;
				const kind = braceStack.pop();
				prevCh = kind === "block" ? ";" : "}";
				prevWord = "";
				j += 1;
				continue;
			}
			prevCh = ch;
			prevWord = "";
			j += 1;
		}
		return n;
	};

	const skipTemplate = (from: number): number => {
		let j = from + 1;
		while (j < n) {
			const ch = code[j] as string;
			if (ch === "\\") {
				j += 2;
				continue;
			}
			if (ch === "`") return j + 1;
			if (ch === "$" && code[j + 1] === "{") {
				j = findInterpolationEnd(j + 2);
				continue;
			}
			j += 1;
		}
		return n;
	};

	const skipTrivia = (from: number): number => {
		let j = from;
		while (j < n) {
			const ch = code[j] as string;
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
				j += 1;
				continue;
			}
			if (ch === "/" && code[j + 1] === "/") {
				j = skipToEndOfLine(j);
				continue;
			}
			if (ch === "/" && code[j + 1] === "*") {
				j = skipBlockComment(j);
				continue;
			}
			break;
		}
		return j;
	};

	const readIdent = (from: number): string => {
		let j = from;
		while (j < n && isIdentPart(code[j] as string)) j += 1;
		return code.slice(from, j);
	};

	const readStringAt = (from: number): { text: string; end: number } | undefined => {
		const start = skipTrivia(from);
		const quote = code[start];
		if (quote !== "'" && quote !== '"') return undefined;
		const end = skipString(start);
		return { text: code.slice(start + 1, Math.max(start + 1, end - 1)), end };
	};

	/** Scan forward for a `from "spec"` clause at depth 0; stops at `;`/EOF. */
	const findFromClause = (from: number): { spec: string; end: number } | undefined => {
		let j = from;
		let depth = 0;
		let prevCh = "";
		let prevWord = "";
		while (j < n) {
			const ch = code[j] as string;
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
				j += 1;
				continue;
			}
			if (ch === "/" && code[j + 1] === "/") {
				j = skipToEndOfLine(j);
				continue;
			}
			if (ch === "/" && code[j + 1] === "*") {
				j = skipBlockComment(j);
				continue;
			}
			if (ch === "'" || ch === '"') {
				j = skipString(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "`") {
				j = skipTemplate(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "/" && regexAllowedAfter(prevCh, prevWord)) {
				j = skipRegex(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "{" || ch === "(" || ch === "[") {
				depth += 1;
				prevCh = ch;
				prevWord = "";
				j += 1;
				continue;
			}
			if (ch === "}" || ch === ")" || ch === "]") {
				depth -= 1;
				prevCh = ch;
				prevWord = "";
				j += 1;
				continue;
			}
			if (ch === ";" && depth <= 0) return undefined;
			if (isIdentStart(ch)) {
				const word = readIdent(j);
				const afterWord = j + word.length;
				if (depth === 0 && word === "from") {
					const str = readStringAt(afterWord);
					if (str) return { spec: str.text, end: str.end };
				}
				prevCh = word[word.length - 1] ?? ch;
				prevWord = word;
				j = afterWord;
				continue;
			}
			prevCh = ch;
			prevWord = "";
			j += 1;
		}
		return undefined;
	};

	const findMatchingParen = (open: number): number => {
		let j = open + 1;
		let depth = 1;
		let prevCh = "";
		let prevWord = "";
		while (j < n) {
			const ch = code[j] as string;
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
				j += 1;
				continue;
			}
			if (ch === "/" && code[j + 1] === "/") {
				j = skipToEndOfLine(j);
				continue;
			}
			if (ch === "/" && code[j + 1] === "*") {
				j = skipBlockComment(j);
				continue;
			}
			if (ch === "'" || ch === '"') {
				j = skipString(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "`") {
				j = skipTemplate(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "/" && regexAllowedAfter(prevCh, prevWord)) {
				j = skipRegex(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "(") depth += 1;
			else if (ch === ")" && --depth === 0) return j;
			prevCh = ch;
			prevWord = "";
			j += 1;
		}
		return n;
	};

	const readCallArgument = (open: number): { path: string; end: number } => {
		const close = findMatchingParen(open);
		const end = Math.min(close + 1, n);
		const raw = code.slice(open + 1, close).trim();
		const str = readStringAt(open + 1);
		if (str && str.end <= close && code.slice(str.end, close).trim() === "") {
			return { path: str.text, end };
		}
		return { path: raw.length > 0 ? raw : "<expression>", end };
	};

	/** Skip an `import type` declaration through its `from "spec"` clause or `;`. */
	const skipTypeDeclaration = (from: number): number => {
		let j = from;
		let depth = 0;
		let prevCh = "";
		let prevWord = "";
		while (j < n) {
			const ch = code[j] as string;
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
				j += 1;
				continue;
			}
			if (ch === "/" && code[j + 1] === "/") {
				j = skipToEndOfLine(j);
				continue;
			}
			if (ch === "/" && code[j + 1] === "*") {
				j = skipBlockComment(j);
				continue;
			}
			if (ch === "'" || ch === '"') {
				j = skipString(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "`") {
				j = skipTemplate(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "/" && regexAllowedAfter(prevCh, prevWord)) {
				j = skipRegex(j);
				prevCh = '"';
				prevWord = "";
				continue;
			}
			if (ch === "{" || ch === "(" || ch === "[") {
				depth += 1;
				prevCh = ch;
				prevWord = "";
				j += 1;
				continue;
			}
			if (ch === "}" || ch === ")" || ch === "]") {
				depth -= 1;
				prevCh = ch;
				prevWord = "";
				j += 1;
				continue;
			}
			if (ch === ";" && depth <= 0) return j + 1;
			if (isIdentStart(ch)) {
				const word = readIdent(j);
				const afterWord = j + word.length;
				if (depth === 0 && word === "from") {
					const str = readStringAt(afterWord);
					if (str) return str.end;
				}
				if (depth === 0 && (word === "import" || word === "export")) return j;
				prevCh = word[word.length - 1] ?? ch;
				prevWord = word;
				j = afterWord;
				continue;
			}
			prevCh = ch;
			prevWord = "";
			j += 1;
		}
		return n;
	};

	/**
	 * One scanner pass over `[start, end)`. Recursive: a template's `${...}`
	 * interpolations are scanned by a nested pass, so an import hidden in one is
	 * found at any nesting depth. `prev`/`prevWord` carry the last significant
	 * token; whitespace and comments never touch them.
	 */
	const scan = (start: number, end: number): void => {
		let i = start;
		let prev = "";
		let prevWord = "";
		// Tracks the kind of every open `{` so a close can be recorded as the
		// right value terminator: a block's `;` (a regex may follow), an
		// object's `}` (division).
		const braceStack: ("block" | "object")[] = [];
		while (i < end) {
			const ch = code[i] as string;
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
				i += 1;
				continue;
			}
			if (ch === "/" && code[i + 1] === "/") {
				i = skipToEndOfLine(i);
				continue;
			}
			if (ch === "/" && code[i + 1] === "*") {
				i = skipBlockComment(i);
				continue;
			}
			if (ch === "'" || ch === '"') {
				i = skipString(i);
				prev = '"';
				prevWord = "";
				continue;
			}
			if (ch === "`") {
				// Literal template text is ignored; every interpolation is scanned.
				i += 1;
				while (i < end) {
					const tch = code[i] as string;
					if (tch === "\\") {
						i += 2;
						continue;
					}
					if (tch === "`") {
						i += 1;
						break;
					}
					if (tch === "$" && code[i + 1] === "{") {
						const close = findInterpolationEnd(i + 2);
						scan(i + 2, Math.min(close, end));
						i = close + 1;
						continue;
					}
					i += 1;
				}
				prev = '"';
				prevWord = "";
				continue;
			}
			if (ch === "/" && regexAllowedAfter(prev, prevWord)) {
				i = skipRegex(i);
				prev = '"';
				prevWord = "";
				continue;
			}
			if (isIdentStart(ch)) {
				const word = readIdent(i);
				const after = i + word.length;
				// `obj.import`, `{ import: 1 }`, `f(import)` and friends are property or argument
				// positions, not declarations.
				const isMember = prev === ".";
				const afterWord = skipTrivia(after);
				const afterCh = code[afterWord];
				const inPropertyPosition =
					isMember || (afterCh !== undefined && NON_DECLARATION_AFTER.has(afterCh));
				if (word === "import" && !inPropertyPosition) {
					const next = skipTrivia(after);
					const nextCh = code[next];
					if (nextCh === ".") {
						i = next + 1;
						prev = ".";
						prevWord = "";
						continue;
					}
					if (nextCh === "(") {
						const arg = readCallArgument(next);
						hits.push({ kind: "dynamic-import", path: arg.path });
						i = arg.end;
						prev = ")";
						prevWord = "";
						continue;
					}
					const nextWord = nextCh !== undefined && isIdentStart(nextCh) ? readIdent(next) : "";
					if (nextWord === "type") {
						// `import type {…}`, `import type * as ns` and `import type Foo`
						// are type-only; `import type from "m"` and `import type, { x } from "m"`
						// bind a default import named `type` and are runtime imports.
						const afterType = skipTrivia(next + nextWord.length);
						const afterTypeCh = code[afterType];
						const typeIsBinding =
							afterTypeCh === "," ||
							(afterTypeCh !== undefined &&
								isIdentStart(afterTypeCh) &&
								readIdent(afterType) === "from");
						if (!typeIsBinding) {
							i = skipTypeDeclaration(afterType);
							prev = ";";
							prevWord = "";
							continue;
						}
					}
					const sideEffect = readStringAt(after);
					if (sideEffect) {
						hits.push({ kind: "import-statement", path: sideEffect.text });
						i = sideEffect.end;
						prev = '"';
						prevWord = "";
						continue;
					}
					const clause = findFromClause(after);
					hits.push({ kind: "import-statement", path: clause?.spec ?? "<unknown>" });
					i = clause ? clause.end : n;
					prev = '"';
					prevWord = "";
					continue;
				}
				if (word === "export" && !inPropertyPosition) {
					// `export type { X } from`, `export type * from` and
					// `export type * as ns from` are true type-only re-exports; the
					// runtime forms (`export { X } from`, `export * from` and the
					// inline `export { type X } from`) bind at runtime and stay hits.
					const afterWord = skipTrivia(after);
					const afterCh = code[afterWord];
					const nextWord = afterCh !== undefined && isIdentStart(afterCh) ? readIdent(afterWord) : "";
					if (nextWord === "type") {
						const afterType = skipTrivia(afterWord + nextWord.length);
						const afterTypeCh = code[afterType];
						if (afterTypeCh === "{" || afterTypeCh === "*") {
							i = skipTypeDeclaration(afterType);
							prev = ";";
							prevWord = "";
							continue;
						}
					}
					const clause = findFromClause(after);
					if (clause) {
						hits.push({ kind: "import-statement", path: clause.spec });
						i = clause.end;
						prev = '"';
						prevWord = "";
						continue;
					}
					i = after;
					prev = word[word.length - 1] ?? ch;
					prevWord = word;
					continue;
				}
				if (word === "require" && !inPropertyPosition) {
					const next = skipTrivia(after);
					if (code[next] === "(") {
						const arg = readCallArgument(next);
						hits.push({ kind: "require-call", path: arg.path });
						i = arg.end;
						prev = ")";
						prevWord = "";
						continue;
					}
				}
				i = after;
				prev = word[word.length - 1] ?? ch;
				prevWord = word;
				continue;
			}
			if (ch === "=" && code[i + 1] === ">") {
				i += 2;
				prev = ">";
				prevWord = "=>";
				continue;
			}
			if (ch === "{") {
				braceStack.push(braceIsBlock(prev, prevWord) ? "block" : "object");
				prev = ch;
				prevWord = "";
				i += 1;
				continue;
			}
			if (ch === "}") {
				const kind = braceStack.pop();
				prev = kind === "block" ? ";" : "}";
				prevWord = "";
				i += 1;
				continue;
			}
			prev = ch;
			prevWord = "";
			i += 1;
		}
	};

	scan(0, n);
	return hits;
}

function basename(text: string): string {
	const slash = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return slash < 0 ? text : text.slice(slash + 1);
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf-8").digest("hex");
}

function writeAtomic(filePath: string, content: string): void {
	const dir = path.dirname(filePath);
	mkdirSync(dir, { recursive: true });
	tmpCounter += 1;
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${tmpCounter}.tmp`;
	try {
		writeFileSync(tmp, content, "utf-8");
		renameSync(tmp, filePath);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort cleanup; preserve original write/rename failure.
		}
		throw err;
	}
}

function dedupeStrings(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
			seen.add(item);
			out.push(item);
		}
	}
	return out;
}

/** Resolve symlinks when the path exists; fall back to `path.resolve` otherwise. */
export function canonicalRulePath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

/** Global enforcements directory (`<profileDir>/enforcements`). */
export function globalEnforcementsDir(profileDir?: string): string {
	return path.join(profileDir ?? agentDir(), "enforcements");
}

/** Repo-local enforcements directory (`<cwd>/.pi/agent/enforcements`). */
export function projectEnforcementsDir(cwd: string): string {
	return path.join(cwd, ".pi", "agent", "enforcements");
}

/**
 * Active enforcement roots for a session: global always, plus project when
 * trusted and resolving to a distinct canonical directory.
 */
export function enforcementRoots(opts: {
	profileDir: string;
	cwd: string;
	projectTrusted: boolean;
	/** Remote mode: global roots only regardless of trust (Task 6). Defaults to `PI_REMOTE_ENV` naming a host. */
	remote?: boolean;
}): EnforcementRoot[] {
	const globalDir = globalEnforcementsDir(opts.profileDir);
	const roots: EnforcementRoot[] = [{ scope: "global", dir: globalDir }];
	// Task 6: in remote mode the local project's `.pi` is host A, never the
	// virtual view — global (profile) roots only, whatever the trust gate says.
	if (opts.remote === true || isRemoteResourceMode() || !opts.projectTrusted) return roots;
	const projectDir = projectEnforcementsDir(opts.cwd);
	if (canonicalRulePath(projectDir) === canonicalRulePath(globalDir)) return roots;
	roots.push({ scope: "project", dir: projectDir });
	return roots;
}

/** True when `<cwd>/.pi/agent/enforcements` contains at least one `*.ts` rule file. */
export function hasProjectEnforcementFiles(cwd: string): boolean {
	// Remote mode: `<cwd>` is host A's cwd, never the virtual view — probing
	// it would report host A's enforcement files as if they were the
	// target's. Fail closed (no project files) without touching local disk.
	if (isRemoteResourceMode()) return false;
	const dir = projectEnforcementsDir(cwd);
	try {
		return readdirSync(dir, { withFileTypes: true }).some(
			(entry) => entry.isFile() && entry.name.endsWith(".ts"),
		);
	} catch {
		return false;
	}
}

/** Generated `SKILL.md` path for a rule under `dir`. */
export function generatedSkillPath(dir: string, id: string): string {
	return path.join(dir, GENERATED_SKILLS_DIR, id, "SKILL.md");
}

/** Read `state.json`, falling back to `{ enabled: [], disabled: [] }` when missing or corrupt. */
export function readEnforcementState(dir: string): EnforcementState {
	const file = path.join(dir, STATE_FILE);
	try {
		const raw = readFileSync(file, "utf-8");
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { enabled: [], disabled: [] };
		}
		const obj = parsed as Record<string, unknown>;
		return {
			enabled: dedupeStrings(obj.enabled),
			disabled: dedupeStrings(obj.disabled),
		};
	} catch {
		return { enabled: [], disabled: [] };
	}
}

/** Atomically write `state.json` under `dir`. */
export function writeEnforcementState(dir: string, state: EnforcementState): void {
	const normalized: EnforcementState = {
		enabled: dedupeStrings(state.enabled),
		disabled: dedupeStrings(state.disabled),
	};
	writeAtomic(path.join(dir, STATE_FILE), JSON.stringify(normalized, null, 2) + "\n");
}

/**
 * Toggle a rule override in `state.json`:
 * - `true`: add to `enabled`, remove from `disabled`
 * - `false`: add to `disabled`, remove from `enabled`
 * - `"clear"`: remove from both
 */
export function setRuleToggle(dir: string, id: string, enabled: boolean | "clear"): EnforcementState {
	const current = readEnforcementState(dir);
	const nextEnabled = current.enabled.filter((x) => x !== id);
	const nextDisabled = current.disabled.filter((x) => x !== id);
	if (enabled === true) nextEnabled.push(id);
	else if (enabled === false) nextDisabled.push(id);
	const next: EnforcementState = { enabled: nextEnabled, disabled: nextDisabled };
	writeEnforcementState(dir, next);
	return next;
}

/**
 * Reject any runtime import/re-export/require in a rule module source while
 * permitting `import type`, string literals, and comments. Uses the active
 * runtime's scanner (`Bun.Transpiler.scanImports` on Pi-Bolt, the lexical
 * scanner over stripped JavaScript on plain Node).
 * Returns an error message when invalid, or `undefined` when clean.
 */
export function rejectRuntimeImports(
	source: string,
	options: EnforcementRuntimeOptions = {},
): string | undefined {
	let runtime: EnforcementRuntime;
	try {
		runtime = options.runtime ?? resolveEnforcementRuntime();
	} catch (err) {
		return errorMessage(err);
	}
	try {
		const imports = runtime.scanImports(source);
		if (imports.length > 0) {
			const summary = imports.map((imp) => `${imp.kind} "${imp.path}"`).join(", ");
			return `Runtime imports are forbidden in enforcement rules (use helpers passed to check()): ${summary}`;
		}
		return undefined;
	} catch (err) {
		return `Syntax error while scanning enforcement rule imports: ${errorMessage(err)}`;
	}
}

function validateMeta(expectedId: string, raw: unknown): { ok: true; meta: EnforcementMeta } | { ok: false; error: string } {
	if (!ENFORCEMENT_ID_PATTERN.test(expectedId)) {
		return {
			ok: false,
			error: `Invalid rule id "${expectedId}": must match ${ENFORCEMENT_ID_PATTERN}.`,
		};
	}
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `Rule "${expectedId}" must export an \`enforcement\` object.` };
	}
	const obj = raw as Record<string, unknown>;
	if (typeof obj.id !== "string" || obj.id !== expectedId) {
		return {
			ok: false,
			error: `Rule "${expectedId}" declares mismatched enforcement.id (${JSON.stringify(obj.id)}).`,
		};
	}
	if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
		return { ok: false, error: `Rule "${expectedId}" must have a non-empty string enforcement.name.` };
	}
	if (typeof obj.description !== "string" || obj.description.trim().length === 0) {
		return {
			ok: false,
			error: `Rule "${expectedId}" must have a non-empty string enforcement.description.`,
		};
	}
	if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
		return { ok: false, error: `Rule "${expectedId}" enforcement.enabled must be a boolean if provided.` };
	}
	let tools: EnforcementToolName[] | undefined;
	if (obj.tools !== undefined) {
		if (!Array.isArray(obj.tools) || obj.tools.length === 0) {
			return {
				ok: false,
				error: `Rule "${expectedId}" enforcement.tools must be a non-empty array of ${ENFORCEMENT_TOOLS.join(", ")}.`,
			};
		}
		const validated: EnforcementToolName[] = [];
		for (const item of obj.tools) {
			if (typeof item !== "string" || !VALID_TOOLS.has(item)) {
				return {
					ok: false,
					error: `Rule "${expectedId}" enforcement.tools contains invalid tool ${JSON.stringify(item)}.`,
				};
			}
			const tool = item as EnforcementToolName;
			if (!validated.includes(tool)) validated.push(tool);
		}
		tools = validated;
	}
	if (obj.skill !== undefined && typeof obj.skill !== "string") {
		return { ok: false, error: `Rule "${expectedId}" enforcement.skill must be a string if provided.` };
	}

	return {
		ok: true,
		meta: {
			id: obj.id,
			name: obj.name,
			description: obj.description,
			...(obj.enabled !== undefined ? { enabled: obj.enabled } : {}),
			...(tools !== undefined ? { tools } : {}),
			...(obj.skill !== undefined ? { skill: obj.skill } : {}),
		},
	};
}

/**
 * Guard against runtime imports, strip TypeScript via the active runtime
 * (`Bun.Transpiler` or `node:module.stripTypeScriptTypes`), load via a
 * `data:text/javascript;base64,...` dynamic `import()`, and validate the
 * exported `enforcement` metadata and `check` function.
 */
export async function validateEnforcementSource(
	id: string,
	source: string,
	options: EnforcementRuntimeOptions = {},
): Promise<LoadedRuleResult> {
	if (!ENFORCEMENT_ID_PATTERN.test(id)) {
		return { ok: false, error: `Invalid rule id "${id}": must match ${ENFORCEMENT_ID_PATTERN}.` };
	}
	// The runtime is resolved once per call: the same instance scans and then
	// transforms, so the Node stripper probes and strips the source once.
	let runtime: EnforcementRuntime;
	try {
		runtime = options.runtime ?? resolveEnforcementRuntime();
	} catch (err) {
		return { ok: false, error: errorMessage(err) };
	}
	const importErr = rejectRuntimeImports(source, { ...options, runtime });
	if (importErr !== undefined) return { ok: false, error: importErr };

	let js: string;
	try {
		js = runtime.transform(source);
	} catch (err) {
		return { ok: false, error: `Failed to transpile rule "${id}": ${errorMessage(err)}` };
	}

	let mod: Record<string, unknown>;
	try {
		const b64 = Buffer.from(js, "utf-8").toString("base64");
		mod = (await import(`data:text/javascript;base64,${b64}`)) as Record<string, unknown>;
	} catch (err) {
		return { ok: false, error: `Failed to load rule "${id}": ${errorMessage(err)}` };
	}

	const metaResult = validateMeta(id, mod.enforcement);
	if (!metaResult.ok) return metaResult;

	if (typeof mod.check !== "function") {
		return { ok: false, error: `Rule "${id}" must export a check(call, helpers) function.` };
	}

	return {
		ok: true,
		meta: metaResult.meta,
		check: mod.check as RuleCheckFn,
	};
}

interface RawSplit {
	readonly rawSegments: readonly string[];
	readonly joiners: readonly string[];
}

/**
 * Split `command` on shell separators outside quotes/escapes, mirroring
 * `tokenize()` in `lib/shell-tokens.ts` while retaining each raw segment and the
 * exact separator operator (`&&`, `||`, `;`, `|`, `&`, `\n`) between adjacent
 * segments so `checkPrePost` can enforce `requireAnd`.
 */
function splitRawSegmentsAndJoiners(command: string): RawSplit | null {
	const rawSegments: string[] = [];
	const joiners: string[] = [];
	let segStart = 0;
	let inSingle = false;
	let inDouble = false;

	const isSepChar = (ch: string): boolean => ch === ";" || ch === "&" || ch === "|" || ch === "\n";

	for (let at = 0; at < command.length; at++) {
		const ch = command[at] as string;
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		// Mirrors `tokenize`: an apostrophe inside double quotes is literal, a
		// double quote inside single quotes is literal (the inSingle branch keeps
		// it), and a backslash escapes the next character inside double quotes.
		if (ch === "'" && !inDouble) {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = !inDouble;
			continue;
		}
		if (ch === "\\" && at + 1 < command.length) {
			at += 1;
			continue;
		}
		if ((ch === "$" || ch === "`") && !inDouble) {
			if (ch === "`") {
				const close = command.indexOf("`", at + 1);
				at = close < 0 ? command.length : close;
				continue;
			}
			if (command[at + 1] === "(") {
				let depth = 0;
				let end = command.length;
				for (let i = at + 1; i < command.length; i++) {
					if (command[i] === "(") depth += 1;
					else if (command[i] === ")" && --depth === 0) {
						end = i + 1;
						break;
					}
				}
				at = end - 1;
				continue;
			}
			if (command[at + 1] === "{") {
				const close = command.indexOf("}", at + 2);
				at = close < 0 ? command.length : close;
				continue;
			}
			const name = /^\$\w+/.exec(command.slice(at));
			if (name) at += name[0].length - 1;
			continue;
		}
		if (!inDouble && isSepChar(ch)) {
			const sepStart = at;
			while (at + 1 < command.length && isSepChar(command[at + 1] as string)) at += 1;
			// The same one separator rule `tokenize` applies: `&&` continued onto the
			// next line is one joiner, not `&&` plus a standalone newline.
			const runEnd = separatorRunEnd(command, sepStart, at + 1);
			rawSegments.push(command.slice(segStart, sepStart));
			joiners.push(command.slice(sepStart, runEnd));
			segStart = runEnd;
			at = runEnd - 1;
		}
	}

	if (inSingle || inDouble) return null;
	rawSegments.push(command.slice(segStart));
	return { rawSegments, joiners };
}

function allJoinersAreAnd(joiners: readonly string[], fromIdx: number, toIdx: number): boolean {
	for (let i = fromIdx; i < toIdx; i++) {
		if (joiners[i]?.trim() !== "&&") return false;
	}
	return true;
}

/**
 * Verify that every segment matching `opts.target` is accompanied by segments
 * matching `opts.pre` and `opts.post`.
 *
 * Defaults: `requireOrder: true`, `requireAnd: true`, `onUnbalanced: "allow"`.
 * When `requireOrder: true` and `requireAnd: true`, there must exist `preIdx < targetIdx < postIdx`
 * such that every joiner inside `[preIdx, postIdx)` is strictly `&&` (allowing
 * other `&&`-chained steps between `pre` and `target` or between `target` and
 * `post`, while rejecting any `;`, `||`, `|`, `&`, or `\n` break inside the chain).
 * When `requireOrder: false`, both `pre` and `post` may appear anywhere in the
 * command; if `requireAnd: true` as well, every joiner spanning `[min, max)`
 * across `(preIdx, targetIdx, postIdx)` must be `&&`.
 */
export function checkPrePost(command: string, opts: CheckPrePostOptions): EnforcementVerdict {
	if (typeof command !== "string" || command.length === 0) return ALLOW;

	const requireOrder = opts.requireOrder ?? true;
	const requireAnd = opts.requireAnd ?? true;
	const onUnbalanced = opts.onUnbalanced ?? "allow";

	const segments = tokenize(command);
	const split = splitRawSegmentsAndJoiners(command);
	if (segments === null || split === null) {
		return onUnbalanced === "block" ? { kind: "block", reason: opts.reason } : ALLOW;
	}

	// Ignore segments starting at or after the first heredoc marker, matching sleep-guard.ts.
	const activeCount = (() => {
		for (let i = 0; i < segments.length; i++) {
			const seg = segments[i] as Token[];
			if (seg.some((t) => HEREDOC.test(t.text))) return i;
		}
		return segments.length;
	})();

	const targetIndices: number[] = [];
	const preIndices: number[] = [];
	const postIndices: number[] = [];

	for (let i = 0; i < activeCount; i++) {
		const seg = segments[i] as Token[];
		const raw = split.rawSegments[i] ?? "";
		if (opts.target(seg, raw)) targetIndices.push(i);
		if (opts.pre(seg, raw)) preIndices.push(i);
		if (opts.post(seg, raw)) postIndices.push(i);
	}

	if (targetIndices.length === 0) return ALLOW;

	for (const targetIdx of targetIndices) {
		let satisfied = false;
		if (requireOrder) {
			for (const preIdx of preIndices) {
				if (preIdx >= targetIdx) continue;
				if (requireAnd && !allJoinersAreAnd(split.joiners, preIdx, targetIdx)) continue;
				for (const postIdx of postIndices) {
					if (postIdx <= targetIdx) continue;
					if (requireAnd && !allJoinersAreAnd(split.joiners, targetIdx, postIdx)) continue;
					satisfied = true;
					break;
				}
				if (satisfied) break;
			}
		} else {
			for (const preIdx of preIndices) {
				for (const postIdx of postIndices) {
					if (requireAnd) {
						const lo = Math.min(preIdx, targetIdx, postIdx);
						const hi = Math.max(preIdx, targetIdx, postIdx);
						if (!allJoinersAreAnd(split.joiners, lo, hi)) continue;
					}
					satisfied = true;
					break;
				}
				if (satisfied) break;
			}
		}
		if (!satisfied) return { kind: "block", reason: opts.reason };
	}

	return ALLOW;
}

/** Helpers passed to every rule's `check(call, helpers)` (shared by evaluation and `test`). */
export const ENFORCEMENT_HELPERS: EnforcementHelpers = {
	tokenize,
	commandWord,
	HEREDOC,
	ASSIGNMENT,
	basename,
	checkPrePost,
};

interface LoadedDiscoveryEntry {
	readonly discovered: DiscoveredEnforcement;
	readonly check?: RuleCheckFn;
}

function listRuleFiles(dir: string): Array<{ id: string; rulePath: string }> {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
			.map((entry) => ({
				id: entry.name.slice(0, -3),
				rulePath: path.join(dir, entry.name),
			}))
			.sort((a, b) => a.id.localeCompare(b.id));
	} catch {
		return [];
	}
}

async function loadRuleCached(
	id: string,
	rulePath: string,
	options?: EnforcementRuntimeOptions,
): Promise<{ canonicalPath: string; loaded: LoadedRuleResult }> {
	const canonicalPath = canonicalRulePath(rulePath);
	let source: string;
	try {
		source = readFileSync(rulePath, "utf-8");
	} catch (err) {
		return {
			canonicalPath,
			loaded: { ok: false, error: `Failed to read rule "${id}" at ${rulePath}: ${errorMessage(err)}` },
		};
	}
	const digest = sha256(source);
	const cached = RULE_CACHE.get(canonicalPath);
	if (cached && cached.sha256 === digest) {
		return { canonicalPath, loaded: cached.result };
	}
	const result = await validateEnforcementSource(id, source, options);
	RULE_CACHE.set(canonicalPath, { sha256: digest, result });
	return { canonicalPath, loaded: result };
}

function resolveEnabled(id: string, state: EnforcementState, metaEnabled: boolean | undefined): boolean {
	if (state.disabled.includes(id)) return false;
	if (state.enabled.includes(id)) return true;
	return metaEnabled ?? true;
}

async function discoverInternal(
	roots: readonly EnforcementRoot[],
	options?: EnforcementRuntimeOptions,
): Promise<LoadedDiscoveryEntry[]> {
	const entries: LoadedDiscoveryEntry[] = [];
	const globalById = new Map<string, string>();
	const seenProjectById = new Set<string>();

	for (const root of roots) {
		const state = readEnforcementState(root.dir);
		const files = listRuleFiles(root.dir);
		for (const { id, rulePath } of files) {
			const canonicalPath = canonicalRulePath(rulePath);
			if (root.scope === "project" && globalById.has(id)) {
				const shadowedBy = globalById.get(id) as string;
				entries.push({
					discovered: {
						id,
						scope: root.scope,
						rulePath,
						canonicalPath,
						status: "shadowed",
						enabled: false,
						shadowedBy,
						error: `Project rule "${id}" is shadowed by global rule at ${shadowedBy}; global wins on id collision.`,
					},
				});
				continue;
			}
			if (root.scope === "global") {
				globalById.set(id, canonicalPath);
			} else if (seenProjectById.has(id)) {
				continue;
			} else {
				seenProjectById.add(id);
			}

			const { loaded } = await loadRuleCached(id, rulePath, options);
			if (!loaded.ok) {
				const explicitlyDisabled = state.disabled.includes(id);
				entries.push({
					discovered: {
						id,
						scope: root.scope,
						rulePath,
						canonicalPath,
						status: explicitlyDisabled ? "disabled" : "broken",
						enabled: !explicitlyDisabled,
						error: loaded.error,
					},
				});
				continue;
			}

			const enabled = resolveEnabled(id, state, loaded.meta.enabled);
			entries.push({
				discovered: {
					id,
					scope: root.scope,
					rulePath,
					canonicalPath,
					...(enabled ? { skillPath: generatedSkillPath(root.dir, id) } : {}),
					status: enabled ? "enabled" : "disabled",
					enabled,
					meta: loaded.meta,
				},
				check: loaded.check,
			});
		}
	}

	return entries;
}

/**
 * Discover and validate all rule files across `roots`. Never throws; broken,
 * disabled, and shadowed rules are surfaced in the returned list.
 */
export async function discoverEnforcements(
	roots: readonly EnforcementRoot[],
	options?: EnforcementRuntimeOptions,
): Promise<DiscoveredEnforcement[]> {
	const entries = await discoverInternal(roots, options);
	return entries.map((e) => e.discovered);
}

/** Accept only the two strict verdict shapes; anything else fails closed. */
export function isStrictVerdict(value: unknown): value is EnforcementVerdict {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj);
	if (obj.kind === "allow") return keys.length === 1;
	if (obj.kind === "block") {
		return keys.length === 2 && typeof obj.reason === "string" && obj.reason.length > 0;
	}
	return false;
}

function ruleAppliesToTool(meta: EnforcementMeta | undefined, toolName: EnforcementToolName): boolean {
	if (!meta?.tools) return true;
	return meta.tools.includes(toolName);
}

/**
 * Evaluate every enabled rule applicable to `call.toolName` across `roots`.
 * Disabled and shadowed rules are skipped. Load errors, thrown values (including
 * non-Error throws), and malformed verdicts fail closed per enabled rule.
 */
export async function evaluateEnforcements(
	roots: readonly EnforcementRoot[],
	call: EnforcementCall,
	options?: EnforcementRuntimeOptions,
): Promise<EnforcementEvalResult> {
	const entries = await discoverInternal(roots, options);
	const reasons: string[] = [];
	const blockedRules: string[] = [];
	const failures: EnforcementFailure[] = [];

	for (const entry of entries) {
		const { discovered, check } = entry;
		if (!discovered.enabled || discovered.status === "shadowed") continue;

		if (discovered.status === "broken" || !check) {
			const error = discovered.error ?? `Rule "${discovered.id}" failed to load.`;
			failures.push({
				ruleId: discovered.id,
				scope: discovered.scope,
				rulePath: discovered.rulePath,
				canonicalPath: discovered.canonicalPath,
				error,
			});
			blockedRules.push(discovered.id);
			reasons.push(
				`[enforcement:${discovered.id} (${discovered.scope}) BROKEN at ${discovered.rulePath}] ${error}`,
			);
			continue;
		}

		if (!ruleAppliesToTool(discovered.meta, call.toolName)) continue;

		let verdict: unknown;
		try {
			verdict = check(call, ENFORCEMENT_HELPERS);
		} catch (err) {
			const error = `Rule threw during check(): ${errorMessage(err)}`;
			failures.push({
				ruleId: discovered.id,
				scope: discovered.scope,
				rulePath: discovered.rulePath,
				canonicalPath: discovered.canonicalPath,
				error,
			});
			blockedRules.push(discovered.id);
			reasons.push(
				`[enforcement:${discovered.id} (${discovered.scope}) BROKEN at ${discovered.rulePath}] ${error}`,
			);
			continue;
		}

		if (!isStrictVerdict(verdict)) {
			const error = `Rule returned malformed verdict: ${String(verdict)}`;
			failures.push({
				ruleId: discovered.id,
				scope: discovered.scope,
				rulePath: discovered.rulePath,
				canonicalPath: discovered.canonicalPath,
				error,
			});
			blockedRules.push(discovered.id);
			reasons.push(
				`[enforcement:${discovered.id} (${discovered.scope}) BROKEN at ${discovered.rulePath}] ${error}`,
			);
			continue;
		}

		if (verdict.kind === "block") {
			blockedRules.push(discovered.id);
			reasons.push(`[enforcement:${discovered.id}] ${verdict.reason}`);
		}
	}

	if (blockedRules.length === 0) return { kind: "allow" };
	return {
		kind: "block",
		reason: reasons.join("\n\n"),
		blockedRules,
		failures,
	};
}

/** Render a rule's generated `SKILL.md` using JSON-quoted YAML frontmatter values. */
export function renderRuleSkill(meta: EnforcementMeta): string {
	const body = (meta.skill ?? meta.description).trimEnd();
	return [
		"---",
		`name: ${JSON.stringify(meta.name)}`,
		`description: ${JSON.stringify(meta.description)}`,
		"---",
		"",
		body,
		"",
	].join("\n");
}

/** Atomically write `generated-skills/<id>/SKILL.md` only when its content differs. */
export function syncRuleSkill(dir: string, meta: EnforcementMeta): string {
	const skillPath = generatedSkillPath(dir, meta.id);
	const next = renderRuleSkill(meta);
	try {
		if (existsSync(skillPath) && readFileSync(skillPath, "utf-8") === next) {
			return skillPath;
		}
	} catch {
		// Fall through and rewrite atomically.
	}
	writeAtomic(skillPath, next);
	return skillPath;
}

/** Remove `generated-skills/<id>/` under `dir` if present. */
export function removeRuleSkill(dir: string, id: string): void {
	rmSync(path.dirname(generatedSkillPath(dir, id)), { recursive: true, force: true });
}

/**
 * Sync generated skills for every enabled valid rule across `roots` and remove
 * stale or disabled directories inside each root's `generated-skills/` only.
 */
export async function syncAllSkills(
	roots: readonly EnforcementRoot[],
): Promise<DiscoveredEnforcement[]> {
	const discovered = await discoverEnforcements(roots);
	const activeByDir = new Map<string, Set<string>>();

	for (const root of roots) {
		activeByDir.set(canonicalRulePath(root.dir), new Set());
	}
	for (const rule of discovered) {
		const rootDir = path.dirname(rule.rulePath);
		const canonDir = canonicalRulePath(rootDir);
		if (rule.enabled && rule.status === "enabled" && rule.meta) {
			syncRuleSkill(rootDir, rule.meta);
			const set = activeByDir.get(canonDir) ?? new Set<string>();
			set.add(rule.id);
			activeByDir.set(canonDir, set);
		}
	}

	for (const root of roots) {
		const keep = activeByDir.get(canonicalRulePath(root.dir)) ?? new Set<string>();
		const genRoot = path.join(root.dir, GENERATED_SKILLS_DIR);
		try {
			for (const entry of readdirSync(genRoot, { withFileTypes: true })) {
				if (entry.isDirectory() && !keep.has(entry.name)) {
					rmSync(path.join(genRoot, entry.name), { recursive: true, force: true });
				}
			}
		} catch {
			// generated-skills/ does not exist yet or cannot be read.
		}
	}

	return discovered;
}

/** Escape `<result>` (case-insensitive) so child prompt framing never triggers result-block mode. */
export function escapeResultTag(text: string): string {
	return text.replace(/<result>/gi, "&lt;result&gt;");
}

/**
 * Render the `## Active Enforcements` prompt section, or `""` when no enabled
 * valid rules exist. For children (`forChild: true`), escapes `<result>` in all
 * rule-authored text and the generated skill path, and keeps framing free of the literal tag; when
 * `canRead === false`, includes inline guidance instead of directing reads to
 * `SKILL.md`.
 */
export function renderEnforcementsSection(
	rules: readonly DiscoveredEnforcement[],
	opts: { forChild: boolean; canRead?: boolean },
): string {
	const active = rules.filter((r) => r.enabled && r.status === "enabled" && r.meta !== undefined);
	if (active.length === 0) return "";

	const canRead = opts.canRead ?? true;
	const sanitize = opts.forChild ? escapeResultTag : (s: string) => s;
	const lines: string[] = ["## Active Enforcements", ""];

	if (opts.forChild && !canRead) {
		lines.push("Follow these active runtime enforcement rules on shell commands:", "");
	} else {
		lines.push("Active runtime enforcement rules apply to shell commands (read the SKILL.md for details):", "");
	}

	for (const rule of active) {
		const meta = rule.meta as EnforcementMeta;
		const name = sanitize(meta.name);
		const description = sanitize(meta.description);
		const skillPath = rule.skillPath ?? generatedSkillPath(path.dirname(rule.rulePath), rule.id);
		if (opts.forChild && !canRead) {
			const guidance = sanitize((meta.skill ?? meta.description).trim());
			lines.push(`- **${name}** (${rule.scope}) — ${description}`);
			lines.push(`  Guidance: ${guidance}`);
		} else {
			lines.push(`- **${name}** (${rule.scope}) — ${description} (\`${sanitize(skillPath)}\`)`);
		}
	}

	return lines.join("\n");
}

/** Clear the in-memory `(canonicalPath, sha256)` rule module cache. */
export function clearEnforcementsCache(): void {
	RULE_CACHE.clear();
}

/** Register the orchestrator's process-wide resume hook on `globalThis`. */
export function registerEnforcementResumeHook(hook: EnforcementResumeHook): void {
	(globalThis as Record<symbol, EnforcementResumeHook | undefined>)[RESUME_HOOK_KEY] = hook;
}

/** Invoke the process-wide resume hook if registered; return an empty report otherwise. */
export async function invokeEnforcementResume(
	req: EnforcementResumeRequest,
): Promise<EnforcementResumeReport> {
	const hook = (globalThis as Record<symbol, EnforcementResumeHook | undefined>)[RESUME_HOOK_KEY];
	if (typeof hook !== "function") {
		return { resumed: [], stillPaused: [], failed: [] };
	}
	return hook(req);
}

/** Register the subagent's process-wide broken-rule report hook on `globalThis`. */
export function registerEnforcementReportHook(hook: EnforcementReportHook): void {
	(globalThis as Record<symbol, EnforcementReportHook | undefined>)[REPORT_HOOK_KEY] = hook;
}

/** Invoke the process-wide report hook if registered; return `false` otherwise. */
export function invokeEnforcementReport(
	message: string,
	opts?: { directToRoot?: boolean },
): boolean {
	const hook = (globalThis as Record<symbol, EnforcementReportHook | undefined>)[REPORT_HOOK_KEY];
	if (typeof hook !== "function") return false;
	return hook(message, opts);
}
