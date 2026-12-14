import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionContext, type SessionInfo } from "@earendil-works/pi-coding-agent";
import sessionsExtension, {
	backfillSessionEnvIndex,
	createSessionsModal,
	envTokenCell,
	FIRST_MESSAGE_MAX_CHARS,
	formatSessionDate,
	normalizePreview,
	sessionsTitleText,
	tagLiveSessionEnv,
	truncatePreview,
} from "../sessions.js";
import { remoteConfig, setTunnelDepsForTesting } from "./remote-tunnel.js";
import { indexKeyFor, readSessionEnvIndex, SESSION_ENV_CUSTOM_TYPE, writeSessionEnvTag, type SessionEnvTag } from "./session-env.js";
import { currentEnv, currentEnvHost, LOCAL_ENV, resetEnvForTesting } from "./remote-env.js";

describe("normalizePreview", () => {
	test("strips control characters and collapses whitespace", () => {
		expect(normalizePreview("line1\nline2\ttab\x01ctrl  double")).toBe(
			"line1 line2 tab ctrl double",
		);
	});

	test("returns empty string for all-control input", () => {
		expect(normalizePreview("\n\t\x01\x00")).toBe("");
	});

	test("trims leading and trailing whitespace", () => {
		expect(normalizePreview("  hello  ")).toBe("hello");
	});
});

describe("truncatePreview", () => {
	test("leaves short text unchanged", () => {
		expect(truncatePreview("short")).toBe("short");
	});

	test("keeps text at exactly the cap unchanged", () => {
		const text = "a".repeat(FIRST_MESSAGE_MAX_CHARS);
		expect(truncatePreview(text)).toBe(text);
	});

	test("truncates text over the cap and appends an ellipsis", () => {
		const text = "a".repeat(FIRST_MESSAGE_MAX_CHARS + 1);
		const out = truncatePreview(text);
		expect(out.length).toBe(FIRST_MESSAGE_MAX_CHARS + 1); // cap + "…"
		expect(out.endsWith("…")).toBe(true);
		expect(out.slice(0, FIRST_MESSAGE_MAX_CHARS)).toBe("a".repeat(FIRST_MESSAGE_MAX_CHARS));
	});
});

describe("formatSessionDate", () => {
	test("formats the current year without a year suffix", () => {
		const year = new Date().getFullYear();
		expect(formatSessionDate(new Date(year, 8, 21, 9, 5))).toBe("Sep 21 09:05");
	});

	test("formats other years with a two-digit year suffix", () => {
		expect(formatSessionDate(new Date(2025, 3, 14, 8, 7))).toBe("Apr 14 '25 08:07");
	});

	test("pads single-digit days", () => {
		const year = new Date().getFullYear();
		expect(formatSessionDate(new Date(year, 0, 5, 3, 2))).toBe("Jan 05 03:02");
	});
});

// ---------------------------------------------------------------------------
// tagLiveSessionEnv — the environment tag's writer (plan 2026-12-13-session-env, task 2)
// ---------------------------------------------------------------------------

