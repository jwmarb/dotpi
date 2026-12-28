/**
 * The remote `@` autocomplete provider wrapper (Task 4).
 *
 * Local mode and remote non-`@` text delegate untouched to the built-in
 * provider; a remote `@` prefix lists only through the gated `ops.exec`
 * (`cwd: "."`, absolute remote base inside the command) and never falls
 * back locally. `applyCompletion`/`shouldTriggerFileCompletion` keep the
 * real `CombinedAutocompleteProvider` behavior.
 *
 * The fake `RemoteOps` records every `exec` call and answers per test; no
 * tunnel, ssh, or network is involved.
 *
 * Run from the repo root: `bun test agent/extensions/pi-remote/autocomplete.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { CombinedAutocompleteProvider, type AutocompleteProvider } from "@earendil-works/pi-tui";

import { parseRemoteAgent, type RemoteConfig } from "../lib/remote-config.js";
import type { RemoteExecResult, RemoteOps } from "../lib/remote-protocol.js";
import { hasAtPrefix, wrapRemoteAutocompleteProvider, type RemoteAutocompleteDeps } from "./autocomplete.js";

function cfg(): RemoteConfig {
	const parsed = parseRemoteAgent(["u@devhost"], { localCwd: "/home/joe/pi", agentDir: "/home/joe/.pi/agent" });
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

/** A config whose local cwd sits inside the agent dir — the local exception. */
function localCfg(): RemoteConfig {
	const parsed = parseRemoteAgent(["u@devhost"], { localCwd: "/home/joe/.pi/agent/work", agentDir: "/home/joe/.pi/agent" });
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

type ExecCall = Parameters<RemoteOps["exec"]>[0];
type EntryPair = [string, string];

const okResult: RemoteExecResult = { exitCode: 0, signal: null, timedOut: false, aborted: false, stdoutBytes: 0 };

function entriesBuffer(pairs: EntryPair[]): Buffer {
	const chunks: Buffer[] = [];
	for (const [type, p] of pairs) {
		chunks.push(Buffer.from(type, "utf8"), Buffer.from([0]), Buffer.from(p, "utf8"), Buffer.from([0]));
	}
	return Buffer.concat(chunks);
}

/** Answers `$HOME` lookups with /home/u and find calls with the given entries. */
function entriesResponder(pairs: EntryPair[]): (req: ExecCall) => Promise<RemoteExecResult> {
	return (req) => {
		if (req.command.includes("$HOME")) {
			req.onData(Buffer.from("/home/u", "utf8"));
			return Promise.resolve({ ...okResult, stdoutBytes: 7 });
		}
		req.onData(entriesBuffer(pairs));
		return Promise.resolve({ ...okResult, stdoutBytes: entriesBuffer(pairs).length });
	};
}

const sentinel = { items: [{ value: "LOCAL", label: "LOCAL" }], prefix: "local-sentinel" };

interface Harness {
	wrapped: AutocompleteProvider;
	current: AutocompleteProvider;
	currentCalls: Array<{ lines: string[]; cursorLine: number; cursorCol: number; options: unknown }>;
	execCalls: ExecCall[];
	cwdCalls: number;
	opsForCalls: string[];
	remoteHomeCalls: string[];
	setRemoteCwd: (cwd: string) => void;
}

interface SetupOpts {
	host?: string;
	cwd?: string;
	execResponder?: (req: ExecCall) => Promise<RemoteExecResult>;
	remoteHome?: string;
	opsForThrows?: boolean;
	cwdThrows?: boolean;
	config?: RemoteConfig;
}

function setup(opts: SetupOpts = {}): Harness {
	const real = new CombinedAutocompleteProvider([], "/home/joe/pi");
	const currentCalls: Harness["currentCalls"] = [];
	const current: AutocompleteProvider = {
		triggerCharacters: ["@", "/"],
		getSuggestions: async (lines, cursorLine, cursorCol, options) => {
			currentCalls.push({ lines, cursorLine, cursorCol, options });
			return sentinel;
		},
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => real.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
		shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) => real.shouldTriggerFileCompletion(lines, cursorLine, cursorCol),
	};
	const execCalls: ExecCall[] = [];
	let cwdValue = opts.cwd ?? "/srv/a";
	let cwdCalls = 0;
	const responder = opts.execResponder ?? entriesResponder([]);
	const ops: RemoteOps = {
		host: "devhost",
		exec: (req) => {
			execCalls.push(req);
			return responder(req);
		},
		readFile: async () => {
			throw new Error("fakeOps: readFile unused");
		},
		access: async () => {
			throw new Error("fakeOps: access unused");
		},
		writeFile: async () => {
			throw new Error("fakeOps: writeFile unused");
		},
		mkdir: async () => {
			throw new Error("fakeOps: mkdir unused");
		},
		detectImageMimeType: async () => null,
		stat: async () => {
			throw new Error("fakeOps: stat unused");
		},
		isDirectory: async () => false,
		glob: async () => [],
		grep: async () => {
			throw new Error("fakeOps: grep unused");
		},
		find: async () => {
			throw new Error("fakeOps: find unused");
		},
		cwd: async () => {
			cwdCalls += 1;
			if (opts.cwdThrows) throw new Error("tunnel unavailable: devhost");
			return cwdValue;
		},
		readdir: async () => {
			throw new Error("fakeOps: readdir unused");
		},
		setCwd: async () => {
			throw new Error("fakeOps: setCwd unused");
		},
		ping: async () => {
			throw new Error("fakeOps: ping unused");
		},
	};
	const opsForCalls: string[] = [];
	const remoteHomeCalls: string[] = [];
	const deps: RemoteAutocompleteDeps = {
		config: opts.config ?? cfg(),
		currentHost: () => ("host" in opts ? opts.host : "devhost"),
		opsFor: (host) => {
			opsForCalls.push(host);
			if (opts.opsForThrows) throw new Error("tunnel unavailable: devhost");
			return ops;
		},
		remoteHomeOf: (host) => {
			remoteHomeCalls.push(host);
			return opts.remoteHome;
		},
	};
	return {
		wrapped: wrapRemoteAutocompleteProvider(current, deps),
		current,
		currentCalls,
		execCalls,
		get cwdCalls() {
			return cwdCalls;
		},
		opsForCalls,
		remoteHomeCalls,
		setRemoteCwd: (cwd) => {
			cwdValue = cwd;
		},
	};
}

