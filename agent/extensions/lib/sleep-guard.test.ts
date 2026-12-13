/**
 * Tests for the `sleep` guard (lib/sleep-guard.ts) and its registration
 * (../sleep-guard.ts).
 *
 * The contract worth pinning is the *direction* of a mistake, which here is
 * inverted relative to the firecrawl gate: a false allow costs the whole
 * blocked turn — the failure this feature exists to end — while a false block
 * costs one round trip and a sentence the agent can act on. So the block table
 * inverted relative to the firecrawl gate: a false allow costs the whole
 * blocked turn — the failure this feature exists to end — while a false block
 * costs one round trip and a sentence the agent can act on. So the block table
 * is wide (every duration, every wrapper, loop and branch control words, both
 * shells, the inline-program exception) and the allow table is the substring
 *
 * Run from the repo root:
 * `bun test agent/extensions/lib/sleep-guard.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import sleepGuard from "../sleep-guard.js";
import { guardShellSleep, type SleepGuardVerdict } from "./sleep-guard.js";

const verdict = (command: string): SleepGuardVerdict => guardShellSleep(command);

/** Assert every command in a table is allowed, naming the one that failed. */
function allows(commands: readonly string[]): void {
	for (const command of commands) {
		expect(verdict(command), `expected an allow verdict for:\n  ${command}`).toEqual({ kind: "allow" });
	}
}

/** Assert every command in a table blocks, and that a block is never a rewrite. */
function blocks(commands: readonly string[]): void {
	for (const command of commands) {
		const v = verdict(command);
		expect(v.kind, `expected a block verdict for:\n  ${command}`).toBe("block");
		if (v.kind !== "block") continue;
		// Never a rewrite. The guard refuses; the agent decides the new call.
		expect("command" in v, `a blocked verdict carried a command for:\n  ${command}`).toBe(false);
	}
}