describe("tagLiveSessionEnv", () => {
	let root = "";
	let savedAgentDir: string | undefined;
	let savedRemoteCwd: string | undefined;
	let savedRemoteEnv: string | undefined;

	afterEach(() => {
		setTunnelDepsForTesting(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
		else process.env.PI_REMOTE_CWD = savedRemoteCwd;
		if (savedRemoteEnv === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = savedRemoteEnv;
		if (root) rmSync(root, { recursive: true, force: true });
		root = "";
	});

	/**
	 * Isolate the config: PI_CODING_AGENT_DIR points at a temp agent dir (the
	 * global settings come from there, never the real install) and the tunnel
	 * deps' cwd at a temp project. `settings` is the agent dir's settings.json.
	 */
	function isolate(settings: Record<string, unknown> | undefined): { sessionDir: string } {
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		savedRemoteCwd = process.env.PI_REMOTE_CWD;
		savedRemoteEnv = process.env.PI_REMOTE_ENV;
		delete process.env.PI_REMOTE_CWD;
		delete process.env.PI_REMOTE_ENV;
		root = mkdtempSync(join(tmpdir(), "pi-sessions-tag-"));
		const agentDir = join(root, "agent");
		const project = join(root, "proj");
		const sessionDir = join(root, "sessions");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		if (settings !== undefined) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		setTunnelDepsForTesting({ cwd: project });
		return { sessionDir };
	}

	/** A fake extension context over a session dir; `appended` records the entry calls. */
	function fakeCtx(
		sessionDir: string,
		sessionFile: string | undefined,
		appended: Array<{ customType: string; data: unknown }>,
		withAppend = true,
	): ExtensionContext {
		const sm: Record<string, unknown> = {
			getSessionFile: () => sessionFile,
			getSessionDir: () => sessionDir,
		};
		if (withAppend) {
			sm.appendCustomEntry = (customType: string, data: unknown): string => {
				appended.push({ customType, data });
				return "entry-id";
			};
		}
		return { sessionManager: sm } as unknown as ExtensionContext;
	}

	test("INERT without a remoteAgent config: no entry, no sidecar", () => {
		const { sessionDir } = isolate(undefined); // no settings key at all
		expect(remoteConfig()).toBeUndefined();
		const appended: Array<{ customType: string; data: unknown }> = [];
		tagLiveSessionEnv(fakeCtx(sessionDir, join(sessionDir, "s.jsonl"), appended), "local", undefined);
		expect(appended).toEqual([]);
		expect(readSessionEnvIndex(sessionDir).sessions).toEqual({});
	});

	test("configured: appends the pi-session-env entry and writes the sidecar row", () => {
		const { sessionDir } = isolate({ remoteAgent: ["u@dev"] });
		expect(remoteConfig()).toBeDefined();
		const appended: Array<{ customType: string; data: unknown }> = [];
		tagLiveSessionEnv(fakeCtx(sessionDir, join(sessionDir, "s.jsonl"), appended), "dev", "dev");
		expect(appended).toHaveLength(1);
		expect(appended[0]!.customType).toBe("pi-session-env");
		expect(appended[0]!.data).toEqual({ env: "dev", host: "dev", at: expect.any(String) });
		expect(readSessionEnvIndex(sessionDir).sessions["s.jsonl"]).toEqual({ env: "dev", host: "dev", at: expect.any(String) });
	});

	test("the typeof guard: a session manager without appendCustomEntry does not throw, the row is still written", () => {
		const { sessionDir } = isolate({ remoteAgent: ["u@dev"] });
		expect(() => tagLiveSessionEnv(fakeCtx(sessionDir, join(sessionDir, "s.jsonl"), [], false), "dev", undefined)).not.toThrow();
		expect(readSessionEnvIndex(sessionDir).sessions["s.jsonl"]).toEqual({ env: "dev", at: expect.any(String) });
	});

	test("a session with no file yet (never chatted) writes no row — the entry lands with the first message", () => {
		const { sessionDir } = isolate({ remoteAgent: ["u@dev"] });
		const appended: Array<{ customType: string; data: unknown }> = [];
		// getSessionFile() undefined: the --no-session / never-persisted shape.
		tagLiveSessionEnv(fakeCtx(sessionDir, undefined, appended), "dev", "dev");
		// The entry is still appended (it buffers; it lands with the first message).
		expect(appended).toHaveLength(1);
		// But no row: there is no key to cache.
		expect(readSessionEnvIndex(sessionDir).sessions).toEqual({});
	});
});

describe("envTokenCell", () => {
	test("the row token is the environment's name", () => {
		expect(envTokenCell({ env: LOCAL_ENV, at: "t" })).toBe("local");
		expect(envTokenCell({ env: "dev", host: "dev", at: "t" })).toBe("dev");
		// A legacy session is local — the token reads local, like a tagged one.
		expect(envTokenCell({ env: LOCAL_ENV, at: "t", legacy: true })).toBe("local");
	});
});

describe("sessionsTitleText", () => {
	test("no environment context: byte-identical to the pre-feature title", () => {
		expect(sessionsTitleText(3, 3, LOCAL_ENV, false, false, false)).toBe("Sessions (3)");
		expect(sessionsTitleText(2, 5, LOCAL_ENV, false, false, true)).toBe("Sessions (2/5)");
	});
	test("an environment context names the scope — the current environment, or all", () => {
		expect(sessionsTitleText(3, 5, LOCAL_ENV, false, true, false)).toBe("Sessions — local (3/5)");
		expect(sessionsTitleText(3, 5, "dev", false, true, false)).toBe("Sessions — dev (3/5)");
		expect(sessionsTitleText(5, 5, "dev", true, true, false)).toBe("Sessions — all (5)");
		expect(sessionsTitleText(2, 5, "dev", true, true, true)).toBe("Sessions — all (2/5)");
	});
});

describe("backfillSessionEnvIndex", () => {
	let dir = "";
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = "";
	});

	test("recovers a tagged session's entry; an untagged file is legacy local", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-sessions-backfill-"));
		const entry = JSON.stringify({ type: "custom", customType: SESSION_ENV_CUSTOM_TYPE, data: { env: "dev", at: "t" } }) + "\n";
		const tagged = join(dir, "tagged.jsonl");
		writeFileSync(tagged, JSON.stringify({ type: "message" }) + "\n" + entry);
		const untagged = join(dir, "untagged.jsonl");
		writeFileSync(untagged, JSON.stringify({ type: "message" }) + "\n");
		backfillSessionEnvIndex(dir, [{ path: tagged }, { path: untagged }]);
		const index = readSessionEnvIndex(dir);
		expect(index.sessions["tagged.jsonl"]).toEqual({ env: "dev", at: "t" });
		expect(index.sessions["untagged.jsonl"]).toEqual({ env: LOCAL_ENV, legacy: true });
	});

	test("an existing row is left alone — the backfill only fills misses", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-sessions-backfill-"));
		writeSessionEnvTag(dir, "a.jsonl", { env: "prod", at: "old" }, ["a.jsonl"]);
		const file = join(dir, "a.jsonl");
		writeFileSync(file, JSON.stringify({ type: "custom", customType: SESSION_ENV_CUSTOM_TYPE, data: { env: "dev", at: "new" } }) + "\n");
		backfillSessionEnvIndex(dir, [{ path: file }]);
		expect(readSessionEnvIndex(dir).sessions["a.jsonl"]).toEqual({ env: "prod", at: "old" });
	});
});

