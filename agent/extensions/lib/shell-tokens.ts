/**
 * The one tokenizer for a shell command line: how the text an agent typed into a
 * `bash`/`powershell` tool call splits into segments of argv elements the way a
 * shell would read it — quotes removed, separators honoured only outside quotes,
 * expansions recorded as data.
 *
 * **A `null` return means the quoting never closed.** At that point which bytes
 * are data is genuinely undecidable, so `null` is not a suspicion — **the caller
 * must allow.** No caller may read it as a block.
 *
 * **No policy lives here.** This module only reads shape — words, quotes,
 * separators, expansions, and the leading-token walk that finds a segment's
 * command word. What a shape *means* (a keyless `firecrawl search`, a
 * `sleep` that would stall a turn) belongs to the callers
 * (`lib/firecrawl-search.ts`, `lib/sleep-guard.ts`); two guards may share one
 * grammar but must never share a verdict.
 *
 * It imports no pi package: `lib/` may import none, because a throw there is a
 * startup failure with no diagnostic — which is why this module is already pure.
 *
 * @module extensions/lib/shell-tokens
 */

/**
 * One argv element as the shell would hand it over: `text` with the quotes
 * removed, and `expanded` when any part of it is `$VAR`, `${VAR}`, `$(…)` or a
 * backtick — in which case the element's real value does not exist yet and no
 * rule here may judge it. Quoting needs no flag of its own: a quoted word and an
 * unquoted one arrive at `execve` identical, so they tokenize identically.
 */
export interface Token {
	readonly text: string;
	readonly expanded: boolean;
}

