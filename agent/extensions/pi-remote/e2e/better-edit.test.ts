/**
 * E2E: the vendored pi-better-edit driven over a real tunnel (plan Task 14,
 * step 2's design — "Drive the vendored extension for real").
 *
 * The plan's mechanism, verbatim: "a stub `ExtensionAPI` (a `Proxy` recording
 * `registerTool` and no-oping `on`/`registerCommand`), call the vendored
 * `index.ts` default export, then call the captured `read`/`edit`/
 * `undo_last_edit` definitions' `execute` with `{ cwd, sessionManager: {
 * getSessionId: () => "e2e" } }`."
 *
 * The vendored tools carry the Task 11 seam: `withHost(host, ...)` wraps the
 * whole execute, so every store key and every byte the tunnel serves is keyed
 * and routed for THAT host. The read/edit/undo executes below exercise that
 * seam end to end: the read serves the REMOTE file's bytes with 4-char
 * anchors, an anchor from the first read edits the file on the second call, a
 * stale anchor is refused (never fuzzy-matched), and undo restores the REMOTE
 * file's prior bytes.
 *
 * The unconfigured case (test 5) re-registers the three tool modules with
 * queries on their OWN specifiers (measured: a query on the entry alone
 * freshens only the top module — the nested tool modules are the cached
 * instances), re-evaluating the module-level `remoteEnabled()` per tool
 * module, and asserts the tools' schema carries no `host` parameter and the
 * read serves the LOCAL file.
 *
 * Self-skips without `PI_REMOTE_E2E=1`; run through the harness:
 *     bash agent/extensions/pi-remote/e2e/run.sh
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { setTunnelDepsForTesting, startAll, stopAll, opsFor, tunnelStates } from "../../lib/remote-tunnel.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

const DEV = "dev";
const PROD = "prod";
const PRIMARY = "rg";
const TEST_TIMEOUT_MS = 60_000;
const e2eTest = (name: string, fn: () => Promise<void>): void => {
	test(name, fn, TEST_TIMEOUT_MS);
};

/** The stub ExtensionAPI: records registerTool, no-ops the rest. */
function stubApi(): { api: Record<string, unknown>; tools: Record<string, unknown>[] } {
	const tools: Record<string, unknown>[] = [];
	const api = new Proxy({} as Record<string, unknown>, {
		get(_target, prop: string) {
			if (prop === "registerTool") {
				return (tool: Record<string, unknown>): void => void tools.push(tool);
			}
			if (prop === "registerCommand" || prop === "registerToolRenderer" || prop === "registerShortcut") {
				return (): void => {};
			}
			if (prop === "on") {
				return () => {};
			}
			if (prop === "getFlag" || prop === "getSettings") {
				return (): undefined => undefined;
			}
			return (): undefined => undefined;
		},
	});
	return { api, tools };
}

/** Load the vendored entry through the stub and return the captured tools. */
async function loadVendoredTools(cwd: string, specifier: string): Promise<Record<string, unknown>[]> {
	const { api, tools } = stubApi();
	const entry = (await import(specifier)).default as (a: Record<string, unknown>) => void;
	entry(api);
	// The tools are keyed by name; the store session attaches on session_start
	// (a no-op through the stub), so the tools' executes run against the store
	// the lazy loader opens (PI_BETTER_EDIT_CONFIG_DIR).
	void cwd;
	return tools;
}

/**
 * Register the tools of FRESH module instances. A query specifier freshens
 * only the top module (measured: the `?unconfigured` entry's tool schema still
 * carried the first import's `host` parameter — the nested tool modules are
 * the cached instances), so the unconfigured check rides a query on EACH tool
 * module's own specifier.
 */
async function loadFreshTools(specifiers: string[]): Promise<Record<string, unknown>[]> {
	const { api, tools } = stubApi();
	for (const specifier of specifiers) {
		const mod = (await import(specifier)) as Record<string, (a: Record<string, unknown>) => void>;
		for (const name of ["regRead", "regEdit", "regEditUndo"]) {
			mod[name]?.(api);
		}
	}
	return tools;
}

