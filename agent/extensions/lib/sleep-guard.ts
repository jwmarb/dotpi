/**
 * The `sleep` guard for the `bash`/`powershell` tools.
 *
 * **What this owns:** the one decision "is this shell command line a `sleep`?"
 * — refused because a `sleep` inside a tool call blocks the whole agent turn
 * for nothing, which is the failure `on_halt` and the `sleep` tool exist to
 * end. Nothing else — not the registration, not what pi does with the refusal.
 *
 * **Why the decision lives here rather than beside the handler:** it is a pure
 * function of the command text alone, and it is exactly the kind of rule a
 * one-line substring check gets spectacularly wrong — `grep -rn "sleep" agent/`
 * mentions the word and must not be blocked. Splitting it out follows
 * `lib/firecrawl-search.ts`, whose header owns the reasoning for that module:
 * this file holds the decision, `sleep-guard.ts` (top level) holds the `pi.on`,
 * and the suite needs no mock pi to reach the logic. It is also what keeps
 * `lib/` free of the pi package, which the `lib/` rule requires.
 *
 * **No environment parameter, unlike `guardFirecrawlSearch`.** No environment
 * fact changes this verdict: there is no key that makes a `sleep` not sleep, no
 * endpoint that makes it worth waiting for. The guard is unconditional, so the
 * registration reads nothing and nothing can disable it at runtime.
 *
 * **The direction of a mistake is inverted relative to firecrawl, deliberately.**
 * Firecrawl allows when uncertain because its alternative is a rewrite that
 * runs a command nobody wrote (pi re-validates nothing after a handler mutates
 * `event.input`). Here the asymmetry runs the other way: a **false allow costs
 * the whole blocked turn** — the exact failure this feature exists to end — and
 * teaches the agent nothing, while a **false block costs one round trip plus a
 * sentence the agent can act on**. So this guard leans toward blocking: a
 * command word that *is* a sleep verb blocks even when its arguments are
 * unreadable, and an expanded command word is judged as written.
 *
 * **Known blind spots, all in the allow direction.** `ping -c 3` and
 * `timeout 3 cmd` are deliberately NOT covered: a bounded run or a real network
 * check is not a sleep. So is an option value sitting in the command-word seat
 * (`watch -n 1 sleep 3` reads `-n` as the command word), a `bash -c "…"`
 * nested string, which this module does not re-parse, and a heredoc opened by
 * the sleep itself: `sleep 3 <<'EOF'` is a real sleep, but its marker ends
 * judging on that segment. Every tool other than
 * `bash`/`powershell` is out of scope by construction. One caveat runs the
 * other way: PowerShell's backtick is an escape, not command substitution, so
 * rule 6 can in principle read a `` `sleep` `` string as an expanded command
 * word — mitigated by command-word anchoring, since it must still sit in the
 * command-word seat to be judged at all.
 *
 * @module extensions/lib/sleep-guard
 */

import { HEREDOC, commandWord, tokenize } from "./shell-tokens.js";

/**
 * The guard's whole output. There is no `rewrite` member: the guard refuses and
 * explains, and the agent writes the corrected call.
 */
export type SleepGuardVerdict =
	| { readonly kind: "allow" }
	| { readonly kind: "block"; readonly reason: string };

const ALLOW: SleepGuardVerdict = { kind: "allow" };

/**
/**
 * Words skipped ahead of a segment's command word. Most run their argument
 * with the same argv, so the sleep behind them still sleeps: `sudo`, `time`,
 * `nice`, `nohup`, `command`, `env`, `xargs` and `watch` cannot make a `sleep`
 * not sleep. `npx` is the one that does not *run* what follows by name — it
 * resolves an npm package — but this module's lean-toward-blocking asymmetry
 * keeps it here: judging `npx sleep 3` costs one round trip, while allowing it
 * risks the blocked turn. `env` is here where firecrawl's `AMBIGUOUS_PREFIXES`
 * is not — that set means "may supply the key / resolve a different binary →
 * allow", which is firecrawl policy, and it stays in `lib/firecrawl-search.ts`.
 */
const PASSTHROUGH_WRAPPERS = new Set(["sudo", "time", "nice", "nohup", "command", "env", "npx", "xargs", "watch"]);

/**
 * Shell control words that occupy the command-word seat without commanding
 * anything: `do`/`then`/`!` are loop or branch syntax, so the sleep behind one
 * is the next token's business — `while true; do sleep 5; done` must block like
 * the bare `sleep 5` it contains. Policy, so the set lives here and not in
 * `lib/shell-tokens.ts`, whose header bars exactly this.
 */
const SHELL_CONTROL_WORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "for", "{", "(", "!"]);


/**
 * The sleep verb as a command word, past any path: `sleep`, `/usr/bin/sleep`,
 * `sleep.exe`, `sleep.cmd`, `sleep.bat`, `sleep.com`. The basename anchor is
 * what lets `usleep`, `mysleep`, `sleepy`, `sleeping`, `cat sleep/notes` and
 * `ls agent/extensions/sleep.ts` through.
 */
const SLEEP_WORD = /^(?:.*[/\\])?sleep(?:\.exe|\.cmd|\.bat|\.com)?$/i;

/** PowerShell's spelling of the same failure; PowerShell verbs are case-insensitive. */
const POWERSHELL_SLEEP_VERB = /^start-?sleep$/i;