describe("guardShellSleep — the sleep guard", () => {
	test("blocks every sleep, any duration, arguments or none", () => {
		// The rule is "the command word is a sleep verb" — one clause, no argument
		// parsing. That is what makes `sleep .5`, `sleep 1m` and `sleep infinity`
		// covered by the any-duration decision, and `sleep` alone too.
		blocks(["sleep 3", "sleep 30", "sleep 0.1", "sleep .5", "sleep 1m", "sleep"]);
	});

	test("blocks a sleep in any segment of a chained command", () => {
		blocks([
			"npm run dev >/tmp/dev.log 2>&1 & sleep 3",
			"cd /tmp && sleep 2 && echo done",
			"cd /tmp\nsleep 2\necho done",
			"cat x | sleep 3",
			"sleep 3; echo done",
		]);
	});

	test("blocks a sleep behind a shell control word, not just a bare one", () => {
		// `do`/`then`/`!` occupy the command-word seat without commanding: the poll
		// loop behind them is the exact failure this guard exists to end, and the
		// accidental sleep after `;`/`&&` always blocked — the deliberate one must
		// not slip through because `do` sat in the seat.
		blocks([
			"while true; do sleep 5; done",
			"for i in {1..10}; do sleep 2; done",
			"if ! curl -sf localhost; then sleep 5; fi",
			"until nc -z localhost 3000; do sleep 1; done",
			// The shape that already blocked (the sleep follows `;`), pinned so the
			// control-word skip cannot regress it.
			"while true; do ping -c 1 host && break; sleep 2; done",
		]);
	});


	test("one verdict per call: a chained command gets the same reason as a single sleep", () => {
		const single = verdict("sleep 3");
		const chained = verdict("cd /tmp && sleep 2 && echo done");
		expect(single.kind).toBe("block");
		expect(chained.kind).toBe("block");
		if (single.kind !== "block" || chained.kind !== "block") return;
		// The reason is about the sleep, not about how many commands chain it.
		expect(chained.reason).toBe(single.reason);
		expect("command" in chained).toBe(false);
	});

	test("the refusal names every sanctioned wait, and hedges the tools most agents lack", () => {
		const v = verdict("sleep 3");
		expect(v.kind).toBe("block");
		if (v.kind !== "block") return;
		// Behaviour, not sequence: every legal move is named, so re-ordering the
		// copy cannot silently drop one. The two moves that need no tool lead the
		// list because most agents have neither `on_halt` nor the `sleep` tool,
		// and both tool clauses carry "where you have it".
		expect(v.reason).toMatch(/end your turn/);
		expect(v.reason).toMatch(/--retry-connrefused/);
		expect(v.reason).toMatch(/on_halt/);
		expect(v.reason).toMatch(/`sleep` tool/);
		expect(v.reason).toMatch(/where you have it/);
	});

	test("recognises the sleep verb by its command-word basename only", () => {
		blocks(["/usr/bin/sleep 3", "sleep.exe 3"]);
		// The basename anchor is what keeps the look-alikes and the path data out.
		allows(["usleep 100", "sleepy", "mysleep", "cat sleep/notes", "ls agent/extensions/sleep.ts"]);
	});

	test("covers PowerShell's spelling, case-insensitively", () => {
		// `Start-Sleep -Seconds 3` is the identical failure on the Windows host.
		blocks(["Start-Sleep -Seconds 3", "start-sleep 3", "START-SLEEP 3"]);
	});

	test("an assignment prefix does not change what runs", () => {
		// `VAR=value sleep 3` still sleeps, and no env fact makes `sleep` not sleep.
		blocks(["FOO=bar sleep 3", "VAR=value sleep 3"]);
	});

	test("wrappers are passthrough here: each runs its argument", () => {
		// Unlike firecrawl's AMBIGUOUS_PREFIXES (which may supply a key or resolve
		// a different binary → allow), these run what follows — `npx` included,
		// though it resolves a package by name rather than running it (the
		// module's lean-toward-blocking asymmetry keeps it judging).
		blocks([
			"sudo sleep 3",
			"time sleep 3",
			"nice sleep 3",
			"nohup sleep 3",
			"command sleep 3",
			"env FOO=1 sleep 3",
			"xargs sleep",
			"watch sleep 3",
		]);
	});

	test("judges an expanded command word as written", () => {
		// The literal expansion text still names the verb; `$BIN` does not. The
		// right-side anchor keeps `sleep` from matching inside a longer name, so a
		// path-shaped tool like `sleep-log-analyzer` is data, not a sleep.
		blocks(["`which sleep` 5", "${SLEEP_BIN} 3"]);
		allows(["$BIN 5", '"$REPO/tools/sleep-log-analyzer" --tail']);
	});

	test("reads an interpreter's inline program, and nothing else in argv", () => {
		// An inline program is a command, not data — the one justified argv read.
		blocks(["python -c 'import time; time.sleep(3)'"]);
		// The command word is `grep`, so the program text is data.
		allows(['grep -rn "time.sleep(" agent/']);
		// `--eval` is the inline-run flag node/deno/bun actually take; the verb
		// rules are case-insensitive, so the interpreter set is judged the same way.
		blocks([
			'node --eval "import { sleep } from \'node:timers/promises\'; await sleep(3e3)"',
			"PYTHON3 -c 'import time; time.sleep(3)'",
		]);
	});

	test("judges only the segments before a heredoc marker", () => {
		// The marker's segment and everything after it is body, not commands.
		allows(["cat <<'EOF'\nsleep 3\nEOF", "echo hi; cat <<'EOF'\nhi\nEOF"]);
		// A sleep before the marker still runs before the body is ever read.
		blocks(["sleep 3; cat <<'EOF'\nhi\nEOF"]);
	});

	test("comments need no rule: `#` is a word, and the command word is what runs", () => {
		allows(["true # sleep 3", "# sleep 3", "echo hi # sleep 3"]);
	});

	test("sleep as data is never refused — the substring trap", () => {
		allows([
			'grep -rn "sleep" agent/',
			'echo "sleep 3"',
			"find . -name sleep",
			"git log --grep=sleep",
			"pkill -f 'sleep 30'",
		]);
	});

	test("does not cross-talk with the firecrawl guard", () => {
		// A firecrawl search is not a sleep; the two guards share a tokenizer, not
		// a verdict.
		allows(["firecrawl search q"]);
	});

	test("allows a command that is not a string, rather than faulting the handler", () => {
		const junk = 42 as unknown as string;
		expect(() => verdict(junk)).not.toThrow();
		expect(verdict(junk)).toEqual({ kind: "allow" });
	});

	test("is total over junk input", () => {
		for (const command of ["", "   ", "\n", ";;;", '"', "'sleep 3"]) {
			expect(() => verdict(command), `threw on ${JSON.stringify(command)}`).not.toThrow();
			expect(verdict(command), `expected an allow verdict for ${JSON.stringify(command)}`).toEqual({ kind: "allow" });
		}
	});
});

