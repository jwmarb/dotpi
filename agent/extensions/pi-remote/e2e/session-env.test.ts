/**
 * E2E: the session environment tag on disk (plan 2026-12-13-session-env, task 6).
 *
 * The on-disk proof the unit tests cannot make: a REAL pi `SessionManager`
 * (pi's own `appendCustomEntry`, pi's own JSONL writer) tags a session with
 * its environment, and the `.session-env.json` sidecar (the cache) and the
 * `pi-session-env` JSONL entry (the authority) AGREE. Plus the INERT gate: an
 * unconfigured session leaves no trace — no entry, no sidecar.
 *
 * RULING (measured reality beats plan text): the plan sketches this as "a pi
 * child" driving `/sessions`. A persisting pi child driven over rpc cannot
 * reliably flush a session (the entry lands with the first message) and the
 * `/sessions` modal is interactive — so this suite drives the SAME writer
 * through a real `SessionManager` instead: real `appendCustomEntry`, a real
 * flush via one user message, real files on disk. The announce half is pinned
 * in `pi-remote/env.test.ts`; the resume's move (the honour half) rides
 * `switchSession`'s `withSession` — pi is stale after the replacement — and is
 * pinned in `lib/sessions.test.ts`'s resume-wiring suite.
 *
 * Self-contained: the suite writes its own `remoteAgent` settings, so it needs
 * no harness project or tunnel — but it self-skips without `PI_REMOTE_E2E=1`
 * (the e2e-dir convention). Run through the harness:
 *     bash agent/extensions/pi-remote/e2e/run.sh
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { tagLiveSessionEnv } from "../../sessions.js";
import { SESSION_ENV_CUSTOM_TYPE, indexKeyFor, readSessionEnvIndex } from "../../lib/session-env.js";
import { setTunnelDepsForTesting } from "../../lib/remote-tunnel.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

live("the session environment tag on disk", () => {
	const scratch: string[] = [];
	let savedAgentDir: string | undefined;

	const tempDir = (): string => {
		const d = mkdtempSync(join(tmpdir(), "pi-session-env-e2e-"));
		scratch.push(d);
		return d;
	};

	beforeAll(() => {
		// The INERT premise: the global settings live in an EMPTY temp agent dir,
		// so a project without `remoteAgent` reads as unconfigured whatever the
		// operator's real install holds.
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = tempDir();
	});

	afterAll(() => {
		setTunnelDepsForTesting(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		for (const d of scratch) rmSync(d, { recursive: true, force: true });
	});

	/** A configured project: `remoteAgent` settings make `remoteConfig()` defined. */
	function configuredProject(): string {
		const project = tempDir();
		mkdirSync(join(project, ".pi"), { recursive: true });
		writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ remoteAgent: ["agent@dev"] }));
		return project;
	}

	/** The JSONL entries of a session file (empty when it was never written). */
	function entriesOf(file: string | undefined): Array<Record<string, unknown>> {
		if (file === undefined) return [];
		return readFileSync(file, "utf8")
			.split("\n")
			.filter((l) => l.length > 0)
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	}

	test("a configured session is tagged on disk: the JSONL entry and the sidecar agree", () => {
		const project = configuredProject();
		setTunnelDepsForTesting({ cwd: project });
		const sessionDir = tempDir();
		const sm = SessionManager.create(project, sessionDir);
		const ctx = { sessionManager: sm } as unknown as ExtensionContext;

		tagLiveSessionEnv(ctx, "dev", "dev");
		// The entry buffers until the session has a conversation; one user message
		// flushes it — and the buffered custom entry — to the JSONL.
		sm.appendMessage({ role: "user", content: "tag me", timestamp: Date.now() });

		const file = sm.getSessionFile();
		expect(file).toBeDefined();
		const tag = entriesOf(file).find((e) => e.type === "custom" && e.customType === SESSION_ENV_CUSTOM_TYPE);
		expect(tag, "the JSONL must carry a pi-session-env entry").toBeTruthy();
		expect(tag!.data).toMatchObject({ env: "dev", host: "dev" });

		// The sidecar (the cache) agrees with the entry (the authority).
		const row = readSessionEnvIndex(sessionDir).sessions[indexKeyFor(file!)];
		expect(row).toMatchObject({ env: "dev", host: "dev" });
		expect(row!.env).toBe((tag!.data as { env: string }).env);
	});

	test("INERT without a config: no entry, no sidecar", () => {
		const unconfigured = tempDir(); // no .pi/settings.json — and the global agent dir is empty
		setTunnelDepsForTesting({ cwd: unconfigured });
		const sessionDir = tempDir();
		const sm = SessionManager.create(unconfigured, sessionDir);
		const ctx = { sessionManager: sm } as unknown as ExtensionContext;

		tagLiveSessionEnv(ctx, "local", undefined);
		sm.appendMessage({ role: "user", content: "untagged", timestamp: Date.now() });

		const file = sm.getSessionFile();
		expect(entriesOf(file).some((e) => e.type === "custom" && e.customType === SESSION_ENV_CUSTOM_TYPE)).toBe(false);
		expect(readSessionEnvIndex(sessionDir).sessions).toEqual({});
	});
});