function suggest(wrapped: AutocompleteProvider, line: string, signal: AbortSignal = new AbortController().signal) {
	return wrapped.getSuggestions([line], 0, line.length, { signal });
}

describe("remote @ suggestions", () => {
	test("returns only fake remote entries, relative to the remote cwd", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["d", "/srv/a/src"],
				["f", "/srv/a/src/a.ts"],
				["f", "/srv/a/src/b.ts"],
			]),
		});
		const result = await suggest(h.wrapped, "@src/a");
		expect(result?.prefix).toBe("@src/a");
		expect(result?.items.map((i) => i.value)).toEqual(["@src/a.ts"]);
		expect(h.currentCalls).toHaveLength(0);
		expect(h.execCalls).toHaveLength(1);
		// The base rides inside the command; cwd is the gated ".".
		expect(h.execCalls[0]!.cwd).toBe(".");
		expect(h.execCalls[0]!.command).toContain("'/srv/a/src'");
		expect(h.execCalls[0]!.command).not.toContain("cwd");
		expect(h.execCalls[0]!.command).toContain("find");
		expect(h.execCalls[0]!.command).toContain("-printf");
		expect(h.execCalls[0]!.command).toContain("head -c");
		expect(h.execCalls[0]!.timeoutSec).toBe(20);
		expect(h.execCalls[0]!.command).toContain("find -L");
	});

	test("empty query returns directories with a trailing slash, never absolute paths", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["d", "/srv/a/src"],
				["f", "/srv/a/src/a.ts"],
				["f", "/srv/a/README.md"],
			]),
		});
		const result = await suggest(h.wrapped, "@");
		expect(result?.prefix).toBe("@");
		const values = result?.items.map((i) => i.value) ?? [];
		expect(values).toContain("@src/");
		expect(values).toContain("@src/a.ts");
		expect(values).toContain("@README.md");
		expect(values.every((v) => !v.startsWith("@/") && !v.includes("/srv"))).toBe(true);
	});

	test("leading wrappers and CJK separators still extract the @ token", async () => {
		const h = setup({
			execResponder: entriesResponder([["f", "/srv/a/src/a.ts"]]),
		});
		for (const line of ["hi (@src/a", "你好，@src/a", "(@src/a"]) {
			const result = await suggest(h.wrapped, line);
			expect(result?.prefix).toBe("@src/a");
			expect(result?.items.map((i) => i.value)).toEqual(["@src/a.ts"]);
		}
	});

	test("quoted @\" prefixes stay quoted and return the original prefix", async () => {
		const h = setup({
			execResponder: entriesResponder([["f", "/srv/a/src/a.ts"]]),
		});
		const result = await suggest(h.wrapped, '@"src/a');
		expect(result?.prefix).toBe('@"src/a');
		expect(result?.items.map((i) => i.value)).toEqual(['@"src/a.ts"']);
	});

	test("absolute prefixes keep absolute inserted paths", async () => {
		const h = setup({
			execResponder: entriesResponder([["f", "/srv/other/a.ts"], ["d", "/srv/other/sub"]]),
		});
		const result = await suggest(h.wrapped, "@/srv/other/a");
		expect(result?.items.map((i) => i.value)).toEqual(["@/srv/other/a.ts"]);
		expect(h.execCalls[0]!.command).toContain("'/srv/other/");
	});

	test("~/ prefixes resolve through the cached remote home", async () => {
		const h = setup({
			remoteHome: "/home/u",
			execResponder: entriesResponder([["f", "/home/u/docs/a.ts"]]),
		});
		const result = await suggest(h.wrapped, "@~/docs/a");
		expect(result?.items.map((i) => i.value)).toEqual(["@~/docs/a.ts"]);
		expect(h.remoteHomeCalls).toEqual(["devhost"]);
		expect(h.execCalls).toHaveLength(1); // cached home: no $HOME exec
		expect(h.execCalls[0]!.command).toContain("'/home/u/docs/'");
	});

	test("~/ prefixes fall back to a $HOME exec when no home is cached", async () => {
		const h = setup({
			execResponder: entriesResponder([["f", "/home/u/docs/a.ts"]]),
		});
		const result = await suggest(h.wrapped, "@~/docs/a");
		expect(result?.items.map((i) => i.value)).toEqual(["@~/docs/a.ts"]);
		expect(h.execCalls).toHaveLength(2);
		expect(h.execCalls[0]!.command).toBe(`printf '%s' "$HOME"`);
		expect(h.execCalls[1]!.command).toContain("'/home/u/docs/'");
	});

	test("scoped scoring matches only the base-relative path", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["f", "/srv/a/docs/abc.ts"],
				["f", "/srv/a/docs/apple.ts"],
				["f", "/srv/a/docs/delta.ts"],
			]),
		});
		const result = await suggest(h.wrapped, "@docs/d");
		expect(result?.items.map((i) => i.value)).toEqual(["@docs/delta.ts"]);
		expect(h.execCalls[0]!.command).toContain("'/srv/a/docs'");
	});

	test("../ prefixes resolve against the parent of the remote cwd", async () => {
		const h = setup({ execResponder: entriesResponder([["f", "/srv/b.ts"]]) });
		const result = await suggest(h.wrapped, "@../b");
		expect(result?.items.map((i) => i.value)).toEqual(["@../b.ts"]);
		expect(h.execCalls[0]!.command).toContain("find -L '/srv'");
	});

	test("entries outside the base are dropped, including sibling prefixes", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["f", "/srv/a2/evil.ts"],
				["f", "/srv/b.ts"],
				["f", "/srv/a/ok.ts"],
			]),
		});
		const result = await suggest(h.wrapped, "@");
		expect(result?.items.map((i) => i.value)).toEqual(["@ok.ts"]);
	});

	test("single quotes and shell metacharacters in the base are shell-quoted", async () => {
		const h = setup({
			cwd: "/srv/o'brien;$(id)",
			execResponder: entriesResponder([["f", "/srv/o'brien;$(id)/src/a.ts"]]),
		});
		const result = await suggest(h.wrapped, "@src/a");
		expect(result?.items.map((i) => i.value)).toEqual(["@src/a.ts"]);
		expect(h.execCalls[0]!.command).toContain("'/srv/o'\\''brien;$(id)/src'");
		expect(h.execCalls[0]!.command).toContain("find -L ");
	});

	test("a bare ~ is a fuzzy query in the remote cwd, not the home directory", async () => {
		const h = setup({ execResponder: entriesResponder([["f", "/srv/a/~file.ts"]]) });
		const result = await suggest(h.wrapped, "@~");
		expect(result?.items.map((i) => i.value)).toEqual(["@~file.ts"]);
		expect(h.execCalls).toHaveLength(1);
		expect(h.execCalls[0]!.command).not.toContain("$HOME");
	});

	test("root / prefixes keep absolute display paths", async () => {
		const h = setup({
			execResponder: entriesResponder([["f", "/a.ts"], ["d", "/sub"]]),
		});
		const result = await suggest(h.wrapped, "@/a");
		expect(result?.items.map((i) => i.value)).toEqual(["@/a.ts"]);
		expect(h.execCalls[0]!.command).toContain("find -L '/' ");
	});

	test("a relative remote cwd returns null with no exec and no local fallback", async () => {
		const h = setup({
			cwd: "srv/a",
			execResponder: entriesResponder([["f", "/srv/a/src/a.ts"]]),
		});
		expect(await suggest(h.wrapped, "@src/a")).toBeNull();
		expect(h.execCalls).toHaveLength(0);
		expect(h.currentCalls).toHaveLength(0);
	});

	test("hasAtPrefix detects only token-start @ prefixes", () => {
		expect(hasAtPrefix("@src")).toBe(true);
		expect(hasAtPrefix("hi @src")).toBe(true);
		expect(hasAtPrefix('@"src')).toBe(true);
		expect(hasAtPrefix("hello")).toBe(false);
		expect(hasAtPrefix("")).toBe(false);
		expect(hasAtPrefix("email@src")).toBe(false);
	});

	test("fuzzy ranking: directory bonus, then score, depth, length, path", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["f", "/srv/a/src/banana.ts"],
				["f", "/srv/a/src/pineapple.ts"],
				["f", "/srv/a/src/apple.ts"],
				["d", "/srv/a/src/apricot"],
			]),
		});
		const result = await suggest(h.wrapped, "@ap");
		expect(result?.items.map((i) => i.value)).toEqual(["@src/apricot/", "@src/apple.ts", "@src/pineapple.ts"]);
	});

	test("empty query sorts by depth, then length, then path", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["f", "/srv/a/bb.ts"],
				["f", "/srv/a/a.ts"],
				["d", "/srv/a/x"],
			]),
		});
		const result = await suggest(h.wrapped, "@");
		expect(result?.items.map((i) => i.value)).toEqual(["@x/", "@a.ts", "@bb.ts"]);
	});

	test("returns at most 20 items", async () => {
		const pairs: EntryPair[] = Array.from({ length: 25 }, (_, i) => ["f", `/srv/a/f${String(i).padStart(2, "0")}.ts`] as EntryPair);
		const h = setup({ execResponder: entriesResponder(pairs) });
		const result = await suggest(h.wrapped, "@");
		expect(result?.items).toHaveLength(20);
	});

	test(".git entries are excluded and the pipeline prunes .git", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["d", "/srv/a/.git"],
				["f", "/srv/a/.git/config"],
				["f", "/srv/a/.git/objects/abc"],
				["f", "/srv/a/ok.ts"],
			]),
		});
		const result = await suggest(h.wrapped, "@");
		expect(result?.items.map((i) => i.value)).toEqual(["@ok.ts"]);
		expect(h.execCalls[0]!.command).toContain(".git");
	});

	test("spaces and newlines in names are quoted and preserved through NUL parsing", async () => {
		const h = setup({
			execResponder: entriesResponder([
				["f", "/srv/a/my file.ts"],
				["f", "/srv/a/weird\nname.ts"],
			]),
		});
		const result = await suggest(h.wrapped, "@");
		expect(result?.items.map((i) => i.value)).toEqual(['@"my file.ts"', '@"weird\nname.ts"']);
	});

	test("truncated NUL output discards the trailing partial pair and UTF-8 fragment", async () => {
		const h = setup({
			execResponder: (req) => {
				req.onData(Buffer.concat([
					Buffer.from("f\0/srv/a/src/a.ts\0d\0/srv/a/src", "utf8"),
					Buffer.from([0xf0, 0x9f]),
				]));
				return Promise.resolve(okResult);
			},
		});
		const result = await suggest(h.wrapped, "@src/a");
		expect(result?.items.map((i) => i.value)).toEqual(["@src/a.ts"]);
	});

	test("a cwd change between calls re-bases the next call", async () => {
		const h = setup({
			execResponder: (req) => {
				if (req.command.includes("/srv/b")) {
					req.onData(entriesBuffer([["f", "/srv/b/src/a.ts"]]));
				} else {
					req.onData(entriesBuffer([["f", "/srv/a/src/a.ts"]]));
				}
				return Promise.resolve(okResult);
			},
		});
		const first = await suggest(h.wrapped, "@src/a");
		expect(first?.items.map((i) => i.value)).toEqual(["@src/a.ts"]);
		h.setRemoteCwd("/srv/b");
		const second = await suggest(h.wrapped, "@src/a");
		expect(second?.items.map((i) => i.value)).toEqual(["@src/a.ts"]);
		expect(h.execCalls[1]!.command).toContain("'/srv/b/src'");
	});

	test("nonzero, stderr, signal, and timeout results return null with no local fallback", async () => {
		const variants: Array<(req: ExecCall) => Promise<RemoteExecResult>> = [
			(req) => {
				req.onData(entriesBuffer([["f", "/srv/a/src/a.ts"]]));
				return Promise.resolve({ ...okResult, exitCode: 1 });
			},
			(req) => {
				req.onData(entriesBuffer([["f", "/srv/a/src/a.ts"]]));
				req.onStderr?.(Buffer.from("boom", "utf8"));
				return Promise.resolve(okResult);
			},
			() => Promise.resolve({ ...okResult, exitCode: 137, signal: "SIGKILL" }),
			() => Promise.resolve({ ...okResult, exitCode: 1, timedOut: true }),
		];
		for (const responder of variants) {
			const h = setup({ execResponder: responder });
			expect(await suggest(h.wrapped, "@src/a")).toBeNull();
			expect(h.currentCalls).toHaveLength(0);
		}
	});

	test("abort before the call returns null without touching ops", async () => {
		const controller = new AbortController();
		controller.abort();
		const h = setup({ execResponder: entriesResponder([["f", "/srv/a/src/a.ts"]]) });
		expect(await suggest(h.wrapped, "@src/a", controller.signal)).toBeNull();
		expect(h.opsForCalls).toHaveLength(0);
		expect(h.currentCalls).toHaveLength(0);
	});

	test("tunnel-down errors (opsFor, cwd, exec) return null with no local fallback", async () => {
		const down = setup({ opsForThrows: true });
		expect(await suggest(down.wrapped, "@src/a")).toBeNull();
		expect(down.currentCalls).toHaveLength(0);

		const cwdDown = setup({ cwdThrows: true });
		expect(await suggest(cwdDown.wrapped, "@src/a")).toBeNull();
		expect(cwdDown.execCalls).toHaveLength(0);
		expect(cwdDown.currentCalls).toHaveLength(0);

		const execDown = setup({
			execResponder: () => Promise.reject(new Error("tunnel unavailable: devhost")),
		});
		expect(await suggest(execDown.wrapped, "@src/a")).toBeNull();
		expect(execDown.currentCalls).toHaveLength(0);
	});

	test("a local-exception cwd produces no exec and no local fallback", async () => {
		const h = setup({
			config: localCfg(),
			execResponder: entriesResponder([["f", "/srv/a/src/a.ts"]]),
		});
		expect(await suggest(h.wrapped, "@src/a")).toBeNull();
		expect(h.execCalls).toHaveLength(0);
		expect(h.currentCalls).toHaveLength(0);
	});
});