// ---------------------------------------------------------------------------
// The /sessions handler — the resume wiring (the Critical's pin, W4c), the
// inert gate (W1), and the modal's environment-filtered view (W4b)
// ---------------------------------------------------------------------------

describe("the /sessions handler — the resume wiring", () => {
	let root = "";
	let savedAgentDir: string | undefined;
	let savedRemoteCwd: string | undefined;
	let savedRemoteEnv: string | undefined;

	afterEach(() => {
		setTunnelDepsForTesting(undefined);
		resetEnvForTesting();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
		else process.env.PI_REMOTE_CWD = savedRemoteCwd;
		if (savedRemoteEnv === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = savedRemoteEnv;
		if (root) rmSync(root, { recursive: true, force: true });
		root = "";
		savedAgentDir = undefined;
		savedRemoteCwd = undefined;
		savedRemoteEnv = undefined;
	});

	/**
	 * Isolate the config AND lay a real session down: PI_CODING_AGENT_DIR points
	 * at a temp agent dir, the tunnel deps' cwd at a temp project, and
	 * `SessionManager.create(project)` lays a session in the DEFAULT session dir
	 * the handler's `SessionManager.list(ctx.cwd)` reads (pi derives both from
	 * the same agent dir + cwd, so the listing sees the session).
	 */
	function isolate(settings: Record<string, unknown> | undefined): { project: string; sessionDir: string; sessionFile: string } {
		if (savedAgentDir === undefined) savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		if (savedRemoteCwd === undefined) savedRemoteCwd = process.env.PI_REMOTE_CWD;
		if (savedRemoteEnv === undefined) savedRemoteEnv = process.env.PI_REMOTE_ENV;
		delete process.env.PI_REMOTE_CWD;
		delete process.env.PI_REMOTE_ENV;
		root = mkdtempSync(join(tmpdir(), "pi-sessions-handler-"));
		const agentDir = join(root, "agent");
		const project = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		if (settings !== undefined) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		setTunnelDepsForTesting({ cwd: project });
		const sm = SessionManager.create(project);
		sm.appendMessage({ role: "user", content: "the session to resume", timestamp: Date.now() });
		const sessionFile = sm.getSessionFile();
		if (sessionFile === undefined) throw new Error("the probe session has no file");
		return { project, sessionDir: sm.getSessionDir(), sessionFile };
	}

	interface Harness {
		/** What the fake `ui.custom` returns — set before `run`. */
		selected: string | undefined;
		run: () => Promise<void>;
		notes: string[];
		confirms: Array<{ title: string; message: string }>;
		/** Every `switchSession` call: the path + whether withSession was offered. */
		switches: Array<{ path: string; withSession: boolean }>;
		/** The entries `appendCustomEntry` received on the REPLACED context. */
		appended: Array<{ customType: string; data: unknown }>;
		/** The lines the real modal rendered (when `exerciseFactory` is set). */
		rendered: string[];
		sessionDir: string;
		sessionFile: string;
	}

	/**
	 * The handler against a fake pi and a fake command ctx. The fake
	 * `switchSession` honours pi's contract that matters here: it invokes
	 * `withSession` exactly when the handler offered it, with the replaced
	 * (resumed) session's context — the live ctx post-replacement work must
	 * use. `exerciseFactory` runs the REAL modal factory inside the fake
	 * `ui.custom`, so the title/inertness claims are pinned through the wiring.
	 */
	function bringUp(opts: { settings: Record<string, unknown> | undefined; confirmAnswer?: boolean; exerciseFactory?: boolean }): Harness {
		const iso = isolate(opts.settings);
		const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
		const notes: string[] = [];
		const confirms: Array<{ title: string; message: string }> = [];
		const switches: Array<{ path: string; withSession: boolean }> = [];
		const appended: Array<{ customType: string; data: unknown }> = [];
		const rendered: string[] = [];
		const holder: { selected: string | undefined } = { selected: undefined };
		// The REPLACED context withSession receives: the resumed session's live
		// context (its sessionManager is the resumed session's).
		const replacedCtx = {
			sessionManager: {
				getSessionFile: () => iso.sessionFile,
				getSessionDir: () => iso.sessionDir,
				appendCustomEntry: (customType: string, data: unknown): string => {
					appended.push({ customType, data });
					return "entry-id";
				},
			},
			ui: { notify: (message: string) => void notes.push(message) },
		} as unknown as ExtensionContext;
		const fakeTui = { terminal: { rows: 24 }, requestRender: () => {} } as never;
		const fakeTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
		const ctx = {
			hasUI: true,
			cwd: iso.project,
			sessionManager: { getSessionFile: () => undefined, getSessionDir: () => iso.sessionDir },
			ui: {
				notify: (message: string) => void notes.push(message),
				confirm: async (title: string, message: string) => {
					confirms.push({ title, message });
					return opts.confirmAnswer ?? false;
				},
				custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (path: string | undefined) => void) => { render: (width: number) => string[] }) => {
					if (opts.exerciseFactory) rendered.push(...factory(fakeTui, fakeTheme, {}, () => {}).render(80));
					return holder.selected;
				},
			},
			switchSession: async (path: string, options?: { withSession?: (newCtx: ExtensionContext) => Promise<void> }) => {
				switches.push({ path, withSession: options?.withSession !== undefined });
				if (options?.withSession) await options.withSession(replacedCtx);
				return { cancelled: false };
			},
		};
		sessionsExtension({
			on: () => {},
			registerCommand: (name: string, def: { description: string; handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, def),
			events: { on: () => () => {}, emit: () => {} },
		} as never);
		const command = commands.get("sessions");
		if (!command) throw new Error("the /sessions command was not registered");
		return {
			get selected() {
				return holder.selected;
			},
			set selected(value: string | undefined) {
				holder.selected = value;
			},
			run: () => command.handler("", ctx),
			notes,
			confirms,
			switches,
			appended,
			rendered,
			sessionDir: iso.sessionDir,
			sessionFile: iso.sessionFile,
		};
	}

	test("a cross-environment resume MOVES the environment — through withSession, and re-tags the resumed session (the Critical)", async () => {
		resetEnvForTesting();
		expect(currentEnv()).toBe(LOCAL_ENV);
		const h = bringUp({ settings: { remoteAgent: ["u@dev"] } });
		// The session is tagged dev: the sidecar row the handler's backfill leaves
		// alone (it fills misses, it does not reconcile).
		writeSessionEnvTag(h.sessionDir, indexKeyFor(h.sessionFile), { env: "dev", at: "t" }, [indexKeyFor(h.sessionFile)]);
		h.selected = h.sessionFile;
		await h.run();
		// The move happened — through the replacement's own ctx, not through the
		// pi that died with the old session.
		expect(h.switches).toHaveLength(1);
		expect(h.switches[0]!.withSession).toBe(true);
		expect(currentEnv()).toBe("dev");
		expect(currentEnvHost()).toBe("dev");
		expect(process.env.PI_REMOTE_ENV).toBe("dev");
		// The resumed session is re-tagged with the destination: the authority
		// entry (last touch wins over the session_start stamp for the environment
		// being left) and the sidecar row agree — the tag no longer lies.
		expect(h.appended.at(-1)).toEqual({
			customType: SESSION_ENV_CUSTOM_TYPE,
			data: { env: "dev", host: "dev", at: expect.any(String) },
		});
		expect(readSessionEnvIndex(h.sessionDir).sessions[indexKeyFor(h.sessionFile)]).toEqual({
			env: "dev",
			host: "dev",
			at: expect.any(String),
		});
		// A known environment never asks; the user hears the move.
		expect(h.confirms).toEqual([]);
		expect(h.notes.join("\n")).toContain("Resumed in the dev environment");
	});

	test("a same-environment resume switches without moving (today's path)", async () => {
		resetEnvForTesting();
		const h = bringUp({ settings: { remoteAgent: ["u@dev"] } });
		writeSessionEnvTag(h.sessionDir, indexKeyFor(h.sessionFile), { env: LOCAL_ENV, at: "t" }, [indexKeyFor(h.sessionFile)]);
		h.selected = h.sessionFile;
		await h.run();
		expect(h.switches).toHaveLength(1);
		expect(h.switches[0]!.withSession).toBe(false);
		expect(currentEnv()).toBe(LOCAL_ENV);
		expect(h.confirms).toEqual([]);
	});

	test("an unknown environment asks; refusing switches nothing", async () => {
		resetEnvForTesting();
		const h = bringUp({ settings: { remoteAgent: ["u@dev"] }, confirmAnswer: false });
		writeSessionEnvTag(h.sessionDir, indexKeyFor(h.sessionFile), { env: "ghost", at: "t" }, [indexKeyFor(h.sessionFile)]);
		h.selected = h.sessionFile;
		await h.run();
		expect(h.confirms).toHaveLength(1);
		expect(h.confirms[0]!.title).toBe("Unknown session environment");
		expect(h.confirms[0]!.message).toContain("ghost");
		expect(h.switches).toHaveLength(0);
		expect(currentEnv()).toBe(LOCAL_ENV);
	});

	test("a confirmed unknown-environment resume takes today's path — switch, no move", async () => {
		resetEnvForTesting();
		const h = bringUp({ settings: { remoteAgent: ["u@dev"] }, confirmAnswer: true });
		writeSessionEnvTag(h.sessionDir, indexKeyFor(h.sessionFile), { env: "ghost", at: "t" }, [indexKeyFor(h.sessionFile)]);
		h.selected = h.sessionFile;
		await h.run();
		expect(h.confirms).toHaveLength(1);
		expect(h.switches).toHaveLength(1);
		expect(h.switches[0]!.withSession).toBe(false);
		expect(currentEnv()).toBe(LOCAL_ENV);
	});

	test("an unconfigured install with PI_REMOTE_ENV set stays inert: the byte-identical title, no prompt (W1)", async () => {
		const h = bringUp({ settings: undefined, exerciseFactory: true });
		// The leak's premise: the var is inherited (pi started from inside a
		// configured session's bash) and the slot seeds from it unvalidated.
		process.env.PI_REMOTE_ENV = "dev";
		resetEnvForTesting();
		expect(currentEnv()).toBe("dev"); // the raw seed — the source of the leak
		h.selected = h.sessionFile;
		await h.run();
		// The modal rendered through the REAL factory: the pre-feature title, no
		// scope, no Ctrl-A hint — and no prompt on resume: local is the
		// environment an unconfigured install acts on.
		const text = h.rendered.join("\n");
		expect(text).toContain("Sessions (1)");
		expect(text).not.toContain("Sessions —");
		expect(text).not.toContain("Ctrl-A");
		expect(h.confirms).toEqual([]);
		expect(h.switches).toHaveLength(1);
		expect(h.switches[0]!.withSession).toBe(false);
	});
});