/** Interpreters whose inline-run flags carry a program that can call `sleep`. */
const INLINE_INTERPRETERS = new Set(["python", "python3", "python2", "node", "deno", "bun", "perl", "ruby", "php"]);

/** The flags whose following token is an inline program, read positionally. */
const INLINE_RUN_FLAGS = new Set(["-c", "-e", "-r", "--eval"]);

/** A program text that calls `sleep` — rule 7's single justified argv exception. */
const SLEEP_CALL = /\bsleep\s*\(/;

/**
 * An expanded command word is judged as written: `` `which sleep` `` and
 * `${SLEEP_BIN}` name the verb, `$BIN` does not. The anchor is on the right —
 * `sleep` must not be the prefix of a longer word or a hyphenated name — so
 * `$REPO/tools/sleep-log-analyzer` is a tool name and data, not a sleep. The
 * tokenizer's `expanded` flag is data here, not an automatic pass.
 */
const EXPANDED_SLEEP = /sleep(?![a-z0-9-])/i;

/**
 * What the agent reads when it is refused. Deliberately NOT exported: the suite
 * asserts the wording a real agent sees, and a shared constant would let the
 * copy and the assertion drift together and go wrong in the same direction.
 *
 * The two clauses that need no tool lead, because most agents have neither of
 * the tools: `explorer`, `healthcheck`, `librarian`, `reviewer`, `summarizer`
 * and `advisor` have `bash` and neither `on_halt` nor `sleep` (verified
 * against `agent/agents/*.md` frontmatter `tools:` lines), so both tool
 * clauses are hedged "where you have it" — the guard has no tool list to
 * branch on, so the copy must serve every caller.
 */
const SLEEP_REASON = [
	"A `sleep` in a tool call blocks the whole agent turn for nothing, so this line was refused before it ran.",
	"",
	"- Waiting for a subagent, a background job, or the user needs no tool at all: end your turn.",
	"- Waiting for a server or a port: let the client wait in one call —",
	"  `curl -sf --retry-connrefused --retry 30 --retry-delay 1 URL`.",
	"- A command you must wait on belongs in `on_halt` where you have it: it backgrounds the command,",
	"  returns a watch id, and wakes you when it exits.",
	"- A bounded wait belongs in the `sleep` tool — a tool call named `sleep`, not a shell command —",
	"  where you have it.",
	"- If this was not a sleep, re-run it as its own tool call.",
].join("\n");

/** The basename of a command word, so `/usr/bin/sleep` is judged as `sleep`. */
function basename(text: string): string {
	const slash = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return slash < 0 ? text : text.slice(slash + 1);
}
/**
 * Refuse a `sleep` command line; allow everything else.
 *
 * @param command The `bash`/`powershell` tool's command text, exactly as it was
 *   asked for. Never parsed by a shell and never modified. A non-string is
 *   allowed rather than thrown on: the signature says string, and pi validates
 *   tool arguments before this handler runs, but a convenience gate must not be
 *   able to fault on a caller's type error.
 */
export function guardShellSleep(command: string): SleepGuardVerdict {
	if (typeof command !== "string" || command.length === 0) return ALLOW;

	const segments = tokenize(command);
	// An unbalanced quote makes which bytes are data undecidable; per the
	// tokenizer's contract, the caller must allow.
	if (segments === null) return ALLOW;

	for (const tokens of segments) {
		// A heredoc body is prose that happens to look like commands, and this
		// module does not parse where the body ends: judge only the segments
		// before the first one carrying a heredoc marker. Deliberately narrower
		// than firecrawl's blanket heredoc allow, and it needs no heredoc parser.
		if (tokens.some((t) => HEREDOC.test(t.text))) break;

		// Case-fold the walk's input: the verb rules below are `/i`, so the
		// wrapper and control-word sets are looked up case-insensitively too —
		// `SUDO sleep 3` is `sudo sleep 3`. The fold is local to this guard so
		// the shared `commandWord` stays exact for firecrawl, whose binary match
		// is case-sensitive. A POSIX binary literally named `SUDO` is not a
		// realistic false block.
		const folded = tokens.map((t) => (t.expanded ? t : { text: t.text.toLowerCase(), expanded: false }));
		const { word, at } = commandWord(folded, { wrappers: PASSTHROUGH_WRAPPERS, isNoise: SHELL_CONTROL_WORDS });
		if (word === undefined) continue;

		// Rule 6: an expanded command word is judged as written — the literal
		// expansion text still names the verb (`which sleep`, `${SLEEP_BIN}`).
		if (word.expanded) {
			if (EXPANDED_SLEEP.test(word.text)) return { kind: "block", reason: SLEEP_REASON };
			continue;
		}

		const name = basename(word.text);
		if (SLEEP_WORD.test(name) || POWERSHELL_SLEEP_VERB.test(name)) {
			return { kind: "block", reason: SLEEP_REASON };
		}

		// Rule 7: an interpreter's inline program is a command, not data, so it
		// is the one justified argv read. Flags and program text are positional:
		// `grep -rn "time.sleep(" agent/` has `grep` as its command word and is
		// untouched.
		const flag = tokens[at + 1];
		const program = tokens[at + 2];
		if (
			INLINE_INTERPRETERS.has(name) &&
			flag !== undefined &&
			INLINE_RUN_FLAGS.has(flag.text) &&
			program !== undefined &&
			SLEEP_CALL.test(program.text)
		) {
			return { kind: "block", reason: SLEEP_REASON };
		}
	}

	return ALLOW;
}