describe("the sleep-guard extension", () => {
	/** The event shape the guard reads; `isToolCallEventType` is literally toolName equality. */
	interface GuardEvent {
		readonly type: "tool_call";
		readonly toolName: string;
		readonly input?: { readonly command?: unknown };
	}

	type ToolCallHandler = (event: GuardEvent) => Promise<{ block: true; reason: string } | undefined>;

	/** Registers the extension against a fake pi and returns its captured `tool_call` handler. */
	function captureToolCallHandler(): ToolCallHandler {
		const handlers = new Map<string, ToolCallHandler>();
		sleepGuard({
			on(name: string, handler: ToolCallHandler) {
				handlers.set(name, handler);
			},
		} as never);
		const handler = handlers.get("tool_call");
		expect(handler, "sleep-guard registered no tool_call handler").toBeDefined();
		return handler!;
	}

	test("blocks a bash sleep and returns the pure function's reason verbatim", async () => {
		const handler = captureToolCallHandler();
		const pure = guardShellSleep("sleep 3");
		expect(pure.kind).toBe("block");
		if (pure.kind !== "block") return;
		const result = await handler({ type: "tool_call", toolName: "bash", input: { command: "sleep 3" } });
		expect(result).toEqual({ block: true, reason: pure.reason });
		expect(typeof result?.reason).toBe("string");
	});

	test("blocks powershell too", async () => {
		const handler = captureToolCallHandler();
		const result = await handler({ type: "tool_call", toolName: "powershell", input: { command: "sleep 3" } });
		expect(result?.block).toBe(true);
		expect(typeof result?.reason).toBe("string");
	});

	test("leaves on_halt untouched — the sanctioned background path", async () => {
		// The refusal sends the agent to `on_halt`; guarding it would refuse the
		// escape hatch in the same breath as the thing it escapes.
		const handler = captureToolCallHandler();
		expect(await handler({ type: "tool_call", toolName: "on_halt", input: { command: "sleep 30" } })).toBeUndefined();
	});

	test("ignores every other tool", async () => {
		const handler = captureToolCallHandler();
		expect(await handler({ type: "tool_call", toolName: "read", input: { path: "agent/extensions/sleep-guard.ts" } })).toBeUndefined();
	});

	test("ignores a missing or non-string command", async () => {
		const handler = captureToolCallHandler();
		expect(await handler({ type: "tool_call", toolName: "bash", input: {} })).toBeUndefined();
		expect(await handler({ type: "tool_call", toolName: "bash", input: { command: 42 } })).toBeUndefined();
	});

	test("pins the fail-open path structurally: no input can reach it", () => {
		// `guardShellSleep` is total over junk input (pinned above), so no command
		// can make the try/catch fire — the path exists for a bug, not a value, and
		// a bug has no test input. Pin it structurally instead, as `lib/sleep.test.ts`
		// pins its interpolated caps.
		const src = readFileSync(new URL("../sleep-guard.ts", import.meta.url), "utf8");
		expect(src).toMatch(/try \{[\s\S]*guardShellSleep[\s\S]*\} catch/);
		expect(src).toContain("if (!warned)");
	});
});