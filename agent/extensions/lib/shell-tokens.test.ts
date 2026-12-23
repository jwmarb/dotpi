/**
 * Tests for the shared shell tokenizer (lib/shell-tokens.ts).
 *
 * The contract is load-bearing for two guards that read the same return value
 * with **opposite** default directions — firecrawl allows when uncertain,
 * sleep-guard leans toward blocking — so a tokenizer regression is caught only
 * by whichever guard happens to exercise that shape. This suite pins the
 * contract directly, for both halves of the module: `tokenize` (the grammar)
 * and `commandWord` (the shared leading-token walk both guards read).
 *
 * The cases are the module's stated contract: `null` means the quoting never
 * closed and the caller must allow; expansions are data, recorded not judged;
 * separators only separate outside quotes; and `commandWord` walks assignments
 * and the caller's own sets without deciding what any token means — case
 * folding included, which stays with the caller (firecrawl's binary match is
 * case-sensitive and relies on the walk being exact).
 *
 * Run from the repo root:
 * `bun test agent/extensions/lib/shell-tokens.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { ASSIGNMENT, HEREDOC, commandWord, tokenize, type Token } from "./shell-tokens.js";

/** One argv element as the tokenizer would hand it over. */
const tok = (text: string, expanded = false): Token => ({ text, expanded });

/** The single segment of `command`, asserting the shape the cases below need. */
function one(command: string): Token[] {
	const segments = tokenize(command);
	expect(segments, `expected segments for ${JSON.stringify(command)}`).not.toBeNull();
	expect(segments!.length, `expected one segment for ${JSON.stringify(command)}`).toBe(1);
	return segments![0]!;
}

describe("tokenize — the one shell-command grammar", () => {
	test("an unclosed quote returns null: undecidable, the caller must allow", () => {
		expect(tokenize('"')).toBeNull();
		expect(tokenize("'sleep 3")).toBeNull();
		expect(tokenize('echo "a; b')).toBeNull();
	});

	test("a substitution is one token in one segment, whatever it contains", () => {
		const tokens = one('$(echo "a;b")');
		expect(tokens).toHaveLength(1);
		expect(tokens[0]).toEqual(tok('$(echo "a;b")', true));
	});

	test("a backtick run is one token", () => {
		const tokens = one("`x; y`");
		expect(tokens).toHaveLength(1);
		expect(tokens[0]).toEqual(tok("`x; y`", true));
	});

	test("a backslash escapes the next character, keeping the word whole", () => {
		const tokens = one("x\\ y");
		expect(tokens).toHaveLength(1);
		expect(tokens[0]).toEqual(tok("x y"));
	});

	test("quotes are removed and separators only separate outside them", () => {
		expect(one('echo "a;b"')).toEqual([tok("echo"), tok("a;b")]);
		expect(tokenize('echo "a;b" | cat')).toEqual([
			[tok("echo"), tok("a;b")],
			[tok("cat")],
		]);
	});

	test("an apostrophe inside double quotes and a double quote inside single quotes are literal", () => {
		expect(one(`echo "it's"`)).toEqual([tok("echo"), tok("it's")]);
		expect(one(`echo 'say "hi"'`)).toEqual([tok("echo"), tok('say "hi"')]);
		// The literal quote does not let a separator inside the quoted prose separate.
		expect(tokenize(`echo "it's; here" | cat`)).toEqual([
			[tok("echo"), tok("it's; here")],
			[tok("cat")],
		]);
	});

	test("a backslash escapes inside double quotes; inside single quotes it is literal", () => {
		expect(one('echo "a\\"b"')).toEqual([tok("echo"), tok('a"b')]);
		expect(one("echo 'a\\b'")).toEqual([tok("echo"), tok("a\\b")]);
	});

	test("a nested quote that never closes still returns null", () => {
		expect(tokenize(`echo "it's`)).toBeNull();
		expect(tokenize(`echo 'say "hi"`)).toBeNull();
	});

	test("separators split segments; consecutive ones do not invent empty commands", () => {
		expect(tokenize("a && b; c\nd")).toEqual([
			[tok("a")],
			[tok("b")],
			[tok("c")],
			[tok("d")],
		]);
	});

	test("expansions are recorded as data, and inert inside single quotes", () => {
		expect(one("$VAR")[0]).toEqual(tok("$VAR", true));
		expect(one("${VAR}")[0]).toEqual(tok("${VAR}", true));
		expect(one("'literal $VAR'")[0]).toEqual(tok("literal $VAR"));
	});

	test("HEREDOC matches the marker spellings a caller must stop at", () => {
		expect(HEREDOC.test("<<- 'EOF'")).toBe(true);
		expect(HEREDOC.test("<<EOF")).toBe(true);
		expect(HEREDOC.test('cat << "EOF"')).toBe(true);
		expect(HEREDOC.test("echo not-a-marker")).toBe(false);
	});

	test("ASSIGNMENT matches a leading FOO=bar and nothing flag- or digit-shaped", () => {
		expect(ASSIGNMENT.test("FOO=bar")).toBe(true);
		expect(ASSIGNMENT.test("_x=1")).toBe(true);
		expect(ASSIGNMENT.test("--foo=bar")).toBe(false);
		expect(ASSIGNMENT.test("1=bar")).toBe(false);
		expect(ASSIGNMENT.test("FOO")).toBe(false);
	});
});

describe("commandWord — the shared command-word walk", () => {
	test("returns the first token that is not an assignment, wrapper or noise", () => {
		const tokens = [tok("FOO=1"), tok("sudo"), tok("do"), tok("sleep"), tok("3")];
		const { word, at } = commandWord(tokens, { wrappers: new Set(["sudo"]), isNoise: new Set(["do"]) });
		expect(word).toEqual(tok("sleep"));
		expect(at).toBe(3);
		expect(tokens[at]).toBe(word);
	});

	test("reports an undefined word for an empty or all-skipped segment", () => {
		expect(commandWord([]).word).toBeUndefined();
		expect(commandWord([tok("FOO=1")]).word).toBeUndefined();
	});

	test("sees every assignment the walk steps over, in order, via onAssignment", () => {
		const seen: string[] = [];
		const { word } = commandWord([tok("A=1"), tok("B=2"), tok("cmd")], {
			onAssignment: (t) => seen.push(t.text),
		});
		expect(seen).toEqual(["A=1", "B=2"]);
		expect(word).toEqual(tok("cmd"));
	});

	test("matches sets exactly — case folding is the caller's, not the grammar's", () => {
		// firecrawl relies on this: its binary match is case-sensitive, so the
		// walk must not quietly fold `SUDO` onto `sudo` and change its verdict.
		const { word, at } = commandWord([tok("SUDO"), tok("firecrawl")], { wrappers: new Set(["sudo"]) });
		expect(word).toEqual(tok("SUDO"));
		expect(at).toBe(0);
	});

	test("stops at the first token that is none of the three", () => {
		const { word, at } = commandWord([tok("env"), tok("X"), tok("y")], { wrappers: new Set(["env"]) });
		expect(word).toEqual(tok("X"));
		expect(at).toBe(1);
	});
});