function findTool(tools: Record<string, unknown>[], name: string): Record<string, unknown> {
	const tool = tools.find((t) => t.name === name);
	if (!tool) throw new Error(`tool "${name}" not registered (captured: ${tools.map((t) => String(t.name)).join(", ")})`);
	return tool;
}

/** The read result's text (the served rows). */
function readText(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] }).content;
	return (content ?? []).map((c) => c.text ?? "").join("\n");
}

/** Run a remote command, accumulating its output (RemoteExecResult carries no output). */
async function execOut(host: string | undefined, command: string): Promise<string> {
	let out = "";
	const result = await opsFor(host).exec({ command, cwd: ".", onData: (b) => void (out += b.toString("utf8")) });
	if (result.exitCode !== 0) {
		throw new Error(`exec "${command}" exited ${result.exitCode}:\n${out}`);
	}
	return out;
}
live("the vendored pi-better-edit over a real tunnel", () => {
	let projectDir = "";
	let started: Promise<void> | undefined;

	/** The harness's spawn seam: every ssh rides the temp ssh config via -F. */
	function e2eSpawn(command: string, args: string[], options: Record<string, unknown>): ChildProcess {
		if (command === "ssh") {
			const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
			if (!config) {
				throw new Error("PI_REMOTE_E2E_SSH_CONFIG is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
			}
			return nodeSpawn("ssh", ["-F", config, ...args], options as never);
		}
		return nodeSpawn(command, args, options as never);
	}

	function ensureReady(): Promise<void> {
		if (!started) {
			started = (async () => {
				const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
				const project = process.env.PI_REMOTE_E2E_PROJECT;
				if (!config || !project) {
					throw new Error("PI_REMOTE_E2E_SSH_CONFIG / PI_REMOTE_E2E_PROJECT are unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
				}
				if (!process.env.PI_CODING_AGENT_DIR) {
					process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "pi-remote-e2e-agent-"));
				}
				projectDir = project;
				setTunnelDepsForTesting({ cwd: project, spawn: e2eSpawn });
				await startAll(() => {});
				const bad = tunnelStates().filter((s) => s.state !== "ready");
				if (bad.length > 0) {
					throw new Error(`tunnels not ready: ${bad.map((s) => s.name).join(", ")}`);
				}
			})();
			started.catch(() => {
				started = undefined;
			});
		}
		return started;
	}

	afterAll(async () => {
		await stopAll();
		setTunnelDepsForTesting(undefined);
	});

	e2eTest("read serves remote content with 4-char anchors over the tunnel", async () => {
		await ensureReady();
		const rel = "be-test/read-me.txt";
		await opsFor(DEV).writeFile(rel, "alpha\nbeta\ngamma\n");
		const tools = await loadVendoredTools(projectDir, "../../pi-better-edit/index.ts");
		const read = findTool(tools, "read");
		const result = await (read.execute as (...args: unknown[]) => Promise<unknown>)("call-1", { file: rel, host: DEV }, undefined, undefined, {
			cwd: projectDir,
			sessionManager: { getSessionId: () => "e2e" },
		});
		const text = readText(result);
		// Every served row: a 4-char anchor, a bar, the content.
		const rows = text.split("\n").filter((line) => /^[A-Za-z0-9]{4}│/.test(line));
		expect(rows.length).toBe(3);
		expect(text).toContain("alpha");
		expect(text).toContain("beta");
		expect(text).toContain("gamma");
	});

	e2eTest("anchors stay stable across a remote edit: an anchor from the first read edits the file on the second call", async () => {
		await ensureReady();
		const rel = "be-test/stable-anchor.txt";
		await opsFor(DEV).writeFile(rel, "line one\nline two\nline three\n");
		const tools = await loadVendoredTools(projectDir, "../../pi-better-edit/index.ts");
		const read = findTool(tools, "read");
		const edit = findTool(tools, "edit");
		const ctx = { cwd: projectDir, sessionManager: { getSessionId: () => "e2e" } };
		const first = readText(await (read.execute as (...args: unknown[]) => Promise<unknown>)("call-1", { file: rel, host: DEV }, undefined, undefined, ctx));
		// The anchor of the "line two" row, copied from the served rows.
		const anchor = /^[A-Za-z0-9]{4}│line two/m.exec(first)?.[0].slice(0, 4);
		expect(anchor).toBeDefined();
		const second = await (edit.execute as (...args: unknown[]) => Promise<unknown>)(
			"call-2",
			{ file: rel, host: DEV, edits: [{ anchor_from: anchor, anchor_to: anchor, text: "LINE TWO EDITED" }] },
			undefined,
			undefined,
			ctx,
		);
		// The success path's toolResult carries the diff under `details`
		// (the top-level result's `diff` is the apply outcome, not the tool
		// result) — the test reads the tool result's own diff field.
		expect((second as { details?: { diff?: string } }).details?.diff).toBeDefined();
		// The diff's rows carry the markers (" ", "-", "+") — the fresh
		// anchors live under them, so the regex allows the marker.
		expect(readText(second)).toMatch(/^[-+ ]?[A-Za-z0-9]{4}│/m);
		const onDisk = await execOut(DEV, `cat ${rel}`);
		expect(onDisk).toContain("LINE TWO EDITED");
		// The edit's diff served fresh rows — the anchors of the new content.
	});

	e2eTest("a stale anchor is rejected, never fuzzy-matched (the vendored contract survives remote I/O)", async () => {
		await ensureReady();
		const rel = "be-test/stale-anchor.txt";
		await opsFor(DEV).writeFile(rel, "alpha\nbeta\n");
		const tools = await loadVendoredTools(projectDir, "../../pi-better-edit/index.ts");
		const read = findTool(tools, "read");
		const edit = findTool(tools, "edit");
		const ctx = { cwd: projectDir, sessionManager: { getSessionId: () => "e2e" } };
		// A bogus anchor: the first read never served a line whose hash is "zzzz".
		let message = "";
		try {
			await (edit.execute as (...args: unknown[]) => Promise<unknown>)(
				"call-1",
				{ file: rel, host: DEV, edits: [{ anchor_from: "zzzz", anchor_to: "zzzz", text: "x" }] },
				undefined,
				undefined,
				ctx,
			);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("zzzz");
		// The file is unchanged (the refusal wrote nothing).
		const onDisk = await execOut(DEV, `cat ${rel}`);
		expect(onDisk).toBe("alpha\nbeta\n");
	});

	e2eTest("undo_last_edit restores the REMOTE file's prior bytes", async () => {
		await ensureReady();
		const rel = "be-test/undo-me.txt";
		await opsFor(DEV).writeFile(rel, "original\nbytes\n");
		const tools = await loadVendoredTools(projectDir, "../../pi-better-edit/index.ts");
		const read = findTool(tools, "read");
		const edit = findTool(tools, "edit");
		const undo = findTool(tools, "undo_last_edit");
		const ctx = { cwd: projectDir, sessionManager: { getSessionId: () => "e2e" } };
		const first = readText(await (read.execute as (...args: unknown[]) => Promise<unknown>)("call-1", { file: rel, host: DEV }, undefined, undefined, ctx));
		const anchor = /^[A-Za-z0-9]{4}│original/m.exec(first)?.[0].slice(0, 4);
		expect(anchor).toBeDefined();
		await (edit.execute as (...args: unknown[]) => Promise<unknown>)(
			"call-2",
			{ file: rel, host: DEV, edits: [{ anchor_from: anchor, anchor_to: anchor, text: "CHANGED" }] },
			undefined,
			undefined,
			ctx,
		);
		const edited = await execOut(DEV, `cat ${rel}`);
		expect(edited).toContain("CHANGED");
		await (undo.execute as (...args: unknown[]) => Promise<unknown>)("call-3", { path: rel, host: DEV }, undefined, undefined, ctx);
		const restored = await execOut(DEV, `cat ${rel}`);
		expect(restored).toBe("original\nbytes\n");
	});

	e2eTest("with remoteAgent unconfigured, read/edit are the untouched local path (no host parameter in the schema)", async () => {
		await ensureReady();
		// A project dir with NO settings: the fresh tool module entries
		// re-evaluate the module-level remoteEnabled() — no host parameter in
		// the schema. The fresh modules' own specifiers carry the query
		// (loadFreshTools): the top-module specifier alone freshens nothing
		// below it (measured).
		const unconfigured = mkdtempSync(path.join(tmpdir(), "pir-be-unconfigured-"));
		mkdirSync(path.join(unconfigured, ".pi"), { recursive: true });
		writeFileSync(path.join(unconfigured, "local.txt"), "local bytes\n");
		setTunnelDepsForTesting({ cwd: unconfigured });
		const tools = await loadFreshTools([
			"../../pi-better-edit/src/read.ts?unconfigured",
			"../../pi-better-edit/src/edit.ts?unconfigured",
			"../../pi-better-edit/src/edit-undo.ts?unconfigured",
		]);
		const read = findTool(tools, "read");
		const schema = read.parameters as { properties?: Record<string, unknown> };
		expect(schema.properties?.host).toBeUndefined();
		// The sentinel is the identity marker for the routing-capable trio —
		// stamped unconditionally (a local-booting session's self-check must
		// pass so it can switch); the `host` parameter above stays env-gated.
		expect(read.description).toContain("pi-remote:v1");
		const result = await (read.execute as (...args: unknown[]) => Promise<unknown>)("call-1", { file: "local.txt" }, undefined, undefined, {
			cwd: unconfigured,
			sessionManager: { getSessionId: () => "e2e" },
		});
		expect(readText(result)).toContain("local bytes");
		// Restore the configured cwd for the next suite.
		setTunnelDepsForTesting({ cwd: process.env.PI_REMOTE_E2E_PROJECT! });
		await startAll(() => {});
	}, TEST_TIMEOUT_MS);
		// C2 (reviewer): a cut intent left by a crash mid-cut on dev must replay
		// against DEV — the host the intent was keyed to — not the ambient default.
		e2eTest("cross-host cut-repair: an intent keyed to dev replays against dev, not the ambient default host", async () => {
			await ensureReady();
			const relA = "be-test/cut-a.txt";
			const relB = "be-test/cut-b.txt";
			// The pipeline's keys are ABSOLUTE (toCwd → the key regex needs the
			// `<host>::/…` shape) — mirror that here.
			const absA = path.join(projectDir, relA);
			const absB = path.join(projectDir, relB);
			// dev's two members sit in the crash state: the target at POST, the
			// foreign member at PRE. prod has its own bytes for the same paths.
			await opsFor(DEV).writeFile(relA, "postA\n");
			await opsFor(DEV).writeFile(relB, "preB\n");
			await opsFor(PROD).writeFile(relA, "prodA\n");
			await opsFor(PROD).writeFile(relB, "prodB\n");
			const { withHost } = await import("../../pi-better-edit/src/remote-ops.js");
			const { loadHashStore } = await import("../../pi-better-edit/src/hash-store.js");
			const undo = await import("../../pi-better-edit/src/undo-store.js");
			const { repairCutIntents } = await import("../../pi-better-edit/src/cut-repair.js");
			const store = await loadHashStore();
			// A per-run txn id: the store is SHARED across runs (the same
			// state dir), and the transaction's rows are queried by id — a fixed
			// id drags every previous run's rows (outside today's roots, so the
			// mapPath refuses them) into this repair.
			const txn = `e2e-cut-${process.pid}-${Date.now()}`;
			const record = (pre: string, post: string) => ({
				content: pre,
				bom: "",
				ending: "\n",
				effectiveEnding: "\n",
				hashes: ["aaaa"],
				resultContent: post,
				rawPre: pre,
				// The correlated rows must belong to the transaction the intent names.
				transactionId: txn,
			});
			// The rows and the intent are keyed to dev (the write-time ambient).
			await withHost(DEV, () => undo.upsertUndo(store, absA, record("preA\n", "postA\n"), "e2e-cut"));
			await withHost(DEV, () => undo.upsertUndo(store, absB, record("preB\n", "postB\n"), "e2e-cut"));
			await withHost(DEV, () => undo.writeCutIntent(store, txn, absA, null));
			// The repair runs under the DEFAULT host (rg): the intent must still
			// replay against dev (its host), writing the PRE-state member its POST
			// bytes — and nothing else.
			await withHost(PROD, () => repairCutIntents(store));
			const onDevB = await execOut(DEV, `cat ${relB}`);
			const onDevA = await execOut(DEV, `cat ${relA}`);
			const onProdA = await execOut(PROD, `cat ${relA}`);
			expect(onDevB).toBe("postB\n");
			expect(onDevA).toBe("postA\n");
			expect(onProdA).toBe("prodA\n"); // prod's file is untouched
			// The repair deletes THIS intent (the previous runs' stale intents are
			// left in place — their paths are outside today's roots).
			const own = store.db.prepare("SELECT txn_id FROM cut_intent WHERE txn_id = ?").all(txn);
			expect(own).toHaveLength(0);
		}, TEST_TIMEOUT_MS);

		// W7 (reviewer): the served-session store is the third (host,path) store —
		// the same path on two hosts must hold two served rows.
		e2eTest("the served-session store keys the path: the same path on two hosts holds two served rows", async () => {
			await ensureReady();
			const rel = "be-test/served-cross.txt";
			const { withHost } = await import("../../pi-better-edit/src/remote-ops.js");
			const { loadHashStore } = await import("../../pi-better-edit/src/hash-store.js");
			const session = await import("../../pi-better-edit/src/served-session/session.js");
			const store = await loadHashStore();
			const devRows = [{ position: 0, hash: "aaaa" }];
			await withHost(DEV, () => session.createSessionHandle("e2e-served", rel).record(devRows));
			await withHost(PROD, () => session.createSessionHandle("e2e-served", rel).record([{ position: 0, hash: "bbbb" }]));
			const devSeen = await withHost(DEV, () => session.createSessionHandle("e2e-served", rel).load());
			const prodSeen = await withHost(PROD, () => session.createSessionHandle("e2e-served", rel).load());
			expect(devSeen).toEqual(["aaaa"]);
			expect(prodSeen).toEqual(["bbbb"]);
			const dbRows = store.db
				.prepare("SELECT file_path FROM served_session_meta WHERE session_id = ? AND file_path LIKE ?")
				.all("e2e-served", "%served-cross.txt") as { file_path: string }[];
			expect(new Set(dbRows.map((r) => r.file_path)).size).toBe(2);
		}, TEST_TIMEOUT_MS);

		// W3 (reviewer): the span provider's fallback is a LOCAL read — in remote
		// mode a host-only file's outline must survive by reading the host's bytes.
		e2eTest("the span provider reads through the call's host: a host-only file's outline survives in remote mode", async () => {
			await ensureReady();
			const rel = "be-test/span-remote.ts";
			await opsFor(DEV).writeFile(rel, "function a() {}\nfunction b() {}\n");
			const tools = await loadVendoredTools(projectDir, "../../pi-better-edit/index.ts");
			const read = findTool(tools, "read");
			const result = await (read.execute as (...args: unknown[]) => Promise<unknown>)("call-1", { file: rel, host: DEV, mode: "outline" }, undefined, undefined, {
				cwd: projectDir,
				sessionManager: { getSessionId: () => "e2e" },
			});
			const text = readText(result);
			expect(text).toContain("function a");
			expect(text).toContain("function b");
			expect(text).not.toContain("[No symbols found.]");
		}, TEST_TIMEOUT_MS);
});

// Keep the unused-import guard honest: PRIMARY is the default host the
// configured suite's tests route through when no host parameter is given.
void PRIMARY;