/** `<<EOF`, `<<- EOF`, `<<'EOF'`: what follows is heredoc body, not commands. */
export const HEREDOC = /<<[-~]?\s*[\w'"]/;

/** A leading `FOO=bar` assignment: a value, not the command word. */
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Characters that end a command, when they are not inside quotes. */
const SEPARATOR_CHARS = new Set([";", "&", "|", "\n"]);

/** Characters that end a word, when they are not inside quotes. */
const WORD_BREAK = /[\t \n]/;

/**
 * The end of a separator run that is exactly `&&` followed by horizontal
 * whitespace and a newline — a line continuation, one separator — or `runEnd`
 * unchanged when the run is not that. `runStart`/`runEnd` bound the run of
 * separator characters (`runEnd` is just past the last one). Both the
 * tokenizer and the raw splitter apply this one rule, so a continued line is
 * one separator and one segment boundary in both.
 */
export function separatorRunEnd(command: string, runStart: number, runEnd: number): number {
	if (command.slice(runStart, runEnd) !== "&&") return runEnd;
	let k = runEnd;
	while (k < command.length && (command[k] === " " || command[k] === "\t" || command[k] === "\r")) k += 1;
	return k < command.length && command[k] === "\n" ? k + 1 : runEnd;
}

/**
 * Consume one expansion starting at `at` and return the index just past it.
 * Nesting is counted for `$( … )` because a `)` inside a quoted string in a
 * substitution is not the end of it.
 */
function expansionEnd(command: string, at: number): number {
	const open = command[at];
	if (open === "`") {
		const close = command.indexOf("`", at + 1);
		return close < 0 ? command.length : close + 1;
	}
	if (command[at + 1] === "(") {
		let depth = 0;
		for (let i = at + 1; i < command.length; i++) {
			if (command[i] === "(") depth++;
			else if (command[i] === ")" && --depth === 0) return i + 1;
		}
		return command.length;
	}
	if (command[at + 1] === "{") {
		const close = command.indexOf("}", at + 2);
		return close < 0 ? command.length : close + 1;
	}
	const name = /^\$\w+/.exec(command.slice(at));
	return name ? at + name[0].length : at + 1;
}

/**
 * Split a command line into `&&`/`||`/`;`/`|`/`&`/newline-separated segments of
 * argv elements, the way a shell would read it.
 *
 * `null` means the quoting never closed: at that point which bytes are data is
 * genuinely undecidable, and the caller must allow.
 */
export function tokenize(command: string): Token[][] | null {
	const segments: Token[][] = [];
	let segment: Token[] = [];
	let text = "";
	let expanded = false;
	let started = false;
	let inSingle = false;
	let inDouble = false;

	const endWord = () => {
		if (started) segment.push({ text, expanded });
		text = "";
		expanded = false;
		started = false;
	};
	const endSegment = () => {
		endWord();
		segments.push(segment);
		segment = [];
	};

	for (let at = 0; at < command.length; at++) {
		const ch = command[at] as string;

		if (inSingle) {
			if (ch === "'") inSingle = false;
			else text += ch;
			continue;
		}
		// An apostrophe inside double quotes is literal text, not a quote toggle;
		// a double quote inside single quotes is literal for the same reason (the
		// inSingle branch above keeps it). A backslash escapes the next character
		// inside double quotes and stays literal inside single ones, as a shell
		// reads them.
		if (ch === "'" && !inDouble) {
			inSingle = true;
			started = true;
			continue;
		}
		if (ch === '"') {
			inDouble = !inDouble;
			started = true;
			continue;
		}
		if (ch === "\\" && at + 1 < command.length) {
			text += command[++at];
			started = true;
			continue;
		}
		if (ch === "$" || ch === "`") {
			// An expansion is inert inside single quotes and live inside double ones,
			// where the text is kept as written because quotes already stop a `;` or a
			// `|` from separating anything.
			if (inDouble) {
				text += ch;
				expanded = true;
				started = true;
				continue;
			}
			const end = expansionEnd(command, at);
			text += command.slice(at, end);
			expanded = true;
			started = true;
			at = end - 1;
			continue;
		}
		if (!inDouble && SEPARATOR_CHARS.has(ch)) {
			const runStart = at;
			while (at + 1 < command.length && SEPARATOR_CHARS.has(command[at + 1] as string)) at++;
			// `&&` followed by horizontal whitespace and a newline is one separator:
			// a line continuation, not a standalone break with an empty segment.
			at = separatorRunEnd(command, runStart, at + 1) - 1;
			endSegment();
			continue;
		}
		if (!inDouble && WORD_BREAK.test(ch)) {
			endWord();
			continue;
		}
		text += ch;
		started = true;
	}

	if (inSingle || inDouble) return null;
	endSegment();
	return segments;
}

/**
 * How the command-word walk judges one token. Every set is the caller's policy:
 * this module reads shape only, so which words are wrappers, which are control
 * noise, and what an assignment means stay at the call site
 * (`lib/firecrawl-search.ts`, `lib/sleep-guard.ts`) and never merge into one
 * shared verdict. Set membership is exact — case folding, if a guard wants it,
 * is the caller's to do before calling.
 */
export interface CommandWordOptions {
	/** Words the walk steps over because they run their argument (`sudo`, `time`, …). */
	readonly wrappers?: ReadonlySet<string>;
	/** Words the walk steps over because they command nothing themselves (`do`, `then`, `!`, …). */
	readonly isNoise?: ReadonlySet<string>;
	/** Called for each assignment prefix the walk steps over, in order. */
	readonly onAssignment?: (token: Token) => void;
}

/** The command word of a segment, and the index the walk stopped at. */
export interface CommandWordResult {
	readonly word: Token | undefined;
	readonly at: number;
}

/**
 * The command word of a segment: the first token that is neither an assignment
 * prefix, a `wrappers` member, nor an `isNoise` member — the seat the shell
 * would hand to the command. Both guards read it, each with its own sets, so
 * the shape is shared once and the policy stays with the caller.
 */
export function commandWord(tokens: readonly Token[], options: CommandWordOptions = {}): CommandWordResult {
	let at = 0;
	for (;;) {
		const token = tokens[at] as Token | undefined;
		if (token === undefined) break;
		if (ASSIGNMENT.test(token.text)) {
			options.onAssignment?.(token);
			at++;
			continue;
		}
		if (options.wrappers?.has(token.text) || options.isNoise?.has(token.text)) {
			at++;
			continue;
		}
		break;
	}
	return { word: tokens[at], at };
}