describe("delegation", () => {
	test("local mode delegates exact arguments and results; opsFor is untouched", async () => {
		const h = setup({ host: undefined });
		const lines = ["@src/a"];
		const options = { signal: new AbortController().signal };
		const result = await h.wrapped.getSuggestions(lines, 0, 6, options);
		expect(result).toBe(sentinel);
		expect(h.currentCalls).toHaveLength(1);
		expect(h.currentCalls[0]!.lines).toBe(lines);
		expect(h.currentCalls[0]!.cursorLine).toBe(0);
		expect(h.currentCalls[0]!.cursorCol).toBe(6);
		expect(h.currentCalls[0]!.options).toBe(options);
		expect(h.opsForCalls).toHaveLength(0);
	});

	test("remote non-@ text delegates exact arguments and results", async () => {
		const h = setup();
		const lines = ["hello world"];
		const options = { signal: new AbortController().signal };
		const result = await h.wrapped.getSuggestions(lines, 0, 11, options);
		expect(result).toBe(sentinel);
		expect(h.currentCalls).toHaveLength(1);
		expect(h.currentCalls[0]!.lines).toBe(lines);
		expect(h.currentCalls[0]!.cursorCol).toBe(11);
		expect(h.currentCalls[0]!.options).toBe(options);
		expect(h.opsForCalls).toHaveLength(0);

		// An @ that is not at a token start is not an @ prefix either.
		const result2 = await h.wrapped.getSuggestions(["email@src"], 0, 9, { signal: new AbortController().signal });
		expect(result2).toBe(sentinel);
		expect(h.opsForCalls).toHaveLength(0);
	});

	test("triggerCharacters is preserved", () => {
		const h = setup();
		expect(h.wrapped.triggerCharacters).toEqual(["@", "/"]);
	});

	test("applyCompletion delegates with the original this binding", () => {
		const real = new CombinedAutocompleteProvider([], "/home/joe/pi");
		let seenThis: unknown;
		real.applyCompletion = function (this: unknown, ..._args: unknown[]) {
			seenThis = this;
			return { lines: ["spy"], cursorLine: 0, cursorCol: 1 };
		} as AutocompleteProvider["applyCompletion"];
		const wrapped = wrapRemoteAutocompleteProvider(real, {
			config: cfg(),
			currentHost: () => "devhost",
			opsFor: () => {
				throw new Error("unused");
			},
			remoteHomeOf: () => undefined,
		});
		const out = wrapped.applyCompletion(["@src/a"], 0, 6, { value: "@src/a.ts", label: "a.ts" }, "@src/a");
		expect(out).toEqual({ lines: ["spy"], cursorLine: 0, cursorCol: 1 });
		expect(seenThis).toBe(real);
	});

	test("shouldTriggerFileCompletion delegates with the original this binding", () => {
		const real = new CombinedAutocompleteProvider([], "/home/joe/pi");
		let seenThis: unknown;
		real.shouldTriggerFileCompletion = function (this: unknown, ..._args: unknown[]) {
			seenThis = this;
			return true;
		};
		const wrapped = wrapRemoteAutocompleteProvider(real, {
			config: cfg(),
			currentHost: () => "devhost",
			opsFor: () => {
				throw new Error("unused");
			},
			remoteHomeOf: () => undefined,
		});
		expect(wrapped.shouldTriggerFileCompletion?.(["x"], 0, 1)).toBe(true);
		expect(seenThis).toBe(real);
	});

	test("applyCompletion keeps real file spacing, directory no-space, and quoted paths", () => {
		const h = setup();
		// File: a space follows the completed file.
		expect(h.wrapped.applyCompletion(["@src/a"], 0, 6, { value: "@src/a.ts", label: "a.ts" }, "@src/a")).toEqual({
			lines: ["@src/a.ts "],
			cursorLine: 0,
			cursorCol: 10,
		});
		// Directory: no space, so completion can continue.
		expect(h.wrapped.applyCompletion(["@src"], 0, 4, { value: "@src/", label: "src/" }, "@src")).toEqual({
			lines: ["@src/"],
			cursorLine: 0,
			cursorCol: 5,
		});
		// Quoted file: closing quote stays, then a space.
		expect(
			h.wrapped.applyCompletion(['@"my file'], 0, 9, { value: '@"my file.ts"', label: "my file.ts" }, '@"my file'),
		).toEqual({
			lines: ['@"my file.ts" '],
			cursorLine: 0,
			cursorCol: 14,
		});
		// Quoted directory: cursor stops before the closing quote, no space.
		expect(
			h.wrapped.applyCompletion(['@"src'], 0, 5, { value: '@"src/"', label: "src/" }, '@"src'),
		).toEqual({
			lines: ['@"src/"'],
			cursorLine: 0,
			cursorCol: 6,
		});
	});

	test("shouldTriggerFileCompletion keeps real slash-command behavior", () => {
		const h = setup();
		expect(h.wrapped.shouldTriggerFileCompletion?.(["/help"], 0, 5)).toBe(false);
		expect(h.wrapped.shouldTriggerFileCompletion?.(["hello"], 0, 5)).toBe(true);
	});

	test("a provider without shouldTriggerFileCompletion stays without one", () => {
		const bare: AutocompleteProvider = {
			getSuggestions: async () => null,
			applyCompletion: () => ({ lines: [], cursorLine: 0, cursorCol: 0 }),
		};
		const wrapped = wrapRemoteAutocompleteProvider(bare, {
			config: cfg(),
			currentHost: () => undefined,
			opsFor: () => {
				throw new Error("unused");
			},
			remoteHomeOf: () => undefined,
		});
		expect(wrapped.shouldTriggerFileCompletion).toBeUndefined();
		expect(wrapped.triggerCharacters).toBeUndefined();
	});
});