describe("createSessionsModal — the environment-filtered view (W4b)", () => {
	const fakeTui = { terminal: { rows: 24 }, requestRender: () => {} } as never;
	const fakeTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;

	function session(path: string, firstMessage: string): SessionInfo {
		const modified = new Date(2026, 11, 13, 10, 0);
		return { path, id: path, cwd: "", created: modified, modified, messageCount: 3, firstMessage, allMessagesText: "" };
	}

	function modal(args: {
		sessions: SessionInfo[];
		tags: Record<string, SessionEnvTag>;
		currentEnv: string;
		showAllByDefault?: boolean;
	}): { render: (width: number) => string[]; handleInput: (data: string) => void; done: Array<string | undefined> } {
		const done: Array<string | undefined> = [];
		const m = createSessionsModal({
			sessions: args.sessions,
			currentPath: undefined,
			tags: args.tags,
			currentEnv: args.currentEnv,
			showAllByDefault: args.showAllByDefault ?? false,
			tui: fakeTui,
			theme: fakeTheme,
			done: (path) => void done.push(path),
		});
		return { render: m.render, handleInput: m.handleInput, done };
	}

	const SESSIONS = [
		session("/s/a.jsonl", "alpha one"),
		session("/s/b.jsonl", "beta two"),
		session("/s/d.jsonl", "dev gamma"),
	];
	const TAGS: Record<string, SessionEnvTag> = {
		"a.jsonl": { env: LOCAL_ENV, at: "t" },
		"b.jsonl": { env: LOCAL_ENV, at: "t" },
		"d.jsonl": { env: "dev", at: "t" },
	};

	test("the default view is the current environment's sessions; the title names the scope", () => {
		const m = modal({ sessions: SESSIONS, tags: TAGS, currentEnv: "dev" });
		const text = m.render(80).join("\n");
		expect(text).toContain("Sessions — dev (1/3)");
		expect(text).toContain("dev gamma");
		expect(text).not.toContain("alpha one");
		expect(text).not.toContain("beta two");
	});

	test("the search filter never drops the environment filter — both applySearch branches start from baseList()", () => {
		const m = modal({ sessions: SESSIONS, tags: TAGS, currentEnv: "dev" });
		// A search matching only a LOCAL session: the list stays empty — the
		// environment filter survives the search.
		m.handleInput("alpha");
		let text = m.render(80).join("\n");
		expect(text).toContain("No matches for \"alpha\"");
		expect(text).not.toContain("alpha one");
		// Clearing the search (backspace) returns to the ENV-FILTERED list, not
		// the full one — the empty-search branch re-filters from baseList().
		for (let i = 0; i < "alpha".length; i++) m.handleInput("\x7f"); // backspace the filter away
		text = m.render(80).join("\n");
		expect(text).toContain("dev gamma");
		expect(text).not.toContain("alpha one");
	});

	test("Ctrl-A toggles the scope: all sessions, the all title, the hint names the toggle target", () => {
		const m = modal({ sessions: SESSIONS, tags: TAGS, currentEnv: "dev" });
		m.handleInput("\x01"); // Ctrl-A
		const text = m.render(80).join("\n");
		expect(text).toContain("Sessions — all (3)");
		expect(text).toContain("alpha one");
		expect(text).toContain("Ctrl-A dev");
	});

	test("the empty state names the environment when the filter empties the list", () => {
		const m = modal({ sessions: [session("/s/a.jsonl", "alpha one")], tags: { "a.jsonl": { env: LOCAL_ENV, at: "t" } }, currentEnv: "dev" });
		expect(m.render(80).join("\n")).toContain("No previous sessions in the dev environment");
	});

	test("a pure-local list is byte-identical: no scope, no hint, no token column", () => {
		const m = modal({ sessions: SESSIONS.slice(0, 2), tags: {}, currentEnv: LOCAL_ENV, showAllByDefault: true });
		const text = m.render(80).join("\n");
		expect(text).toContain("Sessions (2)");
		expect(text).not.toContain("Ctrl-A");
		expect(text).not.toMatch(/local/); // the token column renders at no width
		const empty = modal({ sessions: [], tags: {}, currentEnv: LOCAL_ENV, showAllByDefault: true });
		expect(empty.render(80).join("\n")).toContain("No previous sessions for this project");
	});

	test("Enter resumes the selected row", () => {
		const m = modal({ sessions: SESSIONS, tags: TAGS, currentEnv: "dev" });
		m.handleInput("\r"); // Enter
		expect(m.done).toEqual(["/s/d.jsonl"]);
	});

	test("an over-long environment name truncates with an ellipsis at the cell width", () => {
		const m = modal({
			sessions: [session("/s/s.jsonl", "staging run")],
			tags: { "s.jsonl": { env: "staging-box", at: "t" } },
			currentEnv: "staging-box",
		});
		expect(m.render(80).join("\n")).toContain("stagin…"); // the 7-wide cell: 6 chars + the ellipsis
	});
});
